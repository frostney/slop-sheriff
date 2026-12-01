import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { reviewSessionOptions, reviewTemplateOptions } from "../agent/sandbox";

// Drive the installed Eve Vercel binding, not a re-implementation of it: the
// guarantee depends on which options Eve passes to the template and session
// sandboxes and on Eve snapshotting the template without its own expiration.
// Upgrading Eve must re-prove that, so the test fails if the binding moves.
const eveRoot = dirname(createRequire(import.meta.url).resolve("eve/package.json"));
const { createVercelSandbox } = (await import(
  pathToFileURL(join(eveRoot, "dist/src/execution/sandbox/bindings/vercel.js")).href
)) as {
  createVercelSandbox: (options: Record<string, unknown>) => {
    prepare(context: Record<string, unknown>): Promise<{ readonly snapshotId?: string }>;
    start(
      context: Record<string, unknown>,
      options: Record<string, unknown>,
      prepared: Record<string, unknown>,
    ): Promise<unknown>;
  };
};

type Call =
  | { readonly kind: "create"; readonly name: string; readonly options: Record<string, unknown> }
  | { readonly kind: "snapshot"; readonly name: string; readonly options: unknown };

function fakeVercel() {
  const calls: Call[] = [];
  const missing = () => Object.assign(new Error("not found"), { response: { status: 404 } });
  const sandboxModule = {
    Sandbox: { get: async () => { throw missing(); } },
    Snapshot: { get: async () => { throw missing(); } },
  };
  const createSandbox = async (input: { createOptions: Record<string, unknown> }) => {
    const name = String(input.createOptions.name);
    calls.push({ kind: "create", name, options: input.createOptions });
    return {
      name,
      created: true,
      status: "running",
      tags: input.createOptions.tags,
      async update() {},
      async updateNetworkPolicy() {},
      async runCommand() {
        return { exitCode: 0, stdout: async () => "", stderr: async () => "", output: async () => "" };
      },
      async writeFiles() {},
      async stop() {},
      async delete() {},
      async snapshot(options?: unknown) {
        calls.push({ kind: "snapshot", name, options });
        return { snapshotId: "snap_template" };
      },
    };
  };
  const binding = createVercelSandbox({
    createOptions: { ...reviewTemplateOptions, projectId: "prj_test", teamId: "team_test", token: "test-token" },
    createSandbox,
    loadSandboxModule: async () => sandboxModule,
  });
  return { binding, calls };
}

const preparation = {
  isEmpty: false,
  templateKey: () => "review-template",
  populate: async () => {},
  log: () => {},
};

test("the deployed sandbox template snapshot never expires", async () => {
  const { binding, calls } = fakeVercel();
  const prepared = await binding.prepare(preparation);
  expect(prepared.snapshotId).toBe("snap_template");

  const template = calls.find((call) => call.kind === "create" && call.name.startsWith("eve-sbx-tpl-vercel-"));
  expect(template?.kind === "create" && template.options.snapshotExpiration).toBe(0);
  // Eve passes no per-snapshot expiration, so the template's own
  // snapshotExpiration (0: never) is what Vercel applies to this snapshot.
  const snapshot = calls.find((call) => call.kind === "snapshot");
  expect(snapshot).toEqual({ kind: "snapshot", name: template?.name ?? "", options: undefined });
});

test("review session sandboxes keep the provider's default snapshot expiration", async () => {
  const { binding, calls } = fakeVercel();
  await binding.start({ session: { id: "review-session" } }, reviewSessionOptions, { snapshotId: "snap_template" });

  const session = calls.find((call) => call.kind === "create" && call.name.startsWith("eve-sbx-vercel-"));
  expect(session?.kind === "create" && session.options.source).toEqual({ snapshotId: "snap_template", type: "snapshot" });
  expect(session?.kind === "create" && session.options.snapshotExpiration).toBe(2_592_000_000);
  expect(calls.some((call) => call.kind === "snapshot")).toBe(false);
});
