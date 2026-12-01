import { foldEvents, emptySessionView, type SessionView } from "eve/events";
import type { HookContext } from "eve/hooks";

/** One v27 session event as eve records it on a line. */
export interface RecordedEvent {
  readonly type: string;
  readonly data: Record<string, unknown>;
  readonly scope?: Record<string, string>;
  readonly meta: { readonly position: { readonly line: number; readonly index: number }; readonly at: string; readonly endOfLine: true };
}

/**
 * A session's recorded events, one per line, folded into a view with eve's
 * own reader, so hooks see the same `ctx.view` the runtime gives them.
 */
export class RecordedSession {
  readonly events: RecordedEvent[] = [];
  view: SessionView = emptySessionView();

  record(type: string, data: Record<string, unknown>, scope?: Record<string, string>): RecordedEvent {
    const event: RecordedEvent = {
      type, data, ...scope ? { scope } : {},
      meta: { position: { line: this.events.length, index: 0 }, at: new Date(Date.UTC(2026, 11, 1, 0, 0, this.events.length)).toISOString(), endOfLine: true },
    };
    this.events.push(event);
    this.view = foldEvents(this.view, [event]);
    return event;
  }

  /** The events of one completed model run of the turn. */
  modelRun(turnId: string, runId: string, input: {
    readonly modelId: string;
    readonly generationId?: string;
    readonly usage?: Record<string, number>;
    readonly outcome?: "completed" | "failed";
  }): void {
    const scope = { turnId, runId };
    this.record("model.requested", { runId, owner: { turnId } }, scope);
    this.record("model.started", { runId, modelId: input.modelId, attempt: 0 }, scope);
    this.record("model.settled", {
      runId, outcome: input.outcome ?? "completed", finishReason: "stop",
      ...input.generationId ? { generationId: input.generationId } : {},
    }, scope);
    if (input.usage) this.record("usage.recorded", { owner: { runId }, kind: "model", usage: input.usage }, { turnId });
  }

  /** A hook context for this session as of its latest event. */
  context(input: {
    readonly sessionId: string;
    readonly channelKind: string;
    readonly parent?: boolean;
    readonly attributes?: Record<string, string>;
    readonly cancel?: (reason?: string) => void;
  }): HookContext {
    return {
      channel: { kind: input.channelKind },
      session: {
        id: input.sessionId,
        ...input.parent ? { parent: { sessionId: "root", rootSessionId: "root", callId: "call" } } : {},
        auth: { current: input.attributes ? { attributes: input.attributes } : null },
      },
      view: this.view,
      cancel: input.cancel ?? (() => {}),
      getSandbox: async () => { throw new Error("No sandbox in this test"); },
    } as unknown as HookContext;
  }
}
