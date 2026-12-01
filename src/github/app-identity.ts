import { ConnectError, getConnectorMetadata } from "@vercel/connect";
import { githubConnector } from "./chat-adapter";

/**
 * The id of the GitHub App this deployment publishes as, from the Vercel
 * Connect connector's metadata, so a self-hosted install needs no setting.
 * GitHub lets any App name a check run `slop-sheriff`; a run is this app's
 * only when its `app.id` is this one. The id, unlike the App's slug, survives
 * a rename: the connector still reports the slug the App was created with.
 */
export function reviewAppIdFrom(vendor: Readonly<Record<string, unknown>>): number | null {
  const raw = vendor.appId;
  const id = typeof raw === "string" && /^[1-9]\d*$/.test(raw) ? Number(raw) : raw;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

let resolved: Promise<number | null> | null = null;

/**
 * This deployment's App id, or `null` when it is unknown. The lookup then
 * counts every same-named run, as it did before, rather than stop the review.
 * Connector metadata without an App id will not change while the process
 * runs, so that answer is kept and logged once; a failed read is logged and
 * tried again next time.
 */
export function reviewAppId(): Promise<number | null> {
  // Settled once for every concurrent caller, so one failure logs once.
  resolved ??= getConnectorMetadata(githubConnector).then(
    (metadata) => {
      const id = reviewAppIdFrom(metadata.vendor);
      if (id === null) logUnavailable({ reason: "missing-app-id" });
      return id;
    },
    (error: unknown) => {
      resolved = null;
      logUnavailable({
        reason: "connector-unreadable",
        error: error instanceof Error ? error.name : "unknown",
        ...error instanceof ConnectError ? { status: error.status ?? null, code: error.code ?? null } : {},
      });
      return null;
    },
  );
  return resolved;
}

function logUnavailable(detail: Readonly<Record<string, unknown>>): void {
  console.warn(JSON.stringify({ event: "known-good-review.app_identity.unavailable", ...detail }));
}
