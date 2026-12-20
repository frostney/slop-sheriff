# Definition of Done

Every applicable item below is a gate, not a suggestion.

## Implementation and tests

- The change satisfies the requested outcome and respects the constraints in [AGENTS.md](AGENTS.md): review-only
  behavior (never pushes branches, merges PRs, edits repository settings, or exposes credentials to a review sandbox),
  `.github/slop-sheriff.yml` read only from the PR's trusted base revision, no hand-copied `.agents/skills/`, and
  official deterministic mocks (`MockLanguageModelV4`, `MockProviderV4`, Eve `mockModel`) before custom simulation.
- Any change to model-facing tool schemas, lane report schemas, report mappers, canonical finding contracts, or AI SDK /
  AI Gateway / Eve lifecycle boundaries is proved offline first against generated tool JSON Schemas, downstream report
  assembly, and recorded production envelopes before any paid live review.
- The offline completion gate passes locally and in CI (`.github/workflows/check.yml`), with no model, Gateway, GitHub,
  or telemetry credentials required:
  - `bun run check` (`typecheck`, `bun test`, `test:e2e:mock`, `eve:info`, and `build`)
  - `bun run replay:pr61` (preserves all four canonical finding transitions)

## Documentation and handoff

- Affected documentation ([AGENTS.md](AGENTS.md), [docs/deployment.md](docs/deployment.md),
  [docs/architecture.md](docs/architecture.md)) matches shipped behavior.
- Independent code review and specification checks completed on the final head with all valid findings resolved, CI and
  Vercel checks green, and the publication guard clean (this repository is public). Do not trigger Slop Sheriff reviews
  on this repository's own PRs (see [AGENTS.md](AGENTS.md)).
- Any local `.agent/HANDOFF.md` is current (or removed once merged).

## Live verifier

The live verifier exercises the deployed GitHub App and public site as their users see them and runs before handoff
(for candidate changes when a paid canary is authorized) and again on production after merge for a `merged` delivery.
Offline replay (`bun run replay:pr61`) guards deterministic contracts and does not stand in for live provider/deployment
verification.

### Before handoff

- Run `bun run check` and `bun run replay:pr61` on the exact head.
- For changes affecting the landing page or public assets, verify the Vercel preview renders cleanly, exposes no
  sessions or model work, and stays `noindex`.
- For changes affecting review behavior, runtime, model/provider routing, sandbox prewarm, or GitHub App integration:
  a live canary review is paid and runs **only when explicitly authorized by the repository owner** (never automatically
  on this repository's own PRs). When authorized:
  1. Stage the CI-green candidate with full production settings and hosted sandbox prewarm (`bunx eve build` without
     `--skip-sandbox-prewarm`, e.g., `vercel --prod --skip-domain`; see
     [docs/deployment.md](docs/deployment.md#candidate-rollout-and-routing)).
  2. Verify protected candidate health and valid agent info using an authorized automation bypass, signed-in browser, or
     production workload OIDC token (never disable deployment protection).
  3. Trigger one authorized canary review on a scratch repository, observe completion, exact-head publication, lane
     coverage, and canonical finding behavior, and record latency, token counts, and cost without secrets or raw
     credentials.
- When no paid canary is authorized for a runtime change, complete the offline gate and record in the handoff that live
  canary verification awaits owner authorization.

### After merge (`merged` delivery)

- For changes affecting the deployed app, routes, landing site, Convex schema, or runtime:
  1. Wait for `.github/workflows/check.yml` and Vercel's production deployment (`bunx eve build` with full sandbox
     prewarm; plus `bunx convex deploy` when the Convex schema changed per
     [docs/deployment.md](docs/deployment.md#release-gate)) to finish for the merge commit.
  2. Perform the post-promotion checks in [docs/deployment.md](docs/deployment.md#protected-candidate-access):
     - Confirm the canonical production alias (`https://slop-sheriff.dev`) serves the merged deployment ID, is
       indexable (`index, follow`), renders accurate landing metadata, exposes no sessions, and triggers no model work.
     - Confirm the authenticated Eve surface reports ready health and valid production agent info (without disabling
       deployment protection).
     - Confirm Connect routing forwards `/eve/v1/github` to the promoted production deployment.
  3. When a paid live canary on a scratch repository was authorized by the repository owner, confirm it passes against
     the promoted production deployment; otherwise record in the handoff that the live canary remains gated on owner
     authorization.
- For docs- or CI-only changes that do not alter the deployed runtime or landing page, confirm the merged files and
  passing `Check` and `Vercel` checks on `main`.
