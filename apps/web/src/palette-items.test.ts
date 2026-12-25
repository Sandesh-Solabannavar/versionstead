import assert from "node:assert/strict";
import test from "node:test";
import type { MonitoringSnapshot, Project, ScanEvidence } from "@versionstead/contracts/monitoring";
import { bindingConflict, defaultBindings } from "./keybindings.ts";
import {
  activeIndex,
  paletteItems,
  paletteKey,
  paletteLimit,
  resultsNotice,
} from "./palette-items.ts";
import { searchSettings, workspaceHref } from "./settings-navigation.ts";

const evidence = (status: ScanEvidence["status"]): ScanEvidence => ({
  status,
  lastAttempt: null,
  lastSuccess: null,
  coverage: [],
  errors: [],
});
const dependency = (projectId: string, name: string, role: "production" | "transitive") => ({
  id: `${projectId}-${name}`,
  name,
  packageName: name,
  requested: role === "transitive" ? null : "^4.17.0",
  resolved: "4.17.21",
  origin: "registry" as const,
  role,
  importer: ".",
  availableVersion: null,
  latestVersion: null,
  advisoryStatus: "checked" as const,
  advisoryIds: [],
});
const project = (
  id: string,
  name: string,
  status: ScanEvidence["status"] = "complete",
): Project => ({
  id,
  name,
  path: `C:\\${id}`,
  mode: "maintained",
  packageManager: "pnpm",
  manifestPath: null,
  lockfilePath: null,
  evidence: evidence(status),
  dependencies: [
    dependency(id, "lodash", "production"),
    dependency(id, "inner-helper", "transitive"),
  ],
  createdAt: "2026-10-01T00:00:00Z",
});
const active = {
  targetId: "app",
  targetLabel: "App",
  kind: "project" as const,
  scanId: "scan-1",
  stage: "versions" as const,
  completed: 1,
  total: 4,
  startedAt: "2026-10-08T00:00:00Z",
  updatedAt: "2026-10-08T00:00:01Z",
};
const snapshot: MonitoringSnapshot = {
  protocolVersion: 1,
  runtime: {
    startedAt: "2026-10-08T00:00:00Z",
    mode: "interactive",
    host: "session",
    platform: "win32",
    nextScanAt: null,
  },
  device: { id: "pc", label: "My PC", platform: "win32" },
  settings: {
    paused: false,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
  },
  inventory: {
    collector: "npm-bun-global-v1",
    evidence: evidence("complete"),
    installations: [
      {
        id: "npm-typescript",
        name: "typescript",
        version: "5.9.3",
        source: "npm global",
        scope: "user",
        channel: "stable",
        availableVersion: null,
        updateStatus: "current",
      },
    ],
  },
  projects: [project("app", "App"), project("broken", "Broken site", "failed")],
  findings: [],
  history: [],
  notifications: [],
  scanProgress: { active, queued: [] },
};
/** What the text matched: without the closing option that takes it to Find everywhere, which has its own test. */
const matched = (...input: Parameters<typeof paletteItems>) =>
  paletteItems(...input).filter((item) => item.id !== "find");
const labels = (query: string, connected = true, from: MonitoringSnapshot | null = snapshot) =>
  matched(from, query, connected).map((item) => item.label);
const pages = ["Needs attention", "This PC", "Projects", "Background service", "Find everywhere"];

test("any question can be taken to Find everywhere, which also searches indirect packages and paired PCs", () => {
  const find = (query: string) =>
    paletteItems(snapshot, query, true).filter((item) => item.action.kind === "find");
  assert.deepEqual(find(""), [
    {
      id: "page:/find",
      group: "Pages",
      label: "Find everywhere",
      detail: "Page",
      action: { kind: "find", query: "" },
    },
  ]);
  assert.deepEqual(
    find(" Inner-helper ").map((item) => [item.label, item.action]),
    [["Find “Inner-helper” everywhere", { kind: "find", query: "Inner-helper" }]],
  );
  // The page's own name finds the page, once; a single letter asks nothing.
  assert.deepEqual(
    find("everywhere").map((item) => item.label),
    ["Find everywhere"],
  );
  assert.deepEqual(find("s"), []);
});

