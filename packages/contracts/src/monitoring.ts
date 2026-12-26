import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  ProjectIcon,
  ProjectActions,
  ProjectChanges,
  ProjectSchedule,
} from "./project-settings.ts";

export const EvidenceStatus = Schema.Literals([
  "not-scanned",
  "scanning",
  "complete",
  "partial",
  "failed",
  "unsupported",
]);
const NullableString = Schema.NullOr(Schema.String);
export const ScanEvidence = Schema.Struct({
  status: EvidenceStatus,
  lastAttempt: NullableString,
  lastSuccess: NullableString,
  /** The success before `lastSuccess`; null when that was the first; absent in evidence saved before Wave 4. */
  previousSuccess: Schema.optional(NullableString),
  /** The target's first success: its baseline, whose findings are not news. Absent when that scan ran on an older build. */
  firstSuccess: Schema.optional(Schema.String),
  coverage: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
});
export type ScanEvidence = typeof ScanEvidence.Type;

export const GlobalToolSource = Schema.Struct({
  manager: Schema.Literals(["npm", "bun"]),
  status: Schema.Literals(["detected", "not-installed", "unavailable"]),
  version: NullableString,
  root: NullableString,
  registry: Schema.Literals(["public", "unsupported", "unknown"]),
  blockedScopes: Schema.Array(Schema.String),
  checkedAt: NullableString,
  error: NullableString,
  /** npm source only: the version of the Node.js first on the owner's PATH when sources were discovered. */
  nodeVersion: Schema.optional(NullableString),
});
export type GlobalToolSource = typeof GlobalToolSource.Type;

export const VendorTool = Schema.Literals(["claude", "codex", "antigravity"]);
export type VendorTool = typeof VendorTool.Type;
/** The AI coding CLIs found where their vendors' own installers put them, and each one's update command. */
export const vendorTools: Record<VendorTool, { name: string; source: string; command: string }> = {
  claude: { name: "Claude Code", source: "Claude installer", command: "claude update" },
  codex: { name: "Codex", source: "Codex installer", command: "codex update" },
  antigravity: { name: "Antigravity", source: "Antigravity installer", command: "agy update" },
};

const SystemUpdater = Schema.Literals(["pacman", "omarchy"]);
export type SystemUpdater = typeof SystemUpdater.Type;
/** The owner's command that updates the whole system: Arch does not support updating one package alone. */
export const systemUpdaters: Record<SystemUpdater, string> = {
  pacman: "sudo pacman -Syu",
  omarchy: "omarchy update",
};

const PackageCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PackageText = Schema.String.check(Schema.isMaxLength(255));
/**
 * What a PC's system package manager reports: how many packages it installed, and the updates its
 * package lists hold. The packages themselves are not listed, and no advisory source is asked.
 */
export const SystemPackages = Schema.Struct({
  updater: SystemUpdater,
  installed: PackageCount,
  /** Installed from outside the repositories (the AUR, a local build): no list to compare them with. */
  foreign: PackageCount,
  /** Updates the PC's own settings hold back, so the system update skips them. */
  held: PackageCount,
  updates: Schema.Array(
    Schema.Struct({ name: PackageText, installed: PackageText, available: PackageText }),
  ).check(Schema.isMaxLength(5000)),
  /** When the package lists the updates were compared with were refreshed; null when unknown. */
  listsCheckedAt: NullableString,
  /** The scan refreshed its own copy of the lists; otherwise they are as old as the PC's last refresh. */
  refreshed: Schema.Boolean,
});
export type SystemPackages = typeof SystemPackages.Type;

export const Installation = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  source: Schema.String,
  scope: Schema.Literals(["machine", "user", "unknown"]),
  channel: Schema.String,
  packageId: Schema.optional(Schema.String),
  manager: Schema.optional(Schema.Literals(["npm", "bun", "pnpm"])),
  /** Set instead of `manager` and `packageId`; `origin` is then absent only if the vendor's installer made it. */
  vendor: Schema.optional(VendorTool),
  /**
   * The system package that owns a tool found in npm's global location, or an AI CLI found on the
   * search path. Its versions come from the system's repositories. For an npm tool `origin` is then
   * absent, so nothing offers to replace its files through npm; a `vendor` row keeps its `origin`,
   * so its vendor's updater is never offered either.
   */
  system: Schema.optional(Schema.Struct({ package: Schema.String, updater: SystemUpdater })),
  rootId: Schema.optional(Schema.String),
  origin: Schema.optional(Schema.Literals(["registry", "local", "unknown"])),
  updateCheckedAt: Schema.optional(NullableString),
  availableVersion: NullableString,
  updateStatus: Schema.Literals(["unknown", "current", "available"]),
});
export type Installation = typeof Installation.Type;

