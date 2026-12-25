import assert from "node:assert/strict";
import { test } from "node:test";
import type { Dependency, Finding } from "@versionstead/contracts/monitoring";
import {
  compareProjects,
  dependencyRows,
  projectSummary,
  scheduleChange,
  scanIntervalMinutes,
  scheduleChoices,
  scheduleValue,
} from "./project-rows.ts";

const dependency = (id: string, changes: Partial<Dependency> = {}): Dependency => ({
  id,
  name: "zod",
  packageName: "zod",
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
const views = (item: Dependency, findings: Finding[] = []) => [
  ...dependencyRows({ dependencies: [item] }, findings)[0]!.views,
];
const finding = (severity: Finding["severity"], kind: Finding["kind"] = "advisory"): Finding => ({
  id: `${kind}-${severity}`,
  kind,
  severity,
  subjectId: "app",
  subjectLabel: "app",
  name: "zod",
  packageName: "zod",
  installedVersion: "1.0.0",
  availableVersion: null,
  source: "OSV",
  description: "Problem",
  detectedAt: "2026-12-10T00:00:00Z",
  lastSeenAt: "2026-12-20T00:00:00Z",
  advisoryUrl: null,
});

test("workspaces that read alike share a row, and a different result keeps its own", () => {
  const rows = dependencyRows(
    {
      dependencies: [
        dependency("a"),
        dependency("b", { importer: "apps/web", requested: "^1.0.0-beta" }),
        dependency("c", { importer: "apps/api", resolved: "1.2.0" }),
        dependency("d", { importer: "apps/old", versionStatus: "failed" }),
        // A range that holds the newer release back shows the same version and candidate.
        dependency("e", { name: "pinned", requested: "1.0.0", latestVersion: "1.1.0" }),
        dependency("f", { name: "pinned", availableVersion: "1.1.0", latestVersion: "1.1.0" }),
      ],
    },
    [],
  );
  assert.deepEqual(
    rows.map((row) => row.items.map((item) => item.id)),
    [["a", "b"], ["c"], ["d"], ["e", "f"]],
  );
});

test("a row's views say what it needs, and an unknown result is never clean", () => {
  assert.deepEqual(views(dependency("a")), ["all"]);
  assert.deepEqual(views(dependency("a", { availableVersion: "1.1.0" })), ["all", "compatible"]);
  assert.deepEqual(views(dependency("a", { latestVersion: "2.0.0" })), ["all", "major"]);
  assert.deepEqual(views(dependency("a", { advisoryIds: ["GHSA-1"] })), ["all", "security"]);
  assert.deepEqual(views(dependency("a"), [finding("moderate", "lifecycle")]), [
    "all",
    "deprecated",
  ]);
  assert.deepEqual(
    views(dependency("a", { role: "transitive", deprecated: "Use b." })),
    ["all", "deprecated"],
    "The lockfile's own deprecation, with no finding, an indirect package included",
  );
  assert.deepEqual(views(dependency("a", { versionStatus: "failed" })), ["all", "unchecked"]);
  assert.deepEqual(views(dependency("a", { advisoryStatus: "not-checked" })), ["all", "unchecked"]);
  // Versions are looked up only for direct packages, and a workspace package has no registry.
  assert.deepEqual(views(dependency("a", { role: "transitive", versionStatus: "not-checked" })), [
    "all",
  ]);
  assert.deepEqual(views(dependency("a", { origin: "workspace", advisoryStatus: "unsupported" })), [
    "all",
  ]);
});

test("projects sort by their worst advisory, then by how much they have", () => {
  const entry = (name: string, open: Finding[]) => ({ project: { name }, open });
  const sorted = [
    entry("clean", []),
    entry("updates", [finding("info", "update")]),
    entry("low", [finding("low"), finding("low"), finding("low")]),
    entry("critical", [finding("critical")]),
    entry("a-clean", []),
  ].sort(compareProjects);
  assert.deepEqual(
    sorted.map((item) => item.project.name),
    ["critical", "low", "updates", "a-clean", "clean"],
  );
});

test("a pinned project stays above the others, whatever they have; pinned ones keep the usual order among themselves", () => {
  const entry = (name: string, open: Finding[], pinned?: true) => ({
    project: { name, ...(pinned ? { pinned } : {}) },
    open,
  });
  const sorted = [
    entry("critical", [finding("critical")]),
    entry("pinned-clean", [], true),
    entry("pinned-low", [finding("low")], true),
    entry("clean", []),
  ].sort(compareProjects);
  assert.deepEqual(
    sorted.map((item) => item.project.name),
    ["pinned-low", "pinned-clean", "critical", "clean"],
  );
});

test("a project without findings says whether a scan ever succeeded, never that nothing was found when none did", () => {
  const evidence = (status: "complete" | "failed" | "not-scanned", lastSuccess: string | null) => ({
    status,
    lastAttempt: null,
    lastSuccess,
    coverage: [],
    errors: [],
  });
  const at = "2026-12-20T00:00:00Z";
  assert.equal(projectSummary(evidence("complete", at), [], "pc"), "No recorded findings");
  assert.equal(projectSummary(evidence("failed", null), [], "pc"), "No successful scan yet");
  assert.equal(projectSummary(evidence("not-scanned", null), [], "pc"), "No successful scan yet");
  assert.equal(projectSummary(evidence("failed", at), [], "pc"), "No findings in earlier evidence");
  // Packages no public source can check are counted once each, so a complete scan never reads as clean.
  const outside = [
    dependency("a", { packageName: "@corp/secret", origin: "unknown" }),
    dependency("b", { packageName: "@corp/secret", origin: "unknown" }),
    dependency("c", { packageName: "fork", origin: "git" }),
    dependency("d", { packageName: "internal", origin: "workspace" }),
    dependency("e"),
  ];
  assert.equal(
    projectSummary(evidence("complete", at), [], "pc", outside),
    "No recorded findings · 2 packages outside public checks",
  );
  assert.equal(
    projectSummary(evidence("complete", at), [finding("high")], "pc", outside),
    "1 advisory · 2 packages outside public checks",
  );
  assert.equal(
    projectSummary(evidence("failed", null), [], "pc", outside),
    "No successful scan yet",
  );
});

test("a project's schedule choices: with the others, its own interval, or no automatic scans", () => {
  const labels = (schedule: "paused" | number | undefined, shared = 60) =>
    scheduleChoices(schedule, shared).map((choice) => `${choice.value}=${choice.label}`);
  assert.deepEqual(labels(undefined), [
    "shared=With the other projects (every hour)",
    "15=Every 15 min",
    "60=Every hour",
    "360=Every 6 hours",
    "720=Every 12 hours",
    "1440=Every day",
    "10080=Every week",
    "paused=No automatic scans",
  ]);
  // Every schedule control offers these, plus whatever is set now.
  assert.deepEqual(scanIntervalMinutes(45), [15, 45, 60, 360, 720, 1440]);
  assert.deepEqual(scanIntervalMinutes(720), [15, 60, 360, 720, 1440]);
  // An interval set elsewhere stays selectable, and the shared one is named as it is now.
  assert.ok(labels(45, 720).includes("45=Every 45 min"));
  assert.equal(labels(45, 720)[0], "shared=With the other projects (every 12 hours)");
  assert.deepEqual([undefined, 45, "paused" as const].map(scheduleValue), [
    "shared",
    "45",
    "paused",
  ]);
  assert.deepEqual(["shared", "45", "paused"].map(scheduleChange), [null, 45, "paused"]);
});