test("an empty palette lists pages and actions; without the coordinator, only pages", () => {
  assert.deepEqual(labels(""), [
    ...pages,
    "Scan this PC",
    "Scan all sources",
    "Retry failed checks (1)",
    "Cancel scan: App",
    "Pause scheduled scans",
    "Add project",
    "Export findings",
  ]);
  assert.deepEqual(labels("", false), pages);
  assert.deepEqual(labels("", true, null), pages);
  const later = {
    ...snapshot,
    settings: { ...snapshot.settings, paused: true },
    scanProgress: { active: { ...active, writing: true }, queued: [] },
  };
  assert.ok(labels("", true, later).includes("Resume scheduled scans"));
  assert.ok(
    !labels("", true, later).some((label) => label.startsWith("Cancel scan")),
    "a writing scan cannot be cancelled",
  );
});

test("the palette lists the login setting only in the desktop app", () => {
  const login = (desktop?: string[]) =>
    matched(snapshot, "login", true, desktop).some(
      (item) => item.label === "Open Versionstead at login",
    );
  assert.equal(login(["Open Versionstead at login"]), true);
  assert.equal(login(), false);
});

test("a query reaches settings through the settings search, projects, direct packages, and project scans", () => {
  const settings = matched(snapshot, "scan interval", true).filter((item) =>
    item.detail.startsWith("Settings"),
  );
  const catalog = searchSettings("scan interval");
  assert.deepEqual(
    settings.map((item) => item.label),
    catalog.map((item) => item.label),
  );
  assert.deepEqual(settings[0]!.action, {
    kind: "go",
    to: catalog[0]!.path,
    hash: catalog[0]!.target!,
  });
  const lodash = matched(snapshot, "lodash app", true);
  assert.deepEqual(
    lodash.map((item) => [item.label, item.detail]),
    [["lodash", "4.17.21 · App (root)"]],
  );
  assert.deepEqual(lodash[0]!.action, {
    kind: "project",
    projectId: "app",
    dependencyId: "app-lodash",
  });
  assert.deepEqual(labels("inner-helper"), [], "transitive packages are left out");
  assert.deepEqual(
    matched(snapshot, "typescript", true).map((item) => item.action),
    [{ kind: "installation", installationId: "npm-typescript" }],
  );
  assert.deepEqual(
    labels("broken"),
    ["Broken site", "Scan Broken site"],
    "a project's name lists the project, not its packages",
  );
  assert.deepEqual(matched(snapshot, "scan broken", true)[0]!.action, {
    kind: "scan",
    target: "projects",
    projectId: "broken",
  });
  const many = {
    ...snapshot,
    projects: Array.from({ length: 80 }, (_, index) => project(`p${index}`, `Project ${index}`)),
  };
  assert.equal(paletteItems(many, "project", true).length, paletteLimit);
  // The page "This PC" is found first in the list, yet a label that starts with the query leads.
  assert.ok(
    labels("pc")[0]!.toLowerCase().startsWith("pc"),
    "labels that start with the query come first",
  );
  // Every tool's detail says "This PC", so a tool is found by its own name, not by that.
  assert.ok(!labels("pc").includes("typescript"));
  // The reopenable /welcome setup checklist is searchable from the command palette and valid for Back to workspace.
  const welcome = matched(snapshot, "welcome", true);
  assert.equal(welcome[0]?.label, "Welcome checklist");
  assert.deepEqual(welcome[0]?.action, { kind: "go", to: "/welcome" });
  assert.equal(workspaceHref("/welcome"), "/welcome");
});

test("palette keys move and choose, wrap at the ends, and leave IME composition alone", () => {
  assert.deepEqual(paletteKey("ArrowDown", false, 2, 3), { active: 0 });
  assert.deepEqual(paletteKey("ArrowUp", false, 0, 3), { active: 2 });
  assert.deepEqual(paletteKey("Enter", false, 1, 3), { choose: 1 });
  assert.deepEqual(
    paletteKey("Enter", false, 5, 3),
    { choose: 2 },
    "fewer results than before choose the last one",
  );
  assert.equal(
    paletteKey("Enter", true, 1, 3),
    null,
    "Enter confirms the composition, not an option",
  );
  assert.equal(paletteKey("ArrowDown", true, 1, 3), null);
  assert.equal(paletteKey("Enter", false, 0, 0), null);
  assert.equal(paletteKey("a", false, 0, 3), null);
  assert.equal(defaultBindings.palette, "mod+k");
  assert.equal(
    bindingConflict(defaultBindings, "palette", "mod+k"),
    undefined,
    "no other command uses it",
  );
});

