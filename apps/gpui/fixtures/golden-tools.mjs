// Golden results of the TypeScript this crate ports (tests/golden_tools.rs compares them):
//   mise x node@24.24.0 -- node apps/gpui/fixtures/golden-tools.mjs
// Colours come from Chromium itself: set CHROME to a Chrome or chrome-headless-shell binary to
// evaluate them again; without it the recorded colours are kept.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as appearance from "../../web/src/appearance.ts";
import * as navigation from "../../desktop/src/navigation.ts";
import * as contracts from "../../../packages/contracts/src/application.ts";
import * as projectSettings from "../../../packages/contracts/src/project-settings.ts";
import * as toolUpdates from "../../../packages/contracts/src/global-tool-updates.ts";
import * as evidence from "../../web/src/computer-evidence.ts";
import * as everything from "../../web/src/update-everything.ts";
import * as exporting from "../../web/src/exports.ts";
import * as keys from "../../web/src/keybindings.ts";
import * as actions from "../../web/src/monitoring-actions.ts";
import * as poll from "../../web/src/monitoring-poll.ts";
import { NotificationHistory } from "../../web/src/notification-history.ts";
import * as palette from "../../web/src/palette-items.ts";
import * as projectLogic from "../../web/src/project-settings.logic.ts";
import * as sources from "../../web/src/project-sources.ts";
import { remoteUpdateHold } from "../../web/src/remote-updates.ts";
import { scanTimeline } from "../../web/src/scan-timeline.ts";
import * as settings from "../../web/src/settings-navigation.ts";
import * as sourceControl from "../../web/src/source-control-status.ts";
import { builtInThemes } from "../../web/src/theme-palettes.ts";
import { fixture } from "./fixture.mjs";

process.env.TZ = "UTC";
const now = Date.UTC(2026, 11, 22, 12);
Date.now = () => now;
const generatedAt = new Date(now).toISOString();

const target = new URL("../core/tests/golden_tools.json", import.meta.url);
const cases = {};
/** Records what `run` returns for each argument list; a thrown error is recorded by its message. */
const golden = (name, inputs, run) => {
  cases[name] = inputs.map((input) => {
    try {
      return { input, output: run(...input) ?? null };
    } catch (error) {
      return { input, error: error.message };
    }
  });
};

// appearance.ts
const theme = {
  version: 1,
  id: "my-theme",
  name: "My theme",
  appearance: "dark",
  colors: { canvas: "#121314", text: "#eeeeee" },
  variants: { light: { accent: "#224466" } },
};
const imported = appearance.importTheme(JSON.stringify(theme));
golden(
  "readTheme",
  [["dark"], ["light"], ["system"], ["unknown"], [null], [1]],
  appearance.readTheme,
);
golden(
  "readAppearance",
  [
    [null],
    [[]],
    ["text"],
    [
      {
        contrast: 999,
        glassOpacity: -1,
        panelAnimationMs: 1.5,
        interfaceFont: "url(evil)",
        monospaceFontSize: 30,
        tableFontSize: 9,
        evidenceFontSize: 50,
      },
    ],
    [
      {
        interfaceFont: "Segoe UI",
        interfaceFontSize: 20,
        monospaceFont: "Consolas",
        contentWidth: "full",
        wordWrap: false,
      },
    ],
    [
      {
        contrast: 150,
        glassOpacity: 50,
        panelAnimationMs: 250,
        contentWidth: "wide",
        tableFontSize: 10,
        evidenceFontSize: 12,
        advancedTypography: true,
      },
    ],
    [
      {
        contrast: "150",
        contentWidth: "huge",
        wordWrap: "false",
        advancedTypography: 1,
        tableFontSize: 0,
      },
    ],
  ],
  appearance.readAppearance,
);
golden(
  "isThemeColor",
  [
    "#ffffff",
    "#FfFf0a",
    "#fff",
    "#ffffffff",
    "ffffff",
    "#gggggg",
    "",
    "red",
    "var(--token)",
    "url(https://example.com)",
    "#ffffff; background: red",
    "oklch(0.5 0.1 30)",
    "OKLCH( 0.5  0.1\t-30 )",
    "oklch(2 0 1)",
    "oklch(0.5 1 30)",
    "oklch(NaN 0 1)",
    "oklch(.5 0. 400)",
    "oklch(. 0 1)",
    "oklch(1.2.3 0 1)",
    "oklch(0.5 0.1)",
    "oklch(0.5 0.1 30 / 1)",
    "oklch(50% 0.1 30)",
    "oklch(-0.5 0 1)",
    "oklch(0.5 0.1 --3)",
    "oklch(0.5 0.1 +3)",
    "oklch(1e0 0 1)",
    `oklch(0.5 0.1 ${"1".repeat(90)})`,
    "éééééé",
  ].map((value) => [value]),
  appearance.isThemeColor,
);
golden(
  "parseTheme",
  [
    theme,
    imported,
    { version: 1, ...imported },
    { version: 1, ...imported, name: null },
    { version: 1, ...imported, name: "Shown first" },
    { ...theme, id: "default" },
    { ...theme, id: "-dash" },
    { ...theme, id: "Upper" },
    { ...theme, id: "a".repeat(48) },
    { ...theme, id: "a".repeat(49) },
    { ...theme, version: 2 },
    { ...theme, name: "  " },
    { ...theme, name: "  padded  " },
    { ...theme, name: "a".repeat(49) },
    { ...theme, name: "🎨".repeat(24) },
    { ...theme, name: "🎨".repeat(25) },
    { ...theme, name: 5 },
    { ...theme, appearance: "system" },
    { ...theme, appearance: undefined },
    { ...theme, colors: { accent: "var(--untrusted)" } },
    { ...theme, colors: { accent: null } },
    { ...theme, colors: undefined },
    { ...theme, colors: [] },
    { ...theme, appearance: "light" },
    { ...theme, variants: null },
    { ...theme, variants: { light: null } },
    { ...theme, variants: { light: "blue" } },
    { ...theme, light: { canvas: "#010203" }, dark: {} },
    { ...theme, light: { canvas: "#010203" }, dark: { text: "red" } },
    { ...theme, light: { canvas: "#010203" } },
    null,
    [],
  ].map((value) => [JSON.parse(JSON.stringify(value))]),
  appearance.parseTheme,
);
golden("serializeTheme", [[imported], [builtInThemes[1]]], appearance.serializeTheme);
golden("importTooLarge", [[65536], [65537]], (size) => {
  try {
    appearance.importTheme(" ".repeat(size));
  } catch (error) {
    return /64 KiB/.test(error.message);
  }
});
golden(
  "readCustomThemes",
  [[[{}, theme, theme]], [null], [{}], [[null, 5, { ...theme, id: "b" }]]],
  appearance.readCustomThemes,
);
const halves = (value, custom = []) =>
  appearance.readThemeHalves(value, [...builtInThemes, ...custom]);
golden(
  "readThemeHalves",
  [
    [null],
    [{}],
    [{ light: "grove", dark: "my-theme" }],
    [{ light: "grove", dark: "my-theme" }, [imported]],
    [{ light: "t3-chat", dark: "t3-chat" }],
    [{ dark: "t3-chat" }, [{ ...imported, id: "t3-chat" }]],
    [{ light: 4, dark: "" }],
  ],
  halves,
);
golden("builtInThemes", [[]], () => builtInThemes);