/** The package managers whose global tools are listed, as their makers write them. */
export const globalManagerNames = { npm: "npm", bun: "Bun", pnpm: "pnpm" } as const;
/**
 * Whether the desktop app can run this manager's global updates itself.
 * shortcut: pnpm's global tools are read from its lockfiles without running pnpm and get a command
 * to copy; add a pnpm runner (and its owner-session discovery) when updating them in the app is wanted.
 */
export const appUpdatesManager = (manager: Installation["manager"]): manager is "npm" | "bun" =>
  manager === "npm" || manager === "bun";

/** Whether a vendor's own install has an update its updater may run; another copy never does. */
export const vendorUpdatable = (item: Installation) =>
  Boolean(item.vendor && item.rootId && item.availableVersion) &&
  item.updateStatus === "available" &&
  item.origin === undefined;

export const Dependency = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  packageName: Schema.String,
  requested: NullableString,
  requestedRange: Schema.optional(NullableString),
  resolved: NullableString,
  origin: Schema.Literals(["registry", "workspace", "git", "local", "unknown"]),
  role: Schema.Literals(["production", "development", "optional", "transitive"]),
  importer: Schema.String,
  availableVersion: NullableString,
  latestVersion: NullableString,
  versionSource: Schema.optional(Schema.String),
  versionStatus: Schema.optional(
    Schema.Literals(["not-checked", "checked", "failed", "unsupported"]),
  ),
  advisoryStatus: Schema.Literals(["not-checked", "checked", "failed", "unsupported"]),
  advisoryIds: Schema.Array(Schema.String),
  /**
   * What the lockfile itself records for this package, indirect ones included: its publisher's
   * deprecation message, that installing it runs a script, and its license. Absent when the
   * lockfile records none (pnpm records only the deprecation, Bun nothing): absent is unknown.
   */
  deprecated: Schema.optional(Schema.String.check(Schema.isMaxLength(300))),
  installScript: Schema.optional(Schema.Literal(true)),
  license: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
});
export type Dependency = typeof Dependency.Type;

/**
 * A project as deps.dev names it, `github.com/owner/repo` or `gitlab.com/group[/subgroup]/project`,
 * made of plain path parts only, so `https://` in front of it is that repository's page.
 */
export const isSourceRepository = (value: string) =>
  value.length <= 200 &&
  /^(?:github\.com\/[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*|gitlab\.com(?:\/[A-Za-z0-9][\w.-]*){2,})$/.test(
    value,
  );
export const Project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  icon: Schema.optional(Schema.NullOr(ProjectIcon)),
  actions: Schema.optional(ProjectActions),
  path: Schema.String,
  mode: Schema.Literals(["maintained", "watch"]),
  /** Its own automatic scans; absent follows the interval shared by all projects. */
  schedule: Schema.optional(ProjectSchedule),
  /** Kept at the top of the Projects list by its owner; absent when not pinned. */
  pinned: Schema.optional(Schema.Literal(true)),
  packageManager: Schema.Literals(["npm", "pnpm", "bun", "yarn", "unknown"]),
  /** pnpm only: the lockfile lists workspace packages besides the root, so a command at the root needs -w. */
  pnpmWorkspace: Schema.optional(Schema.Boolean),
  manifestPath: NullableString,
  lockfilePath: NullableString,
  inputFingerprint: Schema.optional(NullableString),
  repository: Schema.optional(
    Schema.Struct({
      provider: Schema.Literals(["github", "gitlab"]),
      /** The provider account it is read with: absent for the first, 2 for the second. */
      slot: Schema.optional(Schema.Literal(2)),
      repositoryId: Schema.String,
      name: Schema.String,
      ref: Schema.String,
      commit: NullableString,
      url: Schema.String,
      /** The folder inside the repository that holds the project; absent for the repository root. */
      directory: Schema.optional(Schema.String),
    }),
  ),
  git: Schema.optional(
    Schema.Struct({ branch: NullableString, commit: NullableString, dirty: Schema.Boolean }),
  ),
  evidence: ScanEvidence,
  dependencies: Schema.Array(Dependency),
  createdAt: Schema.String,
});
export type Project = typeof Project.Type;