test("each action carries the request it makes", () => {
  const actionsOf = (from: MonitoringSnapshot, query = "") =>
    Object.fromEntries(
      matched(from, query, true)
        .filter((item) => item.detail === "Action")
        .map((item) => [item.label, item.action]),
    );
  assert.deepEqual(actionsOf(snapshot), {
    "Scan this PC": { kind: "scan", target: "pc" },
    "Scan all sources": { kind: "scan", target: "all" },
    "Retry failed checks (1)": { kind: "scan", target: "failed" },
    "Cancel scan: App": { kind: "cancel", scanId: "scan-1" },
    "Pause scheduled scans": { kind: "pause", paused: true },
    "Add project": { kind: "add-project" },
    "Export findings": { kind: "export" },
  });
  const paused = { ...snapshot, settings: { ...snapshot.settings, paused: true } };
  assert.deepEqual(actionsOf(paused, "resume"), {
    "Resume scheduled scans": { kind: "pause", paused: false },
  });
});

test("the cancel option names its scan, so a highlight cannot move to another scan's Cancel", () => {
  const cancelId = (scanId: string) =>
    matched(
      { ...snapshot, scanProgress: { active: { ...active, scanId }, queued: [] } },
      "cancel",
      true,
    ).find((item) => item.action?.kind === "cancel")?.id;
  assert.equal(cancelId("scan-1"), "action:cancel:scan-1");
  assert.notEqual(cancelId("scan-1"), cancelId("scan-2"));
});

test("an action is listed only while it can apply to the snapshot", () => {
  const actions = (from: MonitoringSnapshot) => labels("", true, from).slice(pages.length);
  // An older background host cannot scan the PC; the Scan now buttons for the PC and for all sources
  // say so, and so does this.
  const { collector: _older, ...olderInventory } = snapshot.inventory;
  const older = actions({ ...snapshot, inventory: olderInventory });
  assert.ok(!older.includes("Scan this PC"));
  assert.ok(!older.includes("Scan all sources"));
  // Retry counts the same targets the Needs attention button does, including This PC's update checks.
  const pcGaps = { ...snapshot.inventory, updateEvidence: evidence("partial") };
  assert.ok(actions({ ...snapshot, inventory: pcGaps }).includes("Retry failed checks (2)"));
  const recovered = { ...snapshot, projects: [project("app", "App")] };
  assert.ok(!actions(recovered).some((label) => label.startsWith("Retry failed checks")));
  // With no scan running there is nothing to cancel.
  const idle = { ...snapshot, scanProgress: { active: null, queued: [] } };
  assert.ok(!actions(idle).some((label) => label.startsWith("Cancel scan")));
});

test("Enter does nothing while the list still shows an earlier query", () => {
  assert.deepEqual(paletteKey("Enter", false, 0, 3, false), { choose: 0 });
  assert.equal(paletteKey("Enter", false, 0, 3, true), null, "the owner cannot see that option");
  assert.deepEqual(paletteKey("ArrowDown", false, 0, 3, true), { active: 1 });
});

test("the highlight follows its option when a refresh adds options before it", () => {
  const idle = { ...snapshot, scanProgress: { active: null, queued: [] } };
  const before = matched(idle, "", true);
  const pause = before.findIndex((item) => item.id === "action:pause");
  assert.equal(activeIndex(before, "action:pause"), pause);
  // A scan starts: "Cancel scan: App" now sits ahead of Pause, so Pause moves down one row.
  const after = matched(snapshot, "", true);
  assert.equal(after[activeIndex(after, "action:pause")]!.id, "action:pause");
  assert.equal(activeIndex(after, "action:pause"), pause + 1);
  assert.equal(activeIndex(after, null), 0, "nothing moved to yet: the first option");
  assert.equal(activeIndex(after, "action:gone"), 0, "an option that left: the first option");
});

test("the results line says how many options there are, or that none match", () => {
  assert.equal(
    resultsNotice(0),
    "No matching pages, settings, projects, packages, advisories, or actions",
  );
  assert.equal(resultsNotice(1), "1 result");
  assert.equal(resultsNotice(12), "12 results");
});

test("projects with the same name are numbered, in the project, its packages, and its scan", () => {
  const twins = {
    ...snapshot,
    projects: [project("a", "twin"), project("b", "twin"), project("c", "solo")],
  };
  assert.deepEqual(labels("twin", true, twins), [
    "twin (1 of 2)",
    "twin (2 of 2)",
    "Scan twin (1 of 2)",
    "Scan twin (2 of 2)",
  ]);
  assert.deepEqual(
    matched(twins, "twin (2", true).map((item) => item.action),
    [
      { kind: "project", projectId: "b" },
      { kind: "scan", target: "projects", projectId: "b" },
    ],
  );
  assert.deepEqual(
    matched(twins, "lodash twin", true).map((item) => item.detail),
    ["4.17.21 · twin (1 of 2) (root)", "4.17.21 · twin (2 of 2) (root)"],
  );
  assert.deepEqual(
    labels("solo", true, twins),
    ["solo", "Scan solo"],
    "a name that is not repeated stays plain",
  );
});

