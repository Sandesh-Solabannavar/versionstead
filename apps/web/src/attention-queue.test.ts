import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Dependency,
  Finding,
  Installation,
  MonitoringSnapshot,
  Project,
} from "@versionstead/contracts/monitoring";
import { attentionCounts } from "@versionstead/contracts/attention";
import {
  attentionQueue,
  comparePackages,
  gapSummary,
  hiddenBy,
  highestVersion,
  installedCopies,
  majorUpdates,
  missedLookups,
  onlyStale,
  packageItems,
  packageRole,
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
  // What the two rules hide is three findings, the number Snoozed & ignored then grows by.
  const other = advisory("ws", "a", { subjectId: "other" });
  assert.deepEqual(
    hiddenBy(item!.ruleTargets, [...item!.advisories, other, advisory("vite", "a")]).toSorted(
      (a, b) => a.id.localeCompare(b.id),
    ),
    item!.advisories.toSorted((a, b) => a.id.localeCompare(b.id)),
  );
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
  // Every package comes from Git or a private registry: no check could run, so none "did not finish".
  assert.equal(
    gapSummary({
      evidence,
      project: project([
        dependency("a", { origin: "git" }),
        dependency("b", { origin: "unknown" }),
      ]),
    }),
    "None of its packages could be checked",
  );
  const now = Date.parse(evidence.lastSuccess) + 3 * 24 * 60 * 60_000;
  const fresh = { ...data, projects: [project([])], findings: [] };
  const [stale] = attentionQueue(attentionGroups(fresh, "all", "", now), true).incomplete.filter(
    (group) => group.id === "app",
  );
  assert.ok(stale, "an out-of-date target could hide a problem too");
  // A project scanned weekly is not out of date after three days; one whose scans are paused is.
  const stale3Days = (schedule: "paused" | number) =>
    attentionQueue(
      attentionGroups({ ...fresh, projects: [{ ...project([]), schedule }] }, "all", "", now),
      true,
    ).incomplete.some((group) => group.id === "app");
  assert.equal(stale3Days(10080), false);
  assert.equal(stale3Days("paused"), true);
  assert.equal(onlyStale(stale), true, "its checks did finish");
  assert.equal(onlyStale(queue.incomplete[0]!), false);
});

test("at the same severity a development-only package comes after shipped ones, and says so", () => {
  const owner = project([
    dependency("a-linter", { role: "development" }),
    dependency("b-server"),
    dependency("c-tester", { role: "development" }),
  ]);
  const listed = items(owner, [
    advisory("a-linter", "A", { developmentOnly: true }),
    advisory("b-server", "B", { developmentOnly: false }),
    // Shipped through another package, although declared for development.
    advisory("c-tester", "C", { developmentOnly: false }),
    advisory("d-unknown", "D"),
    advisory("e-critical", "E", { severity: "critical", developmentOnly: true }),
    advisory("f-indirect", "F", { developmentOnly: true }),
  ]).sort(comparePackages);
  // Severity still decides first: a critical development-only package leads.
  assert.deepEqual(
    listed.map((item) => item.name),
    ["e-critical", "b-server", "c-tester", "d-unknown", "a-linter", "f-indirect"],
  );
  assert.deepEqual(
    listed.map((item) => packageRole(item)),
    [
      "Indirect dependency, development only",
      "Dependency",
      "Dev dependency, also needed by shipped code",
      "Indirect dependency",
      "Dev dependency",
      "Indirect dependency, development only",
    ],
  );
});

test("at the same severity a package with a known exploited advisory comes first", () => {
  const owner = project([
    dependency("a-quiet"),
    dependency("b-exploited"),
    dependency("c-critical"),
  ]);
  const listed = items(owner, [
    advisory("a-quiet", "A"),
    advisory("b-exploited", "B", { knownExploitedSince: "2021-12-10" }),
    advisory("c-critical", "C", { severity: "critical" }),
  ]).sort(comparePackages);
  assert.deepEqual(
    listed.map((item) => item.name),
    ["c-critical", "b-exploited", "a-quiet"],
  );
});

test("a global tool's advisory is fixed by installing the listed version globally, and is never an indirect package", () => {
  const tool = (changes: Partial<Installation> = {}): Installation => ({
    id: "tool-npm",
    name: "tool",
    packageId: "tool",
    manager: "npm",
    rootId: "root",
    origin: "registry",
    version: "1.0.0",
    source: "npm global",
    scope: "user",
    channel: "Stable",
    availableVersion: "2.0.0",
    updateStatus: "available",
    ...changes,
  });
  const onPc = (name: string, url: string, changes: Partial<Finding> = {}) =>
    advisory(name, url, { subjectId: "pc", subjectLabel: "PC", ...changes });
  const base = snapshot(
    [
      onPc("tool", "a"),
      onPc("tool", "b", { availableVersion: "1.2.0" }),
      onPc("nofix", "c", { availableVersion: null }),
      onPc("renamed", "d", { packageName: "real" }),
    ],
    [],
  );
  const data = {
    ...base,
    inventory: {
      ...base.inventory,
      installations: [
        tool(),
        tool({ id: "tool-bun", manager: "bun", source: "Bun global" }),
        tool({ id: "tool-pnpm", manager: "pnpm", source: "pnpm global" }),
        tool({ id: "nofix", name: "nofix", packageId: "nofix" }),
        // Installed under another name: no command installs it safely.
        tool({ id: "renamed", name: "renamed", packageId: "real" }),
      ],
    },
  };
  const at = Date.parse(evidence.lastSuccess);
  const queue = attentionQueue(attentionGroups(data, "all", "", at), true);
  assert.deepEqual(
    queue.fixable.map((item) => item.name),
    ["tool"],
  );
  const item = queue.fixable[0]!;
  assert.deepEqual(item.fix!.steps, [{ from: "1.0.0", to: "1.2.0" }]);
  assert.deepEqual(
    item.fix!.commands.map((option) => [option.where, option.command]),
    [
      ["npm", "npm install --global tool@1.2.0"],
      ["Bun", "bun add --global tool@1.2.0"],
      ["pnpm", "pnpm add -g tool@1.2.0"],
    ],
  );
  assert.equal(item.fix!.covered, 2);
  assert.equal(item.fix!.newer, "2.0.0");
  assert.equal(packageRole(item), "Global tool");
  assert.deepEqual(queue.unresolved.map((other) => other.name).sort(), ["nofix", "renamed"]);
  assert.deepEqual(queue.indirect, [], "Nothing brings a global tool in");
  assert.equal(attentionCounts(data, at).fixable, 1, "The tray counts it too");
});

