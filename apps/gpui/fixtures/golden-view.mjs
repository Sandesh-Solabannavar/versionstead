// Golden results of the TypeScript this crate ports (tests/golden_view.rs compares them):
//   TZ=UTC mise x node@24.24.0 -- node apps/gpui/fixtures/golden-view.mjs
// The web app's own tests are the list of edge cases: this runs them with every ported function
// recorded, then runs each function again on those inputs, completed to whole wire records, and on
// the fixture.
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fixture } from "./fixture.mjs";

process.env.TZ = "UTC";
const now = Date.UTC(2026, 11, 22, 12);
const data = fixture(now);
const web = new URL("../../web/src/", import.meta.url);
const names = [
  "versions",
  "upgrade-commands",
  "upgrade-plan",
  "update-all",
  "monitoring-view",
  "release-signals",
  "release-notes",
  "attention-queue",
  "project-rows",
  "version-drift",
  "diagnostics",
];
const modules = new Map();
for (const name of names) {
  const url = new URL(`${name}.ts`, web).href;
  modules.set(url, await import(url));
}
const ts = Object.assign({}, ...modules.values());

/** Functions a page keeps to itself, read from its source: Node cannot import JSX. */
function pageFunctions(page, wanted, scope) {
  const source = readFileSync(new URL(`pages/${page}.tsx`, web), "utf8");
  const code = wanted.map((name) => {
    const start = source.search(new RegExp(`^(?:export )?(?:const|function) ${name}\\b`, "m"));
    if (start === -1) throw new Error(`${page} has no ${name}`);
    const lines = source
      .slice(start)
      .replace(/^export /, "")
      .split("\n");
    // Its first unindented line that closes it, or a line that is whole by itself.
    const end = lines.findIndex(
      (line, index) =>
        /^(\}|\S.*;$|\] as|\} as)/.test(line) ||
        (index > 0 && /^ {2}.*;$/.test(line) && !lines[0].endsWith("{")),
    );
    return lines.slice(0, end + 1).join("\n");
  });
  const body = `${stripTypeScriptTypes(code.join("\n"))}\nreturn { ${wanted.join(", ")} };`;
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}
Object.assign(
  ts,
  pageFunctions("attention-detail", ["roleLabels", "packageRole", "advisoryTitle"], ts),
  pageFunctions("attention-page", ["findingNames"], ts),
  pageFunctions("project-detail", ["usedIn", "byName", "bySeverity"], ts),
  pageFunctions("tool-list", ["toolDetail"], ts),
  pageFunctions("shared", ["intervalOptions", "matchesProject", "matchesDependency"], ts),
);