const knownFindingKinds = ["update", "advisory", "coverage", "lifecycle"] as const;
const isKnownFindingKind = (kind: string): kind is (typeof knownFindingKinds)[number] =>
  (knownFindingKinds as readonly string[]).includes(kind);
/**
 * A finding's kind. A kind a newer Versionstead adds decodes as "other" and renders generically, so
 * newer evidence never fails a whole snapshot; a non-string or oversized kind is still invalid, and
 * every other field keeps its strict validation.
 */
export const FindingKind = Schema.String.check(Schema.isMaxLength(50)).pipe(
  Schema.decodeTo(
    Schema.Literals(["update", "advisory", "coverage", "lifecycle", "other"]),
    SchemaTransformation.transform({
      decode: (kind: string) => (isKnownFindingKind(kind) ? kind : "other"),
      encode: (kind: string) => kind,
    }),
  ),
);
export const Finding = Schema.Struct({
  id: Schema.String,
  kind: FindingKind,
  subjectId: Schema.String,
  subjectLabel: Schema.String,
  name: Schema.String,
  packageName: NullableString,
  installedVersion: NullableString,
  availableVersion: NullableString,
  severity: Schema.Literals(["info", "low", "moderate", "high", "critical", "unknown"]),
  source: Schema.String,
  description: Schema.String,
  advisoryUrl: NullableString,
  detectedAt: Schema.String,
  /**
   * Update findings that continue an earlier one for the same installed version, so `detectedAt` is
   * when the package was first seen outdated: when this candidate version was first seen. Absent
   * when that is `detectedAt`.
   */
  candidateSeenAt: Schema.optional(Schema.String),
  lastSeenAt: Schema.String,
  /** Lifecycle findings: the YYYY-MM-DD day the support change takes effect, when announced. */
  effectiveDate: Schema.optional(Schema.String),
  /** Update findings: true when the candidate adds an install script the installed version lacks; absent when never checked. */
  installScript: Schema.optional(Schema.Boolean),
  /** Update findings: the publisher's message when the candidate version is deprecated; null when it is not; absent when never checked. */
  candidateDeprecated: Schema.optional(NullableString),
  /** Update findings: the Node.js range (`engines.node`) the candidate version declares; null when it declares none that can be read; absent when never checked. */
  candidateNode: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(100)))),
  /**
   * Update findings: the declared or installed Node.js that `candidateNode` leaves out, as text
   * ("20.11.1 (.nvmrc)"). Absent when none is known to be left out, which is not a claim that the
   * candidate runs on the Node.js in use.
   */
  candidateNodeConflict: Schema.optional(Schema.String.check(Schema.isMaxLength(300))),
  /** Update findings: OSV ids of known advisories that affect the candidate version itself; empty when checked and none; absent when never checked. */
  candidateAdvisories: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(150))).check(Schema.isMaxLength(200)),
  ),
  /**
   * Project update findings whose latest release is newer than the candidate, which Include major
   * updates would install instead: that release, when this PC first saw it, when it was published
   * (deps.dev) and the OSV ids of its known advisories. A missing fact is unknown, never "none".
   */
  latest: Schema.optional(
    Schema.Struct({
      version: Schema.String.check(Schema.isMaxLength(256)),
      firstSeenAt: Schema.String,
      publishedAt: Schema.optional(Schema.String),
      advisories: Schema.optional(
        Schema.Array(Schema.String.check(Schema.isMaxLength(150))).check(Schema.isMaxLength(200)),
      ),
    }),
  ),
  /** Update findings: when the candidate was published, from deps.dev; absent when unknown. */
  publishedAt: Schema.optional(Schema.String),
  /** Update findings: the candidate's declared licenses (SPDX), from deps.dev; absent when unknown. */
  license: Schema.optional(Schema.String),
  /** Update findings: present when deps.dev reports verified provenance for the candidate; absent is unknown, not unattested. */
  provenance: Schema.optional(Schema.Literal(true)),
  /**
   * Update findings: the same deps.dev facts for the installed version, to compare with the
   * candidate's. A missing fact is unknown, and the whole is absent when none is known.
   */
  installedRelease: Schema.optional(
    Schema.Struct({
      publishedAt: Schema.optional(Schema.String),
      license: Schema.optional(Schema.String),
      provenance: Schema.optional(Schema.Literal(true)),
    }),
  ),
  /**
   * Update findings: the source repository deps.dev relates to the candidate, where its releases or
   * changelog say what changed. The package's own metadata usually names it, so it is not verified.
   * Absent when unknown.
   */
  sourceRepository: Schema.optional(
    Schema.String.check(
      Schema.makeFilter(isSourceRepository, { expected: "a GitHub or GitLab project" }),
    ),
  ),
  /** Advisory findings: the record's other IDs, such as its CVE number. Absent when it lists none or was not read. */
  aliases: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(20)),
  ),
  /** Advisory findings: when the advisory was published and last changed, from its record. */
  advisoryPublishedAt: Schema.optional(Schema.String),
  advisoryModifiedAt: Schema.optional(Schema.String),
  /** Advisory findings: the record's CVSS vector, with the base score where it is version 3. */
  cvss: Schema.optional(
    Schema.Struct({
      vector: Schema.String.check(Schema.isMaxLength(200)),
      score: Schema.optional(Schema.Number),
    }),
  ),
  /**
   * Advisory findings: the day CISA added one of the advisory's CVE numbers to its list of
   * vulnerabilities known to be exploited. Absent when it is not listed or the list was not read.
   */
  knownExploitedSince: Schema.optional(Schema.String.check(Schema.isMaxLength(10))),
  /**
   * Project advisory findings: true when every declaration that leads to this copy, its own
   * included, is a development dependency; false when one is shipped. Absent when not traced.
   */
  developmentOnly: Schema.optional(Schema.Boolean),
  /**
   * Advisory findings in a package only other packages bring in: the packages the project declares
   * that lead to it (at most five named, all counted). Absent when the lockfile was not traced.
   */
  broughtInBy: Schema.optional(
    Schema.Struct({
      names: Schema.Array(Schema.String.check(Schema.isMaxLength(214))).check(
        Schema.isMaxLength(5),
      ),
      total: Schema.Number,
    }),
  ),
  /**
   * Advisory findings in such a package: whether every package that depends on this copy accepts
   * the listed fix, so refreshing the lockfile reaches it. Absent when unknown: no listed fix, or a
   * lockfile that records no ranges (pnpm).
   */
  refreshReachesFix: Schema.optional(Schema.Boolean),
  /**
   * Advisory findings a repository's provider reported (GitHub Dependabot alerts): the manifests the
   * provider names, as one line. Such a finding has no installed version, and its package may
   * belong to a package manager this app does not parse.
   */
  manifestPath: Schema.optional(Schema.String.check(Schema.isMaxLength(300))),
  /** Set in snapshots while a snooze or ignore rule hides this finding; never stored. */
  ruleId: Schema.optional(Schema.String),
});
export type Finding = typeof Finding.Type;

