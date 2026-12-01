import { GatewayError } from "@ai-sdk/gateway";
import { APICallError, gateway, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import { toolErrorBoundMiddleware } from "./tool-error-bound";

// AI Gateway reports in `providerMetadata.gateway.routing` which models and
// providers it tried for a call and which one served it. Eve passes on only
// `cost` and `generationId` from provider metadata on step events and to
// instrumentation providers that do not record outputs, as this app's do not
// (agent/instrumentation/observations.ts), so the routing record is read here,
// at the model boundary.
// The SDK's response model id stays the requested model after a fallback.
//
// Like the rest of the app's telemetry, the record carries no free text from
// providers: an attempt is described by provider, status code and success.

export interface GatewayRoutingAttempt {
  readonly model: string | null;
  readonly success: boolean | null;
  readonly providers: readonly {
    readonly provider: string | null;
    readonly statusCode: number | null;
    readonly success: boolean | null;
  }[];
}

export type GatewayRoutingRecord = {
  readonly event: "known-good-review.model.routing";
  readonly generationId: string | null;
  readonly requestedModel: string;
} & (
  | {
    readonly outcome: "succeeded";
    readonly servedModel: string | null;
    readonly servedProvider: string | null;
    readonly fallbackUsed: boolean | null;
    readonly attempts: readonly GatewayRoutingAttempt[];
  }
  | {
    readonly outcome: "failed";
    readonly error: string;
    readonly statusCode: number | null;
  }
);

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
  const attempts: GatewayRoutingAttempt[] = list(routing.modelAttempts).map((entry) => {
    const attempt = record(entry);
    return {
      model: text(attempt?.canonicalSlug),
      success: flag(attempt?.success),
      providers: list(attempt?.providerAttempts).map((providerEntry) => {
        const provider = record(providerEntry);
        return {
          provider: text(provider?.provider),
          statusCode: typeof provider?.statusCode === "number" ? provider.statusCode : null,
          success: flag(provider?.success),
        };
      }),
    };
  });
  // The Gateway tries the chain in order and stops at the first success, so
  // the served model is the successful attempt. Its top-level canonicalSlug
  // names the served model too (observed 30 Nov 2026 on a fallback call).
  const servedModel = attempts.find(attempt => attempt.success === true)?.model
    ?? text(routing.canonicalSlug);
  return {
    event: "known-good-review.model.routing",
    generationId: text(metadata.generationId),
    requestedModel,
    outcome: "succeeded",
    servedModel,
    servedProvider: text(routing.finalProvider),
    fallbackUsed: fallbackUsed(attempts[0], servedModel),
    attempts,
  };
}

// Whether the Gateway served the call from a model after the first it tried.
// The first attempt's own success settles it. Without that, compare the served
// model with the Gateway's own name for the first model, so a requested alias
// that the Gateway normalizes is not read as a fallback; when either name is
// missing, whether it fell back is unknown.
function fallbackUsed(first: GatewayRoutingAttempt | undefined, servedModel: string | null): boolean | null {
  if (first?.success === true) return false;
  // This record comes from a successful response, so a failed first model
  // means a later one served the call.
  if (first?.success === false) return true;
  if (first?.model == null || servedModel === null) return null;
  return servedModel !== first.model;
}

// The HTTP status the Gateway answered with, or null when there was no
// response. @ai-sdk/gateway gives every GatewayError a status, filling in 500
// for a failed request without one and 408 for a client timeout; a real
// response's status is on the APICallError it wraps.
function responseStatus(error: unknown): number | null {
  const call = GatewayError.isInstance(error) ? error.cause : error;
  return APICallError.isInstance(call) && typeof call.statusCode === "number" ? call.statusCode : null;
}

export function gatewayFailureRecord(requestedModel: string, error: unknown): GatewayRoutingRecord {
  const gatewayError = GatewayError.isInstance(error) ? error : null;
  return {
    event: "known-good-review.model.routing",
    generationId: text(gatewayError?.generationId),
    requestedModel,
    outcome: "failed",
    error: error instanceof Error ? error.name : "unknown",
    statusCode: responseStatus(error),
  };
}

function logRouting(requestedModel: string, providerMetadata: unknown): void {
  const routing = gatewayRoutingRecord(requestedModel, providerMetadata);
  if (routing !== null) console.info(JSON.stringify(routing));
}

