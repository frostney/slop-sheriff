import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { createGateway } from "@ai-sdk/gateway";
import { generateText, streamText } from "ai";
import { gatewayRoutingRecord, reviewGatewayModel } from "../src/models/gateway-routing";

// Routing metadata in the shape AI Gateway returned on 30 Nov 2026 for a call
// whose primary model failed and whose fallback served it.
const fallbackRouting = {
  routing: {
    originalModelId: "anthropic/claude-opus-5.5",
    resolvedProvider: "anthropic",
    canonicalSlug: "anthropic/claude-opus-5.5",
    finalProvider: "anthropic",
    modelAttemptCount: 2,
    modelAttempts: [
      {
        canonicalSlug: "openai/gpt-6.2-sol", success: false, providerAttemptCount: 2,
        providerAttempts: [
          { provider: "openai", credentialType: "system", success: false, statusCode: 429, error: `rate limited ${"x".repeat(500)}`, providerRequestId: "req_a" },
          { provider: "azure", credentialType: "system", success: false, statusCode: 503, error: "unavailable", providerRequestId: "req_b" },
        ],
      },
      {
        canonicalSlug: "anthropic/claude-opus-5.5", success: true, providerAttemptCount: 1,
        providerAttempts: [{ provider: "anthropic", credentialType: "system", success: true, statusCode: 200, providerRequestId: "req_c" }],
      },
    ],
    totalProviderAttemptCount: 3,
  },
  cost: "0.0123",
  generationId: "gen_fallback",
};

const usage = { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 2, text: 2 } };
const finish = { unified: "stop", raw: "stop" };

function gatewayResponding(body: (streaming: boolean) => Response) {
  const requests: RequestInit[] = [];
  const provider = createGateway({
    apiKey: "fixture-key",
    fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(init ?? {});
      return body(new Headers(init?.headers).get("ai-language-model-streaming") === "true");
    }) as typeof fetch,
  });
  return { provider, requests };
}

function sse(parts: readonly unknown[]): Response {
  return new Response(parts.map(part => `data: ${JSON.stringify(part)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

let logged: unknown[] = [];
let info: Mock<typeof console.info>;
beforeEach(() => {
  logged = [];
  info = spyOn(console, "info").mockImplementation((line: unknown) => { logged.push(JSON.parse(String(line))); });
});
afterEach(() => info.mockRestore());

describe("Gateway routing log", () => {
  test("logs the served fallback model and every failed attempt from a streamed Gateway response", async () => {
    const { provider } = gatewayResponding(() => sse([
      { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "OK" }, { type: "text-end", id: "t" },
      { type: "finish", finishReason: finish, usage, providerMetadata: { gateway: fallbackRouting } },
    ]));
    const result = streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply." });
    expect(await result.text).toBe("OK");
    // The SDK keeps reporting the requested model; only the routing record names the served one.
    expect((await result.response).modelId).toBe("openai/gpt-6.2-sol");
    expect(logged).toEqual([{
      event: "known-good-review.model.routing",
      generationId: "gen_fallback",
      requestedModel: "openai/gpt-6.2-sol",
      servedModel: "anthropic/claude-opus-5.5",
      servedProvider: "anthropic",
      fallbackUsed: true,
      attempts: [
        { model: "openai/gpt-6.2-sol", success: false, providers: [
          { provider: "openai", statusCode: 429, success: false, error: `rate limited ${"x".repeat(187)}` },
          { provider: "azure", statusCode: 503, success: false, error: "unavailable" },
        ] },
        { model: "anthropic/claude-opus-5.5", success: true, providers: [
          { provider: "anthropic", statusCode: 200, success: true, error: null },
        ] },
      ],
    }]);
  });

  test("logs a direct success from a non-streamed Gateway response", async () => {
    const { provider } = gatewayResponding(() => Response.json({
      content: [{ type: "text", text: "OK" }], finishReason: finish, usage, warnings: [],
      providerMetadata: { gateway: { generationId: "gen_direct", routing: {
        canonicalSlug: "openai/gpt-6.2-sol", finalProvider: "openai",
        modelAttempts: [{ canonicalSlug: "openai/gpt-6.2-sol", success: true,
          providerAttempts: [{ provider: "openai", success: true, statusCode: 200 }] }],
      } } },
    }));
    await generateText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply." });
    expect(logged).toMatchObject([{ generationId: "gen_direct", servedModel: "openai/gpt-6.2-sol", servedProvider: "openai", fallbackUsed: false }]);
  });

  test("passes the request through unchanged and logs nothing without routing metadata", async () => {
    const response = () => sse([
      { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "OK" }, { type: "text-end", id: "t" },
      { type: "finish", finishReason: finish, usage, providerMetadata: { gateway: { generationId: "gen_plain" } } },
    ]);
    const wrapped = gatewayResponding(response);
    const plain = gatewayResponding(response);
    const call = { prompt: "Reply.", providerOptions: { gateway: { caching: "auto", models: ["openai/gpt-6.1-sol"] } } };
    expect(await streamText({ ...call, model: reviewGatewayModel("openai/gpt-6.2-sol", wrapped.provider) }).text).toBe("OK");
    expect(await streamText({ ...call, model: plain.provider("openai/gpt-6.2-sol") }).text).toBe("OK");
    expect(wrapped.requests.map(request => request.body)).toEqual(plain.requests.map(request => request.body));
    expect(logged).toEqual([]);
  });

  test("ignores malformed routing fields instead of failing the call", () => {
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", { gateway: { routing: { modelAttempts: [null, { providerAttempts: "x" }] } } }))
      .toMatchObject({ servedModel: null, fallbackUsed: false, attempts: [
        { model: null, success: null, providers: [] }, { model: null, success: null, providers: [] },
      ] });
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", { gateway: { cost: "0" } })).toBeNull();
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", undefined)).toBeNull();
  });
});