/**
 * What widens a rule made from an update finding to other updates: the packages whose name matches
 * (a name where * stands for any run of characters, such as `@types/*`), one size of update or
 * every size, and the rule's own target or every project and This PC.
 */
export const RulePattern = Schema.Struct({
  packages: Schema.String.check(Schema.isMaxLength(214)),
  level: Schema.optional(Schema.Literals(["major", "minor", "patch"])),
  everywhere: Schema.optional(Schema.Boolean),
});
/** A snooze or ignore rule: the finding's subject, package (or name), and kind, plus the identity that must not change. */
export const FindingRule = Schema.Struct({
  id: Schema.String,
  scope: Schema.Struct({
    subjectId: Schema.String,
    kind: Finding.fields.kind,
    packageName: Schema.String,
    /** An advisory's identity, a digest of an incomplete check's text, a lifecycle severity, or an unknown kind's finding id. */
    detail: Schema.optional(Schema.String),
    /** An advisory's severity when the rule was made; the advisory shows again once it is rated higher. */
    severity: Schema.optional(Finding.fields.severity),
  }),
  /** Present on a rule by pattern, which hides every update it covers and stays while it hides none. */
  pattern: Schema.optional(RulePattern),
  mode: Schema.Literals(["snooze", "ignore"]),
  until: Schema.optional(Schema.String),
  untilVersion: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  createdAt: Schema.String,
});
export type FindingRule = typeof FindingRule.Type;
export const decodeFindingRule = Schema.decodeUnknownSync(FindingRule);

/** A finding a later successful check stopped reporting; kept 30 days, at most 500. */
export const ResolvedFinding = Schema.Struct({ ...Finding.fields, resolvedAt: Schema.String });
export type ResolvedFinding = typeof ResolvedFinding.Type;

