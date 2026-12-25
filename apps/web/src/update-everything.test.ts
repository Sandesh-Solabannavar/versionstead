import assert from "node:assert/strict";
import test from "node:test";
import { NO_INSTALLER, type AppUpdateState } from "@versionstead/contracts/desktop";
import type {
  GlobalToolUpdateBatch,
  RemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
import type { Finding, Installation, MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { planPc, readStoredRun, updatePc, type PcPlan, type PcStage } from "./update-everything.ts";

const now = Date.parse("2026-12-22T12:00:00.000Z");
const tool = (name: string, changes: Partial<Installation> = {}): Installation => ({
  id: `${name}-npm`,
  name,
  version: "1.0.0",
  source: "npm global",
  scope: "user",
  channel: "stable",
  packageId: name,
  manager: "npm",
  rootId: "b".repeat(32),
  origin: "registry",
  updateCheckedAt: "2026-12-22T11:00:00.000Z",
  availableVersion: "1.1.0",
  updateStatus: "available",
  ...changes,
});
const update = (item: Installation, changes: Partial<Finding> = {}): Finding => ({
  id: `update-${item.id}`,
  kind: "update",
  subjectId: "pc",
  subjectLabel: "PC",
  name: item.name,
  packageName: item.packageId ?? null,
  installedVersion: item.version,
  availableVersion: item.availableVersion,
  severity: "info",
  source: item.source,
  description: "A newer stable release is available from the public npm registry.",
  advisoryUrl: null,
  detectedAt: "2026-12-22T11:00:00.000Z",
  lastSeenAt: "2026-12-22T11:00:00.000Z",
  publishedAt: "2026-09-01T00:00:00.000Z",
  ...changes,
});
/** Only the parts of a snapshot the plan reads. */
const snapshot = (
  installations: Installation[],
  findings: Finding[],
  status: "complete" | "failed" = "complete",
) =>
  ({
    device: { id: "pc", label: "PC", platform: "linux" },
    settings: { releaseCooldownDays: 3 },
    findings,
    findingRules: [],
    inventory: {
      evidence: {
        status,
        lastAttempt: "2026-12-22T11:00:00.000Z",
        lastSuccess: "2026-12-22T11:00:00.000Z",
        coverage: [],
        errors: [],
      },
      installations,
    },
  }) as unknown as MonitoringSnapshot;
const app = (
  version: string,
  state: AppUpdateState | null = { status: "idle" },
  refusal: string | null = null,
) => ({ version, update: state && { state, refusal } });
const status = (changes: Partial<RemoteUpdateStatus> = {}): RemoteUpdateStatus => ({
  allowed: true,
  appRunning: true,
  batch: null,
  app: app("0.4.14"),
  ...changes,
});
const plan = (changes: Partial<Parameters<typeof planPc>[0]> = {}) =>
  planPc({
    id: "studio",
    label: "Studio PC",
    local: false,
    hold: null,
    snapshot: snapshot([], []),
    status: status(),
    latestVersion: "0.4.15",
    now,
    ...changes,
  });

test("a held PC is skipped with its reason and no tools", () => {
  const item = tool("eslint");
  const held = plan({
    hold: "Open Versionstead on Studio PC",
    snapshot: snapshot([item], [update(item)]),
  });
  assert.equal(held.skipped, "Open Versionstead on Studio PC");
  assert.deepEqual(held.tools, []);
  assert.equal(held.app.to, null);
});

test("tools with a warning or a rule are left out and counted; a release with no date waits from when it was first seen", () => {
  const [plain, recent, snoozed, unknown, known] = [
    "plain",
    "recent",
    "snoozed",
    "unknown",
    "long-known",
  ].map((name) => tool(name)) as [
    Installation,
    Installation,
    Installation,
    Installation,
    Installation,
  ];
  const result = plan({
    snapshot: snapshot(
      [plain, recent, snoozed, unknown, known],
      [
        update(plain),
        update(recent, { publishedAt: "2026-12-22T00:00:00.000Z" }),
        update(snoozed, { ruleId: "rule" }),
        // First seen an hour ago, and first seen three weeks ago.
        update(unknown, { publishedAt: undefined }),
        update(known, { publishedAt: undefined, detectedAt: "2026-12-01T00:00:00.000Z" }),
      ],
    ),
  });
  assert.deepEqual(
    result.tools.map((item) => item.name),
    ["long-known", "plain"],
  );
  assert.equal(result.leftOut, 3);
  assert.deepEqual(result.app, { from: "0.4.14", to: "0.4.15", note: null });
  assert.equal(result.skipped, null);
});

test("a failed PC scan gives no tools but still plans the app update", () => {
  const item = tool("eslint");
  const result = plan({ snapshot: snapshot([item], [update(item)], "failed") });
  assert.deepEqual(result.tools, []);
  assert.equal(result.app.to, "0.4.15");
  assert.equal(result.skipped, null);
});

test("a PC whose Versionstead cannot be updated from here says why and keeps its tools", () => {
  const item = tool("eslint");
  const tools = snapshot([item], [update(item)]);
  const old = plan({ snapshot: tools, status: status({ app: undefined }) });
  assert.deepEqual(old.app, {
    from: null,
    to: null,
    note: "Update Versionstead on Studio PC once to update it from here.",
  });
  assert.equal(old.tools.length, 1);
  assert.equal(old.skipped, null);
  const byHand = plan({
    snapshot: tools,
    status: status({ app: app("0.4.14", { status: "unsupported" }) }),
  });
  assert.deepEqual(byHand.app, {
    from: "0.4.14",
    to: null,
    note: "Versionstead on Studio PC is updated by hand.",
  });
});

test("a release skipped on this PC is left out, with the reason, and a newer one is planned", () => {
  const skipped = plan({ skippedVersion: "0.4.15" });
  assert.deepEqual(skipped.app, {
    from: "0.4.14",
    to: null,
    note: "Versionstead 0.4.15 is skipped on Studio PC.",
  });
  assert.equal(skipped.skipped, "Versionstead 0.4.15 is skipped on Studio PC.");
  assert.equal(plan({ skippedVersion: "0.4.15", latestVersion: "0.4.16" }).app.to, "0.4.16");
});

test("a PC with nothing to do is skipped, and only a checked one is called up to date", () => {
  const latest = status({ app: app("0.4.15") });
  assert.equal(plan({ status: latest }).skipped, "Up to date");
  assert.equal(
    plan({ status: latest, snapshot: snapshot([], [], "failed") }).skipped,
    "Finish a successful PC scan",
  );
  assert.equal(
    plan({ status: latest, latestVersion: null }).skipped,
    "Check for Versionstead updates",
  );
  const item = tool("eslint");
  const held = snapshot([item], [update(item, { ruleId: "rule" })]);
  assert.equal(plan({ status: latest, snapshot: held }).skipped, "Needs your review");
});

const downloading = (percent: number): AppUpdateState => ({
  status: "downloading",
  version: "0.4.15",
  percent,
  transferred: percent,
  total: 100,
});
const batch = (
  state: GlobalToolUpdateBatch["status"],
  results: GlobalToolUpdateBatch["items"][number]["status"][],
  stopped = false,
): GlobalToolUpdateBatch => ({
  id: "1".repeat(36),
  status: state,
  stopped,
  startedAt: "2026-12-22T12:00:00.000Z",
  finishedAt: state === "finished" ? "2026-12-22T12:01:00.000Z" : null,
  note: null,
  items: results.map((result, index) => ({
    installationId: String(index).repeat(32),
    rootId: "b".repeat(32),
    manager: "npm",
    name: `tool-${index}`,
    packageId: `tool-${index}`,
    previousVersion: "1.0.0",
    targetVersion: "1.1.0",
    status: result,
    message: "",
  })),
});
const basePlan: PcPlan = {
  id: "studio",
  label: "Studio PC",
  local: false,
  tools: [],
  leftOut: 0,
  app: { from: "0.4.14", to: "0.4.15", note: null },
  skipped: null,
};
const lost = new Error("unreachable");

/** Runs `plan` against scripted reads, the last of which repeats; `sleep` moves the clock. */
async function run(
  changes: Partial<PcPlan>,
  reads: (RemoteUpdateStatus | Error)[],
  overrides: { startTools?: () => Promise<void>; startApp?: () => Promise<void> } = {},
  resume?: PcStage,
) {
  const stages: PcStage[] = [];
  const calls: string[] = [];
  let clock = 0;
  let index = 0;
  const result = await updatePc(
    { ...basePlan, ...changes },
    {
      read: async () => {
        const next = reads[Math.min(index++, reads.length - 1)]!;
        calls.push("read");
        if (next instanceof Error) throw next;
        return next;
      },
      startTools: async () => {
        calls.push("startTools");
        await overrides.startTools?.();
      },
      startApp: async () => {
        calls.push("startApp");
        await overrides.startApp?.();
      },
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      onStage: (stage) => stages.push(stage),
    },
    resume,
  );
  return { ...result, stages, calls, clock };
}
const tools = [tool("eslint")];

test("tools finish, the app downloads, the PC restarts and reports a newer version", async () => {
  const result = await run({ tools }, [
    status(),
    status({ batch: batch("running", ["updating"]) }),
    status({ batch: batch("finished", ["succeeded"]) }),
    status({ app: app("0.4.14", null) }),
    status({ app: app("0.4.14", downloading(10)) }),
    lost,
    lost,
    status({ app: app("0.4.15", null) }),
  ]);
  assert.equal(result.failure, null);
  assert.deepEqual(result.stages, ["tools", "downloading", "restarting", "done"]);
  // Three reads see the tools finish, and only then does the app update start.
  assert.deepEqual(result.calls.slice(0, 5), ["startTools", "read", "read", "read", "startApp"]);
});

test("a tool that failed is reported and does not stop the app update", async () => {
  const finished = (results: Parameters<typeof batch>[1], stopped = false) =>
    status({ batch: batch("finished", results, stopped) });
  const one = await run({ tools }, [
    finished(["failed", "succeeded"]),
    status({ app: app("0.4.15") }),
  ]);
  assert.equal(one.failure, "1 tool could not be updated.");
  assert.equal(one.stages.at(-1), "failed");
  assert(one.calls.includes("startApp"));
  const two = await run({ tools, app: { from: "0.4.15", to: null, note: null } }, [
    finished(["failed", "failed"]),
  ]);
  assert.equal(two.failure, "2 tools could not be updated.");
  assert(!two.calls.includes("startApp"));
});

test("the tools that updated are named, so a retry can leave them out", async () => {
  const result = await run({ tools }, [
    status({ batch: batch("finished", ["succeeded", "failed"]) }),
    status({ app: app("0.4.14", { status: "error", message: "The download failed." }) }),
  ]);
  assert.equal(result.failure, "1 tool could not be updated. The download failed.");
  assert.deepEqual(result.updated, ["0".repeat(32)]);
});

test("tools the owner stopped end that PC's run", async () => {
  const result = await run({ tools }, [
    status({ batch: batch("finished", ["succeeded", "skipped"], true) }),
  ]);
  assert.equal(result.failure, "The tool updates were stopped.");
  assert(!result.calls.includes("startApp"));
});

test("an app update that did not take fails with its own reason", async () => {
  const cases: [AppUpdateState, string | null, string][] = [
    [{ status: "idle" }, null, "Versionstead did not finish installing."],
    [{ status: "error", message: "The download failed." }, null, "The download failed."],
    [{ status: "downloaded", version: "0.4.15" }, "Wait for the tools.", "Wait for the tools."],
    [{ status: "current" }, null, NO_INSTALLER],
  ];
  for (const [state, refusal, failure] of cases) {
    const result = await run({}, [
      status({ app: app("0.4.14", null) }),
      status({ app: app("0.4.14", downloading(50)) }),
      lost,
      status({ app: app("0.4.14", state, refusal) }),
    ]);
    assert.equal(result.failure, failure);
    assert.equal(result.stages.at(-1), "failed");
  }
});

test("ten minutes without a change is a failure, and progress resets the wait", async () => {
  const gone = await run({}, [status({ app: app("0.4.14", downloading(50)) }), lost]);
  assert.equal(gone.failure, "Studio PC did not come back within 10 minutes.");
  assert(gone.clock >= 600_000 && gone.clock < 610_000, String(gone.clock));
  const silent = await run({ tools }, [status({ batch: batch("running", ["updating"]) }), lost]);
  assert.equal(silent.failure, "Studio PC stopped answering.");
  assert(!silent.calls.includes("startApp"));
  // Eight minutes at each percentage: longer than the limit in all, never without a change for it.
  const slow = [1, 2, 3].flatMap((percent) =>
    Array.from({ length: 240 }, () => status({ app: app("0.4.14", downloading(percent)) })),
  );
  assert.equal((await run({}, [...slow, status({ app: app("0.4.15") })])).failure, null);
});

test("a refused start gives that PC's message", async () => {
  const refuse = async () => {
    throw new Error("Studio PC has not allowed updates from this PC.");
  };
  const refused = "Studio PC has not allowed updates from this PC.";
  const toolsRefused = await run({ tools }, [status()], { startTools: refuse });
  assert.equal(toolsRefused.failure, refused);
  assert(!toolsRefused.calls.includes("startApp"));
  assert.equal((await run({}, [status()], { startApp: refuse })).failure, refused);
});

test("this PC stops at ready, before its restart", async () => {
  const result = await run({ local: true }, [
    status({ app: app("0.4.14", downloading(50)) }),
    status({ app: app("0.4.14", { status: "downloaded", version: "0.4.15" }) }),
  ]);
  assert.equal(result.failure, null);
  assert.deepEqual(result.stages, ["downloading", "ready"]);
});

test("after a reload a PC's run is picked up where it was, and nothing is sent twice", async () => {
  const mine = [tool("eslint", { id: "0".repeat(32) })];
  const sent = (calls: string[]) => calls.filter((call) => call !== "read");
  const done = status({ batch: batch("finished", ["succeeded"]) });
  // Its tools were running: the batch the PC holds is this request, so it is watched, not sent.
  const atTools = await run(
    { tools: mine },
    [
      lost,
      status({ batch: batch("running", ["updating"]) }),
      done,
      { ...done, app: app("0.4.15", null) },
    ],
    {},
    "tools",
  );
  assert.equal(atTools.failure, null);
  assert.deepEqual(sent(atTools.calls), ["startApp"]);
  assert.deepEqual(atTools.updated, ["0".repeat(32)]);
  assert.deepEqual(atTools.stages, ["tools", "downloading", "done"]);
  // The request had not reached the PC: it holds no batch of these tools, so it is sent now.
  const unsent = await run(
    { tools: mine },
    [status(), done, status({ app: app("0.4.15") })],
    {},
    "tools",
  );
  assert.deepEqual(sent(unsent.calls), ["startTools", "startApp"]);
  // Versionstead itself was under way: neither request is sent, and the kept batch says what updated.
  for (const resume of ["downloading", "restarting"] as const) {
    const atApp = await run(
      { tools: mine },
      [
        { ...done, app: app("0.4.14", downloading(50)) },
        lost,
        { ...done, app: app("0.4.15", null) },
      ],
      {},
      resume,
    );
    assert.deepEqual(sent(atApp.calls), [], resume);
    assert.equal(atApp.failure, null);
    assert.deepEqual(atApp.updated, ["0".repeat(32)]);
    assert.equal(atApp.stages[0], resume, "The stage it had is the first one shown");
    assert.equal(atApp.stages.at(-1), "done");
  }
  // A failed tool of that batch is still reported after the reload.
  const failed = await run(
    { tools: mine },
    [status({ batch: batch("finished", ["failed"]), app: app("0.4.15", null) })],
    {},
    "restarting",
  );
  assert.equal(failed.failure, "1 tool could not be updated.");
  // Another batch replaced it on the PC: these tools are neither sent again nor claimed.
  const replaced = await run(
    { tools: [tool("eslint", { id: "9".repeat(32) })] },
    [{ ...done, app: app("0.4.15", null) }],
    {},
    "restarting",
  );
  assert.deepEqual(sent(replaced.calls), []);
  assert.deepEqual(replaced.updated, []);
  assert.equal(replaced.failure, null);
});

test("a stored run is read back only when it is one", () => {
  const rows = [
    { plan: { ...basePlan, tools }, stage: "tools", failure: null, updated: [] },
    { plan: { ...basePlan, id: "", local: true }, stage: null, failure: "No.", updated: ["a"] },
  ];
  assert.deepEqual(readStoredRun(JSON.stringify(rows)), rows);
  for (const bad of [
    null,
    "",
    "{",
    "[1]",
    JSON.stringify([{ ...rows[0], stage: "exploding" }]),
    JSON.stringify([{ ...rows[0], plan: { ...basePlan, tools: [{ id: 1 }] } }]),
    JSON.stringify([{ ...rows[0], updated: "all" }]),
  ])
    assert.equal(readStoredRun(bad), null, String(bad));
});
