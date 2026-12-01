import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { createGateway } from "@ai-sdk/gateway";
import { generateText, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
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

type StreamPart = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

// A model stream the test drives part by part, recording what the wrapper asks of it.
function drivenStream() {
  let controller!: ReadableStreamDefaultController<StreamPart>;
  const observed = { pulls: 0, cancelled: undefined as unknown };
  const stream = new ReadableStream<StreamPart>({
    start(streamController) { controller = streamController; },
    pull() { observed.pulls += 1; },
    cancel(reason) { observed.cancelled = reason; },
  }, { highWaterMark: 0 });
  const model = reviewGatewayModel("openai/gpt-6.2-sol", () => new MockLanguageModelV4({ modelId: "openai/gpt-6.2-sol", doStream: async () => ({ stream }) }));
  const open = async (abortSignal?: AbortSignal) => (await (model as unknown as MockLanguageModelV4).doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "Reply." }] }], ...(abortSignal ? { abortSignal } : {}),
  })).stream.getReader();
  return { controller, observed, open };
}

const textPart: StreamPart = { type: "text-delta", id: "t", delta: "partial" };
const finishPart = (gateway: unknown): StreamPart => ({
  type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 2, text: 2, reasoning: undefined } },
  providerMetadata: { gateway } as never,
});