const evidence = {
  status: "complete",
  lastAttempt: null,
  lastSuccess: null,
  coverage: [],
  errors: [],
};
const day = "2026-12-01T00:00:00.000Z";
const inventory = { evidence, installations: [] };
const list = (type) => (value) => value.map(complete[type]);
/** Whole wire records from what a test needed of them. */
const complete = {
  evidence: (value) => ({ ...evidence, ...value }),
  dependency: (value) => ({
    id: "dependency",
    name: "pkg",
    packageName: "pkg",
    requested: null,
    resolved: null,
    origin: "registry",
    role: "production",
    importer: ".",
    availableVersion: null,
    latestVersion: null,
    advisoryStatus: "checked",
    advisoryIds: [],
    ...value,
  }),
  finding: (value) => ({
    id: "finding",
    kind: "update",
    subjectId: "app",
    subjectLabel: "app",
    name: "pkg",
    packageName: "pkg",
    installedVersion: null,
    availableVersion: null,
    severity: "info",
    source: "npm registry",
    description: "Finding",
    advisoryUrl: null,
    detectedAt: day,
    lastSeenAt: day,
    ...value,
  }),
  installation: (value) => ({
    id: "tool",
    name: "tool",
    version: "1.0.0",
    source: "npm global",
    scope: "user",
    channel: "stable",
    availableVersion: null,
    updateStatus: "unknown",
    ...value,
  }),
  project: (value) =>
    value && {
      id: "app",
      name: "app",
      path: "/app",
      mode: "maintained",
      packageManager: "npm",
      manifestPath: null,
      lockfilePath: null,
      createdAt: day,
      ...value,
      evidence: complete.evidence(value.evidence),
      dependencies: (value.dependencies ?? []).map(complete.dependency),
    },
  inventory: (value) => ({
    ...inventory,
    ...value,
    evidence: complete.evidence(value?.evidence),
    ...(value?.updateEvidence ? { updateEvidence: complete.evidence(value.updateEvidence) } : {}),
    installations: (value?.installations ?? []).map(complete.installation),
  }),
  snapshot: (value) =>
    value && {
      protocolVersion: 1,
      device: { id: "pc", label: "PC", platform: "linux" },
      history: [],
      ...value,
      runtime: {
        startedAt: day,
        mode: "interactive",
        host: "session",
        platform: "linux",
        nextScanAt: null,
        ...value.runtime,
      },
      settings: {
        paused: false,
        pcIntervalMinutes: 360,
        projectIntervalMinutes: 60,
        notifyNewFindings: true,
        ...value.settings,
      },
      inventory: complete.inventory(value.inventory),
      projects: (value.projects ?? []).map(complete.project),
      findings: (value.findings ?? []).map(complete.finding),
      notifications: (value.notifications ?? []).map((item) => ({
        id: "n",
        findingId: "f",
        title: "",
        body: "",
        createdAt: day,
        deliveredAt: null,
        ...item,
      })),
      ...(value.notificationSummary
        ? {
            notificationSummary: {
              id: "s",
              updateCount: 0,
              newUpdateCount: 0,
              projectCount: 0,
              pcCount: 0,
              advisoryCount: 0,
              newAdvisoryCount: 0,
              title: "",
              body: "",
              filter: "all",
              ...value.notificationSummary,
            },
          }
        : {}),
      ...(value.scanProgress
        ? {
            scanProgress: {
              active: value.scanProgress.active && complete.scan(value.scanProgress.active),
              queued: value.scanProgress.queued ?? [],
            },
          }
        : {}),
    },
  scan: (value) => ({
    targetId: "pc",
    targetLabel: "PC",
    kind: "pc",
    scanId: "scan",
    stage: "inventory",
    completed: null,
    total: null,
    startedAt: day,
    updatedAt: day,
    ...value,
  }),
  rule: (value) => ({
    id: "rule",
    scope: { subjectId: "app", kind: "update", packageName: "pkg" },
    mode: "snooze",
    createdAt: day,
    ...value,
  }),
  runtime: (value) => ({ startedAt: day, nextScanAt: null, ...value }),
  source: (value) => ({
    manager: "npm",
    status: "detected",
    version: null,
    root: null,
    registry: "public",
    blockedScopes: [],
    checkedAt: null,
    error: null,
    ...value,
  }),
  batch: (value) => ({
    id: "batch",
    stopped: false,
    startedAt: day,
    finishedAt: null,
    note: null,
    ...value,
    items: value.items.map((item) => ({
      installationId: "i",
      rootId: "r",
      manager: "npm",
      name: "n",
      packageId: "n",
      previousVersion: "1.0.0",
      targetVersion: "2.0.0",
      message: "",
      ...item,
    })),
  }),
  appUpdate: (value) =>
    value && {
      latestVersion: null,
      releaseUrl: null,
      notes: null,
      checkedAt: null,
      error: null,
      currentVersion: "",
      ...value,
    },
  appState: (value) =>
    value && {
      version: "1.0.0",
      percent: 0,
      transferred: 0,
      total: 0,
      message: "",
      ...(typeof value === "string" ? { status: value } : value),
    },
  findings: (value) => list("finding")(value),
  installations: (value) => list("installation")(value),
  open: (value) => ({
    project: complete.project(value.project),
    open: list("finding")(value.open),
  }),
};
const or = (fallback) => (value) => value ?? fallback;
const any = (value) => value ?? null;
/** Null and absent are different answers for these, so the input keeps the value in a list. */
const present = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value]);
const set = (value) => [...(value ?? [])];
const { dependency, finding, installation, project, snapshot, findings, installations } = complete;
const evidenceOf = complete.evidence;

const cases = {};
const recorded = new Map();
/** A pointer into the fixture, so the golden file does not repeat it. */
const at = (path) => ({ $ref: path });
const resolve = (value) =>
  value && typeof value === "object" && "$ref" in value
    ? value.$ref
        .split("/")
        .slice(1)
        .reduce((item, key) => item[key], data)
    : value;