export const ScanRecord = Schema.Struct({
  id: Schema.String,
  targetId: Schema.String,
  targetLabel: Schema.String,
  inputFingerprint: Schema.optional(NullableString),
  kind: Schema.Literals(["pc", "project"]),
  startedAt: Schema.String,
  finishedAt: NullableString,
  status: EvidenceStatus,
  coverage: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
  /** True when the owner cancelled this attempt; its errors then read "Cancelled by you". */
  cancelled: Schema.optional(Schema.Boolean),
  /** Who started it: the owner, or the schedule (also after a lockfile change). Absent on older records. */
  trigger: Schema.optional(Schema.Literals(["manual", "automatic"])),
  /** The paired PC that asked for this attempt through Network access; absent when the owner did. */
  requestedBy: Schema.optional(Schema.String),
  /**
   * The target's findings once this attempt saved its results, coverage gaps left out: how many
   * are open, how many of those are new, and how many it found resolved. Absent on older records
   * and on an attempt that saved none.
   */
  findings: Schema.optional(
    Schema.Struct({
      open: Schema.Number,
      opened: Schema.Number,
      resolved: Schema.Number,
      /** The project has packages and none could be checked, so "none open" says nothing about them. */
      nothingChecked: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type ScanRecord = typeof ScanRecord.Type;

export const PendingNotification = Schema.Struct({
  id: Schema.String,
  findingId: Schema.String,
  title: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  deliveredAt: NullableString,
});
export type PendingNotification = typeof PendingNotification.Type;

export const ScanTarget = Schema.Struct({
  targetId: Schema.String,
  targetLabel: Schema.String,
  kind: Schema.Literals(["pc", "project"]),
});
export type ScanTarget = typeof ScanTarget.Type;
export const ScanStage = Schema.Literals([
  "inventory",
  "pc-updates",
  "project-inputs",
  "advisories",
  "advisory-details",
  "native-versions",
  "versions",
  "release-facts",
  "saving",
]);
export const ActiveScan = Schema.Struct({
  ...ScanTarget.fields,
  scanId: Schema.String,
  stage: ScanStage,
  completed: Schema.NullOr(Schema.Number),
  total: Schema.NullOr(Schema.Number),
  startedAt: Schema.String,
  updatedAt: Schema.String,
  /** True once the scan has started writing evidence; from then on it cannot be cancelled. */
  writing: Schema.optional(Schema.Boolean),
});
export type ActiveScan = typeof ActiveScan.Type;
export const ScanProgress = Schema.Struct({
  active: Schema.NullOr(ActiveScan),
  queued: Schema.Array(ScanTarget),
});
export type ScanProgress = typeof ScanProgress.Type;

export const NotificationSummary = Schema.Struct({
  id: Schema.String,
  updateCount: Schema.Number,
  newUpdateCount: Schema.Number,
  projectCount: Schema.Number,
  pcCount: Schema.Number,
  advisoryCount: Schema.Number,
  newAdvisoryCount: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  filter: Schema.Literals(["updates", "advisories", "all"]),
  /** New runtimes that have reached end of life, when the owner asked to hear of them. */
  endOfLifeCount: Schema.optional(Schema.Number),
  /** The worst new advisory, which the title names: what a click opens and how urgent it is. Absent without one, and from older coordinators. */
  worst: Schema.optional(
    Schema.Struct({
      findingId: Schema.String.check(Schema.isMaxLength(200)),
      severity: Schema.Literals(["info", "low", "moderate", "high", "critical", "unknown"]),
    }),
  ),
  /** True while quiet hours hold the native notification; in-app summaries ignore it. */
  quiet: Schema.optional(Schema.Boolean),
});
export type NotificationSummary = typeof NotificationSummary.Type;

const ReleaseCooldownDays = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30 }));
export const notificationScopes = ["all", "advisories", "high-advisories"] as const;
const NotificationScope = Schema.Literals(notificationScopes);
const hourMinute = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Whether `value` is a local `HH:MM` time, as the settings schema reads it; the coordinator and the settings page share this check. */
export const isHourMinute = (value: unknown): value is string =>
  typeof value === "string" && hourMinute.test(value);
const HourMinute = Schema.String.check(Schema.isPattern(hourMinute));
/** A local time window in which native notifications wait; it may cross midnight. */
export const QuietHours = Schema.Struct({ start: HourMinute, end: HourMinute });
export const MonitoringSettings = Schema.Struct({
  paused: Schema.Boolean,
  pcIntervalMinutes: Schema.Number,
  projectIntervalMinutes: Schema.Number,
  notifyNewFindings: Schema.Boolean,
  /** Days before a new release is old enough to install without a question; 0 turns the cooldown off. */
  releaseCooldownDays: Schema.optional(ReleaseCooldownDays),
  /** Whether update candidates are looked up on deps.dev. */
  useDepsDev: Schema.optional(Schema.Boolean),
  /**
   * Which new findings notify: every update and advisory, advisories only, or high and critical
   * advisories, which also takes advisories without a rating.
   */
  notificationScope: Schema.optional(NotificationScope),
  /** Whether new findings in watch-only projects notify; off by default. */
  notifyWatchOnly: Schema.optional(Schema.Boolean),
  /** Whether a runtime that has reached end of life notifies; off by default. */
  notifyEndOfLife: Schema.optional(Schema.Boolean),
  /** Local quiet hours for native notifications; null when unset. */
  quietHours: Schema.optional(Schema.NullOr(QuietHours)),
  /** Local HH:MM of the daily digest; null delivers after each scan cycle. */
  digestAt: Schema.optional(Schema.NullOr(HourMinute)),
  /** Findings detected up to this time are ones the owner marked as seen; absent until first used. */
  reviewedAt: Schema.optional(Schema.String),
});
export type MonitoringSettings = typeof MonitoringSettings.Type;

/** This PC: `label` starts as the host name and is the owner's to change; `id` never changes. */
export const Device = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  platform: Schema.String,
});
export const decodeDevice = Schema.decodeUnknownSync(Device);
export const RenameDevice = Schema.Struct({ label: Schema.String.check(Schema.isMaxLength(400)) });
export const MonitoringSnapshot = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  // Forward-compatible feature marker so newer coordinators (v11+) do not break older local readers.
  features: Schema.optional(
    Schema.String.check(Schema.isPattern(/^settings-repositories-connections-v[1-9]\d{0,3}$/)),
  ),
  runtime: Schema.Struct({
    startedAt: Schema.String,
    mode: Schema.Literals(["interactive", "background"]),
    host: Schema.Literals(["session", "boot-task", "unconfigured"]),
    platform: Schema.String,
    // Absent in snapshots from older coordinators.
    packaged: Schema.optional(Schema.Boolean),
    nextScanAt: NullableString,
  }),
  device: Device,
  settings: MonitoringSettings,
  inventory: Schema.Struct({
    collector: Schema.optional(Schema.Literal("npm-bun-global-v1")),
    managers: Schema.optional(Schema.Array(GlobalToolSource)),
    evidence: ScanEvidence,
    updateEvidence: Schema.optional(ScanEvidence),
    installations: Schema.Array(Installation),
    /** Absent where the PC has no supported system package manager, or before its first read. */
    system: Schema.optional(SystemPackages),
  }),
  projects: Schema.Array(Project),
  findings: Schema.Array(Finding),
  findingRules: Schema.optional(Schema.Array(FindingRule).check(Schema.isMaxLength(500))),
  resolvedFindings: Schema.optional(Schema.Array(ResolvedFinding).check(Schema.isMaxLength(500))),
  history: Schema.Array(ScanRecord),
  notifications: Schema.Array(PendingNotification),
  /** Pending events whose findings may notify now, whatever the timing; others wait outside any summary. Older coordinators omit it. */
  notificationsWaiting: Schema.optional(Schema.Number),
  notificationSummary: Schema.optional(Schema.NullOr(NotificationSummary)),
  notificationNextAt: Schema.optional(NullableString),
  scanProgress: Schema.optional(ScanProgress),
});
export type MonitoringSnapshot = typeof MonitoringSnapshot.Type;

