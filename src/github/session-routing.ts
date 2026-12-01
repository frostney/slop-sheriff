import type { ChannelFrom, ChannelSendOptions, ChannelSource } from "eve/channels";
import { SessionNotActiveError } from "eve/sessions";
import type { SessionAuthContext } from "eve/context";
import { reviewContextAttributes } from "./trusted-context";

/**
 * Why a dispatch ends the pull request's review session instead of starting a
 * turn: the pull request closed or merged, or became a draft. Ending the
 * session stops a running review and deletes its sandbox, with no model call.
 */
function endsReviewSession(auth: SessionAuthContext | null): string | null {
  const plan = auth?.attributes[reviewContextAttributes.plan];
  if (plan === "cleanup") return "pull request closed or merged";
  if (plan === "cancel") return "pull request is a draft";
  return null;
}

export function startsFreshReviewSession(
  auth: SessionAuthContext | null,
): boolean {
  const attributes = auth?.attributes ?? {};
  if (
    attributes[reviewContextAttributes.event] === "review-control-response"
  ) {
    return false;
  }
  const rawPlan = attributes[reviewContextAttributes.plan];
  if (typeof rawPlan !== "string") return false;
  try {
    const plan = JSON.parse(rawPlan) as { kind?: string };
    return plan.kind === "full" || plan.kind === "delta";
  } catch {
    return false;
  }
}

/** Channel-state field naming the review attempt a session runs. */
export const reviewAttemptStateKey = "slopSheriffReviewAttempt";

/**
 * The review attempt a dispatch accepts: its GitHub delivery id, which Eve's
 * `defaultGitHubAuth` records on the session auth. Both the running check's
 * owner marker and the session's channel state derive from this.
 */
export function reviewAttemptFromAuth(auth: SessionAuthContext | null | undefined): string | null {
  const attempt = auth?.attributes.delivery_id;
  return typeof attempt === "string" && attempt.length > 0 ? attempt : null;
}

/** The review attempt recorded in a session's channel state, if any. */
export function reviewAttemptFromState(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const attempt = (state as Record<string, unknown>)[reviewAttemptStateKey];
  return typeof attempt === "string" && attempt.length > 0 ? attempt : null;
}

/**
 * Pins the fresh review session's channel state to the review it was accepted
 * for: the head its checks were created on, and the attempt (the dispatch's
 * GitHub delivery id) that owns those checks. Eve seeds a comment-triggered
 * session with no head, and a pull-request event carries the webhook's head.
 * The channel replaces Eve's turn checkout, which used to fill the head in, so
 * this pinning is the only source of it; the failure handler needs both. A
 * comment session that is not a review dispatch keeps no head, and owns no
 * checks for the failure handler to settle. Eve merges this state into the
 * session's channel state and keeps fields it does not know.
 */
export function withAcceptedReviewState<TState>(
  options: ChannelSendOptions<TState>,
): ChannelSendOptions<TState> {
  const head = options.auth?.attributes[reviewContextAttributes.headSha];
  if (typeof head !== "string" || head.length === 0 || !("state" in options)) {
    return options;
  }
  const state: unknown = options.state;
  if (typeof state !== "object" || state === null || !("headSha" in state)) {
    return options;
  }
  const attempt = reviewAttemptFromAuth(options.auth);
  // The channel state type is generic here; only these fields are replaced.
  return {
    ...options,
    state: {
      ...state,
      headSha: head,
      ...attempt === null ? {} : { [reviewAttemptStateKey]: attempt },
    },
  } as unknown as ChannelSendOptions<TState>;
}

/**
 * Ends the address's session, or does nothing when it has none: a pull
 * request's first review, or one whose session already ended, has nothing
 * to end, and Eve reports that as `SessionNotActiveError`.
 */
async function endIfActive<TState>(
  source: ChannelSource<TState>,
  reason: string,
): Promise<Awaited<ReturnType<ChannelSource<TState>["end"]>> | null> {
  try {
    return await source.end({ reason });
  } catch (error) {
    // `is` also matches a copy of the class from another bundle; a retryable
    // `session_not_ready` is not "no session" and is left to the caller.
    if (SessionNotActiveError.is(error) && error.code === "session_not_active") return null;
    throw error;
  }
}

/**
 * The answer to a close or draft dispatch when the pull request has no session
 * to end: nothing was delivered. Eve's GitHub dispatch does not read it.
 */
function nothingDelivered(address: string): Awaited<ReturnType<ChannelSource["end"]>> {
  return {
    sessionId: "",
    deliveryId: `no-active-session:${address}`,
    async *stream() {},
    result: () => Promise.reject(new SessionNotActiveError()),
  };
}

export function withFreshReviewSessions<TState>(
  from: ChannelFrom<TState>,
): ChannelFrom<TState> {
  return (address) => {
    const current = from(address);
    return {
      cancel: (options) => current.cancel(options),
      clear: (options) => current.clear(options),
      compact: (options) => current.compact(options),
      create: (options) => current.create(options),
      end: (options) => current.end(options),
      respond: (answers, options) => current.respond(answers, options),
      send: async (message, options) => {
        const ending = endsReviewSession(options.auth);
        if (ending !== null) return await endIfActive(current, ending) ?? nothingDelivered(address);
        const freshReview = startsFreshReviewSession(options.auth);
        if (!freshReview) return current.send(message, options);
        // A new review dispatch retires the address's session, so the review
        // starts in a fresh session that carries no earlier review's history.
        await endIfActive(current, "new review dispatch");
        return from(address).send(message, withAcceptedReviewState(options));
      },
    };
  };
}
