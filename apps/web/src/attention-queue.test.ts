import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Dependency,
  Finding,
  MonitoringSnapshot,
  Project,
} from "@versionstead/contracts/monitoring";
import {
  attentionQueue,
  gapSummary,
  highestVersion,
  installedCopies,
  majorUpdates,
  missedLookups,
  onlyStale,
  packageItems,
} from "./attention-queue.ts";
import { attentionGroups } from "./monitoring-view.ts";

const evidence = {
  status: "complete" as const,
  lastAttempt: "2026-12-20T00:00:00Z",
  lastSuccess: "2026-12-20T00:00:00Z",
  coverage: [],
  errors: [],
};
const dependency = (name: string, changes: Partial<Dependency> = {}): Dependency => ({
  id: `${name}:${changes.importer ?? "."}:${changes.resolved ?? "1.0.0"}`,
  name,
  packageName: name,
  requested: "^1.0.0",
  resolved: "1.0.0",
  origin: "registry",
  role: "production",
  importer: ".",
  availableVersion: null,
  latestVersion: null,
  versionStatus: "checked",
  advisoryStatus: "checked",
  advisoryIds: [],
  ...changes,
});
const project = (dependencies: Dependency[], changes: Partial<Project> = {}): Project => ({
  id: "app",
  name: "app",
  path: "/app",
  mode: "maintained",
  packageManager: "bun",
  manifestPath: "/app/package.json",
  lockfilePath: "/app/bun.lock",
  evidence,
  dependencies,
  createdAt: "2026-12-01T00:00:00Z",
  ...changes,
});
let sequence = 0;
const advisory = (name: string, url: string, changes: Partial<Finding> = {}): Finding => ({
  id: `finding-${++sequence}`,
  kind: "advisory",
  severity: "high",
  subjectId: "app",
  subjectLabel: "app",
  name,
  packageName: name,
  installedVersion: "1.0.0",
  availableVersion: "1.0.5",
  source: "OSV",
  description: "Problem",
  detectedAt: "2026-12-10T00:00:00Z",
  lastSeenAt: "2026-12-20T00:00:00Z",
  advisoryUrl: `https://example.test/${url}`,
  ...changes,
});
const items = (owner: Project, findings: Finding[]) =>
  packageItems({ id: "app", label: "app", project: owner, retained: false }, findings);

test("a fix targets the highest listed fixed version, not the newest release, with one command per workspace", () => {
  const [item] = items(
    project([
      dependency("vite", { role: "development", latestVersion: "1.4.0" }),
      dependency("vite", { role: "development", importer: "apps/web", latestVersion: "1.4.0" }),
    ]),
    [
      advisory("vite", "a", { availableVersion: "1.0.9" }),
      advisory("vite", "b", { availableVersion: "1.0.10", severity: "critical" }),
      // The second workspace reports the same advisory for the same version.
      advisory("vite", "a", { availableVersion: "1.0.9" }),
    ],
  );
  assert.equal(item!.advisories.length, 2);
  assert.equal(item!.advisories[0]!.severity, "critical");
  assert.deepEqual(item!.fix!.steps, [{ from: "1.0.0", to: "1.0.10" }]);
  assert.deepEqual(
    item!.fix!.commands.map((option) => [option.where, option.command]),
    [
      ["root", "bun add vite@1.0.10 --dev"],
      ["apps/web", "bun add vite@1.0.10 --dev --cwd apps/web"],
    ],
  );
  assert.equal(item!.fix!.covered, 2);
  assert.equal(item!.fix!.newer, "1.4.0");
});

test("an advisory with no listed fix is never counted as covered", () => {
  const [item] = items(project([dependency("hono")]), [
    advisory("hono", "a"),
    advisory("hono", "b", { availableVersion: null }),
  ]);
  assert.equal(item!.advisories.length, 2);
  assert.equal(item!.fix!.covered, 1);
  const [none] = items(project([dependency("hono")]), [
    advisory("hono", "b", { availableVersion: null }),
  ]);
  assert.equal(none!.fix, null);
  assert.equal(none!.direct.length, 1);
});