/** The marker this build's coordinator serves as `features`. Raised when the interface needs more. */
export const monitoringFeatures = "settings-repositories-connections-v11";

/** Whether the coordinator that served `snapshot` is this build, not an older one still running. */
export const currentBuild = (snapshot: MonitoringSnapshot) =>
  snapshot.scanProgress !== undefined &&
  snapshot.features === monitoringFeatures &&
  snapshot.inventory.collector === "npm-bun-global-v1";
export const decodeMonitoringSnapshot = Schema.decodeUnknownSync(MonitoringSnapshot);
/** What the tray says needs attention: packages to fix now, and targets not fully checked. */
export const AttentionCounts = Schema.Struct({
  fixable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  incomplete: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type AttentionCounts = typeof AttentionCounts.Type;
// Live fields read without the snapshot; `revision` is the snapshot's ETag value. The settings are
// durable, but carried here so the tray needs no snapshot for them; builds before v8 omit them, and
// builds before the tray showed counts omit `attention`.
export const MonitoringProgress = Schema.Struct({
  revision: Schema.String,
  settings: Schema.optional(MonitoringSettings),
  attention: Schema.optional(AttentionCounts),
  scanProgress: ScanProgress,
  /** When a scan last saved its results (complete or partial); null before the first. Absent from older coordinators. */
  lastScanAt: Schema.optional(NullableString),
  notificationSummary: Schema.NullOr(NotificationSummary),
  notificationNextAt: NullableString,
  /**
   * The newer Versionstead release on offer, and whether quiet hours hold its native notification.
   * Null when there is none or the owner skipped it; absent from older coordinators.
   */
  appRelease: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        version: Schema.String.check(Schema.isMaxLength(100)),
        quiet: Schema.Boolean,
      }),
    ),
  ),
});
export type MonitoringProgress = typeof MonitoringProgress.Type;
export const decodeMonitoringProgress = Schema.decodeUnknownSync(MonitoringProgress);
export const decodeProject = Schema.decodeUnknownSync(Project);
export const decodeMonitoringSettings = Schema.decodeUnknownSync(MonitoringSettings);
export const AcceptedResponse = Schema.Struct({ accepted: Schema.Literal(true) });
export const decodeAcceptedResponse = Schema.decodeUnknownSync(AcceptedResponse);

