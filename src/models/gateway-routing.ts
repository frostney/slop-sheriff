import { gateway, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";

// AI Gateway reports in `providerMetadata.gateway.routing` which models and
// providers it tried for a call and which one served it. Eve keeps only
// `cost` and `generationId` from provider metadata on its instrumentation and
// step events, so the routing record is read here, at the model boundary.
// The SDK's response model id stays the requested model after a fallback.

const providerErrorLimit = 200;

export interface GatewayRoutingRecord {
  readonly event: "known-good-review.model.routing";
  readonly generationId: string | null;
  readonly requestedModel: string;
  readonly servedModel: string | null;
  readonly servedProvider: string | null;
  readonly fallbackUsed: boolean;
  readonly attempts: readonly {
    readonly model: string | null;
    readonly success: boolean | null;
    readonly providers: readonly {
      readonly provider: string | null;
      readonly statusCode: number | null;
      readonly success: boolean | null;
      readonly error: string | null;
    }[];
  }[];
}

type JsonRecord = Readonly<Record<string, unknown>>;

function record(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function gatewayRoutingRecord(
  requestedModel: string,
  providerMetadata: unknown,
): GatewayRoutingRecord | null {
  const metadata = record(record(providerMetadata)?.gateway);
  const routing = record(metadata?.routing);
  if (metadata === null || routing === null) return null;
  const attempts = list(routing.modelAttempts).map((entry) => {
    const attempt = record(entry);
    return {
      model: text(attempt?.canonicalSlug),
      success: flag(attempt?.success),
      providers: list(attempt?.providerAttempts).map((providerEntry) => {
        const provider = record(providerEntry);
        const error = text(provider?.error);
        return {
          provider: text(provider?.provider),
          statusCode: typeof provider?.statusCode === "number" ? provider.statusCode : null,
          success: flag(provider?.success),
          error: error === null ? null : error.slice(0, providerErrorLimit),
        };
      }),
    };
  });
  const served = [...attempts].reverse().find(attempt => attempt.success === true);
  const servedModel = served?.model ?? text(routing.canonicalSlug);
  return {
    event: "known-good-review.model.routing",
    generationId: text(metadata.generationId),
    requestedModel,
    servedModel,
    servedProvider: text(routing.finalProvider),
    fallbackUsed: servedModel !== null && servedModel !== requestedModel,
    attempts,
  };
}

function logRouting(requestedModel: string, providerMetadata: unknown): void {
  const routing = gatewayRoutingRecord(requestedModel, providerMetadata);
  if (routing !== null) console.info(JSON.stringify(routing));
}

export const gatewayRoutingMiddleware: LanguageModelMiddleware = {
  async wrapGenerate({ doGenerate, model }) {
    const result = await doGenerate();
    logRouting(model.modelId, result.providerMetadata);
    return result;
  },
  async wrapStream({ doStream, model }) {
    const { stream, ...rest } = await doStream();
    return {
      ...rest,
      stream: stream.pipeThrough(new TransformStream({
        transform(part, controller) {
          if (part.type === "finish") logRouting(model.modelId, part.providerMetadata);
          controller.enqueue(part);
        },
      })),
    };
  },
};

/**
 * The Gateway model for `modelId`, logging how AI Gateway routed each call.
 * Eve treats a wrapped model with provider `gateway` like the model id string:
 * it resolves the same catalog entry, headers and provider options, so the
 * request on the wire is unchanged.
 */
export function reviewGatewayModel(
  modelId: string,
  provider: (modelId: string) => Exclude<LanguageModel, string> = gateway,
): Exclude<LanguageModel, string> {
  return wrapLanguageModel({ model: provider(modelId), middleware: gatewayRoutingMiddleware });
}