test("a rule needs one finding per advisory, however many versions are installed", () => {
  const [item] = items(project([dependency("ws", { role: "transitive" })]), [
    advisory("ws", "a"),
    advisory("ws", "a", { installedVersion: "2.0.0", availableVersion: "2.0.1" }),
    advisory("ws", "b", { installedVersion: "2.0.0", availableVersion: null }),
  ]);
  assert.equal(item!.advisories.length, 3);
  assert.equal(item!.ruleTargets.length, 2);
  assert.equal(item!.fix, null);
  assert.deepEqual(installedCopies(item!.advisories), [
    { version: "1.0.0", advisories: 1, fix: "1.0.5", unlisted: 0 },
    { version: "2.0.0", advisories: 2, fix: "2.0.1", unlisted: 1 },
  ]);
});

test("highestVersion compares by precedence and ignores what cannot be compared", () => {
  assert.equal(highestVersion(["1.9.0", null, "1.10.0", "not a version"]), "1.10.0");
  assert.equal(highestVersion([null]), null);
});

const snapshot = (findings: Finding[], projects: Project[]): MonitoringSnapshot => ({
  protocolVersion: 1,
  runtime: {
    startedAt: "2026-12-20T00:00:00Z",
    mode: "interactive",
    host: "session",
    platform: "linux",
    nextScanAt: null,
  },
  device: { id: "pc", label: "PC", platform: "linux" },
  settings: {
    paused: false,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
  },
  inventory: { collector: "npm-bun-global-v1", evidence, installations: [] },
  projects,
  findings,
  history: [],
  notifications: [],
});

test("the queue sorts findings by what can be done and always lists targets with gaps", () => {
  const app = project([
    dependency("vite"),
    dependency("left"),
    dependency("deep", { role: "transitive" }),
    dependency("lost", { versionStatus: "failed" }),
  ]);
  const data = snapshot(
    [
      advisory("vite", "a"),
      advisory("left", "b", { availableVersion: null }),
      advisory("deep", "c"),
      advisory("zod", "d", { kind: "update", availableVersion: "2.0.0", advisoryUrl: null }),
      // The same update in a second workspace counts once.
      advisory("zod", "d", { kind: "update", availableVersion: "2.0.0", advisoryUrl: null }),
      advisory("tsx", "e", { kind: "update", availableVersion: "1.1.0", advisoryUrl: null }),
      advisory("Node.js 20", "f", { kind: "lifecycle", packageName: null, advisoryUrl: null }),
    ],
    [app],
  );
  const queue = attentionQueue(attentionGroups(data), true);
  const names = (list: { name: string }[]) => list.map((item) => item.name);
  assert.deepEqual(names(queue.fixable), ["vite"]);
  assert.deepEqual(names(queue.unresolved), ["left"]);
  assert.deepEqual(names(queue.indirect), ["deep"]);
  assert.equal(queue.updates[0]!.findings.length, 3);
  assert.equal(majorUpdates(queue.updates), 1);
  assert.equal(queue.lifecycle.length, 1);
  assert.deepEqual(
    queue.incomplete.map((group) => group.id),
    ["app"],
  );
  // New and a search list only what matched.
  assert.deepEqual(attentionQueue(attentionGroups(data), false).incomplete, []);
  assert.deepEqual(missedLookups(app), { missed: 1, total: 3 });
  assert.equal(gapSummary({ evidence, project: app }), "1 of 3 packages not looked up");
  assert.equal(
    gapSummary({ evidence: { ...evidence, status: "failed" }, project: app }),
    "The last check failed",
  );
  assert.equal(
    gapSummary({ evidence: { ...evidence, status: "partial" }, project: null }),
    "Some checks did not finish",
  );
  const now = Date.parse(evidence.lastSuccess) + 3 * 24 * 60 * 60_000;
  const fresh = { ...data, projects: [project([])], findings: [] };
  const [stale] = attentionQueue(attentionGroups(fresh, "all", "", now), true).incomplete.filter(
    (group) => group.id === "app",
  );
  assert.ok(stale, "an out-of-date target could hide a problem too");
  assert.equal(onlyStale(stale), true, "its checks did finish");
  assert.equal(onlyStale(queue.incomplete[0]!), false);
});
