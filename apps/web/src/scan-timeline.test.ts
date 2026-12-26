import assert from "node:assert/strict";
import { test } from "node:test";
import type { MonitoringSnapshot, Project, ScanRecord } from "@versionstead/contracts/monitoring";
import { filterScans, scanFindings, scanTargets, scanTimeline } from "./scan-timeline.ts";

const now = Date.parse("2026-12-20T12:00:00Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const evidence = (lastAttempt: string | null) => ({
  status: "complete" as const,
  lastAttempt,
  lastSuccess: lastAttempt,
  coverage: [],
  errors: [],
});
const project = (id: string, lastAttempt: string | null): Project => ({
  id,
  name: id,
  path: `/${id}`,
  mode: "maintained",
  packageManager: "pnpm",
  manifestPath: null,
  lockfilePath: null,
  evidence: evidence(lastAttempt),
  dependencies: [],
  createdAt: at(-9_000),
});
const scan = (
  targetId: string,
  minutes: number,
  changes: Partial<ScanRecord> = {},
): ScanRecord => ({
  id: `${targetId}:${minutes}`,
  kind: targetId === "pc" ? "pc" : "project",
  targetId,
  targetLabel: targetId,
  startedAt: at(minutes),
  finishedAt: at(minutes),
  status: "complete",
  coverage: [],
  errors: [],
  ...changes,
});
const snapshot = (
  changes: Partial<Pick<MonitoringSnapshot, "history" | "projects">> = {},
  settings: Partial<MonitoringSnapshot["settings"]> = {},
) => ({
  device: { id: "pc", label: "PC", platform: "linux" },
  settings: {
    paused: false,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
    ...settings,
  },
  inventory: { evidence: evidence(at(-100)), installations: [] },
  projects: [project("app", at(-20))],
  history: [],
  ...changes,
});
const minutes = (times: number[]) => times.map((time) => (time - now) / 60_000);

test("planned scans follow each target's last attempt, move to now when overdue, and stop when paused", () => {
  const { rows, step } = scanTimeline(snapshot(), now);
  assert.equal(step, 3_600_000);
  // This PC is next due in 260 minutes, past the end of the window.
  assert.deepEqual(minutes(rows[0]!.planned), []);
  assert.deepEqual(minutes(rows[1]!.planned), [40, 100]);
  const overdue = scanTimeline(snapshot({ projects: [project("app", at(-500))] }), now);
  assert.deepEqual(minutes(overdue.rows[1]!.planned), [0, 60, 120]);
  assert.deepEqual(scanTimeline(snapshot({}, { paused: true }), now).rows[1]!.planned, []);
  assert.deepEqual(scanTimeline(snapshot(), now, () => false).rows[1]!.planned, []);
  assert.deepEqual(
    scanTimeline(snapshot({ projects: [project("app", null)] }), now).rows[1]!.planned,
    [],
  );
});

test("a project with its own schedule is planned by it, and a paused one not at all", () => {
  const own = { ...project("app", at(-20)), schedule: 30 };
  // The window is sized by the shortest interval any target has: two steps ahead, an hour here.
  const timeline = scanTimeline(snapshot({ projects: [own] }), now);
  assert.equal(timeline.step, 1_800_000);
  assert.deepEqual(minutes(timeline.rows[1]!.planned), [10, 40]);
  const paused = { ...own, schedule: "paused" as const };
  assert.deepEqual(scanTimeline(snapshot({ projects: [paused] }), now).rows[1]!.planned, []);
});

test("joining near scans never hides a failed one, and the latest scan keeps its own outcome", () => {
  const { rows } = scanTimeline(
    snapshot({
      history: [
        scan("app", -10),
        scan("app", -12, { status: "failed" }),
        scan("app", -90, { status: "partial" }),
        scan("app", -95, { cancelled: true, status: "failed" }),
        // Before the window: kept only as history.
        scan("app", -900),
        scan("pc", -900, { status: "partial" }),
      ],
    }),
    now,
  );
  assert.deepEqual(
    rows[1]!.marks.map(({ at: time, outcome, count }) => [(time - now) / 60_000, outcome, count]),
    [
      [-90, "partial", 2],
      [-10, "failed", 2],
    ],
  );
  // A mark opens the attempt its outcome comes from: the failed one, not the clean one beside it.
  assert.deepEqual(
    rows[1]!.marks.map((mark) => mark.scanId),
    ["app:-90", "app:-12"],
  );
  assert.equal(rows[1]!.latest!.outcome, "complete");
  assert.deepEqual(rows[0]!.marks, []);
  assert.equal(rows[0]!.latest!.outcome, "partial");
});

test("an interval of zero ends instead of looping", () => {
  const { step } = scanTimeline(
    snapshot({}, { projectIntervalMinutes: 0, pcIntervalMinutes: 0 }),
    now,
  );
  assert.equal(step, 60_000);
});

test("scan history is filtered by target and by outcome, and names each target once", () => {
  const history = [
    scan("app", -10, { status: "failed" }),
    scan("pc", -20),
    scan("app", -30, { status: "partial", targetLabel: "app (old name)" }),
    scan("app", -40, { status: "failed", cancelled: true }),
    scan("app", -50),
  ];
  const ids = (target: string, outcome: string) =>
    filterScans(history, target, outcome).map((item) => item.id);
  assert.deepEqual(
    ids("all", "any"),
    history.map((item) => item.id),
  );
  assert.deepEqual(ids("app", "any"), ["app:-10", "app:-30", "app:-40", "app:-50"]);
  assert.deepEqual(ids("all", "failed"), ["app:-10"], "a cancelled attempt is not a failed one");
  assert.deepEqual(ids("app", "cancelled"), ["app:-40"]);
  assert.deepEqual(ids("pc", "partial"), []);
  // Each target once, under its newest name, in the order of its newest attempt.
  assert.deepEqual(scanTargets(history), [
    { value: "app", label: "app" },
    { value: "pc", label: "pc" },
  ]);
});

test("a scan in which no package could be checked is not a complete one", () => {
  const findings = { open: 0, opened: 0, resolved: 0, nothingChecked: true };
  const unchecked = scan("app", -10, { findings });
  assert.deepEqual(filterScans([unchecked], "all", "complete"), []);
  assert.deepEqual(filterScans([unchecked], "all", "partial"), [unchecked]);
  const { rows } = scanTimeline(snapshot({ history: [unchecked] }), now);
  assert.equal(rows[1]!.marks[0]!.outcome, "partial");
  // A scan that failed stays a failed one.
  const failed = scan("app", -10, { status: "failed", findings });
  assert.deepEqual(filterScans([failed], "all", "failed"), [failed]);
});

test("an attempt's findings read as open, new and resolved, or as not recorded", () => {
  assert.equal(scanFindings(scan("app", -10)), null);
  const counts = (open: number, opened: number, resolved: number) =>
    scanFindings(scan("app", -10, { findings: { open, opened, resolved } }));
  assert.deepEqual(counts(3, 0, 0), { open: "3 open", change: null });
  assert.deepEqual(counts(3, 2, 0), { open: "3 open", change: "2 new" });
  assert.deepEqual(counts(0, 0, 1), { open: "None open", change: "1 resolved" });
  assert.deepEqual(counts(4, 1, 2), { open: "4 open", change: "1 new · 2 resolved" });
  // A project in which no package could be checked has nothing open, which is not "None open".
  assert.deepEqual(
    scanFindings(
      scan("app", -10, { findings: { open: 0, opened: 0, resolved: 0, nothingChecked: true } }),
    ),
    { open: "Nothing checked", change: null },
  );
});