function logFailure(requestedModel: string, error: unknown): void {
  console.info(JSON.stringify(gatewayFailureRecord(requestedModel, error)));
}

// @ai-sdk/gateway reports a caller's abort as a GatewayResponseError with
// status 500, which says nothing about the Gateway. So once the caller's
// signal is aborted, a failure is logged only when it carries the Gateway's
// own HTTP response.
function rethrowLogged(requestedModel: string, error: unknown, abortSignal: AbortSignal | undefined): never {
  if (abortSignal?.aborted !== true || responseStatus(error) !== null) logFailure(requestedModel, error);
  throw error;
}

class StreamEndedWithoutFinishError extends Error {
  override readonly name = "StreamEndedWithoutFinishError";
}

export const gatewayRoutingMiddleware: LanguageModelMiddleware = {
  async wrapGenerate({ doGenerate, model, params }) {
    const result = await Promise.resolve(doGenerate())
      .catch((error: unknown) => rethrowLogged(model.modelId, error, params.abortSignal));
    logRouting(model.modelId, result.providerMetadata);
    return result;
  },
  async wrapStream({ doStream, model, params }) {
    const { stream, ...rest } = await Promise.resolve(doStream())
      .catch((error: unknown) => rethrowLogged(model.modelId, error, params.abortSignal));
    // A stream can also fail after it opened: as an error part, by ending
    // without a finish part, or by rejecting a read. Each request logs at most
    // one record; an SDK retry is a new request. A stream the caller cancelled
    // logs nothing. A finish part is logged even after an abort, because the
    // Gateway did serve that call.
    const reader = stream.getReader();
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      logFailure(model.modelId, error);
    };
    // @ai-sdk/gateway passes the Gateway's own error parts through, while an
    // abort reaches this reader as a rejected read. So a rejected read or an
    // early end is not logged once the caller's signal is aborted; the
    // wrapper cannot tell whether the abort caused it.
    const failUnlessAborted = (error: unknown) => {
      if (params.abortSignal?.aborted !== true) fail(error);
    };
    return {
      ...rest,
      // Pull one part per read, so the consumer's backpressure reaches the
      // Gateway stream as it did without the wrapper.
      stream: new ReadableStream({
        async pull(controller) {
          let next: Awaited<ReturnType<typeof reader.read>>;
          try {
            next = await reader.read();
          } catch (error) {
            failUnlessAborted(error);
            throw error;
          }
          if (next.done) {
            failUnlessAborted(new StreamEndedWithoutFinishError());
            controller.close();
            return;
          }
          const part = next.value;
          if (part.type === "finish" && !settled) {
            settled = true;
            logRouting(model.modelId, part.providerMetadata);
          } else if (part.type === "error") {
            fail(part.error);
          }
          controller.enqueue(part);
        },
        cancel(reason) {
          settled = true;
          return reader.cancel(reason);
        },
      }, { highWaterMark: 0 }),
    };
  },
};

/**
 * The Gateway model for `modelId`, logging how AI Gateway routed each call
 * and bounding oversized tool errors in the prompt (see tool-error-bound.ts).
 *
 * Eve resolves a wrapped model whose provider is `gateway` through the same
 * catalog entry, attribution headers and provider safety identifier as the
 * model id string. Two differences remain:
 * - Eve adds `gateway.caching: "auto"` only for a string model, so the request
 *   stays the same only while `selectRoutedModel` sets that option itself.
 * - Eve strips a `-thinking` suffix from a string id whose exact slug its
 *   catalog lacks; a model object keeps its id. The pre-dispatch validator
 *   admits only ids listed in /v1/models, and on 30 Nov 2026 every
 *   `-thinking` id listed there was also an exact catalog slug.
 * `tests/model-routing-sdk.test.ts` checks both through Eve's own model
 * selection and the routed request against the string model's.
 */
export function reviewGatewayModel(
  modelId: string,
  provider: (modelId: string) => Exclude<LanguageModel, string> = gateway,
): Exclude<LanguageModel, string> {
  return wrapLanguageModel({
    model: provider(modelId),
    middleware: [gatewayRoutingMiddleware, toolErrorBoundMiddleware],
  });
}