// Snapshots are named, so an input stays readable; the hand-made ones come from the *.test.ts files.
const base = fixture(now);
const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
const scanned = (status, changes = {}) => ({
  status,
  lastAttempt: at(-60),
  lastSuccess: status === "complete" ? at(-60) : null,
  coverage: [],
  errors: [],
  ...changes,
});
const dependency = (id, name, role = "production", changes = {}) => ({
  id: `${id}-${name}`,
  name,
  packageName: name,
  requested: role === "transitive" ? null : "^4.17.0",
  resolved: "4.17.21",
  origin: "registry",
  role,
  importer: ".",
  availableVersion: null,
  latestVersion: null,
  advisoryStatus: "checked",
  advisoryIds: [],
  ...changes,
});
const project = (id, name = id, changes = {}) => ({
  id,
  name,
  path: `C:\\Users\\owner\\code\\${id}`,
  mode: "maintained",
  packageManager: "pnpm",
  manifestPath: null,
  lockfilePath: null,
  evidence: scanned("complete"),
  dependencies: [dependency(id, "lodash"), dependency(id, "inner-helper", "transitive")],
  createdAt: at(-9000),
  ...changes,
});
const repository = (url, id = "1") => ({
  provider: "github",
  repositoryId: id,
  name: "owner/remote",
  ref: "main",
  commit: null,
  url,
});
const active = {
  targetId: "app",
  targetLabel: "App",
  kind: "project",
  scanId: "scan-1",
  stage: "versions",
  completed: 1,
  total: 4,
  startedAt: at(-1),
  updatedAt: at(0),
};
const small = {
  protocolVersion: 1,
  runtime: {
    startedAt: at(-600),
    mode: "interactive",
    host: "session",
    platform: "win32",
    nextScanAt: null,
  },
  device: { id: "pc", label: "OWNER-LAPTOP", platform: "win32" },
  settings: {
    paused: false,
    pcIntervalMinutes: 360,
    projectIntervalMinutes: 60,
    notifyNewFindings: true,
  },
  inventory: {
    collector: "npm-bun-global-v1",
    evidence: scanned("complete"),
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
  projects: [
    project("app", "App"),
    project("broken", "Broken site", { evidence: scanned("failed") }),
  ],
  findings: [],
  history: [],
  notifications: [],
  scanProgress: { active, queued: [] },
};
const finding = (changes) => ({
  id: "update",
  kind: "update",
  subjectId: "pc",
  subjectLabel: "OWNER-LAPTOP",
  name: "typescript",
  packageName: "typescript",
  installedVersion: "5.4.0",
  availableVersion: "5.9.2",
  severity: "info",
  source: "npm global",
  description: "A newer stable release is available.",
  advisoryUrl: null,
  detectedAt: at(-120),
  lastSeenAt: at(-60),
  ...changes,
});
const hostile =
  "*a* _a_ ~~a~~ `code` [x](https://evil.example) ![i](https://evil.example/i.png) <b>b</b> &amp; a|b \n# heading\n## heading back\\slash";
const invisible = `a\u202eb\u0000c\n d\u200b \u2028e\ufeff\u00adf\u{e0041}g\u0085h\u007f`;
const bad = scanned("partial", {
  lastSuccess: hostile,
  lastAttempt: hostile,
  coverage: [hostile, hostile],
  errors: [hostile, hostile],
});
const statuses = ["not-scanned", "scanning", "complete", "partial", "failed", "unsupported"];
const { collector: _older, ...olderInventory } = small.inventory;
const scan = (targetId, minutes, changes = {}) => ({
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
const timed = (changes = {}, set = {}) => ({
  ...small,
  settings: { ...small.settings, ...set },
  inventory: { ...small.inventory, evidence: scanned("complete", { lastAttempt: at(-100) }) },
  projects: [project("app", "app", { evidence: scanned("complete", { lastAttempt: at(-20) }) })],
  ...changes,
});
const attempted = (lastAttempt) => ({
  projects: [project("app", "app", { evidence: scanned("complete", { lastAttempt }) })],
});
const snapshots = {
  fixture: base.monitoring,
  small,
  empty: {
    ...small,
    projects: [],
    inventory: { ...small.inventory, installations: [] },
    scanProgress: undefined,
  },
  paused: {
    ...small,
    settings: { ...small.settings, paused: true },
    scanProgress: { active: { ...active, writing: true }, queued: [] },
  },
  older: { ...small, inventory: olderInventory },
  gaps: {
    ...small,
    inventory: { ...small.inventory, updateEvidence: scanned("partial") },
    scanProgress: { active: null, queued: [] },
  },
  twins: {
    ...small,
    projects: [
      project("a", "twin"),
      project("b", "twin", {
        dependencies: [
          dependency("b", "react", "development", { importer: "packages/ui", resolved: null }),
          dependency("b", "left", "optional", { resolved: null, requested: null }),
        ],
      }),
      project("c", "solo"),
    ],
  },
  many: {
    ...small,
    projects: Array.from({ length: 60 }, (_, index) =>
      project(`p${index}`, `Project ${index}`, { dependencies: [] }),
    ),
  },
  exported: {
    ...small,
    inventory: {
      ...small.inventory,
      updateEvidence: scanned("partial", { errors: ["Bun global metadata is unavailable."] }),
    },
    projects: [
      project("storefront"),
      project("billing", "My App / ../v2 ✓", {
        evidence: scanned("failed", { errors: ["Known-advisory lookup failed."] }),
      }),
      project("remote", "日本", { repository: repository("https://github.com/owner/my_repo~x|y") }),
      project("unsafe", `${"a".repeat(39)} tail`, {
        repository: repository("http://github.com/owner/a|b", "2"),
      }),
      ...statuses.map((status) =>
        project(status, "twin", { evidence: scanned(status, { coverage: ["one", "two"] }) }),
      ),
    ],
    findings: [
      finding({}),
      finding({
        id: "z",
        name: "Zod",
        packageName: "zod",
        candidateDeprecated: null,
        installScript: true,
        license: "MIT",
        provenance: true,
        publishedAt: at(-9999),
      }),
      finding({
        id: "y",
        name: "zod",
        packageName: null,
        candidateDeprecated: "Use ＝ instead",
        severity: "critical",
        kind: "advisory",
        availableVersion: null,
        installedVersion: null,
      }),
      finding({
        id: "h",
        kind: "advisory",
        subjectId: "storefront",
        severity: "high",
        name: '=HYPERLINK("https://evil.example","x")',
        packageName: '=HYPERLINK("https://evil.example","x")',
        description: `+cmd|' /C calc'!A0\nsecond line | with <script>alert(1)</script> ${invisible}`,
        advisoryUrl: "https://osv.dev/vulnerability/GHSA_x~y|z[1]",
        source: "OSV",
        ruleId: "ignore-1",
      }),
      finding({
        id: "l",
        kind: "lifecycle",
        subjectId: "storefront",
        severity: "moderate",
        effectiveDate: "2027-01-01",
        description: "é🎨".repeat(200),
        advisoryUrl: "javascript:alert(1)",
        ruleId: "gone",
      }),
      finding({
        id: "c",
        kind: "coverage",
        subjectId: "storefront",
        installedVersion: "1.0.0",
        advisoryUrl: "HTTPS://Osv.dev:443/a b?q='#`",
        ruleId: "snooze-1",
      }),
      finding({ id: "o", kind: "other", subjectId: "failed", ruleId: "snooze-2", advisoryUrl: "" }),
    ],
    findingRules: [
      {
        id: "ignore-1",
        scope: { subjectId: "storefront", kind: "advisory", packageName: "x" },
        mode: "ignore",
        reason: "Not reachable",
        createdAt: generatedAt,
      },
      {
        id: "snooze-1",
        scope: { subjectId: "storefront", kind: "coverage", packageName: "x" },
        mode: "snooze",
        untilVersion: "5.9.2",
        createdAt: generatedAt,
      },
      {
        id: "snooze-2",
        scope: { subjectId: "failed", kind: "other", packageName: "x" },
        mode: "snooze",
        until: "2027-02-03T12:00:00.000Z",
        createdAt: generatedAt,
      },
    ],
  },
  hostile: {
    ...small,
    inventory: {
      ...small.inventory,
      evidence: bad,
      updateEvidence: { ...bad, status: "unsupported" },
    },
    projects: [project("hostile", hostile, { evidence: bad, repository: repository(hostile) })],
    findings: [
      finding({
        subjectId: "hostile",
        name: hostile,
        packageName: `${hostile} pkg`,
        installedVersion: hostile,
        availableVersion: hostile,
        source: hostile,
        description: invisible,
        lastSeenAt: hostile,
        detectedAt: hostile,
        ruleId: "r",
      }),
    ],
    findingRules: [
      {
        id: "r",
        scope: { subjectId: "hostile", kind: "update", packageName: hostile },
        mode: "ignore",
        reason: hostile,
        createdAt: generatedAt,
      },
    ],
  },
  timeline: timed(),
  overdue: timed(attempted(at(-500))),
  pausedTimeline: timed({}, { paused: true }),
  neverScanned: timed(attempted(null)),
  badAttempt: timed(attempted("soon")),
  zeroInterval: timed({}, { projectIntervalMinutes: 0, pcIntervalMinutes: 0 }),
  pcOnly: timed({ projects: [] }, { pcIntervalMinutes: 1440 }),
  joined: timed({
    history: [
      scan("app", -10),
      scan("app", -12, { status: "failed" }),
      scan("app", -90, { status: "partial" }),
      scan("app", -95, { cancelled: true, status: "failed" }),
      scan("app", -900),
      scan("pc", -900, { status: "partial" }),
      scan("app", 5),
      scan("app", -40, { startedAt: "never" }),
      scan("app", -60, { status: "scanning" }),
      scan("app", -130, { status: "unsupported" }),
    ],
  }),
};
const named =
  (run) =>
  (name, ...rest) =>
    run(snapshots[name], ...rest);

// keybindings.ts
const none = { key: "", code: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
const presses = [
  { key: "S", ctrlKey: true, shiftKey: true },
  { key: "S", metaKey: true, shiftKey: true },
  { key: "Shift", ctrlKey: true, shiftKey: true },
  { key: "ß", code: "KeyS", altKey: true },
  { key: "Dead", code: "KeyE", altKey: true, metaKey: true },
  { key: "ś", code: "KeyS", ctrlKey: true, altKey: true },
  { key: "ф", code: "KeyA", ctrlKey: true },
  { key: "&", code: "Digit1", ctrlKey: true },
  { key: "!", code: "Digit1", ctrlKey: true, shiftKey: true },
  { key: "S", code: "KeyS", shiftKey: true },
  { key: "q", code: "KeyA" },
  { key: "t", ctrlKey: true, altKey: true },
  { key: "Shift", code: "ShiftLeft", shiftKey: true },
  { key: "Dead", code: "KeyE" },
  { key: "Control", code: "ControlLeft", ctrlKey: true },
  { key: "R", code: "KeyS", ctrlKey: true, shiftKey: true },
  { key: "s", code: "Semicolon", ctrlKey: true, shiftKey: true },
  { key: "/", code: "Digit7", shiftKey: true },
  { key: "/", code: "Slash" },
  { key: "Tab", code: "Tab", shiftKey: true },
  { key: "F5", code: "F5", shiftKey: true },
  { key: "ArrowUp", code: "ArrowUp", altKey: true },
  { key: "Ф", code: "KeyA", shiftKey: true },
  { key: "", ctrlKey: true, shiftKey: true },
  { key: "+", ctrlKey: true, code: "Equal" },
  { key: "Unidentified", code: "KeyZ", ctrlKey: true },
  { key: ",", ctrlKey: true, metaKey: true, code: "Comma" },
  { key: "é", code: "Digit2", altKey: true, shiftKey: true },
  { key: "x", code: "KeyAB", ctrlKey: true },
].flatMap((press) => [
  [{ ...none, ...press }, false],
  [{ ...none, ...press }, true],
]);
golden("keyChord", presses, keys.keyChord);
const chords = [
  "",
  "/",
  "shift+1",
  "shift+/",
  "shift+,",
  "shift+s",
  "shift+tab",
  "shift+f5",
  "mod+shift+1",
  "alt+shift+/",
  "meta+shift+1",
  "ctrl+shift+,",
  "mod+s",
  "mod+alt+shift+ctrl+k",
  "shift+mod+alt+t",
  "meta+shift+x",
  "mod+escape",
  "alt+arrowup",
  "arrowleft",
  "enter",
  "mod+ctrl+x",
  "mod+-",
  "shift+alt+f5",
  "f12",
  "f13",
  "mod++",
  "k",
  "ß",
  "shift+é",
  ...keys.commands.map((command) => command.binding),
];
golden(
  "canonicalChord",
  chords.map((chord) => [chord]),
  keys.canonicalChord,
);
golden(
  "formatShortcut",
  chords.flatMap((chord) => [
    [chord, false],
    [chord, true],
  ]),
  keys.formatShortcut,
);
golden(
  "hasCommandModifier",
  chords.map((chord) => [chord]),
  keys.hasCommandModifier,
);
golden(
  "validActionShortcut",
  chords.map((chord) => [chord]),
  projectSettings.validActionShortcut,
);
const savedBindings = [
  null,
  [],
  {},
  "x",
  { settings: "mod+shift+s", pc: "garbage", projects: "" },
  { pc: "shift+1", search: "shift+/", scan: "mod+shift+s" },
  { attention: "shift+1", pc: "1" },
  { scan: "mod+k" },
  { scan: "mod+k", palette: "mod+alt+k" },
  {
    settings: 5,
    pc: "mod+f12",
    projects: "f13",
    service: "arrowup",
    scan: "shift+shift+a",
    refresh: "mod+A",
    pause: "hyper+a",
    search: "mod+tab",
    palette: "mod+",
  },
];
golden(
  "readBindings",
  savedBindings.map((value) => [value]),
  keys.readBindings,
);
golden(
  "bindingConflict",
  [
    [null, "settings", "mod+2"],
    [null, "settings", ""],
    [null, "pc", "mod+2"],
    [{ scan: "mod+k" }, "palette", "mod+k"],
    [{ scan: "mod+k" }, "palette", "mod+alt+k"],
  ],
  (saved, id, chord) => keys.bindingConflict(keys.readBindings(saved), id, chord),
);
golden("commands", [[]], () => keys.commands);
golden(
  "isMac",
  ["darwin", "win32", "linux", "macOS", "MacIntel", "iPad", "iPhone", "Linux x86_64", ""].map(
    (name) => [name],
  ),
  (platform) => keys.isMac({ versionstead: { platform } }),
);

// settings-navigation.ts
golden("settingsSections", [[]], () => settings.settingsSections);
golden(
  "settingTargetId",
  [["Glass opacity"], ["Use deps.dev for release age, license and provenance"], ["  É a! "], [""]],
  settings.settingTargetId,
);
/** The rows this app has: it can open at login and open its logs folder. */
const desktopRows = ["Open Versionstead at login", "Logs folder"];
golden(
  "searchSettings",
  [
    "  ",
    "",
    "CONTRAST",
    "appearance font",
    "connections scan",
    "scanning automatically",
    "tailscale",
    "quiet",
    "version",
    "github",
    "ssh",
    "shortcuts",
    "cooldown",
    "deps.dev",
    "watch-only",
    "notify about",
    "delivery",
    "digest",
    "daily digest",
    "startup",
    "open at login",
    "a",
    "scan  interval",
    "notifications",
    "diagnostics",
    "logs",
    "notices",
    "nothing here",
  ].flatMap((query) => [
    [query, false],
    [query, true],
  ]),
  (query, desktop) =>
    settings
      .searchSettings(query, desktop ? desktopRows : [])
      .map((item) => ({ id: item.id, path: item.path, label: item.label, target: item.target })),
);
golden(
  "workspaceHref",
  [
    "/",
    "/pc",
    "/projects",
    "/service",
    "/welcome",
    "/?status=updates#findings",
    "/computers/pc-123",
    "/settings/general",
    "/unknown",
    "//example.com/pc",
    "https://example.com/pc",
    "/\\example.com/pc",
    "/computers/",
    "/computers/pc/extra",
    "",
    "pc",
    "/a/../pc",
    "/./pc?",
    "/pc#",
    "/%2e%2e/pc",
    "/pc/",
    "/pc?q=a b\"'<é>#x y`<",
    `/computers/${"a".repeat(101)}`,
    "/\t/pc",
    " /pc",
    "/pc ",
    "/pc?a?b#c#d",
  ].map((href) => [href]),
  settings.workspaceHref,
);

// project-settings.logic.ts and contracts/project-settings.ts
const action = (id, shortcut, changes = {}) => ({
  id,
  name: id,
  icon: "test",
  command: "pnpm test",
  shortcut,
  ...changes,
});
const saved = [
  action("one", "mod+alt+t"),
  action("azerty", "shift+1"),
  action("slash", "shift+/"),
  action("none", null),
];
const twinActions = [...saved, action("twin", "mod+alt+t")];
golden(
  "actionShortcutProblem",
  [saved, twinActions].flatMap((list) =>
    [
      "mod+alt+t",
      "shift+1",
      "shift+/",
      "mod+1",
      "mod+shift+s",
      "mod+alt+u",
      "tab",
      "t",
      "",
      "f5",
    ].flatMap((chord) =>
      ["one", "new"].flatMap((id) => [
        [list, id, chord, false],
        [list, id, chord, true],
      ]),
    ),
  ),
  (list, id, chord, mac) =>
    projectLogic.actionShortcutProblem(list, id, chord, keys.defaultBindings, mac),
);
golden(
  "actionShortcutConflict",
  ["mod+alt+t", "shift+1", "shift+/", ""].flatMap((chord) =>
    ["one", "new"].map((id) => [saved, id, chord]),
  ),
  (list, id, chord) => projectLogic.actionShortcutConflict(list, id, chord, keys.defaultBindings),
);
golden(
  "actionForChord",
  [saved, twinActions].flatMap((list) =>
    ["mod+alt+t", "1", "/", "mod+alt+x", null].map((chord) => [list, chord]),
  ),
  (list, chord) => projectLogic.actionForChord(list, chord, keys.defaultBindings)?.id,
);
golden(
  "commandNotes",
  [
    ["win32", null],
    ["darwin", "/bin/zsh"],
    ["linux", null],
    ["linux", ""],
  ],
  (platform, shell) => [
    projectLogic.commandRunnerNote(platform, shell),
    projectLogic.commandSyntaxNote(platform),
  ],
);
golden(
  "groupSettingsProjects",
  [
    [
      [
        ["local", project("one", "Same")],
        ["local", project("two", "Same")],
        ["peer", project("one", "Same")],
        ["local", project("r", "First", { repository: repository("u", "9") })],
        ["peer", project("s", "Second", { repository: repository("u", "9") })],
      ],
    ],
  ],
  (members) =>
    projectLogic
      .groupSettingsProjects(
        members.map(([environment, one]) => ({ environment, label: environment, project: one })),
      )
      .map((group) => ({
        ...group,
        members: group.members.map((member) => `${member.environment}:${member.project.id}`),
      })),
);
const png = (width, height, signature = "\x89PNG\r\n\x1a\n", name = "IHDR") => {
  const size = (value) =>
    String.fromCharCode(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
  return `data:image/png;base64,${btoa(`${signature}${size(13)}${name}${size(width)}${size(height)}`)}`;
};
const icon = (kind, fields) => ({ icon: { kind, ...fields } });
golden(
  "validateProjectChanges",
  [
    {},
    { name: "App" },
    { name: "" },
    { name: "  " },
    { name: "a\nb" },
    { name: "a\u007fb" },
    { name: "x".repeat(160) },
    { name: "x".repeat(161) },
    { name: "🎨".repeat(81) },
    { mode: "watch" },
    { icon: null },
    icon("lucide", { name: "folder", color: "red" }),
    icon("lucide", { name: "nope", color: "red" }),
    icon("lucide", { name: "folder", color: "puce" }),
    icon("lucide", { name: "nope", color: "puce" }),
    icon("monogram", { text: "ABC", color: "sky" }),
    icon("monogram", { text: "ABCD", color: "sky" }),
    icon("monogram", { text: "🎨🎨🎨", color: "sky" }),
    icon("monogram", { text: "123456789", color: "sky" }),
    icon("monogram", { text: "", color: "sky" }),
    icon("monogram", { text: " ", color: "sky" }),
    icon("monogram", { text: "A", color: "x" }),
    ...[
      "💻",
      "🛠️",
      "❤️",
      "⭐",
      "a",
      "",
      " ",
      "1️⃣",
      "👩‍💻",
      "x".repeat(33),
      "©",
      "☃",
      "🏴",
      "🇮🇳",
      "\u{1fc00}",
      "\u{1fbff}",
      "a💻",
    ].map((emoji) => icon("emoji", { emoji })),
    ...[
      png(1, 1),
      png(128, 128),
      png(129, 1),
      png(1, 129),
      png(0, 5),
      png(5, 0),
      png(1, 1, "\x89PNX\r\n\x1a\n"),
      png(1, 1, undefined, "IDAT"),
      "data:image/png;base64,",
      "data:image/png;base64,A",
      "data:image/png;base64,AAAA=",
      "data:image/gif;base64,AAAA",
      `data:image/png;base64,${"A".repeat(20000)}`,
      "data:image/png;base64,iVBO=Rw0",
      "data:image/png;base64,===",
      png(1, 1).slice(0, 40),
    ].map((data) => icon("image", { data })),
    { actions: [] },
    { actions: saved.slice(0, 1) },
    { actions: [action("a", null), action("a", null, { name: "b" })] },
    { actions: [action("a", null), action("b", null, { name: " A " })] },
    { actions: [action("a", "mod+k"), action("b", "mod+k")] },
    { actions: [action("a", "k")] },
    { actions: [action("a", "")] },
    { actions: [action("a", "mod+enter")] },
    { actions: [action("a", "x".repeat(81))] },
    { actions: [action("a b", null)] },
    { actions: [action("", null)] },
    { actions: [action("a".repeat(101), null)] },
    { actions: [action("a", null, { name: "" })] },
    { actions: [action("a", null, { name: "x".repeat(81) })] },
    { actions: [action("a", null, { name: "a\tb" })] },
    { actions: [action("a", null, { command: "" })] },
    { actions: [action("a", null, { command: " \n" })] },
    { actions: [action("a", null, { command: "a\0b" })] },
    { actions: [action("a", null, { command: "x".repeat(4097) })] },
    { actions: [action("a", null), action("b", null, { command: "" })] },
    { actions: Array.from({ length: 20 }, (_, index) => action(`a${index}`, null)) },
    { actions: Array.from({ length: 21 }, (_, index) => action(`a${index}`, null)) },
    { actions: Array.from({ length: 21 }, (_, index) => action(`a${index}`, null, { name: "" })) },
    { name: "", actions: [action("a", null, { name: "" })] },
  ].map((value) => [value]),
  (value) => void projectSettings.validateProjectChanges(value),
);

// project-sources.ts, source-control-status.ts and the desktop's navigation.ts
golden(
  "folderPlaceholder",
  ["win32", "Windows", "darwin", "MacIntel", "macOS", "linux", "freebsd", ""].map((name) => [name]),
  sources.folderPlaceholder,
);
const addresses = [
  "https://github.com/owner/repo.git",
  "git@gitlab.com:group/subgroup/repo.git",
  "https://gitlab.com/group/subgroup/repo/",
  " https://github.com/owner/repo ",
  "HTTPS://GitHub.com/Owner/Repo",
  "https://github.com:443/owner/repo",
  "https://github.com:8443/owner/repo",
  "https://github.com:/owner/repo",
  "https://user:secret@github.com/owner/repo",
  "https://user@github.com/owner/repo",
  "https://@github.com/owner/repo",
  "https://:@github.com/owner/repo",
  "http://github.com/owner/repo",
  "https://github.com.evil.example/owner/repo",
  "https://github.com/owner/repo/issues",
  "https://gitlab.com/group/repo?token=secret",
  "https://gitlab.com/group/repo?",
  "https://gitlab.com/group/repo#ref",
  "https://gitlab.com/group/repo#",
  "git@gitlab.com:group/../repo.git",
  "git@github.com:owner/repo/",
  "git@example.com:owner/repo",
  "git@github.com:",
  "file:///D:/repo",
  "owner/repo",
  "",
  "https://",
  "https:github.com/owner/repo",
  "https:\\\\github.com\\owner\\repo",
  "https://github.com/owner/../other/repo",
  "https://github.com/owner/%2e%2e/other/repo",
  "https://github.com/a/./b",
  "https://github.com/a/b/.",
  "https://github.com/a/b/..",
  "https://github.com//owner/repo",
  "https://github.com/owner/repo%2Fx",
  "https://github.com/owner/ré",
  "https://github.com/ow ner/repo",
  "https://github.com/ow\tner/re\npo",
  "https://github%2ecom/owner/repo",
  "https://github.com%2f@evil.example/owner/repo",
  "https://evil.example\\@github.com/owner/repo",
  "https://gitlab.com/-/profile",
  "https://gitlab.com/group/-/issues",
  "https://github.com/.hidden/repo",
  "https://github.com/_a/repo",
  "https://github.com./owner/repo",
  "https://github.com/owner/repo.git/",
  "https://github.com/owner/.git",
  "https://osv.dev/vulnerability/GHSA-xxxx-yyyy",
  "https://osv.dev/vulnerability/",
  "https://osv.dev/vulnerability/a|b",
  "https://osv.dev/vulnerability/a?",
  "https://osv.dev/vulnerability/a#",
  "https://osv.dev/vulnerability/a?x=1",
  `https://osv.dev/vulnerability/${"a".repeat(150)}`,
  `https://osv.dev/vulnerability/${"a".repeat(151)}`,
  "https://osv.dev/list",
  "javascript:alert(1)",
  "http://osv.dev/vulnerability/a",
  "https://api.osv.dev/vulnerability/a",
  "https://osv.dev/vulnerability/x/../y",
  "https://www.npmjs.com/package/react",
  "https://www.npmjs.com/package/@types/node",
  "https://npmjs.com/package/react",
  "https://www.npmjs.com/package/@types",
  "https://www.npmjs.com/package/@/node",
  "https://www.npmjs.com/package/@types/node/x",
  "https://www.npmjs.com/package/.x",
  "https://www.npmjs.com/package/_x",
  "https://www.npmjs.com/package/%40types/node",
  "https://www.npmjs.com/package/React.JS",
  `https://www.npmjs.com/package/${"a".repeat(214)}`,
  `https://www.npmjs.com/package/${"a".repeat(215)}`,
  "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.4.13",
  "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.4.13?",
  "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.4.13#",
  "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.4.13?a",
  "https://github.com/sandesh-solabannavar/versionstead/releases/tag/v1",
  "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/",
  "https://github.com/Sandesh-Solabannavar/versionstead/releases/latest",
  `https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/${"1".repeat(101)}`,
  "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/%76",
];
golden(
  "repositoryLocation",
  addresses.map((value) => [value]),
  sources.repositoryLocation,
);
golden(
  "externalApplicationUrl",
  addresses.map((value) => [value]),
  navigation.externalApplicationUrl,
);
golden(
  "externalAdvisoryUrl",
  addresses.map((value) => [value]),
  navigation.externalAdvisoryUrl,
);
golden(
  "externalPackageUrl",
  addresses.map((value) => [value]),
  navigation.externalPackageUrl,
);
golden(
  "externalRepositoryUrl",
  addresses.map((value) => [value]),
  navigation.externalRepositoryUrl,
);
golden(
  "safeExternalUrl",
  [
    ...addresses,
    "https://a:b:c@x.example/p",
    "https://a%20b@x.example",
    "https://us er:p@ss@x.example/",
    "https://0x7f.1/",
    "https://127.1",
    "https://2130706433/",
    "https://1.2.3.4.5/",
    "https://256.1.1.1/",
    "https://1.2.3.4./",
    "https://010.0.0.1/",
    "https://08.0.0.1/",
    "https://x.1/",
    "https://0x/",
    "https://x.example:65536/",
    "https://x.example:0/",
    "https://x.example:00443/",
    "https://x.example:4a/",
    "https://ex ample/",
    "https://ex%41mple/",
    "https://ex%zzmple/",
    "https://a^b/",
    "https://a|b/",
    'https://x.example/{a}|^`"<>\\b?{a}|^`"<>\'\\#{a}|^`"<>\'\\',
    "https://x.example/%zz/%41",
    "https://x.example/日本?日本#日本",
    "https://x.example/a//b/",
    "https://x.example/..",
    "https://x.example/a/.%2E/b/%2e",
    "https://x.example?q",
    "https://x.example#f",
    "https://x.example/a;b=c,d:e@f&g$h+i!j*k(l)",
    "\u0001https://x.example\u001f",
    "https:///x.example/a",
    "https:/x.example/a",
    "https://x.example/\u007f",
    "https://[::",
    "ht\ntps://x.example",
  ].map((value) => [value]),
  (value) => {
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.href : null;
    } catch {
      return null;
    }
  },
);
const listed = {
  id: "1",
  name: "Owner/Repo",
  url: "https://github.com/Owner/Repo",
  defaultBranch: "main",
  private: true,
};
golden(
  "repositoryMatches",
  [
    "https://github.com/owner/repo.git",
    " owner",
    "REPO",
    "",
    "other",
    "https://github.com/owner/other",
  ].map((query) => [listed, query]),
  sources.repositoryMatches,
);
const provider = { kind: "github", enabled: false, account: null, checkedAt: null, error: null };
golden(
  "providerPresentation",
  [
    provider,
    { ...provider, kind: "gitlab" },
    { ...provider, account: "example", enabled: true },
    { ...provider, account: "example" },
    { ...provider, account: "example", error: "Token expired" },
    { ...provider, error: "", account: "" },
  ].flatMap((value) => [
    ...[true, false].map((available) => [value, { available, version: null }]),
    ...[true, false, null].map((signedIn) => [value, { available: true, version: null, signedIn }]),
    [value, { available: true, version: null, signedIn: true, account: "octocat" }],
  ]),
  sourceControl.providerPresentation,
);
golden(
  "credentialStorageMessage",
  [
    { credentialStorageAvailable: true, credentialStorageIssue: "x" },
    { credentialStorageAvailable: false, credentialStorageIssue: "Install libsecret-tools." },
    { credentialStorageAvailable: false },
  ].map((value) => [{ ...base.application, credentialStorageIssue: undefined, ...value }]),
  sourceControl.credentialStorageMessage,
);
golden(
  "credentialStorageLocation",
  ["win32", "darwin", "linux", "freebsd"].map((name) => [name]),
  sourceControl.credentialStorageLocation,
);

// computer-evidence.ts, remote-updates.ts, and pairing and update requests in the contracts
const computer = (changes = {}) => ({
  id: "a",
  label: "Studio PC",
  origin: "https://studio.local:47100",
  fingerprint: "f".repeat(64),
  deviceId: "studio",
  checkedAt: at(-1),
  error: null,
  snapshotDigest: "d2",
  ...changes,
});
golden(
  "computerStatus",
  [
    {},
    { snapshotDigest: null },
    { snapshotDigest: "" },
    { error: "Unreachable" },
    { error: "" },
    { error: "Unreachable", enabled: false },
    { enabled: true },
  ].map((changes) => [computer(changes)]),
  evidence.computerStatus,
);
const digests = (value) => new Map(value === null ? [] : [["a", value]]);
golden(
  "latestEvidence",
  [null, "d2"].flatMap((digest) =>
    [null, "d1", "d2"].flatMap((held) =>
      [null, "d1", "d2"].map((failed) => [computer({ snapshotDigest: digest }), held, failed]),
    ),
  ),
  (one, held, failed) =>
    evidence.latestEvidence(
      one,
      new Map(held === null ? [] : [["a", { digest: held }]]),
      digests(failed),
    ),
);
golden(
  "staleEvidence",
  [
    [[computer(), computer({ id: "b", snapshotDigest: null }), computer({ id: "c" })], "d1", null],
    [[computer(), computer({ id: "c" })], null, "d2"],
    [[computer()], "d2", null],
  ],
  (all, held, failed) =>
    evidence
      .staleEvidence(all, new Map(held === null ? [] : [["a", { digest: held }]]), digests(failed))
      .map(({ id }) => id),
);
const ready = { allowed: true, appRunning: true, batch: null };
snapshots.scanning = { ...small, inventory: { ...small.inventory, evidence: scanned("scanning") } };
golden(
  "remoteUpdateHold",
  [
    [computer({ enabled: false, error: "Unreachable" }), null, "scanning", "Desk PC"],
    [computer({ error: "Unreachable" }), null, "scanning", "Desk PC"],
    [computer(), null, "scanning", "Desk PC"],
    [computer(), { allowed: false, appRunning: false, batch: null }, "scanning", "Desk PC"],
    [computer(), { ...ready, allowed: false }, "small", null],
    [computer(), { ...ready, appRunning: false }, "scanning", "Desk PC"],
    [computer(), ready, "scanning", "Desk PC"],
    [computer(), ready, "small", "Desk PC"],
    [computer({ enabled: true }), ready, null, null],
    [computer(), ready, "empty", null],
  ],
  (one, status, name, own) => remoteUpdateHold(one, status, snapshots[name] ?? null, own),
);
const identity = {
  version: 1,
  origin: "https://192.168.1.20:47101",
  fingerprint: "a".repeat(64),
  deviceId: "01234567-89ab-cdef-0123-456789abcdef",
  label: "Studio é PC",
  code: "A".repeat(43),
};
const code = (value) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const good = code(identity);
const invitations = [
  good,
  ` ${good}\n`,
  `https://192.168.1.20:47101/#pair=${good}`,
  `https://192.168.1.20:47101#pair=${good}`,
  `https://user:pw@192.168.1.20:47101/#pair=${good}`,
  `https://192.168.1.21:47101/#pair=${good}`,
  `https://192.168.1.20/#pair=${good}`,
  `https://192.168.1.20:47101/x#pair=${good}`,
  `https://192.168.1.20:47101/?a#pair=${good}`,
  `https://192.168.1.20:47101/?#pair=${good}`,
  `https://192.168.1.20:47101/#code=${good}`,
  `http://192.168.1.20:47101/#pair=${good}`,
  `https://192.168.1.20:47101/#pair=${good}%20`,
  "",
  "x",
  "not base64!",
  `${good}=`,
  "A".repeat(4097),
  "A".repeat(2049),
  code("{"),
  code("null"),
  code("[]"),
  code(`\ufeff${JSON.stringify(identity)}`),
  Buffer.from([0xff, 0xfe, 0x7b]).toString("base64url"),
  ...[
    { version: 2 },
    { version: "1" },
    { origin: "192.168.1.20:47101" },
    { origin: "https://example.com" },
    { origin: "https://8.8.8.8" },
    { origin: "http://192.168.1.20" },
    { origin: "https://192.168.1.20/x" },
    { origin: "https://0xc0.0xa8.1.20" },
    { fingerprint: "A".repeat(64) },
    { fingerprint: "a".repeat(63) },
    { deviceId: "0123456789abcdef0123456789abcdef" },
    { deviceId: "01234567-89AB-cdef-0123-456789abcdef" },
    { code: "A".repeat(42) },
    { code: "+".repeat(43) },
    { label: "" },
    { label: "a".repeat(100) },
    { label: "a".repeat(101) },
    { label: "a\nb" },
    { label: "a\u007fb" },
    { label: 5 },
    { extra: true },
    { code: undefined },
  ].map((changes) => code({ ...identity, ...changes })),
];
golden(
  "parsePairingInvitation",
  invitations.map((value) => [value]),
  contracts.parsePairingInvitation,
);
golden(
  "peerAddress",
  [
    "10.0.0.1",
    "127.0.0.1",
    "192.168.0.1",
    "192.169.0.1",
    "172.15.0.1",
    "172.16.0.1",
    "172.31.0.1",
    "172.32.0.1",
    "100.63.0.1",
    "100.64.0.1",
    "100.127.255.255",
    "100.128.0.1",
    "8.8.8.8",
    "010.0.0.1",
    "10.0.0",
    "10.0.0.256",
    "10.0.0.1.1",
    "10.0.0.x",
    " 10.0.0.1",
    "",
    "10.0.0.+1",
  ].map((value) => [value]),
  (value) => [contracts.privatePeerAddress(value), contracts.isTailscalePeerAddress(value)],
);
golden(
  "normalizePeerOrigin",
  [
    "10.0.0.1",
    "10.0.0.1:47101",
    "https://10.0.0.1:443",
    "https://10.0.0.1/",
    "10.0.0.1/x",
    "10.0.0.1?q",
    "10.0.0.1#f",
    "a@10.0.0.1",
    "http://10.0.0.1",
    "ftp://10.0.0.1",
    "example.com",
    "8.8.8.8",
    "10.1",
    "HTTPS://10.0.0.1",
    "100.100.1.1:1",
  ].map((value) => [value]),
  contracts.normalizePeerOrigin,
);
golden(
  "remotePairingFields",
  [
    ["192.168.1.20:47101", good],
    [" https://192.168.1.20:47101 ", good],
    ["192.168.1.20", good],
    ["example.com", good],
    ["192.168.1.20:47101", "x"],
  ],
  contracts.remotePairingFields,
);
const accepts = (decode) => (value) => {
  try {
    decode(value);
    return true;
  } catch {
    return false;
  }
};
const request = {
  installationId: "0123456789abcdef0123456789abcdef",
  expectedVersion: "1.0.0",
  targetVersion: "1.2.3",
};
const requests = [
  {},
  { installationId: "x" },
  { installationId: request.installationId.toUpperCase() },
  { installationId: `${request.installationId}0` },
  { expectedVersion: "" },
  { expectedVersion: "x".repeat(100) },
  { expectedVersion: "x".repeat(101) },
  ...[
    "1.2",
    "1.2.3.4",
    "1.2.3-beta",
    "1.2.3+build.5-x",
    "1.2.3+",
    "1.2.3+a+b",
    "latest",
    "^1.2.3",
    "1.2.3 --force",
    "",
    "1.2.3\n",
    "1..3",
    `1.2.${"3".repeat(96)}`,
    `1.2.${"3".repeat(97)}`,
    "１.2.3",
  ].map((targetVersion) => ({ targetVersion })),
].map((changes) => ({ ...request, ...changes }));
golden(
  "validUpdateRequest",
  requests.map((value) => [value]),
  accepts(toolUpdates.decodeGlobalToolUpdateRequest),
);
const start = {
  requestId: "01234567-89ab-cdef-0123-456789abcdef",
  clientLabel: "Desk PC",
  items: [request],
};
golden(
  "validRemoteDelivery",
  [
    { start: null, stop: true },
    { start, stop: false },
    ...[
      { requestId: "x" },
      { requestId: "-".repeat(36) },
      { clientLabel: "x".repeat(101) },
      { clientLabel: "" },
      { items: [] },
      { items: [request, requests[1]] },
    ].map((changes) => ({ start: { ...start, ...changes }, stop: false })),
    ...[{}, { requestId: "x" }, { clientLabel: "x".repeat(101) }].map((changes) => ({
      start: null,
      stop: false,
      app: { requestId: start.requestId, clientLabel: "Desk PC", ...changes },
    })),
    { start: null, stop: false, app: null },
  ].map((value) => [value]),
  accepts(toolUpdates.decodeRemoteUpdateDelivery),
);

// update-everything.ts
const pcApp = (version, state = { status: "idle" }, refusal = null) => ({
  version,
  update: state && { state, refusal },
});
const reply = (changes = {}) => ({ ...ready, app: pcApp("0.4.14"), ...changes });
snapshots.updatable = (() => {
  const { device, findings, inventory } = base.monitoring;
  // The first tool stays quiet, and the others get a rule, a warning, or no known release time.
  const item = (name, changes = {}) => ({
    ...inventory.installations.find((one) => one.manager === "npm"),
    id: name.padEnd(32, "0"),
    name,
    packageId: name,
    rootId: "b".repeat(32),
    origin: "registry",
    version: "1.0.0",
    availableVersion: "1.1.0",
    updateStatus: "available",
    ...changes,
  });
  const update = (one, changes) => ({
    ...findings.find(({ kind }) => kind === "update"),
    id: `update-${one.name}`,
    subjectId: device.id,
    name: one.name,
    packageName: one.packageId,
    installedVersion: one.version,
    availableVersion: one.availableVersion,
    source: one.source,
    publishedAt: at(-60 * 24 * 90),
    ruleId: undefined,
    ...changes,
  });
  const [plain, recent, snoozed, unknown] = ["plain", "recent", "snoozed", "unknown"].map((name) =>
    item(name),
  );
  return {
    ...small,
    device,
    inventory: {
      ...small.inventory,
      evidence: scanned("complete"),
      installations: [
        plain,
        recent,
        snoozed,
        unknown,
        item("current", { updateStatus: "current" }),
      ],
    },
    findings: [
      update(plain),
      update(recent, { publishedAt: at(-60) }),
      update(snoozed, { ruleId: "rule" }),
      update(unknown, { publishedAt: undefined }),
    ],
  };
})();
const { inventory: updatable } = snapshots.updatable;
snapshots.held = {
  ...snapshots.updatable,
  inventory: { ...updatable, installations: updatable.installations.slice(1, 3) },
};
snapshots.failedScan = {
  ...snapshots.updatable,
  inventory: { ...updatable, evidence: scanned("failed") },
};
const unknownState = { version: "0.4.14", update: { state: { status: "paused" }, refusal: null } };
const plans = [
  ["Open Versionstead on Studio PC", "updatable", reply(), "0.4.15"],
  [null, "updatable", reply(), "0.4.15"],
  [null, "failedScan", reply(), "0.4.15"],
  [null, "failedScan", reply({ app: pcApp("0.4.15") }), "0.4.15"],
  [null, "updatable", ready, "0.4.15"],
  [null, "empty", ready, "0.4.15"],
  [null, "updatable", reply({ app: pcApp("0.4.14", { status: "unsupported" }) }), "0.4.15"],
  [null, "empty", reply({ app: pcApp("0.4.14", { status: "unsupported" }) }), "0.4.15"],
  [null, "empty", reply({ app: pcApp("0.4.15", { status: "unsupported" }) }), "0.4.15"],
  [null, "empty", reply({ app: pcApp("0.4.15") }), null],
  [null, "held", reply({ app: pcApp("0.4.15") }), "0.4.15"],
  [null, "held", reply(), "0.4.15"],
  [null, null, reply({ app: pcApp("0.4.15") }), "0.4.15"],
  [null, "empty", reply({ app: unknownState }), "0.4.15"],
];
const planPc = (hold, name, status, latestVersion) =>
  everything.planPc({
    id: "studio",
    label: "Studio PC",
    local: false,
    hold,
    snapshot: snapshots[name] ?? null,
    status: toolUpdates.decodeRemoteUpdateStatus(status),
    latestVersion,
    now,
  });
golden("planPc", plans, planPc);
const batch = (status, results, stopped = false) => ({
  id: "1".repeat(36),
  status,
  stopped,
  startedAt: at(0),
  finishedAt: status === "finished" ? at(1) : null,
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
const finished = (results, stopped) => reply({ batch: batch("finished", results, stopped) });
const downloading = (percent) =>
  reply({
    app: pcApp("0.4.14", {
      status: "downloading",
      version: "0.4.15",
      percent,
      transferred: percent,
      total: 100,
    }),
  });
const downloaded = { status: "downloaded", version: "0.4.15" };
const appOnly = { ...planPc(null, "empty", reply(), "0.4.15") };
const toolsOnly = planPc(null, "updatable", reply({ app: pcApp("0.4.15") }), "0.4.15");
const both = planPc(null, "updatable", reply(), "0.4.15");
const failure = (state, refusal) => [
  appOnly,
  [
    reply({ app: pcApp("0.4.14", null) }),
    downloading(50),
    null,
    reply({ app: pcApp("0.4.14", state, refusal) }),
  ],
];
// A plan, the PC's answers (`null` is none, `[times, answer]` repeats one, and the last one lasts), and
// what refuses the start of its tools and of its app update.
const runs = [
  [
    both,
    [
      reply(),
      reply({ batch: batch("running", ["updating"]) }),
      finished(["succeeded"]),
      reply({ app: pcApp("0.4.14", null) }),
      downloading(10),
      reply({ app: pcApp("0.4.14", downloaded) }),
      null,
      null,
      reply({ app: pcApp("0.4.15", null) }),
    ],
  ],
  [both, [finished(["failed", "succeeded"]), reply({ app: pcApp("0.4.15") })]],
  [
    both,
    [
      finished(["succeeded", "failed"]),
      reply({ app: pcApp("0.4.14", { status: "error", message: "The download failed." }) }),
    ],
  ],
  [toolsOnly, [finished(["failed", "failed"])]],
  [both, [finished(["succeeded", "skipped"], true)]],
  failure({ status: "idle" }, null),
  failure({ status: "unsupported" }, null),
  failure({ status: "error", message: "The download failed." }, null),
  failure(downloaded, "Wait for the tools."),
  failure({ status: "current" }, null),
  [appOnly, [downloading(50), null]],
  [both, [reply({ batch: batch("running", ["updating"]) }), null]],
  [
    appOnly,
    [...[1, 2, 3].map((percent) => [240, downloading(percent)]), reply({ app: pcApp("0.4.15") })],
  ],
  [both, [reply()], "Studio PC has not allowed updates from this PC."],
  [appOnly, [reply()], null, "Studio PC has not allowed updates from this PC."],
];
cases.updatePc = await Promise.all(
  runs.map(async (input) => {
    const [plan, reads, toolsRefusal, appRefusal] = input;
    const answers = reads.flatMap((read) =>
      Array.isArray(read) ? Array.from({ length: read[0] }, () => read[1]) : [read],
    );
    const [stages, calls] = [[], []];
    let clock = 0;
    let index = 0;
    const order = (name, refusal) => async () => {
      calls.push(name);
      if (refusal) throw new Error(refusal);
    };
    const result = await everything.updatePc(plan, {
      read: async () => {
        calls.push("read");
        const answer = answers[Math.min(index++, answers.length - 1)];
        if (answer === null) throw new Error("unreachable");
        return answer;
      },
      startTools: order("startTools", toolsRefusal),
      startApp: order("startApp", appRefusal),
      sleep: async (ms) => void (clock += ms),
      now: () => clock,
      onStage: (stage) => stages.push(stage),
    });
    return { input, output: { ...result, stages, calls: calls.slice(0, 8), clock } };
  }),
);

// scan-timeline.ts
golden(
  "scanTimeline",
  [
    "fixture",
    "timeline",
    "overdue",
    "pausedTimeline",
    "neverScanned",
    "badAttempt",
    "zeroInterval",
    "pcOnly",
    "joined",
  ].flatMap((name) => [
    [name, true],
    [name, false],
  ]),
  named((snapshot, automatic) => {
    const result = scanTimeline(snapshot, now, () => automatic);
    // JSON leaves out an undefined project.
    return { ...result, rows: result.rows.map((row) => ({ ...row, project: undefined })) };
  }),
);

// monitoring-poll.ts, notification-history.ts and monitoring-actions.ts
golden(
  "etagRevision",
  ['"boot-2"', 'W/"boot-2"', "boot-2", null, '""', '"a"b"', '"', "", 'W/"', 'w/"a"'].map(
    (value) => [value],
  ),
  poll.etagRevision,
);
const progress = {
  revision: "boot-2",
  scanProgress: {
    active,
    queued: [{ targetId: "project", targetLabel: "Project", kind: "project" }],
  },
  notificationSummary: null,
  notificationNextAt: at(5),
};
golden(
  "snapshotRequest",
  ["boot-2", "boot-3", "", null].flatMap((etag) =>
    [progress, null].flatMap((live) => [
      [etag, live, false],
      [etag, live, true],
    ]),
  ),
  (etag, live, forced) => poll.snapshotRequest({ snapshot: small, etag }, live, forced),
);
const queued = [{ targetId: "pc", targetLabel: "This PC", kind: "pc" }];
const targets = [
  null,
  { active: null, queued: [] },
  { active, queued: [] },
  { active: { ...active, completed: 5, stage: "saving" }, queued: [] },
  { active: { ...active, targetId: "b" }, queued: [] },
  { active: { ...active, kind: "pc" }, queued: [] },
  { active, queued },
  { active, queued: [{ ...queued[0], targetLabel: "x" }] },
  { active, queued: [{ ...queued[0], kind: "project" }] },
];
golden(
  "sameScanTargets",
  targets.flatMap((a) => targets.map((b) => [a, b])),
  poll.sameScanTargets,
);
golden(
  "withProgress",
  [
    ["small", progress],
    ["paused", { ...progress, notificationSummary: base.monitoring.notificationSummary ?? null }],
  ],
  named((snapshot, live) => {
    const { scanProgress, notificationSummary, notificationNextAt } = poll.withProgress(
      snapshot,
      live,
    );
    return { scanProgress, notificationSummary, notificationNextAt };
  }),
);
golden(
  "notificationHistory",
  [
    [[], ["a", "b", "a"]],
    [null, ["a"]],
    [
      [{}, null, 4, "", "x".repeat(201), "valid", "valid"],
      ["valid", "x"],
    ],
    [Array.from({ length: 250 }, (_, index) => `batch-${index}`), ["batch-1", "batch-249", "new"]],
    [["a", ...Array.from({ length: 199 }, () => "b")], ["a"]],
  ],
  (value, ids) => {
    const history = new NotificationHistory(value);
    return [ids.map((id) => history.remember(id)), history.read()];
  },
);
const { actionKeys } = actions;
golden("actionKeys", [["one"]], (id) => [
  actionKeys.session,
  actionKeys.addProject,
  actionKeys.cancelScan,
  actionKeys.sharing,
  actionKeys.invitation,
  actionKeys.update,
  actionKeys.scan("pc"),
  actionKeys.scan("projects", id),
  ...[
    "removeProject",
    "projectMode",
    "findingRule",
    "setting",
    "preference",
    "provider",
    "client",
    "environment",
  ].map((name) => actionKeys[name](id)),
]);
golden(
  "settled",
  [
    [["scan:all", "setting:paused", "scan:all"], "scan:all"],
    [["setting:paused"], "scan:all"],
    [[], "x"],
  ],
  actions.settled,
);

// palette-items.ts
golden(
  "paletteItems",
  [
    ...[
      "",
      " ",
      "scan interval",
      "lodash app",
      "inner-helper",
      "typescript",
      "broken",
      "scan broken",
      "pc",
      "welcome",
      "DARK",
      "orchid",
      "theme",
      "login",
      "cancel",
      "a",
      "Settings",
      "scan  this",
      "pause",
      "nothing at all",
    ].flatMap((query) => [
      ["small", query, true, false],
      ["small", query, false, true],
    ]),
    ["empty", "", true, true],
    ["empty", "scan", true, true],
    ["paused", "", true, true],
    ["paused", "resume", true, true],
    ["older", "", true, true],
    ["gaps", "", true, true],
    ["many", "project", true, true],
    ["many", "scan project 5", true, true],
    ["twins", "twin", true, true],
    ["twins", "twin (2", true, true],
    ["twins", "lodash twin", true, true],
    ["twins", "react", true, true],
    ["twins", "left", true, true],
    ["twins", "solo", true, true],
    ["fixture", "", true, true],
    ["fixture", "re", true, true],
    ["fixture", "e", true, true],
    ["fixture", "update", true, true],
    ...["ghsa", "GH", "vite-0001", "ghsa vite", "ghsa-express", "undo", "logs"].map((query) => [
      "fixture",
      query,
      true,
      true,
    ]),
    ["exported", "ghsa_x~y", true, true],
    [null, "", true, true],
    [null, "projects", true, true],
  ],
  (name, query, connected, desktop) =>
    palette.paletteItems(snapshots[name] ?? null, query, connected, desktop ? desktopRows : []),
);
golden(
  "paletteKey",
  ["ArrowDown", "ArrowUp", "Enter", "a"].flatMap((key) => [
    [key, false, 0, 3, false],
    [key, false, 2, 3, true],
    [key, true, 1, 3, false],
    [key, false, 5, 3, false],
    [key, false, 0, 0, false],
  ]),
  palette.paletteKey,
);
golden("resultsNotice", [[0], [1], [12]], palette.resultsNotice);

// exports.ts
golden(
  "plainText",
  [invisible, hostile, "  a   日本  b ", "", "a\u3000b\u00a0c\u1680d", "\u{1f3f4}\u{e0067}"].map(
    (value) => [value],
  ),
  exporting.plainText,
);
golden(
  "csvCell",
  [
    "=1+1",
    "+cmd",
    "-2",
    "@SUM(A1)",
    "\t=1",
    "\r\n@x",
    'say "hi", ok',
    "plain",
    "",
    "＝1",
    "＋1",
    "－1",
    "＠1",
    "'=1",
    "\u200b=1",
  ].map((value) => [value]),
  exporting.csvCell,
);
golden(
  "choiceScope",
  ["all", "pc", "project:a:b", "project:", "other"].map((value) => [value]),
  (choice) => exporting.scopeChoice(exporting.choiceScope(choice)),
);
const projectScope = (id) => `project:${id}`;
golden(
  "exportFindings",
  ["markdown", "csv", "json"].flatMap((format) => [
    ...["fixture", "exported", "hostile", "small"].flatMap((name) => [
      [name, "all", format],
      [name, "pc", format],
    ]),
    ...["storefront", "billing", "remote", "unsafe", "failed", "gone"].map((id) => [
      "exported",
      projectScope(id),
      format,
    ]),
    ["hostile", projectScope("hostile"), format],
  ]),
  named((snapshot, choice, format) => {
    const file = exporting.exportFindings(
      snapshot,
      exporting.choiceScope(choice),
      format,
      generatedAt,
    );
    return { file, copied: exporting.copyableText(file) === file.text };
  }),
);

const previous = (() => {
  try {
    return JSON.parse(readFileSync(target, "utf8")).cases.tokens;
  } catch {
    return null;
  }
})();
cases.tokens = process.env.CHROME ? chromiumTokens(process.env.CHROME) : previous;
if (!cases.tokens) throw new Error("Set CHROME to a Chrome binary: no colours are recorded yet.");

/** The stylesheet's own colour variables, as Chromium paints them for each palette and contrast. */
function chromiumTokens(chrome) {
  const css = readFileSync(new URL("../../web/src/index.css", import.meta.url), "utf8");
  const root = /\n:root \{[\s\S]*?\n\}/.exec(css)[0];
  const names = Object.fromEntries(
    [
      .../@theme inline \{([\s\S]*?)\n\}/.exec(css)[1].matchAll(/--color-([\w-]+):\s*([^;]+);/g),
    ].map(([, name, value]) => [name, value]),
  );
  Object.assign(names, {
    "muted-glass": "var(--muted-glass)",
    "control-border": "var(--control-border)",
    sidebar: "var(--sidebar)",
    "primary-soft": "var(--accent-soft)",
    "destructive-soft": "var(--error-soft)",
    "success-soft": "var(--success-soft)",
    "warning-soft": "var(--warning-soft)",
    "info-soft": "var(--info-soft)",
    link: "var(--link)",
    "code-background": "var(--code-background)",
    "code-foreground": "var(--code-foreground)",
  });
  for (const alias of ["warning-surface", "placeholder", "icon-muted", "secondary-label"])
    delete names[alias];
  const inputs = builtInThemes.flatMap((builtIn) =>
    ["light", "dark"].flatMap((mode) =>
      [100, 50, 75, 130, 200].map((contrast) => ({
        input: [builtIn.id, mode, contrast],
        variables: appearance.appearanceVariables(
          builtIn[mode],
          { ...appearance.defaultAppearance, contrast },
          mode,
        ),
      })),
    ),
  );
  const page = `<!doctype html><style>${root}</style><body><script>
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const byte = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255);
    const read = (text) => {
      const srgb = /^color\\(srgb ([^)]*)\\)$/.exec(text);
      if (srgb) return srgb[1].replace("/ ", "").split(" ").map(Number).map(byte);
      canvas.fillStyle = text;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data];
    };
    const hex = (all) => "#" + (all[3] === 255 ? all.slice(0, 3) : all).map((v) => v.toString(16).padStart(2, "0")).join("");
    const box = document.body.appendChild(document.createElement("i"));
    const results = ${JSON.stringify(inputs)}.map(({ input, variables }) => {
      document.documentElement.style.cssText = "color-scheme:" + input[1];
      for (const [name, value] of Object.entries(variables)) document.documentElement.style.setProperty(name, value);
      return { input, output: Object.fromEntries(Object.entries(${JSON.stringify(names)}).map(([name, value]) => {
        box.style.backgroundColor = value;
        return [name.replace(/-(.)/g, (_, c) => c.toUpperCase()), hex(read(getComputedStyle(box).backgroundColor))];
      })) };
    });
    document.body.textContent = JSON.stringify(results);
  </script>`;
  const folder = mkdtempSync(join(tmpdir(), "versionstead-colours-"));
  try {
    writeFileSync(join(folder, "page.html"), page);
    const dom = execFileSync(
      chrome,
      [
        "--headless",
        "--disable-gpu",
        "--force-color-profile=srgb",
        `--user-data-dir=${folder}/profile`,
        "--dump-dom",
        `file://${folder}/page.html`,
      ],
      {
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 16 << 20,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return JSON.parse(/<body>([\s\S]*)<\/body>/.exec(dom)[1]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

writeFileSync(target, `${JSON.stringify({ snapshots, cases }, null, 1)}\n`);
