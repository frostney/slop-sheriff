import { defineEval } from "eve/evals";
import { equals, includes } from "eve/evals/expect";
import { calls, openInteractions, runs, type SessionView } from "eve/events";

type Turn = { readonly events: readonly { readonly type: string; readonly data?: unknown }[] };

/** The child sessions a turn opened, from its `child.opened` events. */
function openedChildren(turn: Turn): string[] {
  return turn.events
    .filter((event) => event.type === "child.opened")
    .map((event) => (event.data as { readonly sessionId: string }).sessionId);
}

/** Index of the model run that requested the named tool's first call. */
function requestingRun(view: SessionView, name: string): number {
  const requested = calls(view, { name })[0];
  if (!requested?.turnId || !requested.runId) return -1;
  return runs(view, { turnId: requested.turnId }).findIndex((run) => run.runId === requested.runId);
}

export default defineEval({
  description:
    "Checks public GET/HEAD responses through compiled Eve routes, routed root-copy children, the authored review workflow, and the coordinator window, through production instrumentation.",
  tags: ["mock-model", "runtime-smoke"],
  async test(t) {
    // Exercise production channel discovery and Nitro's compiled route names.
    // Content and host-policy matrices remain in the landing unit tests.
    for (const [path, contentType] of [
      ["/", "text/html"],
      ["/robots.txt", "text/plain"],
      ["/llms.txt", "text/plain"],
      ["/sitemap.xml", "application/xml"],
      ["/assets/slop-sheriff-hero.webp", "image/webp"],
      ["/assets/slop-sheriff-icon.png", "image/png"],
      ["/assets/slop-sheriff-social.jpg", "image/jpeg"],
    ] as const) {
      const get = await t.target.fetch(path);
      await t.require(get.status, equals(200));
      t.check(get.headers.get("content-type"), includes(contentType));
      const body = await get.arrayBuffer();
      t.check(body.byteLength > 0, equals(true));
      if (path === "/robots.txt") {
        t.check(new TextDecoder().decode(body), includes("Allow: /$\nAllow: /assets/\nDisallow: /eve/\n"));
      }
      const head = await t.target.fetch(path, { method: "HEAD" });
      t.check(head.status, equals(200));
      for (const header of ["content-type", "cache-control", "etag", "x-robots-tag"]) {
        t.check(head.headers.get(header), equals(get.headers.get(header)));
      }
      t.check((await head.arrayBuffer()).byteLength, equals(0));
    }
    // The text routes are literal paths, not a pattern.
    for (const path of ["/robots{.txt}", "/llms{.txt}"]) {
      for (const method of ["GET", "HEAD"]) {
        t.check((await t.target.fetch(path, { method })).status, equals(404));
      }
    }

    const budget = await t.send("KGR-EVAL-BUDGET-ROOT");
    budget.expectOk();
    t.check(budget.reply, includes("BUDGET-RECONCILIATION-COMPLETE"));
    budget.calledTool("fixture_step", { count: 1 });
    budget.noFailedCalls();

    // Past the budget, Eve opens a budget prompt; the review cancels it as it
    // opens, so the turn ends cancelled with nothing left waiting on a person.
    const exhausted = await t.send("KGR-EVAL-BUDGET-EXHAUSTED");
    exhausted.event("interaction.opened", { count: 1, data: { request: { kind: "budget" } } });
    exhausted.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
    t.check(exhausted.status, equals("cancelled"));
    t.check(openInteractions(exhausted.view).length, equals(0));
    exhausted.calledTool("fixture_step", { count: 1 });

    const role = await t.send("KGR-EVAL-ROLE-ROOT");
    role.expectOk();
    t.check(role.reply, includes("ROLE-RESOLUTION-COMPLETE"));
    role.noFailedCalls();

    // The agent tool delegates as a task; the root waits for its result in the same turn.
    const routed = await t.send("KGR-EVAL-SUBAGENT-ROUTING");
    routed.expectOk();
    t.check(routed.reply, includes("SUBAGENT-ROUTING-COMPLETE"));
    routed.calledAgent("agent", { count: 1 });
    routed.noFailedCalls();
    const [delegated] = openedChildren(routed);
    if (!delegated) throw new Error("Expected a delegated child session");
    const child = t.target.attach(delegated);
    await child.nextTurn();
    child.succeeded();
    child.calledTool("fixture_step", { count: 1, input: { marker: "routing" } });
    child.messageIncludes("SUBAGENT-CHILD-COMPLETE");

    // The waiting Workflow must finish its child before the same parent turn returns.
    const workflowTurn = await t.send("KGR-EVAL-WORKFLOW-ROUTING");
    workflowTurn.expectOk();
    workflowTurn.calledTool("fixture_workflow", { count: 1 });
    t.check(workflowTurn.reply, includes("WORKFLOW-ROUTING-COMPLETE"));
    workflowTurn.noFailedCalls();
    // A workflow's child session ends with the run and its history is not
    // kept, so the parent's tool result (checked by the mock) carries its
    // reply; the run opened exactly one child.
    if (openedChildren(workflowTurn).length !== 1) throw new Error("Expected one Workflow child session");

    const authored = await t.send("KGR-EVAL-AUTHORED-ROOT");
    authored.expectOk();
    authored.calledTool("workflow", { count: 1 });
    t.check(authored.reply, includes("AUTHORED-REVIEW-COMPLETE"));
    authored.noFailedCalls();
    const lanes = openedChildren(authored);
    if (new Set(lanes).size !== 6) throw new Error(`Expected a warm child, three lanes, one scout, and a fresh continuation: ${lanes.length}`);

    const repeated = await authored.session.send("KGR-EVAL-AUTHORED-REPEAT");
    t.check(repeated.reply, includes("AUTHORED-REPLAY-COMPLETE"));
    repeated.noFailedCalls();
    if (new Set(openedChildren(repeated)).size !== 4) throw new Error("Same-root replay did not reuse complete checkpoints");

    const guarded = await t.send("KGR-EVAL-ROOT-GUARD");
    t.check(guarded.reply, includes("ROOT-GUARD-COMPLETE"));
    const guardedChildren = openedChildren(guarded);
    // The child's mock fails unless its own workflow call was rejected at
    // entry; one child means it dispatched no grandchildren.
    if (guardedChildren.length !== 1) throw new Error("Nested orchestration dispatched grandchildren");

    const concurrent = await t.send("KGR-EVAL-CONCURRENT-ROOT");
    t.check(concurrent.reply, includes("CONCURRENT-GUARD-COMPLETE"));
    if (new Set(openedChildren(concurrent)).size !== 6) throw new Error("Concurrent invocation admitted duplicate lanes");

    // After sixteen coordinator model calls, the window policy denies the
    // workflow call itself: nothing is dispatched and the turn goes on.
    const window = await t.send("KGR-EVAL-WINDOW-ROOT");
    window.expectOk();
    window.calledTool("sleep", { status: "completed", count: 1 });
    for (const name of ["workflow", "sleep", "agent"]) window.calledTool(name, { status: "rejected", count: 1 });
    t.check(window.reply, includes("WINDOW-DENIED"));
    t.check(requestingRun(window.view, "workflow"), equals(16));
    if (openedChildren(window).length > 0) throw new Error("The closed window dispatched a child");
  },
});