export const AddProject = Schema.Struct({
  path: Schema.String,
  mode: Schema.Literals(["maintained", "watch"]),
});
/** How many projects one coordinator monitors. */
export const maxProjects = 50;
export const FindProjects = Schema.Struct({ path: Schema.String });

export const CheckFolder = Schema.Struct({ path: Schema.String.check(Schema.isMaxLength(4096)) });
const Declared = Schema.Struct({
  importer: Dependency.fields.importer,
  role: Dependency.fields.role,
  requested: Dependency.fields.requested,
  /** Run in the folder: adds this declaration at the highest fixed version listed. Absent when no safe command can be built. */
  command: Schema.optional(Schema.String),
});
/**
 * One read of a folder nobody selected: its manifest and lockfile, with what the public sources say
 * about them now. Nothing of it is stored, and the owner's snoozes and ignores do not apply to it.
 */
export const FolderCheck = Schema.Struct({
  path: Schema.String,
  packageManager: Project.fields.packageManager,
  checkedAt: Schema.String,
  /** Resolved packages, one for each workspace that uses one, and how many of them have no completed check. */
  packages: Schema.Struct({
    total: Schema.Number,
    advisoriesUnchecked: Schema.Number,
    versionsUnchecked: Schema.Number,
  }),
  coverage: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
  /** Known advisories, most severe first; `declaredIn` is empty for a package only other packages bring in. */
  advisories: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      packageName: Schema.String,
      installedVersion: Schema.String,
      severity: Finding.fields.severity,
      summary: Schema.String,
      fixedVersion: NullableString,
      url: NullableString,
      declaredIn: Schema.Array(Declared),
    }),
  ),
  /** Declared packages with a newer release; release age and the new version's own advisories are not looked up here. */
  updates: Schema.Array(
    Schema.Struct({
      packageName: Schema.String,
      installedVersion: Schema.String,
      availableVersion: Schema.String,
      latestVersion: NullableString,
      declaredIn: Schema.Array(Declared),
    }),
  ),
});
export type FolderCheck = typeof FolderCheck.Type;