test("the tray's counts are the lengths of Fix now and Not checked", () => {
  const partial = { ...evidence, status: "partial" as const };
  const gap = (subjectId: string, changes: Partial<Finding> = {}) =>
    advisory("Coverage", "gap", { kind: "coverage", subjectId, packageName: null, ...changes });
  const app = project([
    dependency("vite"),
    dependency("vite", { importer: "apps/web" }),
    dependency("left"),
    dependency("deep", { role: "transitive" }),
    dependency("alias", { packageName: "real" }),
    dependency("muted"),
  ]);
  const findings = [
    advisory("vite", "a"),
    advisory("vite", "b", { availableVersion: "1.0.9" }),
    advisory("left", "c", { availableVersion: null }),
    advisory("deep", "d"),
    advisory("alias", "e", { packageName: "real" }),
    advisory("muted", "f", { ruleId: "rule" }),
    advisory("vite", "a", { subjectId: "other" }),
    advisory("zod", "g", { kind: "update" }),
  ];
  const other = project([dependency("vite")], { id: "other", name: "other" });
  const base = snapshot(findings, [app, other]);
  const at = Date.parse(evidence.lastSuccess);
  const day = 24 * 60 * 60_000;
  const failedLookup = project([dependency("lost", { advisoryStatus: "failed" })]);
  const cases: [string, MonitoringSnapshot, number, { fixable: number; incomplete: number }][] = [
    ["one entry per package and project", base, at, { fixable: 2, incomplete: 0 }],
    ["everything is out of date", base, at + 3 * day, { fixable: 2, incomplete: 3 }],
    [
      "a target being scanned or waiting is not out of date",
      {
        ...base,
        scanProgress: {
          active: {
            targetId: "app",
            targetLabel: "app",
            kind: "project",
            scanId: "scan",
            stage: "project-inputs",
            completed: null,
            total: null,
            startedAt: evidence.lastSuccess,
            updatedAt: evidence.lastSuccess,
          },
          queued: [{ targetId: "pc", targetLabel: "PC", kind: "pc" }],
        },
      },
      at + 3 * day,
      { fixable: 2, incomplete: 1 },
    ],
    ["a failed lookup", snapshot([], [failedLookup]), at, { fixable: 0, incomplete: 1 }],
    [
      "a partial scan",
      snapshot([gap("app")], [project([], { evidence: partial })]),
      at,
      { fixable: 0, incomplete: 1 },
    ],
    [
      "a snoozed gap",
      snapshot([gap("app", { ruleId: "rule" })], [project([], { evidence: partial })]),
      at,
      { fixable: 0, incomplete: 0 },
    ],
    [
      "this PC's update check failed",
      {
        ...snapshot([], []),
        inventory: {
          ...base.inventory,
          updateEvidence: { ...evidence, status: "failed" },
        },
      },
      at,
      { fixable: 0, incomplete: 1 },
    ],
  ];
  for (const [name, data, now, expected] of cases) {
    const queue = attentionQueue(attentionGroups(data, "all", "", now), true);
    assert.deepEqual(attentionCounts(data, now), expected, name);
    assert.deepEqual(
      { fixable: queue.fixable.length, incomplete: queue.incomplete.length },
      expected,
      `${name}, on the page`,
    );
  }
});

test("an alert the repository's provider reported names its manifest, offers no command, and is not an indirect package", () => {
  const reported = (changes: Partial<Finding> = {}) =>
    advisory("requests (pip)", "GHSA-9wx4-h78v-vm56", {
      packageName: null,
      installedVersion: null,
      availableVersion: "2.32.0",
      source: "GitHub Dependabot alerts",
      manifestPath: "services/api/requirements.txt",
      ...changes,
    });
  const owner = project([dependency("hono")]);
  const [item] = items(owner, [reported()]);
  assert.equal(item!.fix, null, "GitHub does not say which version is installed");
  assert.equal(packageRole(item!), "In services/api/requirements.txt");
  const data = {
    device: { id: "pc", label: "PC", platform: "linux" },
    inventory: { evidence, installations: [] },
    projects: [owner],
    findings: [reported()],
    settings: { pcIntervalMinutes: 60, projectIntervalMinutes: 60 },
  } as unknown as MonitoringSnapshot;
  const queue = attentionQueue(
    attentionGroups(data, "all", "", Date.parse(evidence.lastSuccess)),
    true,
  );
  assert.deepEqual(
    queue.unresolved.map((entry) => entry.name),
    ["requests (pip)"],
  );
  assert.deepEqual(queue.indirect, []);
  assert.equal(attentionCounts(data, Date.parse(evidence.lastSuccess)).fixable, 0);
});