test("typing a theme or palette query surfaces appearance switches and pages carry shortcut command ids", () => {
  const empty = matched(snapshot, "", true);
  assert.equal(
    empty.some((item) => item.action.kind === "theme-mode" || item.action.kind === "theme-palette"),
    false,
    "empty palette stays short without theme switches",
  );
  assert.equal(empty.find((item) => item.id === "page:/")?.command, "attention");
  assert.equal(empty.find((item) => item.id === "action:scan-all")?.command, "scan");

  const dark = matched(snapshot, "dark", true);
  assert.ok(dark.some((item) => item.action.kind === "theme-mode" && item.action.theme === "dark"));
  const orchid = matched(snapshot, "orchid", true);
  assert.ok(
    orchid.some(
      (item) => item.action.kind === "theme-palette" && item.action.paletteId === "orchid",
    ),
  );
});

test("options come in groups, the group with the best match first, and never split", () => {
  const groups = (query: string) => matched(snapshot, query, true).map((item) => item.group);
  assert.deepEqual([...new Set(groups(""))], ["Pages", "Actions"]);
  for (const query of ["", "scan", "app", "lodash", "s"]) {
    const seen = groups(query);
    const runs = seen.filter((group, index) => group !== seen[index - 1]);
    assert.equal(runs.length, new Set(seen).size, `"${query}" lists each group once`);
  }
  assert.equal(groups("lodash")[0], "Packages");
});

test("an advisory is found by its ID and opens the package it affects", () => {
  const advisory = (id: string, subjectId: string, name: string, installedVersion: string) => ({
    id,
    kind: "advisory" as const,
    severity: "high" as const,
    subjectId,
    subjectLabel: subjectId,
    name,
    packageName: name,
    installedVersion,
    availableVersion: null,
    source: "OSV",
    description: "Prototype pollution",
    detectedAt: "2026-10-08T00:00:00Z",
    lastSeenAt: "2026-10-08T00:00:00Z",
    advisoryUrl: `https://osv.dev/vulnerability/GHSA-${id}`,
  });
  const affected = {
    ...snapshot,
    findings: [
      advisory("aaaa-1111-bbbb", "app", "lodash", "4.17.21"),
      advisory("cccc-2222-dddd", "pc", "typescript", "5.9.3"),
      advisory("eeee-3333-ffff", "app", "gone", "1.0.0"),
    ],
  };
  const found = (query: string) =>
    matched(affected, query, true).map(({ label, detail, group, action }) => ({
      label,
      detail,
      group,
      action,
    }));
  assert.deepEqual(found("ghsa-aaaa"), [
    {
      label: "GHSA-aaaa-1111-bbbb",
      detail: "lodash 4.17.21 · App",
      group: "Advisories",
      action: { kind: "project", projectId: "app", dependencyId: "app-lodash" },
    },
  ]);
  assert.deepEqual(found("2222")[0]?.action, {
    kind: "installation",
    installationId: "npm-typescript",
  });
  assert.deepEqual(found("3333")[0]?.action, { kind: "project", projectId: "app" });
  // A CVE number from the news finds the advisory that OSV files under another ID.
  const named = {
    ...affected,
    findings: [{ ...affected.findings[0]!, aliases: ["CVE-2026-12345"] }, affected.findings[1]!],
  };
  assert.deepEqual(
    matched(named, "cve-2026-12345", true).map(({ label, detail }) => ({ label, detail })),
    [{ label: "CVE-2026-12345", detail: "GHSA-aaaa-1111-bbbb · lodash 4.17.21 · App" }],
  );
  assert.ok(
    !found("lodash").some((item) => item.group === "Advisories"),
    "a package's name lists the package, not each of its advisories",
  );
  assert.ok(
    !found("a").some((item) => item.group === "Advisories"),
    "one letter is in nearly every ID",
  );
});