async function drain(reader: ReadableStreamDefaultReader<StreamPart>, parts: StreamPart[] = []): Promise<unknown> {
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
    return null;
  } catch (error) {
    return error;
  }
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

  test("logs a request the Gateway rejected with its generation id and status, then rethrows", async () => {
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

  test("logs no status for a request that got no HTTP response, and only a string generation id", async () => {
    const undiciTimeout = Object.assign(new TypeError("fetch failed"), { code: "UND_ERR_HEADERS_TIMEOUT" });
    const cases = [
      // A connection failure: @ai-sdk/gateway fills in status 500 for it.
      [createGateway({ apiKey: "fixture-key", fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch }), "GatewayResponseError"],
      // A client timeout: @ai-sdk/gateway fills in status 408 for it.
      [createGateway({ apiKey: "fixture-key", fetch: (async () => { throw undiciTimeout; }) as unknown as typeof fetch }), "GatewayTimeoutError"],
      // An error response whose generation id is not a string.
      [gatewayResponding(() => Response.json({ error: "not the documented shape", generationId: { nested: "x" } }, { status: 502 })), "GatewayResponseError"],
    ] as const;
    const statuses: unknown[] = [];
    for (const [provider, error] of cases) {
      logged = [];
      await expect(generateText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply.", maxRetries: 0 })).rejects.toThrow();
      expect(logged).toMatchObject([{ outcome: "failed", error, generationId: null }]);
      statuses.push((logged[0] as { statusCode: unknown }).statusCode);
    }
    expect(statuses).toEqual([null, null, 502]);
  });

  test("logs a rejected request that carries the Gateway's response even when the caller aborted meanwhile", async () => {
    const abort = new AbortController();
    const provider = gatewayResponding(() => {
      abort.abort();
      return Response.json({ error: { type: "rate_limit_exceeded", message: "PRIVATE provider detail" }, generationId: "gen_failed" }, { status: 429 });
    });
    await expect(generateText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply.", maxRetries: 0, abortSignal: abort.signal })).rejects.toThrow();
    expect(logged).toMatchObject([{ outcome: "failed", generationId: "gen_failed", statusCode: 429 }]);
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

  test("logs a failed record when an open stream delivers an error part or ends without a finish part", async () => {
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
    // The first attempt's success settles it even when the Gateway leaves out that attempt's slug.
    expect(gatewayRoutingRecord("anthropic/claude-opus-5.5-thinking", { gateway: { routing: {
      canonicalSlug: "anthropic/claude-opus-5.5", modelAttempts: [{ success: true, providerAttempts: [] }],
    } } })).toMatchObject({ servedModel: "anthropic/claude-opus-5.5", fallbackUsed: false });
    // Without the first attempt's result or slug, whether it fell back is unknown.
    expect(gatewayRoutingRecord("anthropic/claude-opus-5.5-thinking", { gateway: { routing: {
      canonicalSlug: "anthropic/claude-opus-5.5", modelAttempts: [{ providerAttempts: [] }],
    } } })).toMatchObject({ servedModel: "anthropic/claude-opus-5.5", fallbackUsed: null });
    expect(gatewayRoutingRecord("anthropic/claude-opus-5.5-thinking", { gateway: { routing: {
      canonicalSlug: "anthropic/claude-opus-5.5",
    } } })).toMatchObject({ servedModel: "anthropic/claude-opus-5.5", fallbackUsed: null });
  });

  test("ignores malformed routing fields instead of failing the call", () => {
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", { gateway: { routing: { modelAttempts: [null, { providerAttempts: "x" }] } } }))
      .toMatchObject({ servedModel: null, fallbackUsed: null, attempts: [
        { model: null, success: null, providers: [] }, { model: null, success: null, providers: [] },
      ] });
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", { gateway: { cost: "0" } })).toBeNull();
    expect(gatewayRoutingRecord("openai/gpt-6.2-sol", undefined)).toBeNull();
  });
  test("logs a stream that rejects a read after it opened, and passes on the same error", async () => {
    const { controller, open } = drivenStream();
    const reader = await open();
    controller.enqueue(textPart);
    expect(await reader.read()).toEqual({ done: false, value: textPart });
    const reset = new TypeError("terminated");
    controller.error(reset);
    expect(await drain(reader)).toBe(reset);
    expect(logged).toEqual([{
      event: "known-good-review.model.routing", generationId: null, requestedModel: "openai/gpt-6.2-sol",
      outcome: "failed", error: "TypeError", statusCode: null,
    }]);
  });

  test("logs a Gateway response body that fails after its first part", async () => {
    const encoder = new TextEncoder();
    let reads = 0;
    const provider = gatewayResponding(() => new Response(new ReadableStream({
      pull(body) {
        reads += 1;
        if (reads === 1) body.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "text-start", id: "t" })}\n\n`));
        else body.error(new TypeError("terminated"));
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    const result = streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol", provider), prompt: "Reply.", maxRetries: 0 });
    // @ai-sdk/gateway reports the failed body as an APICallError carrying the
    // response's status, which the SDK throws to the stream's reader.
    await expect((async () => { for await (const _part of result.fullStream) { /* consume */ } })())
      .rejects.toThrow("Failed to process successful response");
    expect(logged).toEqual([{
      event: "known-good-review.model.routing", generationId: null, requestedModel: "openai/gpt-6.2-sol",
      outcome: "failed", error: "AI_APICallError", statusCode: 200,
    }]);
  });

  test("logs no rejected read or early end that follows the caller's abort of an open stream", async () => {
    const endings: ((controller: ReadableStreamDefaultController<StreamPart>) => void)[] = [
      controller => controller.close(),
      controller => controller.error(new DOMException("The operation was aborted.", "AbortError")),
    ];
    for (const end of endings) {
      const { controller, open } = drivenStream();
      const abort = new AbortController();
      const reader = await open(abort.signal);
      controller.enqueue(textPart);
      await reader.read();
      abort.abort();
      end(controller);
      await drain(reader);
    }
    expect(logged).toEqual([]);
  });

  test("logs a successful call whose response has no routing metadata as nothing, and still returns it", async () => {
    for (const gatewayMetadata of [{ cost: "0.0001", generationId: "gen_plain" }, undefined]) {
      const providerMetadata = gatewayMetadata === undefined ? undefined : { gateway: gatewayMetadata };
      const generated = gatewayResponding(() => Response.json({
        content: [{ type: "text", text: "OK" }], finishReason: finish, usage, warnings: [], providerMetadata,
      }));
      expect((await generateText({ model: reviewGatewayModel("openai/gpt-6.2-sol", generated), prompt: "Reply." })).text).toBe("OK");
      const streamedPlain = gatewayResponding(() => sse([
        { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "OK" }, { type: "text-end", id: "t" },
        { type: "finish", finishReason: finish, usage, providerMetadata },
      ]));
      expect(await streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol", streamedPlain), prompt: "Reply." }).text).toBe("OK");
    }
    expect(logged).toEqual([]);
  });

  test("logs the Gateway's own error part once, with or without an abort before it", async () => {
    for (const aborted of [false, true]) {
      logged = [];
      const { controller, open } = drivenStream();
      const abort = new AbortController();
      const reader = await open(abort.signal);
      if (aborted) abort.abort();
      const errorPart: StreamPart = { type: "error", error: { type: "overloaded_error" } };
      const finished = finishPart(recorded.direct);
      controller.enqueue(errorPart);
      controller.enqueue(finished);
      controller.close();
      // The SDK still receives both parts, unchanged and in order.
      const parts: StreamPart[] = [];
      expect(await drain(reader, parts)).toBeNull();
      expect(parts).toEqual([errorPart, finished]);
      expect(logged).toEqual([{
        event: "known-good-review.model.routing", generationId: null, requestedModel: "openai/gpt-6.2-sol",
        outcome: "failed", error: "unknown", statusCode: null,
      }]);
    }
  });

  test("logs a finish that arrives after an abort, because the Gateway served the call", async () => {
    const { controller, open } = drivenStream();
    const abort = new AbortController();
    const reader = await open(abort.signal);
    abort.abort();
    controller.enqueue(finishPart(recorded.direct));
    controller.close();
    expect(await drain(reader)).toBeNull();
    expect(logged).toMatchObject([{ outcome: "succeeded", servedModel: "openai/gpt-6.2-sol" }]);
  });

  test("passes the consumer's demand and cancellation through to the Gateway stream and logs nothing for a cancel", async () => {
    const { controller, observed, open } = drivenStream();
    const reader = await open();
    expect(observed.pulls).toBe(0);
    const first = reader.read();
    expect(observed.pulls).toBe(1);
    controller.enqueue(textPart);
    expect(await first).toEqual({ done: false, value: textPart });
    // Cancel while a read is waiting on the Gateway: that read ends as done,
    // which is not a stream that ended without finishing.
    const waiting = reader.read();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(observed.pulls).toBe(2);
    await reader.cancel("caller stopped");
    expect(await waiting).toEqual({ done: true, value: undefined });
    // Let the pull that was waiting on the Gateway finish before checking the log.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(observed.cancelled).toBe("caller stopped");
    expect(logged).toEqual([]);
  });
});
