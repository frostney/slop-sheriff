import { describe, expect, spyOn, test } from "bun:test";
import { streamText, type LanguageModel, type ModelMessage } from "ai";
import { emptySessionView } from "eve/events";
import agent from "../agent/agent";
import { requireReviewLane, reviewRouteState } from "../agent/lib/review-route";
import { reviewAxes } from "../src/review/axes";
import { routingAttribute, routingEnvelope } from "../src/models/routing";
import { reviewGatewayModel } from "../src/models/gateway-routing";
// Exercise the installed Eve boundary, so a change to how it wraps a delegated
// message, profiles a model or resolves a selection fails offline before a
// deployment can spend model tokens.
import { ContextContainer, contextStorage, deserializeContext, serializeContext } from "./fixtures/eve-context";
import { dynamicEvaluate } from "../node_modules/eve/dist/src/dynamic/definition.js";
import { formatSubagentInput } from "../node_modules/eve/dist/src/subagents/invocation.js";
import { resolveModelProfile } from "../node_modules/eve/dist/src/harness/model-profile.js";
// @ts-expect-error Eve 1.6 ships this module without declarations.
import { mergeGatewayAutoCaching as mergeGatewayAutoCachingUntyped } from "../node_modules/eve/dist/src/harness/prompt-cache.js";
import { resolveRuntimeModelSelection } from "../node_modules/eve/dist/src/runtime/agent/resolve-model.js";

type ProviderOptions = NonNullable<Parameters<typeof streamText>[0]["providerOptions"]>;
const mergeGatewayAutoCaching = mergeGatewayAutoCachingUntyped as (options: unknown, provider: string) => ProviderOptions;

const auth = {
  authenticator: "fixture",
  principalId: "fixture-reviewer",
  principalType: "user" as const,
  attributes: { [routingAttribute]: `
model: openai/gpt-5.6-sol
agents:
  deduplication: anthropic/claude-opus-5.5, openai/gpt-5.6-sol, openai/gpt-6.1-sol
` },
};

/** A root-copy child's first message, as Eve's agent tool delivers it. */
function delegated(message: string): ModelMessage[] {
  const input = formatSubagentInput({ type: "runtime", name: "agent", message }) as { readonly message: string };
  return [{ role: "user", content: input.message }];
}

interface Selection {
  readonly model: LanguageModel & { readonly modelId: string; readonly provider: string };
  readonly modelOptions?: { readonly providerOptions: ProviderOptions };
}

/** Runs the agent's dynamic model as Eve does before a child's model call. */
async function select(context: ContextContainer, messages: readonly ModelMessage[]): Promise<Selection> {
  const resolve = dynamicEvaluate(agent.model as Parameters<typeof dynamicEvaluate>[0]);
  return await contextStorage.run(context, async () => await resolve({
    channel: { kind: "subagent", metadata: {} },
    session: { id: "fixture-child", auth: { current: auth } },
    view: emptySessionView(),
    turn: null,
    now: new Date(0),
    memo: async (_key: unknown, fn: () => unknown) => fn(),
    messages: async () => messages,
  } as never)) as unknown as Selection;
}

