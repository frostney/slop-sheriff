import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";
import { githubOnlyNetworkPolicy } from "../src/github/review-workspace";

/**
 * Reviews run in Vercel Sandboxes that allow only GitHub hosts and deny private
 * networks. The review's trusted checkout brokers the installation token for
 * the pull request's repository alone, and only while it fetches.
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
 * Review sessions keep Vercel's default for their own snapshots, 30 days after
 * last use (Vercel Sandbox docs, "Snapshots"). The SDK declares no default, and
 * the template's options apply to sessions too, so it is set explicitly.
 */
export const reviewSessionOptions = {
  snapshotExpiration: 2_592_000_000,
} as const;

export const environment = VercelSandbox.environment(reviewTemplateOptions);

export default defineSandbox(() => environment.open(reviewSessionOptions));