test("a query reaches the Needs attention tabs, Version drift, the update check, and Update all", () => {
  const actionOf = (query: string, from: MonitoringSnapshot = snapshot) =>
    Object.fromEntries(matched(from, query, true).map((item) => [item.label, item.action]));
  assert.deepEqual(actionOf("incomplete"), {
    "Needs attention: Incomplete checks": { kind: "attention", filter: "coverage" },
  });
  assert.deepEqual(labels("needs attention"), [
    "Needs attention",
    "Needs attention: New",
    "Needs attention: Updates",
    "Needs attention: Advisories",
    "Needs attention: Lifecycle",
    "Needs attention: Incomplete checks",
    "Needs attention: Snoozed & ignored",
    "Needs attention: Resolved",
  ]);
  // The empty palette stays as short as it was.
  assert.ok(!labels("").some((label) => label.startsWith("Needs attention:")));

  // Version drift compares projects, so one project has none.
  assert.deepEqual(actionOf("drift"), { "Version drift": { kind: "project", projectId: "drift" } });
  assert.deepEqual(actionOf("drift", { ...snapshot, projects: [project("app", "App")] }), {});

  assert.deepEqual(actionOf("check for updates"), { "Check for updates": { kind: "updates" } });
  // Without the coordinator there is nothing to ask for a release check.
  assert.deepEqual(labels("check for updates", false), []);

  // Update all is on This PC; it is listed only while a tool there has an update to install.
  assert.deepEqual(actionOf("update all"), {});
  const outdated = {
    ...snapshot,
    inventory: {
      ...snapshot.inventory,
      installations: snapshot.inventory.installations.map((item) => ({
        ...item,
        manager: "npm" as const,
        packageId: item.name,
        rootId: "root",
        origin: "registry" as const,
        availableVersion: "6.0.0",
        updateStatus: "available" as const,
      })),
    },
  };
  assert.deepEqual(actionOf("update all", outdated), {
    "Update all global tools (1)": { kind: "go", to: "/pc" },
  });
});

test("Mark all as seen is offered while the New tab has findings, with the moment it marks", () => {
  const seen = (from: MonitoringSnapshot) =>
    matched(from, "mark seen", true).map((item) => item.action);
  assert.deepEqual(seen(snapshot), []);
  const fresh: MonitoringSnapshot = {
    ...snapshot,
    projects: [
      {
        ...project("app", "App"),
        evidence: {
          ...evidence("complete"),
          lastSuccess: "2026-10-08T00:00:00Z",
          previousSuccess: "2026-10-07T00:00:00Z",
          firstSuccess: "2026-10-01T00:00:00Z",
        },
      },
    ],
    findings: [
      {
        id: "new",
        kind: "update",
        severity: "info",
        subjectId: "app",
        subjectLabel: "App",
        name: "lodash",
        packageName: "lodash",
        installedVersion: "4.17.21",
        availableVersion: "4.18.0",
        source: "npm registry",
        description: "lodash 4.18.0 is available",
        detectedAt: "2026-10-08T00:00:00Z",
        lastSeenAt: "2026-10-08T00:00:00Z",
        advisoryUrl: null,
      },
    ],
  };
  assert.deepEqual(seen(fresh), [{ kind: "seen", at: "2026-10-08T00:00:00Z" }]);
  // Once seen, there is nothing left to mark.
  const marked = { ...fresh, settings: { ...fresh.settings, reviewedAt: "2026-10-08T00:00:00Z" } };
  assert.deepEqual(seen(marked), []);
});

test("an indirect package is listed only when it has a known advisory", () => {
  assert.deepEqual(labels("inner-helper"), []);
  const flawed = {
    ...snapshot,
    projects: [
      {
        ...project("app", "App"),
        dependencies: [
          { ...dependency("app", "inner-helper", "transitive"), advisoryIds: ["GHSA-1"] },
        ],
      },
    ],
  };
  assert.deepEqual(
    matched(flawed, "inner-helper", true).map(({ label, detail, action }) => ({
      label,
      detail,
      action,
    })),
    [
      {
        label: "inner-helper",
        detail: "4.17.21 · App (indirect, with a known advisory)",
        action: { kind: "project", projectId: "app", dependencyId: "app-inner-helper" },
      },
    ],
  );
});

test("a connected PC is found by its name and opens its own page", () => {
  const computers = [
    { id: "work", label: "Work-laptop" },
    { id: "den", label: "Den-PC" },
  ];
  const found = (query: string) =>
    paletteItems(snapshot, query, true, [], undefined, computers).filter(
      (item) => item.action.kind === "computer",
    );
  assert.deepEqual(
    found("laptop").map((item) => [item.group, item.label, item.detail, item.action]),
    [["Pages", "Work-laptop", "Connected PC", { kind: "computer", computerId: "work" }]],
  );
  assert.equal(found("connected pc").length, 2);
  // The empty palette stays the short list of pages and actions.
  assert.equal(found("").length, 0);
  assert.equal(
    paletteItems(snapshot, "laptop", true).some((item) => item.label === "Work-laptop"),
    false,
  );
});