export const CheckPackage = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(214)),
  version: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
});
/** What the public npm registry and OSV say about one release of a package, asked for once; nothing of it is stored. */
export const PackageCheck = Schema.Struct({
  name: Schema.String,
  /** The release this answer is about: the one asked for, else the registry's latest. */
  version: Schema.String,
  /** The registry's latest release when it is newer than `version`; null when it is not, or was not read. */
  newerVersion: NullableString,
  checkedAt: Schema.String,
  /** Whether the advisory lookup for `version` finished; anything but "checked" means `advisories` is not an answer. */
  advisoryStatus: Dependency.fields.advisoryStatus,
  advisories: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      severity: Finding.fields.severity,
      summary: Schema.String,
      fixedVersion: NullableString,
      url: NullableString,
    }),
  ),
  /** The publisher's deprecation message for `version`; null when it has none; absent when the registry's metadata does not list that version, so it was not checked. */
  deprecated: Schema.optional(NullableString),
  coverage: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
});
export type PackageCheck = typeof PackageCheck.Type;
export const decodePackageCheck = Schema.decodeUnknownSync(PackageCheck);
export const decodeFolderCheck = Schema.decodeUnknownSync(FolderCheck);
/** The projects inside a folder, and one level further down in a folder that is no project; finding them selects none. */
export const FoundProjects = Schema.Struct({
  path: Schema.String,
  projects: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      name: Schema.String,
      packageManager: Schema.Literals(["npm", "pnpm", "bun", "yarn"]),
    }),
  ),
  /** Folders with a package.json but not exactly one supported lockfile, or with links for either. */
  unsupported: Schema.Array(Schema.String),
  unreadable: Schema.Array(Schema.String),
  /** The folder holds more folders than were looked at. */
  truncated: Schema.Boolean,
});
export type FoundProjects = typeof FoundProjects.Type;
export const decodeFoundProjects = Schema.decodeUnknownSync(FoundProjects);
export const ChangeProject = ProjectChanges;
export const RequestScan = Schema.Struct({
  target: Schema.Literals(["pc", "projects", "all", "failed"]),
  projectId: Schema.optional(Schema.String),
});
export const CancelScan = Schema.Struct({ scanId: Schema.String.check(Schema.isMaxLength(100)) });
export const ChangeSettings = Schema.Struct({
  paused: Schema.optional(Schema.Boolean),
  pcIntervalMinutes: Schema.optional(Schema.Number),
  projectIntervalMinutes: Schema.optional(Schema.Number),
  notifyNewFindings: Schema.optional(Schema.Boolean),
  releaseCooldownDays: Schema.optional(ReleaseCooldownDays),
  useDepsDev: Schema.optional(Schema.Boolean),
  notificationScope: Schema.optional(NotificationScope),
  notifyWatchOnly: Schema.optional(Schema.Boolean),
  /** Whether a runtime that has reached end of life notifies; off by default. */
  notifyEndOfLife: Schema.optional(Schema.Boolean),
  quietHours: Schema.optional(Schema.NullOr(QuietHours)),
  digestAt: Schema.optional(Schema.NullOr(HourMinute)),
  reviewedAt: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
});
/** A snooze (7, 30, or 90 days, until a moment, or until a newer version) or an ignore with a reason, for one finding. */
export const CreateFindingRule = Schema.Struct({
  findingId: Schema.String.check(Schema.isMaxLength(100)),
  mode: Schema.Literals(["snooze", "ignore"]),
  days: Schema.optional(Schema.Literals([7, 30, 90])),
  /** A UTC instant: the client turns the day its owner picked into one, as only it knows their time zone. */
  until: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
  untilNewerVersion: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  /** For an update finding: hide the other updates this covers too. */
  pattern: Schema.optional(RulePattern),
});
export type CreateFindingRule = typeof CreateFindingRule.Type;
export const decodeCreateFindingRule = Schema.decodeUnknownSync(CreateFindingRule);
/** Several snooze and ignore rules to remove in one request. */
export const RemoveFindingRules = Schema.Struct({
  ids: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]{1,100}$/))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
  ),
});
/** What Settings › Diagnostics reads on request. It holds no path, name or evidence, so it can be shared. */
export const Diagnostics = Schema.Struct({
  checkedAt: Schema.String,
  database: Schema.Struct({
    /** Unreadable is a file that could not be opened, so nothing is known about its content. */
    status: Schema.Literals(["ok", "damaged", "unreadable", "missing"]),
    schemaVersion: Schema.Number,
    sizeBytes: Schema.Number,
    reclaimableBytes: Schema.Number,
  }),
  /** The current log file, without its rotated copies; null when there is none. */
  logBytes: Schema.NullOr(Schema.Number),
});
export type Diagnostics = typeof Diagnostics.Type;
export const decodeDiagnostics = Schema.decodeUnknownSync(Diagnostics);
export const ChangeGlobalToolSources = Schema.Struct({ sources: Schema.Array(GlobalToolSource) });
export const AcknowledgeNotificationSummary = Schema.Struct({
  summaryId: Schema.String,
});
export const decodeNotificationSummary = Schema.decodeUnknownSync(NotificationSummary);
