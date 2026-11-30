import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { createGateway } from "@ai-sdk/gateway";
import { generateText, streamText } from "ai";
import { gatewayRoutingRecord, reviewGatewayModel } from "../src/models/gateway-routing";
import recorded from "./fixtures/gateway-routing-2026-11-30.json";

const usage = { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 2, text: 2 } };
const finish = { unified: "stop", raw: "stop" };

function gatewayResponding(respond: () => Response) {
  return createGateway({ apiKey: "fixture-key", fetch: (async () => respond()) as unknown as typeof fetch });
}

function sse(parts: readonly unknown[]): Response {
  return new Response(parts.map(part => `data: ${JSON.stringify(part)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function streamed(gatewayMetadata: unknown): Response {
  return sse([
    { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "OK" }, { type: "text-end", id: "t" },
    { type: "finish", finishReason: finish, usage, providerMetadata: { gateway: gatewayMetadata } },
  ]);
}

let logged: unknown[] = [];
let info: Mock<typeof console.info>;
beforeEach(() => {
  logged = [];
  info = spyOn(console, "info").mockImplementation((line: unknown) => { logged.push(JSON.parse(String(line))); });
});
afterEach(() => info.mockRestore());

describe("Gateway routing log", () => {
  test("logs the served fallback model and each rejected provider attempt without provider error text", async () => {
    const provider = gatewayResponding(() => streamed(recorded.primaryRejected));
    const result = streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply." });
    expect(await result.text).toBe("OK");
    // The SDK keeps reporting the requested model; only the routing record names the served one.
    expect((await result.response).modelId).toBe("openai/gpt-6.2-sol");
    expect(logged).toEqual([{
      event: "known-good-review.model.routing",
      generationId: null,
      requestedModel: "openai/gpt-6.2-sol",
      outcome: "succeeded",
      servedModel: "anthropic/claude-haiku-5.5",
      servedProvider: "anthropic",
      fallbackUsed: true,
      attempts: [
        { model: "openai/gpt-6.2-sol", success: false, providers: [
          { provider: "openai", statusCode: 400, success: false },
          { provider: "bedrock", statusCode: 400, success: false },
          { provider: "azure", statusCode: 400, success: false },
        ] },
        { model: "anthropic/claude-haiku-5.5", success: true, providers: [
          { provider: "anthropic", statusCode: 200, success: true },
        ] },
      ],
    }]);
    expect(JSON.stringify(logged)).not.toContain("bogus");
  });

  test("logs a fallback whose primary had no provider to try", async () => {
    const provider = gatewayResponding(() => streamed(recorded.primaryUnavailable));
    await streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply." }).text;
    expect(logged).toMatchObject([{
      generationId: "gen_01M8Q89986EMQX1N6KVDK7EP5V", servedModel: "anthropic/claude-haiku-5.5", fallbackUsed: true,
      attempts: [{ model: "openai/gpt-6.2-sol", success: false, providers: [] }, { success: true }],
    }]);
  });

  test("logs a direct success from a non-streamed Gateway response", async () => {
    const provider = gatewayResponding(() => Response.json({
      content: [{ type: "text", text: "OK" }], finishReason: finish, usage, warnings: [],
      providerMetadata: { gateway: recorded.direct },
    }));
    await generateText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply." });
    expect(logged).toMatchObject([{
      generationId: "gen_01M8Q892QRZG4F84RPCRW33TYS", outcome: "succeeded",
      servedModel: "openai/gpt-6.2-sol", servedProvider: "openai", fallbackUsed: false,
    }]);
  });

  test("logs a call every model failed with the Gateway's generation id and status, then rethrows", async () => {
    const failed = () => Response.json({
      error: { type: "rate_limit_exceeded", message: "PRIVATE provider detail" }, generationId: "gen_failed",
    }, { status: 429 });
    for (const run of [
      (model: ReturnType<typeof reviewGatewayModel>) => streamText({ model, prompt: "Reply.", maxRetries: 0 }).text,
      (model: ReturnType<typeof reviewGatewayModel>) => generateText({ model, prompt: "Reply.", maxRetries: 0 }),
    ]) {
      logged = [];
      await expect(run(reviewGatewayModel("openai/gpt-6.2-sol", gatewayResponding(failed)))).rejects.toThrow();
      expect(logged).toEqual([{
        event: "known-good-review.model.routing", generationId: "gen_failed", requestedModel: "openai/gpt-6.2-sol",
        outcome: "failed", error: "GatewayRateLimitError", statusCode: 429,
      }]);
    }
  });

  test("logs nothing for a call its caller aborted before the Gateway answered", async () => {
    const provider = createGateway({ apiKey: "fixture-key", fetch: ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        // Never answers; rejects once the caller aborts, as fetch does.
        if (init?.signal?.aborted) reject(init.signal.reason);
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })) as unknown as typeof fetch });
    for (const run of [
      (abortSignal: AbortSignal) => streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply.", maxRetries: 0, abortSignal, onError: () => {} }).consumeStream(),
      (abortSignal: AbortSignal) => generateText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply.", maxRetries: 0, abortSignal }).catch(() => {}),
    ]) {
      const controller = new AbortController();
      const call = run(controller.signal);
      setTimeout(() => controller.abort(), 10);
      await call;
    }
    expect(logged).toEqual([]);
  });

  test("logs a failed record when an open stream fails or ends without finishing", async () => {
    const cases = [
      [sse([{ type: "error", error: { type: "overloaded_error" } }]), "unknown"],
      [sse([{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "partial" }]), "StreamEndedWithoutFinishError"],
    ] as const;
    for (const [response, error] of cases) {
      logged = [];
      const provider = gatewayResponding(() => response.clone());
      await streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply.", maxRetries: 0, onError: () => {} }).consumeStream();
      expect(logged).toEqual([{
        event: "known-good-review.model.routing", generationId: null, requestedModel: "openai/gpt-6.2-sol",
        outcome: "failed", error, statusCode: null,
      }]);
    }
  });

  test("takes the served model from the successful attempt over the top-level slug", () => {
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", { gateway: { routing: {
      canonicalSlug: "openai/gpt-6.2-sol", modelAttempts: [
        { canonicalSlug: "openai/gpt-6.2-sol", success: false, providerAttempts: [] },
        { canonicalSlug: "openai/gpt-6.1-sol", success: true, providerAttempts: [] },
      ],
    } } })).toMatchObject({ servedModel: "openai/gpt-6.1-sol", fallbackUsed: true });
  });

  test("reads the served model from the top-level slug when no attempt reports success", () => {
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", { gateway: { routing: {
      canonicalSlug: "anthropic/claude-haiku-5.5", modelAttempts: [{ canonicalSlug: "openai/gpt-6.2-sol" }],
    } } })).toMatchObject({ servedModel: "anthropic/claude-haiku-5.5", fallbackUsed: true });
  });

  test("does not read a requested alias that the Gateway normalizes as a fallback", () => {
    expect(gatewayRoutingRecord("anthropic/claude-opus-5.5-thinking", { gateway: { routing: {
      canonicalSlug: "anthropic/claude-opus-5.5", finalProvider: "anthropic",
      modelAttempts: [{ canonicalSlug: "anthropic/claude-opus-5.5", success: true, providerAttempts: [] }],
    } } })).toMatchObject({ servedModel: "anthropic/claude-opus-5.5", fallbackUsed: false });
  });

  test("ignores malformed routing fields instead of failing the call", () => {
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", { gateway: { routing: { modelAttempts: [null, { providerAttempts: "x" }] } } }))
      .toMatchObject({ servedModel: null, fallbackUsed: null, attempts: [
        { model: null, success: null, providers: [] }, { model: null, success: null, providers: [] },
      ] });
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", { gateway: { cost: "0" } })).toBeNull();
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", undefined)).toBeNull();
  });
});
