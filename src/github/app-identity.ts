import { getConnectorMetadata } from "@vercel/connect";
import { githubConnector } from "./chat-adapter";

/**
 * The id of the GitHub App this deployment publishes as, from the Vercel
 * Connect connector's metadata, so a self-hosted install needs no setting.
 * GitHub lets any App name a check run `slop-sheriff`; a run is this app's
 * only when its `app.id` is this one. The id, unlike the App's slug, survives
 * a rename: the connector still reports the slug the App was created with.
 */
export function reviewAppIdFrom(vendor: Readonly<Record<string, unknown>>): number {
  const raw = vendor.appId;
  const id = typeof raw === "string" && /^[1-9]\d*$/.test(raw) ? Number(raw) : raw;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("The GitHub connector did not report its App id");
  }
  return id;
}

let resolved: Promise<number> | null = null;

/**
 * This deployment's App id, resolved once. When the connector cannot be read,
 * it is `null`, logged, and looked up again next time: the lookup then counts
 * every same-named run, as it did before, rather than stop the review.
 */
export async function reviewAppId(): Promise<number | null> {
  resolved ??= getConnectorMetadata(githubConnector).then((metadata) => reviewAppIdFrom(metadata.vendor));
  try {
    return await resolved;
  } catch (error) {
    resolved = null;
    console.warn(JSON.stringify({
      event: "known-good-review.app_identity.unavailable",
      error: error instanceof Error ? error.name : "unknown",
    }));
    return null;
  }
}