const plain = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
/**
 * Outputs name a group's project and a section's group by id: the inputs hold them whole. When a finding
 * was resolved is no part of one in Rust; the page reads it from the snapshot, as the web page does.
 */
const shrink = (value) =>
  JSON.stringify(value ?? null, (key, item) =>
    key === "resolvedAt"
      ? undefined
      : (key === "project" || key === "group") && item
        ? item.id
        : item instanceof Set
          ? [...item]
          : item instanceof Map
            ? Object.fromEntries(item)
            : item,
  );

/** Records `run` (the function named `name` unless given) on every input of the tests and `more`. */
function golden(name, types, more = [], run = ts[name], from = name) {
  const seen = new Set();
  cases[name] = [];
  for (const args of [...(recorded.get(from) ?? []), ...more]) {
    // Arguments that are not named here, such as an index from Array.map, are not part of the input.
    const input = types.map((type, index) =>
      args[index]?.$ref ? args[index] : plain(type(args[index])),
    );
    const key = JSON.stringify(input);
    if (seen.has(key)) continue;
    seen.add(key);
    let output = run(...input.map((value) => structuredClone(resolve(value))));
    if (output instanceof Set) output = [...output].sort();
    cases[name].push(
      JSON.stringify({ input, output: "$" }).replace(
        '"output":"$"',
        () => `"output":${shrink(output)}`,
      ),
    );
  }
  if (!cases[name].length) throw new Error(`${name} has no cases`);
}

registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    return context.parentURL?.endsWith(".test.ts") && modules.has(result.url)
      ? { ...result, url: `${result.url}?recorded` }
      : result;
  },
  load(url, context, next) {
    if (!url.endsWith("?recorded")) return next(url, context);
    const source = Object.keys(modules.get(url.slice(0, -"?recorded".length)))
      .map((name) => `export const ${name} = globalThis.recorded(${JSON.stringify(name)});`)
      .join("\n");
    return { format: "module", source, shortCircuit: true };
  },
});
globalThis.recorded = (name) =>
  typeof ts[name] !== "function"
    ? ts[name]
    : (...args) => {
        if (!recorded.has(name)) recorded.set(name, []);
        recorded
          .get(name)
          .push(args.map((arg) => (arg instanceof Set || arg instanceof Map ? [...arg] : arg)));
        return ts[name](...args);
      };
for (const name of names) await import(new URL(`${name}.test.ts`, web).href);

const pc = data.monitoring;
const each = (path, items) => items.map((_, index) => at(`${path}/${index}`));
const allProjects = each("/monitoring/projects", pc.projects);
const allFindings = each("/monitoring/findings", pc.findings);
const allTools = each("/monitoring/inventory/installations", pc.inventory.installations);
const allDependencies = pc.projects.flatMap((item, index) =>
  each(`/monitoring/projects/${index}/dependencies`, item.dependencies).map((ref) => [
    at(`/monitoring/projects/${index}`),
    ref,
  ]),
);
const here = at("/monitoring");
const peer = at("/computers/laptop/snapshot");
const noted = at("/monitoring/findings");
const cross = (...lists) =>
  lists.reduce((rows, items) => rows.flatMap((row) => items.map((item) => [...row, item])), [[]]);
const flags = [false, true];
const platforms = ["win32", "darwin", "linux", "freebsd"];
const hosts = ["session", "boot-task", "unconfigured"];
const statuses = ["not-scanned", "scanning", "complete", "partial", "failed", "unsupported"];
const severities = ["info", "low", "moderate", "high", "critical", "unknown"];
const filters = [
  "all",
  "new",
  "updates",
  "advisories",
  "lifecycle",
  "coverage",
  "suppressed",
  "resolved",
];
const ago = (ms) => new Date(now - ms).toISOString();

