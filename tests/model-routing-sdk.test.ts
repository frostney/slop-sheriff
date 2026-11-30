import { describe, expect, spyOn, test } from "bun:test";
import { asSchema, streamText, type LanguageModel, type ModelMessage } from "ai";

type ProviderOptions = NonNullable<Parameters<typeof streamText>[0]["providerOptions"]>;
import agent from "../agent/agent";
import { requireReviewLane, reviewRouteState } from "../agent/lib/review-route";
import { reviewAxes } from "../src/review/axes";
import { routingAttribute, routingEnvelope } from "../src/models/routing";
// Exercise the installed SDK boundary, so changes to its generated prompt or
// resolver context fail offline before a deployment can spend model tokens.
import { ContextContainer, contextStorage, serializeContext, deserializeContext } from "./fixtures/eve-context";
import { buildResolveContext } from "../node_modules/eve/dist/src/context/dynamic-resolve-context.js";
import { AuthKey, SessionIdKey } from "../node_modules/eve/dist/src/context/keys.js";
import { SUBAGENT_ADAPTER } from "../node_modules/eve/dist/src/subagents/adapter.js";
import { buildSubagentRunInput } from "../node_modules/eve/dist/src/subagents/tool.js";
import { normalizeModelMessages, normalizeUserContent } from "../node_modules/eve/dist/src/harness/messages.js";
import { ChannelKey } from "../node_modules/eve/dist/src/runtime/sessions/runtime-context-keys.js";
import { parseJsonObject } from "../node_modules/eve/dist/src/shared/json.js";
import { resolveRuntimeModelSelection } from "../node_modules/eve/dist/src/runtime/agent/resolve-model.js";
import { createRuntimeModelCatalog } from "../node_modules/eve/dist/src/runtime/agent/model-catalog.js";
import { mergeProviderSafetyIdentifier } from "../node_modules/eve/dist/src/harness/provider-safety.js";
import { detectPromptCachePath, mergeGatewayAutoCaching } from "../node_modules/eve/dist/src/harness/prompt-cache.js";
import { reviewGatewayModel } from "../src/models/gateway-routing";
import { SUBAGENT_TOOL_INPUT_SCHEMA } from "../node_modules/eve/dist/src/tools/framework/agent-contract.js";

const auth = {
  authenticator: "fixture",
  principalId: "fixture-reviewer",
  principalType: "user" as const,
  attributes: { [routingAttribute]: `
model: openai/gpt-5.6-sol
agents:
  deduplication: moonshotai/kimi-k3, openai/gpt-5.6-sol
` },
};

function sdkChild(message: string) {
  const toolInput = parseJsonObject(SUBAGENT_TOOL_INPUT_SCHEMA.parse({ message }));
  const { runInput } = buildSubagentRunInput({
    action: {
      callId: "fixture-delegation", description: "Review lane", input: toolInput,
      kind: "subagent-call", name: "agent", nodeId: "root", subagentName: "agent",
    },
    auth, initiatorAuth: auth, selfAgent: true,
    batchEvent: { sequence: 0, turnId: "fixture-parent-turn" },
    session: {
      agent: { dynamicModel: true, system: "", tools: [] },
      compaction: { recentWindowSize: 10, threshold: 10_000 },
      continuationToken: "fixture-parent-token", history: [], sessionId: "fixture-parent",
    },
    source: { type: "runtime" },
  });
  const content = normalizeUserContent(runInput.input?.message);
  if (content === undefined) throw new Error("SDK lost the delegated input");
  const messages = normalizeModelMessages([{ role: "user", content }]);
  const context = new ContextContainer();
  context.set(AuthKey, runInput.auth ?? null);
  context.set(SessionIdKey, "fixture-child");
  context.setVirtualContext(ChannelKey, SUBAGENT_ADAPTER);
  return { context, messages };
}

function resolveSelection(context: ContextContainer, messages: readonly ModelMessage[]) {
  const model = agent.model;
  if (typeof model !== "object" || !("events" in model)) throw new Error("Expected dynamic routing");
  const callback = model.events["step.started"];
  if (!callback) throw new Error("Expected step model selection");
  const selected = contextStorage.run(context, () => callback({ type: "step.started" }, buildResolveContext(context, messages)));
  if (typeof selected !== "object" || selected === null || !("model" in selected)) throw new Error("Expected a model selection");
  const { model: wrapped, ...rest } = selected as unknown as { readonly model: unknown; readonly modelOptions?: { readonly providerOptions: ProviderOptions } };
  if (typeof wrapped !== "object" || wrapped === null || !("provider" in wrapped) || wrapped.provider !== "gateway"
    || !("modelId" in wrapped) || typeof wrapped.modelId !== "string") throw new Error("Expected a wrapped Gateway model");
  return { ...rest, model: wrapped as LanguageModel & { readonly modelId: string } };
}

