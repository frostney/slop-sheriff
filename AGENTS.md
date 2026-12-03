# Slop Sheriff

This is a standalone Eve agent application. Use Bun for dependency management,
scripts, tests, and local execution. Keep `CLAUDE.md` as only `@AGENTS.md`.

Before changing or debugging Eve integration code, load the project-local
official `eve` skill, then read the matching guide bundled with the installed
`eve` package under `node_modules/eve/docs/`. Verify APIs against the installed
declarations and source. Discover integrations with `bun x eve registry search
<query> --json` and prefer native registry items.

Before changing or debugging AI SDK or AI Gateway integration code, load the
project-local official `ai-sdk` skill. Verify behavior against the installed
`ai`, `@ai-sdk/*`, and provider package documentation, declarations, source,
and tests. Do not substitute remembered or hand-authored provider behavior for
the installed implementation.

Use the official deterministic test surfaces before building project-owned
model simulation: `MockLanguageModelV4`, `MockProviderV4`, `mockValues`, and
`simulateReadableStream` from AI SDK, and `mockModel` plus deterministic eval
assertions from Eve. Exercise Gateway transport and error normalization from
raw HTTP responses through the installed provider.

Keep the test tiers explicit. `bun test` owns pure and in-memory contract
checks, including provider-visible JSON Schema, tool input rejection, report
assembly, routing, instrumentation, recovery, and recorded production replay.
`bun run test:e2e:mock` owns one provider-free Eve runtime smoke test for build,
boot, HTTP session streaming, root-copy delegation, and child completion. Do
not duplicate schema matrices in the Eve smoke fixture.

`bun run check` is the hard offline completion gate. It must pass TypeScript,
unit and integration tests, the deterministic Eve runtime smoke test, Eve
discovery with no diagnostics, and the production build. The recorded PR 61
replay must preserve all four canonical finding transitions. These checks must
not require model, judge, reporter, Gateway, GitHub, or telemetry credentials.

Real-model evals own model-dependent quality: appropriate tool and axis use,
material finding coverage, duplicate and false-positive control, canonical
finding and revalidation behavior, and complete exact-head review delivery.
Tag them `real-model` and run them only with explicit paid authorization.
Report phase latency, tokens, cache use, and cost for comparison, but do not use
diff-size heuristics or hard time, token, or cost acceptance caps.

Project-local development skills live under `.agents/skills/` and are managed
through `skills-lock.json`; never copy skill folders by hand. Runtime review
policy is locally authored in `src/review/policy.ts` and
`agent/skills/review-policy/`. Keep upstream attribution in the provenance
document; development skill provenance does not govern runtime execution.

The app is review-only. It must never push branches, merge pull requests,
change repository settings, or expose GitHub, Gateway, or telemetry credentials
to a repository sandbox. Read `.github/slop-sheriff.yml` (or the legacy `.github/known-good-review.yml`
when absent) only from the trusted base revision of the pull request.

Before any production or live review after changing a model-facing tool schema,
lane report schema, report mapper, or canonical finding contract, prove the
change offline against the actual generated tool JSON Schema and downstream
report assembly. Cover every finding variant, application-owned field, path
constraint, and duplicate identity, then run `bun run replay:pr61` and preserve
all recorded finding transitions. Do not use a live or paid review to discover
a deterministic contract mismatch.

Apply the same rule to AI SDK, AI Gateway, and Eve lifecycle changes: cover the
installed package boundary with the official deterministic mocks or evals and
recorded production envelopes before any paid review. A paid review is final
canary validation, not a debugging or contract-discovery step.

Do not run Slop Sheriff reviews on this repository's own pull requests until a
review costs a hundredth of the $5.70 that the review of #50 cost. Johannes,
1 Dec 2026: "Don't run slop sheriff reviews on it's PRs until it's 100x
cheaper!" Until then, a pull request here gets its review rounds from agent
reviews only. Post no `@slop-sheriff` command that starts or resumes model
work on it, such as `run full review` or a `continue` that resumes review
stages. A paid canary review runs only when Johannes asks for it.

Run `bun run check` before handing off a change. Update `.agent/HANDOFF.md` at
the end of a substantial session.

<!-- known-good-route:agents:begin -->

## Agent skills

Generated from the `metadata.agents-role` and `metadata.agents-text` of the skills installed in `.agents/skills`. Edit outside the `known-good-route:agents` markers only.

Delivery (defaults, no `ORCHESTRATION.md`): entry points that develop, review, test or publish a change continue through `/deliver` to the `merged` endpoint. A defaulted setting gives way to a default stated in the person's standing global agent instructions.

- Always apply `agent-writing`: Write replies, reports, PR and issue text, and docs that give the answer first, in plain words, define or drop any label the reader has not seen, and keep the evidence; a correction re-runs its check first.
- Start with `/code-review`: Review a PR, branch, or worktree for evidence-backed findings.
- Start with `/codebase-audit`: Audit a repository or subsystem for systemic engineering risks.
- Start with `/create-issue`: File a project-aligned GitHub issue from a short description.
- Start with `/create-pr`: Publish the current change as a pull request and bring it to ready for review.
- Start with `/create-release`: Prepare or publish a release through the repository's release workflow.
- Start with `/deliver`: Carry one feature, bug, issue, branch, or PR to its verified delivery endpoint.
- Start with `/implement`: Develop an issue or idea until its requirements are verified.
- Start with `/milestone-rush`: Complete one confirmed milestone, from its work items to its release.
- Start with `/roadmap-review`: Turn current project evidence into a verified version plan.
- Start with `/run-retro`: Review a workstream and agree process improvements.
- Start with `/test-against-spec`: Test a change against its requirements through the real interface.
- Start with `/update-pr`: Push new changes to an existing pull request and refresh its metadata.

<!-- known-good-route:agents:end -->