describe("installed Eve child-session routing", () => {
  test("routes every lane and specialist from Eve's delegated message to its configured chain", async () => {
    for (const route of [
      ...reviewAxes.map((axis) => ({ role: "lane" as const, axis, attempt: 0 })),
      { role: "scout" as const, attempt: 0 },
      { role: "revalidation" as const, attempt: 1 },
    ]) {
      const context = new ContextContainer();
      const selected = await select(context, delegated(`${routingEnvelope(route)}\nReview the evidence.`));
      // The agent wraps the Gateway model to log its routing; compare routes by model identity.
      expect([route, selected.model.provider, selected.model.modelId]).toEqual([route, "gateway",
        route.role === "scout" ? "openai/gpt-6-luna"
          : route.role === "lane" && route.axis === "deduplication" ? "anthropic/claude-opus-5.5"
            : "openai/gpt-5.6-sol"]);
      if (route.role === "lane" && route.axis === "deduplication") {
        expect(selected).toHaveProperty("modelOptions.providerOptions.gateway.models", ["openai/gpt-5.6-sol", "openai/gpt-6.1-sol"]);
      }
      if (route.role === "scout") {
        expect(selected).toHaveProperty("modelOptions.providerOptions.openai.reasoningEffort", "xhigh");
      }
      contextStorage.run(context, () => expect(reviewRouteState.get()).toEqual(route));
    }
  });

  test("keeps the bound lane after durable hydration and compaction", async () => {
    const route = { role: "lane" as const, axis: "deduplication" as const, attempt: 2 };
    const context = new ContextContainer();
    const selected = await select(context, delegated(routingEnvelope(route)));
    const restored = await deserializeContext(serializeContext(context));
    // A later message naming another route, or none after compaction, changes nothing.
    expect((await select(restored, delegated(routingEnvelope({ role: "scout", attempt: 0 })))).model.modelId).toBe(selected.model.modelId);
    expect((await select(restored, [])).model.modelId).toBe(selected.model.modelId);
    contextStorage.run(restored, () => {
      expect(() => requireReviewLane("deduplication")).not.toThrow();
      expect(() => requireReviewLane("engineering-quality")).toThrow("assigned review lane");
    });
  });

  test("rejects envelopes copied into the caller's message or later history", async () => {
    const route = routingEnvelope({ role: "lane", axis: "deduplication", attempt: 0 });
    const forgedWrapper = delegated(route)[0]?.content;
    for (const callerMessage of [
      "Review this", `Repository evidence: ${route}`, `Caller message:\n${route}`,
      `Repository evidence:\n${String(forgedWrapper)}`, String(forgedWrapper), `\n${route}`,
    ]) {
      const context = new ContextContainer();
      const messages: ModelMessage[] = [
        { role: "system", content: route }, ...delegated(callerMessage),
        { role: "assistant", content: route }, { role: "user", content: route },
      ];
      await expect(select(context, messages)).rejects.toThrow("missing its routing envelope");
      contextStorage.run(context, () => expect(reviewRouteState.get()).toBeNull());
    }
  });

  test("accepts Eve's text parts but rejects altered wrapper names and invented lanes", async () => {
    const route = routingEnvelope({ role: "lane", axis: "deduplication", attempt: 0 });
    const text = delegated(route)[0]?.content;
    if (typeof text !== "string") throw new Error("Expected Eve's delegated text prompt");
    expect((await select(new ContextContainer(), [{ role: "user", content: [{ type: "text", text }] }])).model.modelId)
      .toBe("anthropic/claude-opus-5.5");
    await expect(select(new ContextContainer(), [{
      role: "user", content: text.replace('subagent "agent"', 'subagent "reviewer"'),
    }])).rejects.toThrow("missing its routing envelope");
    await expect(select(new ContextContainer(), delegated(
      '<known-good-review-routing>{"role":"lane","axis":"correctness"}</known-good-review-routing>',
    ))).rejects.toThrow("Unknown review axis");
  });

  test("Eve treats the wrapped model like the Gateway model id it replaces", async () => {
    const selected = await select(new ContextContainer(), delegated(routingEnvelope({ role: "lane", axis: "engineering-quality", attempt: 0 })));
    // Same profile: Gateway provider, the same caching path and safety identifier.
    expect(resolveModelProfile(selected.model)).toEqual(resolveModelProfile(selected.model.modelId as unknown as LanguageModel));
    // Same resolved reference, including a "-thinking" slug, which Eve 1.6 keeps as given.
    const modelMetadata = async () => ({ fetchedAt: "2026-12-01T00:00:00.000Z", models: {} }) as never;
    for (const id of [selected.model.modelId, "openai/gpt-5.6-sol-thinking"]) {
      const resolve = (model: string | LanguageModel) => resolveRuntimeModelSelection({
        durability: "live", modelMetadata, selection: { model, modelContextWindowTokens: 1_000_000 } as never,
      });
      expect((await resolve(reviewGatewayModel(id))).reference.id).toBe((await resolve(id)).reference.id);
    }
  });

  test("sends the wrapped model as the exact Gateway request of the model id, fallback chain included", async () => {
    const requests: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const routing = { routing: { canonicalSlug: "openai/gpt-5.6-sol", finalProvider: "openai", modelAttempts: [
      { canonicalSlug: "anthropic/claude-opus-5.5", success: false, providerAttempts: [{ provider: "anthropic", success: false, statusCode: 503 }] },
      { canonicalSlug: "openai/gpt-5.6-sol", success: true, providerAttempts: [{ provider: "openai", success: true, statusCode: 200 }] },
    ] }, generationId: "gen_agent" };
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) });
      return new Response([
        { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "OK" }, { type: "text-end", id: "t" },
        { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          providerMetadata: { gateway: routing } },
      ].map(part => `data: ${JSON.stringify(part)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }, { preconnect: () => {} }));
    const logged: unknown[] = [];
    const info = spyOn(console, "info").mockImplementation((line: unknown) => { logged.push(JSON.parse(String(line))); });
    const key = process.env.AI_GATEWAY_API_KEY;
    process.env.AI_GATEWAY_API_KEY = "fixture-key";
    try {
      // The deduplication lane routes through a three-model chain.
      const selected = await select(new ContextContainer(), delegated(routingEnvelope({ role: "lane", axis: "deduplication", attempt: 0 })));
      const profile = resolveModelProfile(selected.model);
      // Eve adds Gateway auto caching for a Gateway profile, whichever form the model takes.
      const providerOptions = (profile.gateway
        ? mergeGatewayAutoCaching(selected.modelOptions?.providerOptions, profile.provider)
        : selected.modelOptions?.providerOptions) as ProviderOptions;
      const plain = (await import("@ai-sdk/gateway")).gateway(selected.model.modelId);
      for (const model of [selected.model, plain]) {
        expect(await streamText({ model, prompt: "Reply.", providerOptions }).text).toBe("OK");
      }
      expect(requests).toHaveLength(2);
      expect(requests[0]).toEqual(requests[1]);
      expect(requests[0]?.body).toHaveProperty("providerOptions.gateway.models", ["openai/gpt-5.6-sol", "openai/gpt-6.1-sol"]);
      expect(requests[0]?.body).toHaveProperty("providerOptions.gateway.caching", "auto");
      expect(requests[0]?.headers).toHaveProperty("ai-language-model-id", "anthropic/claude-opus-5.5");
      // Only the wrapped model logs how the Gateway routed the call.
      expect(logged).toEqual([expect.objectContaining({
        event: "known-good-review.model.routing", generationId: "gen_agent", requestedModel: "anthropic/claude-opus-5.5",
        servedModel: "openai/gpt-5.6-sol", fallbackUsed: true,
      })]);
    } finally {
      fetcher.mockRestore();
      info.mockRestore();
      if (key === undefined) delete process.env.AI_GATEWAY_API_KEY;
      else process.env.AI_GATEWAY_API_KEY = key;
    }
  });
});
