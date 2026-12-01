import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";
import { githubOnlyNetworkPolicy } from "../src/github/review-workspace";

/**
 * Reviews run in Vercel Sandboxes, with GitHub as the only network peer.
 *
 * `eve build` snapshots the template every review sandbox starts from, and a
 * deployed runtime never rebuilds a missing one. Eve snapshots the template
 * with these options and no expiration of its own, so Vercel applies
 * `snapshotExpiration`: 0 keeps the template for as long as a deployment
 * references it.
 */
export const reviewTemplateOptions = {
  networkPolicy: githubOnlyNetworkPolicy,
  resources: { vcpus: 2 },
  snapshotExpiration: 0,
} as const;

/**
 * Review sessions are created with 30 days after a snapshot's last use,
 * Vercel's documented default, so their own snapshots still expire. It is set
 * explicitly because the template's options apply to sessions too.
 */
export const reviewSessionOptions = {
  snapshotExpiration: 2_592_000_000,
} as const;

export const environment = VercelSandbox.environment(reviewTemplateOptions);

export default defineSandbox(() => environment.open(reviewSessionOptions));