process.on("exit", () => {
  if (process.exitCode) return console.error("The web tests failed; nothing was written.");
  process.env.TZ = "UTC";
  Date.now = () => now;

  const versions = [
    "1.2.3",
    "1.2.3-",
    "1.2.3+",
    "1.2.3+a.b",
    "1.2.3-a.1+b",
    "1.2.3-01",
    "1.2.3-0a",
    "1.2.3-a..b",
    "1.2",
    "1.2.3.4",
    "01.2.3",
    "v1.0.0",
    " 1.0.0",
    "1.0.0 ",
    "9007199254740991.0.0",
    "9007199254740992.0.0",
    "0.0.0",
    "1.0.0-a-b.-",
    "",
    null,
    "1.0.0-é",
  ];
  golden(
    "parseSemver",
    [any],
    versions.map((value) => [value]),
  );
  golden(
    "versionAtLeast",
    [any, any],
    cross(
      ["1.0.0-a.b", "1.0.0-a.1", "1.0.0-a", "1.0.0-2", "1.0.0-10", "1.0.0", "1.0.0-A"],
      ["1.0.0-a.b", "1.0.0-a", "1.0.0-10", "1.0.0-B"],
    ),
  );
  golden("updateKind", [any, any]);
  golden("updateBadge", [any, any]);
  golden(
    "versionCandidate",
    [dependency, or("any")],
    cross(
      allDependencies.map(([, ref]) => ref),
      ["any", "compatible", "latest"],
    ),
  );

  golden("npmPackageUrl", [any]);
  golden(
    "dependencyUpgradeCommand",
    [project, dependency, any],
    allDependencies.map((pair) => [...pair, "9.8.7"]),
  );
  golden("dependencyWhyCommand", [project, any], cross(allProjects, ["vite"]));
  golden(
    "projectUpgradeCommands",
    [project, any, set, set],
    cross(allProjects, ["compatible", "major"]),
    (owner, scope, held, young) =>
      ts.projectUpgradeCommands(owner, scope, new Set(held), new Map(young)),
  );
  golden("upgradeEmptyText", [any, any]);
  golden(
    "globalUpgradeCommand",
    [installation, any],
    allTools.map((ref) => [ref, resolve(ref).availableVersion]),
  );
  const plans = cross(allProjects, [noted], flags, [0, 3], [now]);
  golden("projectUpgradePlan", [project, findings, any, any, any], plans);
  golden(
    "copyAllText",
    [project, findings, any, any, any],
    plans,
    (...args) => ts.copyAllText(ts.projectUpgradePlan(...args)),
    "projectUpgradePlan",
  );

  golden("updatableInstallations", [installations], [[at("/monitoring/inventory/installations")]]);
  golden(
    "updateAllEntries",
    [snapshot, any],
    [
      [here, now],
      [peer, now],
    ],
  );
  golden(
    "updateAllGroups",
    [snapshot, any],
    [[here, now]],
    (...args) => ts.updateAllGroups(ts.updateAllEntries(...args)),
    "updateAllEntries",
  );
  golden(
    "initialSelection",
    [snapshot, any],
    [[here, now]],
    (...args) => ts.initialSelection(ts.updateAllEntries(...args)),
    "updateAllEntries",
  );
  golden("batchSummary", [complete.batch]);

  golden("installScriptText", [any], [[true], [false], [null]], (value) =>
    ts.installScriptText(value ?? undefined),
  );
  golden("candidateDeprecationText", [present], [], ([value]) =>
    ts.candidateDeprecationText(value),
  );
  golden("licenseText", [any], [], (value) => ts.licenseText(value ?? undefined));
  golden("provenanceText", [any], [], (value) => ts.provenanceText(value ?? undefined));
  // jiff has no year 275760, which only a hand-made release time could hold.
  recorded.set(
    "releaseAge",
    recorded.get("releaseAge").filter(([published]) => !published?.startsWith("+")),
  );
  golden("releaseAge", [any, any, any], [], (published, ...rest) =>
    ts.releaseAge(published ?? undefined, ...rest),
  );
  golden(
    "updateWarnings",
    [(value) => (value ? finding(value) : null), any, any],
    cross(allFindings, [3], [now]),
    (value, ...rest) => ts.updateWarnings(value ?? undefined, ...rest),
  );
  golden(
    "youngDependencies",
    [project, findings, any, any],
    cross(allProjects, [noted], [3], [now]),
  );

  const noteLines = [
    "",
    "`a` **b**`c`",
    "***a** b*",
    "** a",
    "``a``",
    "**a*b**",
    "a ** b ** c",
    "*a*",
    "`a",
    "é **ü** `ß`",
    "https://github.com/Sandesh-Solabannavar/versionstead/pull/ and https://github.com/Sandesh-Solabannavar/versionstead/pull/12x",
  ];
  golden(
    "noteText",
    [any],
    noteLines.map((line) => [line]),
  );
  const markdown = [
    data.application.update.notes,
    "",
    "# \n####### seven\n#tag\n###### six",
    "a\n\nb\nc\n- d\n\n* e\n-f\n  - g",
    "<!-- a\nb -->x<!-- open",
    "  ## What’s changed\n* feat(web)!: é stays by @a in https://x.test/1\n* fix: no link\n* perf(core): faster  \n- odd: kept in https://x.test\n* docs: hidden\n* feat:no space\n* test!: broke\n* in https://x.test/2\n* by @a in https://x.test/3\n* ship it in  https://x.test/4\n\nText\n## INSTALLING ON WINDOWS now\nRun it.\n## Installing on Linux\nMake it executable.\n## New contributors\n* one\n## Notes\n`code`",
    "What's changed\n* feat: only a heading counts",
    "\t# \ttabbed\ntext",
  ];
  golden(
    "releaseNoteBlocks",
    [any],
    markdown.map((text) => [text]),
  );
  golden(
    "releaseSummary",
    [any],
    markdown.map((text) => [text]),
  );

  golden(
    "relativeTime",
    [any, any],
    [
      0, 44_999, 45_000, 60_000, 119_999, 3_600_000, 86_400_000, 2_592_000_000, 9e10, -44_999,
      -45_000, -7_200_000, -9e10,
    ].map((ms) => [ago(ms), now]),
  );
  golden("evidenceStale", [any, any, any]);
  golden(
    "severityPresentation",
    [any],
    severities.map((item) => [item]),
  );
  golden(
    "severityName",
    [any],
    severities.map((item) => [item]),
  );
  golden("severitySegments", [findings], [[noted]]);
  golden(
    "compareFindings",
    [finding, finding],
    cross(allFindings.slice(0, 8), allFindings.slice(0, 8)),
    (a, b) => Math.sign(ts.compareFindings(a, b)),
  );
  golden(
    "isEffectiveDay",
    [any],
    [["2028-02-29"], ["2027-02-29"], ["2026-1-01"], ["２０２６-01-01"]],
    (value) => ts.isEffectiveDay(value ?? undefined),
  );
  golden(
    "supportStateLabel",
    [finding],
    allFindings.map((ref) => [ref]),
  );
  golden(
    "findingSummary",
    [finding],
    allFindings.map((ref) => [ref]),
  );
  recorded.set(
    "labels",
    recorded
      .get("uniqueRowLabels")
      .map(([items, label, id]) => [
        items.map((item) => label(item)),
        items.map((item) => id(item)),
      ]),
  );
  golden(
    "uniqueRowLabels",
    [any, any],
    [
      [
        ["a", "b", "a"],
        ["1", "2", "3"],
      ],
    ],
    (labels, ids) =>
      ts.uniqueRowLabels(
        labels.map((_, index) => index),
        (index) => labels[index],
        (index) => ids[index],
      ),
    "labels",
  );
  golden("advisoryTone", [findings], [[noted], [[]]]);
  golden("workspaceLabel", [any]);
  golden(
    "platformLabel",
    [any],
    platforms.map((item) => [item]),
  );
  golden("updateInstructions", [any, any, any], cross(flags, ["1.2.3"], platforms));
  golden(
    "updateHeadline",
    [complete.appUpdate, complete.appState, any],
    cross(
      [
        null,
        ...["idle", "checking", "current", "available", "unpublished", "failed"].map((status) => ({
          status,
          currentVersion: "1.0.0",
          latestVersion: "1.1.0",
        })),
      ],
      [
        null,
        ...[
          "unsupported",
          "idle",
          "checking",
          "current",
          "downloading",
          "downloaded",
          "installing",
          "error",
        ],
      ],
      flags,
    ),
    (update, ...rest) => ts.updateHeadline(update ?? undefined, ...rest),
  );
  golden(
    "appUpdateProgress",
    [complete.appState],
    [[{ status: "downloading", percent: 7, transferred: 1_499_999, total: 2_500_000 }]],
  );
  golden("appUpdateReadyNote", [any], [["1.2.3"]]);
  golden(
    "showsAppUpdater",
    [complete.appState, any],
    cross([null, "unsupported", "idle", "checking", "error"], flags),
    (state, ...rest) => ts.showsAppUpdater(state?.status ?? null, ...rest),
  );
  golden(
    "bootHostBadge",
    [any],
    platforms.map((item) => [item]),
  );
  golden(
    "firewallName",
    [any],
    platforms.map((item) => [item]),
  );
  golden("lifecycleRows", [any, any, any, or(false)], cross(platforms, hosts, flags, flags));
  golden("restartAdvice", [any, any, any], cross(hosts, flags, platforms));
  golden("lifecycleNote", [any, or(false)], cross(platforms, flags));
  golden(
    "backgroundSummary",
    [complete.runtime],
    cross(platforms, hosts, ["interactive", "background"]).map(([platform, host, mode]) => [
      { platform, host, mode },
    ]),
  );
  golden("backgroundSetup", [any, or(false)], cross(platforms, flags));
  golden("hostLabel", [any, any], cross(hosts, platforms));
  golden(
    "findingCounts",
    [findings, any],
    [
      [noted, "pc"],
      [noted, "storefront"],
    ],
  );
  golden("findingTotal", [findings, any], [[noted, "pc"]]);
  golden(
    "isNewFinding",
    [finding, present, any],
    ["2026-11-30", "2026-12-01", "soon"].map((seen) => [{}, null, seen]),
    (item, [previous], reviewedAt) => ts.isNewFinding(item, previous, reviewedAt ?? undefined),
  );
  golden(
    "newestDetection",
    [findings],
    [[noted], [[]], [[{ detectedAt: "soon" }, { detectedAt: day }, { detectedAt: "2026-12-01" }]]],
  );
  golden(
    "dependencyFindings",
    [dependency, findings],
    allDependencies.map(([, ref]) => [ref, noted]),
  );
  golden("heldDependencies", [project, findings], cross(allProjects, [noted]));
  golden("installationFindings", [findings, any, installation], cross([noted], ["pc"], allTools));
  golden("installationUpdate", [findings, any, installation], cross([noted], ["pc"], allTools));
  golden("unlistedPcFindings", [snapshot], [[here], [peer]]);
  golden("runtimeNotices", [findings], [[noted]]);
  golden("dependencyUpgradeOption", [project, dependency], allDependencies);
  golden("pcUpdatesUnverified", [snapshot], [[here]]);
  golden("pcUpdateHold", [any, snapshot], cross(flags, [null, here]));
  golden(
    "findingUpgradeCommands",
    [finding, project, snapshot],
    pc.findings.map((item, index) => {
      const owner = pc.projects.findIndex(({ id }) => id === item.subjectId);
      return [allFindings[index], owner === -1 ? null : allProjects[owner], here];
    }),
  );
  golden(
    "findingsRetained",
    [any],
    statuses.map((item) => [item]),
  );
  golden(
    "latestScanNotice",
    [any],
    statuses.map((item) => [item]),
  );
  golden("failedTargetCount", [snapshot], [[here]]);
  recorded.set("unfinished", []);
  golden(
    "unfinishedTargetCount",
    [snapshot, any, any],
    [here, { inventory: { evidence: { status: "failed" } }, projects: [] }].flatMap((value) =>
      cross([value], ["pc", "project", "all"], ["pc", "legacy-admin", "gone"]),
    ),
    (value, kind, except) =>
      ts.unfinishedTargetCount(
        value,
        (target) => kind === "all" || target.kind === kind || target.targetId === kind,
        except,
      ),
    "unfinished",
  );
  const views = [
    ...cross([here], filters, ["", " VITE ", "api-gateway", "registry", "nothing"]),
    ...cross([peer], filters, [""]),
  ];
  const later = now + 3 * 86_400_000;
  const dated = cross([here, peer], ["all", "coverage", "updates"], ["", "api"], [now, later]);
  golden("attentionGroups", [snapshot, or("all"), or(""), any], [...views, ...dated], (...args) =>
    ts.attentionGroups(...args.slice(0, 3), args[3] ?? undefined),
  );
  golden(
    "localOnlyFilter",
    [any],
    filters.map((item) => [item]),
  );
  golden(
    "ruleLabel",
    [complete.rule, or(now)],
    [
      [at("/monitoring/findingRules/0")],
      [{ until: "2027-01-05T00:00:00.000Z" }],
      [{ until: "2027-01-05T00:00:00.000Z" }, now + 30 * 86_400_000],
    ],
  );
  golden("suppressedCount", [snapshot], [[here]]);
  golden("deliveryStatus", [snapshot], [[here]]);
  golden(
    "snoozeChoices",
    [finding],
    allFindings.map((ref) => [ref]),
  );
  golden(
    "canIgnore",
    [finding],
    allFindings.map((ref) => [ref]),
  );
  golden(
    "filterInstallations",
    [installations, any, any, any],
    cross(
      [at("/monitoring/inventory/installations")],
      ["all", "updates", "current", "unverified"],
      ["all", "vendor", "npm", "bun"],
      ["", " NPM "],
    ),
  );
  golden("groupInstallations", [installations], [[at("/monitoring/inventory/installations")]]);
  golden(
    "pcHeadline",
    [complete.inventory, or(false)],
    cross([at("/monitoring/inventory")], flags),
  );
  golden("canUpdateInstallation", [installation, any], cross(allTools, flags));
  golden("installationCandidate", [installation, or(false)], cross(allTools, flags));
  golden(
    "pcUpdateState",
    [complete.inventory],
    [
      [at("/monitoring/inventory")],
      ...cross(
        statuses,
        [undefined, ...statuses],
        [
          [],
          [{ status: "not-installed" }],
          [{ status: "detected" }],
          [{ status: "detected" }, { status: "unavailable" }],
        ],
        [[], [{}], [{}, {}]],
      ).map(([status, update, managers, tools]) => [
        {
          evidence: { status },
          ...(update ? { updateEvidence: { status: update } } : {}),
          managers: managers.map(complete.source),
          installations: tools,
        },
      ]),
    ],
  );
  golden(
    "globalToolSourceState",
    [complete.source],
    [
      [at("/monitoring/inventory/managers/0")],
      [at("/monitoring/inventory/managers/1")],
      [{ status: "unavailable" }],
      [{ status: "unavailable", error: "" }],
      [{ status: "not-installed" }],
      [{ registry: "unknown", version: "" }],
    ],
  );
  golden(
    "scanStage",
    [complete.scan],
    cross(
      [
        "inventory",
        "pc-updates",
        "project-inputs",
        "advisories",
        "advisory-details",
        "native-versions",
        "versions",
        "release-facts",
        "saving",
      ],
      [null, 0, 3, 9, -1],
      [null, 0, 5],
    ).map(([stage, completed, total]) => [{ stage, completed, total }]),
  );
  golden("scanDuration", [any, any]);

  const queued = (value, filter, query, gaps, time) =>
    ts.attentionQueue(ts.attentionGroups(value, filter, query, time ?? undefined), gaps);
  const queueTypes = [snapshot, or("all"), or(""), or(true), any];
  recorded.set(
    "queue",
    recorded
      .get("attentionGroups")
      .flatMap(([value, filter, query, time]) =>
        flags.map((gaps) => [value, filter, query, gaps, time]),
      ),
  );
  const queueViews = [
    ...cross([here], filters, ["", "vite"], flags),
    ...cross([here, peer], ["all"], [""], flags, [later]),
  ];
  golden("highestVersion", [any]);
  golden(
    "attentionQueue",
    queueTypes,
    queueViews,
    (...args) => {
      const queue = queued(...args);
      return {
        queue,
        major: ts.majorUpdates(queue.updates),
        names: ts.findingNames(queue.updates),
        roles: [...queue.fixable, ...queue.unresolved, ...queue.indirect].map(ts.packageRole),
      };
    },
    "queue",
  );
  recorded.set(
    "packages",
    recorded.get("packageItems").map(([target, items]) => [target.project, items]),
  );
  golden(
    "packageItems",
    [project, findings],
    pc.projects.map((item, index) => [
      allProjects[index],
      pc.findings.filter(({ subjectId }) => subjectId === item.id),
    ]),
    (owner, items) =>
      ts.packageItems({ id: owner.id, label: owner.name, project: owner, retained: true }, items),
    "packages",
  );
  golden(
    "installedCopies",
    [findings],
    [[pc.findings.filter(({ kind, installedVersion }) => kind === "advisory" && installedVersion)]],
  );
  golden(
    "missedLookups",
    [project],
    allProjects.map((ref) => [ref]),
  );
  recorded.set(
    "gaps",
    recorded.get("gapSummary").map(([group]) => [group.evidence, group.project]),
  );
  golden(
    "gapSummary",
    [evidenceOf, project],
    pc.projects.map((_, index) => [
      at(`/monitoring/projects/${index}/evidence`),
      allProjects[index],
    ]),
    (value, owner) => ts.gapSummary({ evidence: value, project: owner }),
    "gaps",
  );
  golden(
    "advisoryTitle",
    [finding],
    [
      ...allFindings.map((ref) => [ref]),
      [{ name: "Vite", description: "`vite`: `x` leaks " }],
      [{ name: "vite", description: "vite-plugin: bad" }],
    ],
  );
  golden(
    "advisoryName",
    [any],
    [["https://osv.dev/vulnerability/GHSA-1/"], ["https://osv.dev"], [""], ["//"]],
  );
  golden(
    "projectSummary",
    [evidenceOf, findings, any],
    [
      ...pc.projects.map(({ id, evidence: read }) => [
        read,
        pc.findings.filter(({ subjectId }) => subjectId === id),
        "pc",
      ]),
      ...cross(statuses, [null, day]).map(([status, lastSuccess]) => [
        { status, lastSuccess },
        [],
        "pc",
      ]),
    ],
  );

  golden("dependencyRows", [project, findings], cross(allProjects, [noted]));
  golden("compareProjects", [complete.open, complete.open], [], (a, b) =>
    Math.sign(ts.compareProjects(a, b)),
  );
  golden(
    "usedIn",
    [list("dependency")],
    [
      [[{ role: "transitive" }]],
      [["a", "b", "."].map((importer) => ({ importer }))],
      [[".", "a", "a", "b", "c"].map((importer) => ({ importer }))],
    ],
  );
  golden("matchesProject", [project, any], cross(allProjects, ["", "acme", "pnpm", "x y"]));
  golden(
    "matchesDependency",
    [dependency, any],
    cross(
      allDependencies.map(([, ref]) => ref),
      ["", "apps/web", "registry"],
    ),
  );
  // The Security view's order: rows by name, then by their worst advisory.
  golden(
    "securityRows",
    [project, findings],
    cross(allProjects, [noted]),
    (owner, items) =>
      ts
        .dependencyRows(owner, items)
        .sort(ts.byName)
        .filter((row) => row.views.has("security"))
        .toSorted(ts.bySeverity)
        .map((row) => row.key),
    "dependencyRows",
  );

  golden("versionDrift", [snapshot], [[here], [peer]]);
  golden(
    "behindFirst",
    [snapshot],
    [[here]],
    (value) => ts.versionDrift(value).map((row) => ts.behindFirst(row.usages)),
    "versionDrift",
  );
  golden("driftCoverage", [snapshot], [[here], [peer]]);
  recorded.set(
    "actions",
    recorded
      .get("usageAction")
      .map(([{ scope }, { behind, command }, hold]) => [scope, behind, command, hold]),
  );
  golden(
    "usageAction",
    [any, any, any, any],
    [],
    (scope, behind, command, hold) => ts.usageAction({ scope }, { behind, command }, hold),
    "actions",
  );
  golden(
    "toolDetail",
    [installation],
    [
      ...allTools.map((ref) => [ref]),
      [{ manager: "npm", origin: "local", channel: "Next" }],
      [{ channel: "STABLE" }],
    ],
  );
  golden("intervalOptions", [any], [[[360, 60, 15, 60, 90, 1440]]]);

  golden(
    "fileSize",
    [any],
    [0, 1, 1000, 1001, 999_000, 999_001, 1_260_000, 52_428_800].map((size) => [size]),
  );
  golden("databaseText", [any]);
  golden("diagnosticsReport", [any, complete.runtime, any, any]);

  const lines = Object.entries(cases).map(
    ([name, items]) => `${JSON.stringify(name)}: [\n${items.join(",\n")}\n]`,
  );
  writeFileSync(
    new URL("../core/tests/golden_view.json", import.meta.url),
    `{"fixture":${JSON.stringify(data)},\n"cases": {\n${lines.join(",\n")}\n}}\n`,
  );
});