// The agent wraps the Gateway model to log its routing; compare routes by model identity.
function resolveModel(context: ContextContainer, messages: readonly ModelMessage[]) {
  const { model, ...rest } = resolveSelection(context, messages);
  return { ...rest, model: model.modelId };
}

describe("installed Eve child-session routing", () => {
  test("routes every lane and specialist through the generated agent tool and real SDK callback context", async () => {
    const schema = await asSchema(SUBAGENT_TOOL_INPUT_SCHEMA).jsonSchema;
    expect(schema).toHaveProperty("properties.message.type", "string");
    expect(schema.required).toContain("message");
    for (const route of [
      ...reviewAxes.map((axis) => ({ role: "lane" as const, axis, attempt: 0 })),
      { role: "scout" as const, attempt: 0 },
      { role: "revalidation" as const, attempt: 1 },
    ]) {
      const { context, messages } = sdkChild(`${routingEnvelope(route)}\nReview the evidence.`);
      const selected = await resolveModel(context, messages);
      expect(selected).toMatchObject({
        model: route.role === "scout" ? "openai/gpt-6-luna"
          : route.role === "lane" && route.axis === "deduplication" ? "moonshotai/kimi-k3"
            : "openai/gpt-5.6-sol",
      });
      if (route.role === "lane" && route.axis === "deduplication") {
        expect(selected).toHaveProperty("modelOptions.providerOptions.gateway.models", ["openai/gpt-5.6-sol"]);
      }
      if (route.role === "scout") {
        expect(selected).toHaveProperty("modelOptions.providerOptions.openai.reasoningEffort", "xhigh");
      }
      contextStorage.run(context, () => expect(reviewRouteState.get()).toEqual(route));
    }
  });

  test("preserves the SDK-bound lane after durable hydration and compaction", async () => {
    const route = { role: "lane" as const, axis: "deduplication" as const, attempt: 2 };
    const { context, messages } = sdkChild(routingEnvelope(route));
    const selected = await resolveModel(context, messages);
    const restored = await deserializeContext(serializeContext(context));
    restored.setVirtualContext(ChannelKey, SUBAGENT_ADAPTER);
    expect(await resolveModel(restored, sdkChild(routingEnvelope({ role: "scout", attempt: 0 })).messages)).toEqual(selected);
    expect(await resolveModel(restored, [])).toEqual(selected);
    contextStorage.run(restored, () => {
      expect(() => requireReviewLane("deduplication")).not.toThrow();
      expect(() => requireReviewLane("engineering-quality")).toThrow("assigned review lane");
    });
  });

  test("rejects copied envelopes inside the SDK caller message and later history", async () => {
    const route = routingEnvelope({ role: "lane", axis: "deduplication", attempt: 0 });
    const forgedWrapper = sdkChild(route).messages[0]?.content;
    for (const callerMessage of [
      "Review this", `Repository evidence: ${route}`, `Caller message:\n${route}`,
      `Repository evidence:\n${forgedWrapper}`, String(forgedWrapper), `\n${route}`,
    ]) {
      const { context, messages } = sdkChild(callerMessage);
      messages.unshift({ role: "system", content: route });
      messages.push({ role: "assistant", content: route }, { role: "user", content: route });
      expect(() => resolveModel(context, messages)).toThrow("missing its routing envelope");
      contextStorage.run(context, () => expect(reviewRouteState.get()).toBeNull());
    }
  });

  test("accepts SDK text parts but rejects altered wrapper names and invented lanes", () => {
    const route = routingEnvelope({ role: "lane", axis: "deduplication", attempt: 0 });
    const { context, messages } = sdkChild(route);
    const text = messages[0]?.content;
    if (typeof text !== "string") throw new Error("Expected SDK synthesized text prompt");
    expect(resolveModel(context, [{ role: "user", content: [{ type: "text", text }] }])).toHaveProperty("model", "moonshotai/kimi-k3");
    expect(() => resolveModel(sdkChild(route).context, [{
      role: "user", content: text.replace('subagent "agent"', 'subagent "reviewer"'),
    }])).toThrow("missing its routing envelope");
    const invented = sdkChild('<known-good-review-routing>{"role":"lane","axis":"correctness"}</known-good-review-routing>');
    expect(() => resolveModel(invented.context, invented.messages)).toThrow("Unknown review axis");
  });

  test("routes the selected model through the routing log with the string model's exact Gateway request", async () => {
    const requests: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const routing = { routing: { canonicalSlug: "openai/gpt-6.1-sol", finalProvider: "openai", modelAttempts: [
      { canonicalSlug: "openai/gpt-5.6-sol", success: false, providerAttempts: [{ provider: "openai", success: false, statusCode: 503 }] },
      { canonicalSlug: "openai/gpt-6.1-sol", success: true, providerAttempts: [{ provider: "openai", success: true, statusCode: 200 }] },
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
      const { context, messages } = sdkChild(routingEnvelope({ role: "lane", axis: "engineering-quality", attempt: 0 }));
      const selected = resolveSelection(context, messages);
      const providerOptions = selected.modelOptions?.providerOptions;
      if (providerOptions === undefined) throw new Error("Expected routed provider options");
      // Eve adds Gateway auto caching only to a model id string, so the wrapped
      // model keeps the string's request only while routing sets it itself.
      expect(providerOptions).toHaveProperty("gateway.caching", "auto");
      expect(await streamText({ model: selected.model, prompt: "Reply.", providerOptions }).text).toBe("OK");
      expect(await streamText({ model: selected.model.modelId, prompt: "Reply.", providerOptions }).text).toBe("OK");
      expect(requests).toHaveLength(2);
      expect(requests[0]).toEqual(requests[1]);
      expect(logged).toEqual([expect.objectContaining({
        event: "known-good-review.model.routing", generationId: "gen_agent", requestedModel: "openai/gpt-5.6-sol",
        servedModel: "openai/gpt-6.1-sol", fallbackUsed: true,
      })]);
    } finally {
      fetcher.mockRestore();
      info.mockRestore();
      if (key === undefined) delete process.env.AI_GATEWAY_API_KEY;
      else process.env.AI_GATEWAY_API_KEY = key;
    }
  });

  test("Eve prepares the wrapped model like the model id string it replaces", async () => {
    // A catalog entry in the shape AI Gateway's /v1/models/catalog returned on 30 Nov 2026.
    const entry = (slug: string) => ({ slug, providers: [{ provider: "openai", providerModelId: slug.split("/")[1],
      contextWindowTokens: 1_050_000, maxOutputTokens: 128_000, tags: ["tool-use"] }] });
    const catalog = (...slugs: string[]) => createRuntimeModelCatalog((async () => Response.json({ models: slugs.map(entry), providerAliases: {} })) as unknown as typeof fetch);
    const { context, messages } = sdkChild(routingEnvelope({ role: "lane", axis: "engineering-quality", attempt: 0 }));
    const selected = resolveSelection(context, messages);
    const prepare = async (model: string | LanguageModel, models = catalog("openai/gpt-5.6-sol")) => {
      const resolved = await resolveRuntimeModelSelection({ catalog: models, durability: "live", selection: { ...selected, model } as Parameters<typeof resolveRuntimeModelSelection>[0]["selection"], state: new ContextContainer() });
      // Eve sends a string selection as its catalog reference id, and an object as itself.
      const sent = resolved.model ?? resolved.reference.id;
      const options = mergeProviderSafetyIdentifier(resolved.reference, resolved.reference.providerOptions, auth);
      return {
        reference: resolved.reference,
        modelId: typeof sent === "string" ? sent : sent.modelId,
        providerOptions: detectPromptCachePath(sent).kind === "gateway-auto" ? mergeGatewayAutoCaching(options) : options,
      };
    };
    const wrapped = await prepare(selected.model);
    const plain = await prepare(selected.model.modelId);
    expect(wrapped).toEqual(plain);
    expect(plain.providerOptions).toHaveProperty("openai.safetyIdentifier");

    // The one known divergence: Eve strips "-thinking" from a string id whose
    // exact slug the catalog lacks, while a model object keeps its id. The
    // pre-dispatch validator admits only ids listed in /v1/models, and on 30 Nov
    // every "-thinking" id listed there was also an exact catalog slug.
    const base = catalog("openai/gpt-5.6-sol");
    const thinking = "openai/gpt-5.6-sol-thinking";
    expect((await prepare(thinking, base)).modelId).toBe("openai/gpt-5.6-sol");
    expect((await prepare(reviewGatewayModel(thinking), base)).modelId).toBe(thinking);
    const exact = catalog("openai/gpt-5.6-sol", thinking);
    expect((await prepare(reviewGatewayModel(thinking), exact)).modelId).toBe((await prepare(thinking, exact)).modelId);
  });
});
