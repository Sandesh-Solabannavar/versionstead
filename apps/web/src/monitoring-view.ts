import type { AppUpdate } from "@versionstead/contracts/application";
import {
  attentionTargets,
  dependencyFindings,
  evidenceStale,
} from "@versionstead/contracts/attention";
import type { AppUpdateState } from "@versionstead/contracts/desktop";
import {
  globalManagerNames,
  vendorTools,
  vendorUpdatable,
  type ActiveScan,
  type Dependency,
  type Finding,
  type FindingRule,
  type GlobalToolSource,
  type Installation,
  type MonitoringSnapshot,
  type Project,
  type ScanEvidence,
  type ScanRecord,
} from "@versionstead/contracts/monitoring";
import { dependencyUpgradeCommand, globalUpgradeCommand } from "./upgrade-commands.ts";
import { parseSemver, versionAtLeast } from "./versions.ts";

export { dependencyFindings, evidenceStale };

export type InventoryFilter = "updates" | "all" | "current" | "unverified";
export type AttentionFilter =
  | "all"
  | "new"
  | "updates"
  | "advisories"
  | "lifecycle"
  | "coverage"
  | "suppressed"
  | "resolved";

const minute = 60_000;
// Always numeric: "auto" would say "yesterday" or "last month", wrong by a calendar unit for spans
// that are floored to whole units (47 hours ago is not yesterday).
const relativeFormat = new Intl.RelativeTimeFormat("en", { numeric: "always" });
const relativeUnits = [
  ["month", 30 * 24 * 60 * minute],
  ["day", 24 * 60 * minute],
  ["hour", 60 * minute],
  ["minute", minute],
] as const;

/** "5 minutes ago" or "in 2 hours": whole units rounded down, "just now" under 45 seconds. */
export function relativeTime(value: string, now: number): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) return "Unknown time";
  const elapsed = now - time;
  const age = Math.abs(elapsed);
  if (age < 45_000) return elapsed < 0 ? "in under a minute" : "just now";
  const [unit, size] = relativeUnits.find(([, span]) => age >= span) ?? relativeUnits[3];
  return relativeFormat.format(-Math.sign(elapsed) * Math.max(1, Math.floor(age / size)), unit);
}

const severities = {
  critical: { rank: 0, label: "Critical advisory", tone: "error" },
  high: { rank: 1, label: "High advisory", tone: "error" },
  moderate: { rank: 2, label: "Moderate advisory", tone: "warning" },
  // Unassessed risk ranks above low, so an unknown severity is never buried under it.
  unknown: { rank: 3, label: "Unknown severity", tone: "neutral" },
  low: { rank: 4, label: "Low advisory", tone: "neutral" },
  info: { rank: 5, label: "Info advisory", tone: "neutral" },
} as const satisfies Record<
  Finding["severity"],
  { rank: number; label: string; tone: "error" | "warning" | "neutral" }
>;

export function severityPresentation(severity: Finding["severity"]) {
  const { label, tone } = severities[severity];
  return { label, tone };
}

/** A severity on its own, where the surroundings already say it is an advisory. */
export const severityName = (severity: Finding["severity"]) =>
  severity === "unknown"
    ? severities.unknown.label
    : severities[severity].label.replace(" advisory", "");

/** How many advisories there are at each severity in use, most severe first. */
export function severitySegments(
  advisories: readonly Pick<Finding, "severity">[],
): { severity: Finding["severity"]; count: number }[] {
  return (Object.keys(severities) as Finding["severity"][])
    .sort((a, b) => severities[a].rank - severities[b].rank)
    .flatMap((severity) => {
      const count = advisories.filter((finding) => finding.severity === severity).length;
      return count ? [{ severity, count }] : [];
    });
}

/** Most severe first, then by name. */
export const compareFindings = (
  a: Pick<Finding, "severity" | "name">,
  b: Pick<Finding, "severity" | "name">,
) => severities[a.severity].rank - severities[b.severity].rank || a.name.localeCompare(b.name);

/**
 * Whether a lifecycle finding's date is a real YYYY-MM-DD day. A paired PC's value is not trusted,
 * so anything else reads as undated: neither shown nor compared.
 */
export function isEffectiveDay(value: string | undefined): value is string {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  // Date.parse rolls 2026-02-31 over into March, so a real day must come back unchanged.
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

const dayFormat = (year: boolean) =>
  new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    ...(year ? { year: "numeric" as const } : {}),
    // A day, not a moment: local time would show the evening before west of UTC.
    timeZone: "UTC",
  });
/**
 * A YYYY-MM-DD day as a snooze date reads: "Apr 30", with the year when it is not this one.
 * Anything that is not a real day is returned as it came.
 */
export function dayLabel(value: string, now = Date.now()): string {
  if (!isEffectiveDay(value)) return value;
  return dayFormat(!value.startsWith(`${new Date(now).getFullYear()}-`)).format(Date.parse(value));
}

/** A lifecycle finding's support state: a deprecated package, or where a runtime line stands. */
export function supportStateLabel(
  finding: Pick<Finding, "severity" | "packageName" | "lastSeenAt" | "effectiveDate">,
): string {
  if (finding.packageName !== null) return "Deprecated";
  if (finding.severity === "high") return "End of life";
  if (finding.severity === "moderate") return "End of life soon";
  // Low is out of active support, or leaving it on a later day than the scan that saw it. A date
  // that cannot be read does not say which, so it reads as already out.
  return isEffectiveDay(finding.effectiveDate) &&
    Date.parse(finding.effectiveDate) > Date.parse(finding.lastSeenAt)
    ? "Leaving active support"
    : "Out of active support";
}

/** What a finding says in a few words: severity for an advisory, support state for a lifecycle finding, a generic name for a kind this build does not know, else its kind. */
export function findingSummary(
  finding: Pick<Finding, "kind" | "severity" | "packageName" | "lastSeenAt" | "effectiveDate">,
): string {
  return finding.kind === "advisory"
    ? severities[finding.severity].label
    : finding.kind === "coverage"
      ? "Incomplete check"
      : finding.kind === "lifecycle"
        ? supportStateLabel(finding)
        : finding.kind === "other"
          ? "Other finding"
          : "Update available";
}

/**
 * A name for each item that is unique within the list, for a control that repeats on every row:
 * the base name, numbered ("(2 of 3)") only where it repeats. Keyed by the item's id.
 */
export function uniqueRowLabels<T>(
  items: readonly T[],
  label: (item: T) => string,
  id: (item: T) => string,
): Map<string, string> {
  const totals = new Map<string, number>();
  for (const item of items) totals.set(label(item), (totals.get(label(item)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return new Map(
    items.map((item) => {
      const base = label(item);
      const total = totals.get(base) ?? 1;
      const position = (seen.get(base) ?? 0) + 1;
      seen.set(base, position);
      return [id(item), total > 1 ? `${base} (${position} of ${total})` : base];
    }),
  );
}

/** The tone of a group of advisories: its most severe member decides. */
export function advisoryTone(findings: readonly Pick<Finding, "severity">[]) {
  const tones = findings.map((finding) => severities[finding.severity].tone);
  return tones.includes("error") ? "error" : tones.includes("warning") ? "warning" : "neutral";
}

export const workspaceLabel = (importer: string) => (importer === "." ? "root" : importer);

const platforms: Record<string, string> = { win32: "Windows", darwin: "macOS", linux: "Linux" };
export const platformLabel = (platform: string) => platforms[platform] ?? platform;

type Runtime = MonitoringSnapshot["runtime"];
export type LifecycleRow = {
  title: string;
  text: string;
  badge: { label: string; tone: "info" | "warning" | "neutral" } | null;
};

const signOutUnavailable =
  "Background monitoring after sign-out is not available yet on this platform.";
const serviceCommand = (packaged: boolean) =>
  packaged ? "versionstead service" : "node scripts/versionstead.mjs service";
const packagedIntro = "In a terminal, run:";

/** How to move to a newer release by hand: its package for an installed app, a pull and rebuild for a checkout. */
export function updateInstructions(packaged: boolean, version: string, platform: string): string {
  if (packaged && platform === "linux")
    return `Download the AppImage or Versionstead-${version}-amd64.deb under Assets, whichever you installed. Replace the AppImage file, or install the package with apt, then run versionstead service restart if you use the background service. Your settings and data are kept.`;
  return packaged
    ? `Download Versionstead-Setup-${version}.exe under Assets and run it. It installs over this version and keeps your settings and data.`
    : "This checkout runs from source: pull the latest commits and rebuild to update it.";
}

/** The update drawer's headline. What the desktop updater is doing outranks the last release check. */
export function updateHeadline(
  update: AppUpdate | undefined,
  app: AppUpdateState | null,
  packaged: boolean,
): { title: string; detail: string; verified: boolean } {
  const version = update?.currentVersion;
  const detail = !version
    ? "Installed version unknown"
    : packaged
      ? `You have ${version}`
      : `Source build ${version}`;
  const say = (title: string) => ({ title, detail, verified: false });
  if (app?.status === "downloading") return say(`Version ${app.version} is available`);
  if (app?.status === "downloaded") return say(`Version ${app.version} is ready`);
  if (app?.status === "installing") return say(`Installing version ${app.version}`);
  switch (update?.status) {
    case "checking":
      return say("Checking for updates");
    case "available":
      return say(`Version ${update.latestVersion} is available`);
    case "current":
      return packaged
        ? { title: "Versionstead is up to date", detail: `Version ${version}`, verified: true }
        : { title: "This build matches the latest release", detail, verified: true };
    case "unpublished":
      return say("No stable release yet");
    case "failed":
      return say("Could not check for updates");
    default:
      return say("Not checked yet");
  }
}

/** How much of the update has arrived: megabytes, or a percentage while the size is unknown. */
export function appUpdateProgress(
  state: Extract<AppUpdateState, { status: "downloading" }>,
): string {
  if (state.total === 0) return `${state.percent}%`;
  const mb = (bytes: number) => Math.round(bytes / 1_000_000);
  return `${mb(state.transferred)} of ${mb(state.total)} MB`;
}

export function appUpdateReadyNote(version: string): string {
  return `Versionstead closes, installs ${version} and opens again. Your settings, data and background service are kept.`;
}

/**
 * What a connected background host is called on Background service's first row, the Connections
 * chip and the sidebar (`… connected`), for the coordinator's platform. One place, so none of them
 * calls a host that starts at login a boot host.
 */
export function bootHostBadge(platform: string): string {
  if (platform === "win32") return "Sign-in task";
  if (platform === "darwin") return "LaunchAgent";
  if (platform === "linux") return "User service";
  return "Background host";
}

/** The firewall the owner opens the sharing port in, named for the coordinator's platform. */
export const firewallName = (platform: string) =>
  platform === "win32" ? "Windows Firewall" : "your firewall";

/**
 * The startup and sign-out rows of Background service, for the coordinator host's platform: the
 * Windows sign-in task, the macOS LaunchAgent (login to logout) or the Linux systemd user service (with
 * lingering, also before login and after logout). The tray belongs to the desktop app, so a browser is
 * not told about it; on macOS it is in the menu bar.
 */
export function lifecycleRows(
  platform: string,
  host: Runtime["host"],
  desktop: boolean,
  packaged = false,
): LifecycleRow[] {
  const mac = platform === "darwin";
  const tray: LifecycleRow[] = desktop
    ? [
        {
          title: "When the window closes",
          text: mac
            ? "Electron remains in the menu bar. Reopen the app or pause schedules from its menu bar icon."
            : "Electron remains in the system tray. Reopen the app or pause schedules from its tray menu.",
          badge: { label: mac ? "Menu bar" : "Tray", tone: "neutral" },
        },
      ]
    : [];
  const boot = host === "boot-task";
  if (mac)
    return [
      {
        title: "macOS login",
        text: boot
          ? "Connected to the LaunchAgent host. It starts when you log in and keeps running when the app quits."
          : "No LaunchAgent host is connected. This coordinator belongs to the app session.",
        badge: boot
          ? { label: bootHostBadge(platform), tone: "info" }
          : { label: "Setup required", tone: "warning" },
      },
      ...tray,
      {
        title: "After logout",
        text: boot
          ? "macOS stops LaunchAgents when you log out, so monitoring pauses until you log in again."
          : "Monitoring ends at logout. Install the LaunchAgent host to start it again at your next login.",
        badge: boot
          ? { label: "Login session only", tone: "neutral" }
          : { label: "Not configured", tone: "warning" },
      },
    ];
  if (platform === "linux")
    return [
      {
        title: "Linux startup",
        text: boot
          ? "Connected to the systemd user service. It starts at login, or at boot when lingering is enabled."
          : "No systemd user service is connected. This coordinator belongs to the app session.",
        badge: boot
          ? { label: bootHostBadge(platform), tone: "info" }
          : { label: "Setup required", tone: "warning" },
      },
      ...tray,
      {
        title: "After logout",
        text: boot
          ? `With lingering enabled the service keeps scanning after logout; run ${serviceCommand(packaged)} status to see whether lingering is on. Provider and paired-PC credentials stay locked in your keyring until you log in.`
          : "Monitoring ends at logout. Install the systemd user service with lingering to keep scanning.",
        badge: boot
          ? { label: "Verify lingering", tone: "info" }
          : { label: "Not configured", tone: "warning" },
      },
    ];
  if (platform !== "win32")
    return [
      ...tray,
      {
        title: "After sign-out",
        text: signOutUnavailable,
        badge: { label: "Not available", tone: "neutral" },
      },
    ];
  return [
    {
      title: "Windows sign-in",
      text: boot
        ? "Connected to the Windows sign-in task. It starts when you sign in, runs without a window and restarts within a minute."
        : "No Windows sign-in task is connected. This coordinator belongs to the app session.",
      badge: boot
        ? { label: bootHostBadge(platform), tone: "info" }
        : { label: "Setup required", tone: "warning" },
    },
    ...tray,
    {
      title: "After Windows sign-out",
      text: boot
        ? "Monitoring pauses when you sign out and resumes when you sign in. Lock the screen instead of signing out to keep monitoring."
        : `${desktop ? "A tray process cannot survive sign-out." : "Monitoring ends at sign-out."} Install the Windows sign-in task to start monitoring when you sign in.`,
      badge: boot
        ? { label: "Signed-in only", tone: "neutral" }
        : { label: "Not configured", tone: "warning" },
    },
    {
      title: "Account and folder coverage",
      text: "The sign-in task runs as you, so it sees your own global tools: npm, Bun and AI coding CLIs. Inaccessible folders and unverified package origins produce explicit coverage errors.",
      badge: null,
    },
  ];
}

/**
 * How to restart monitoring when the UI is newer than its coordinator. A boot host has its own
 * script; the tray belongs to the desktop app, so a browser is not sent to it. The desktop runs on
 * the coordinator's own platform, whose macOS menu bar holds the tray icon.
 */
export function restartAdvice(host: Runtime["host"], desktop: boolean, platform: string): string {
  if (host === "boot-task") {
    if (platform === "win32" || platform === "darwin" || platform === "linux")
      return "Run versionstead service restart.";
    return "Restart the background host that runs this coordinator.";
  }
  return desktop
    ? `Quit Versionstead UI from the ${platform === "darwin" ? "menu bar icon" : "tray"} and launch the rebuilt desktop app. It replaces an older session coordinator automatically.`
    : "Restart the coordinator, or launch the rebuilt desktop app, which replaces an older session coordinator automatically.";
}

/** The closing note of Background service. */
export function lifecycleNote(platform: string, packaged = false): string {
  const sleeping = "A sleeping or powered-off PC cannot scan.";
  if (platform === "win32" || platform === "darwin" || platform === "linux")
    return `Startup registration uses ${serviceCommand(packaged)} install; Stop monitoring keeps it installed. Pausing schedules keeps the coordinator running. ${sleeping}`;
  return `Pausing schedules keeps the coordinator running. ${sleeping}`;
}

/** What Connections says about background monitoring on the coordinator's platform. */
export function backgroundSummary({
  host,
  mode,
  platform,
}: Pick<Runtime, "host" | "mode" | "platform">): string {
  if (host === "boot-task") {
    if (platform === "win32")
      return "Windows sign-in task is configured. It runs while you are signed in.";
    if (platform === "darwin")
      return "LaunchAgent host is configured. It runs while you are logged in.";
    if (platform === "linux")
      return "systemd user service is configured. Verify lingering for monitoring after logout.";
    return "Background host is configured. Verify connectivity and scan history.";
  }
  if (mode === "background") return "Background host. The app window can stay closed.";
  const advice =
    platform === "win32"
      ? "Install the Windows sign-in task to start monitoring when you sign in."
      : platform === "darwin"
        ? "Install the LaunchAgent host to start monitoring at login."
        : platform === "linux"
          ? "Install the systemd user service to monitor outside the app session."
          : signOutUnavailable;
  return `Monitoring keeps running when the app window closes. ${advice}`;
}

/** The copyable startup command on Background service, or null where none exists. */
export function backgroundSetup(platform: string, packaged = false) {
  const command = serviceCommand(packaged);
  if (platform === "win32")
    return {
      summary: "Windows sign-in task setup",
      intro: packaged
        ? packagedIntro
        : "From the Versionstead project folder, after pnpm build, run this with Node.js 24:",
      command: `${command} install`,
      label: "Copy Windows sign-in task setup command",
      note: "The task runs while you are signed in, without a window. Lock the screen instead of signing out to keep monitoring.",
    };
  if (platform === "darwin")
    return {
      summary: "macOS LaunchAgent setup",
      intro: packaged
        ? packagedIntro
        : "From the Versionstead project folder, after pnpm build, run this in Terminal with Node.js 24:",
      command: `${command} install`,
      label: "Copy macOS LaunchAgent setup command",
      note: "The LaunchAgent runs from login to logout. Protected credentials use your login keychain.",
    };
  if (platform === "linux")
    return {
      summary: "Linux user service setup",
      intro: packaged
        ? packagedIntro
        : "From the Versionstead project folder, after pnpm build, run this with Node.js 24:",
      command: `${command} install --linger`,
      label: "Copy Linux user service setup command",
      note: "--linger keeps the service running before login and after logout; keyring credentials stay locked until you log in. Leave it out to monitor only while logged in.",
    };
  return null;
}

/** The host line on Settings › General. */
export function hostLabel(host: Runtime["host"], platform: string) {
  if (host !== "boot-task") return "Signed-in session";
  if (platform === "win32") return "Windows sign-in task";
  if (platform === "darwin") return "macOS LaunchAgent";
  if (platform === "linux") return "systemd user service";
  return "Background host";
}

/**
 * What to say when a background host scans and nobody would hear of what it finds: the tray app is
 * not opened at login and no notification address is set. Null otherwise, and while the login
 * setting is unknown (a browser, or not read yet).
 */
export function silentHostNote(
  host: Runtime["host"],
  openAtLogin: boolean | null,
  outbound: boolean,
): string | null {
  return host === "boot-task" && openAtLogin === false && !outbound
    ? "Monitoring starts in the background when you sign in, but nothing announces what it finds until you open Versionstead. Turn on Open Versionstead at login, or set a notification address."
    : null;
}

/** The singular or plural of a noun for a count, without the count. */
export const noun = (count: number, one: string, many = `${one}s`) => (count === 1 ? one : many);

export const plural = (count: number, one: string, many?: string) =>
  `${count} ${noun(count, one, many)}`;

export function findingCounts(findings: readonly Finding[], deviceId: string) {
  const updates = new Set<string>();
  const advisories = new Set<string>();
  const lifecycle = new Set<string>();
  const other = new Set<string>();
  const packages = new Set<string>();
  const incomplete = new Set<string>();
  for (const finding of findings) {
    if (finding.kind === "coverage") {
      incomplete.add(finding.id);
      continue;
    }
    // Project summary counts combine repeated importers; dependency rows retain them. A global
    // tool's findings (its update, its deprecation) share its manager, name, package and installed
    // version, so they are one package; their IDs, which keep installation/root identity, still
    // keep each finding apart below.
    // ponytail: the same tool in two roots of one manager counts as one package; needs a root on the finding.
    const packageKey =
      finding.subjectId === deviceId
        ? JSON.stringify([
            finding.source,
            finding.name,
            finding.packageName,
            finding.installedVersion,
          ])
        : JSON.stringify([
            finding.subjectId,
            finding.packageName ?? finding.name,
            finding.installedVersion,
          ]);
    // A runtime line's lifecycle notice, or a kind from a newer version without a package, is not about a package.
    if ((finding.kind !== "lifecycle" && finding.kind !== "other") || finding.packageName !== null)
      packages.add(packageKey);
    const findingKey =
      finding.subjectId === deviceId
        ? finding.id
        : JSON.stringify([
            packageKey,
            finding.source,
            finding.availableVersion,
            finding.kind === "advisory" ? (finding.advisoryUrl ?? finding.id) : finding.kind,
          ]);
    (finding.kind === "update"
      ? updates
      : finding.kind === "advisory"
        ? advisories
        : finding.kind === "lifecycle"
          ? lifecycle
          : other
    ).add(findingKey);
  }
  return {
    packages: packages.size,
    updates: updates.size,
    advisories: advisories.size,
    lifecycle: lifecycle.size,
    other: other.size,
    incomplete: incomplete.size,
  };
}

export interface FindingTrend {
  days: number;
  opened: number;
  resolved: number;
  /** The median time from detection to resolution, in words; null when nothing was resolved. */
  fix: string | null;
}

/**
 * Findings first detected, and findings resolved, in the last 7 and 30 days, with the usual time to
 * fix. Counts the problems the coordinator records as resolved (updates, advisories, lifecycle), not
 * coverage gaps.
 */
// shortcut: reads the 30 days and 500 resolved findings the coordinator keeps, and it forgets one
// whose problem came back; keep counts per day on the coordinator when a longer view is wanted.
export function findingTrends(
  snapshot: Pick<MonitoringSnapshot, "findings" | "resolvedFindings">,
  now: number,
): FindingTrend[] {
  const resolved = snapshot.resolvedFindings ?? [];
  const tracked = [...snapshot.findings, ...resolved].filter(
    (finding) =>
      finding.kind === "update" || finding.kind === "advisory" || finding.kind === "lifecycle",
  );
  return [7, 30].map((days) => {
    const since = now - days * 24 * 60 * minute;
    const spans = resolved
      .filter((finding) => Date.parse(finding.resolvedAt) >= since)
      .map((finding) => Date.parse(finding.resolvedAt) - Date.parse(finding.detectedAt))
      .filter((span) => span >= 0)
      .sort((a, b) => a - b);
    const middle = spans.length >> 1;
    const median = spans.length % 2 ? spans[middle] : (spans[middle - 1]! + spans[middle]!) / 2;
    const hours = Math.floor((median ?? 0) / (60 * minute));
    return {
      days,
      opened: tracked.filter((finding) => Date.parse(finding.detectedAt) >= since).length,
      resolved: resolved.filter((finding) => Date.parse(finding.resolvedAt) >= since).length,
      fix: !spans.length
        ? null
        : hours >= 24
          ? plural(Math.floor(hours / 24), "day")
          : hours >= 1
            ? plural(hours, "hour")
            : "under an hour",
    };
  });
}

/** A tab's badge for the findings it lists: unique package findings plus incomplete checks. */
export function findingTotal(findings: readonly Finding[], deviceId: string): number {
  const counts = findingCounts(findings, deviceId);
  return counts.updates + counts.advisories + counts.lifecycle + counts.other + counts.incomplete;
}

/**
 * Whether the owner has not seen a finding yet: detected after the time they last marked everything
 * as seen. Until they first do, new means found after the target's previous successful scan. A
 * target's first success is its baseline: what that scan found was already there, so it is never
 * new (`previousSuccess` null while it is the latest success, `firstSuccess` after later ones).
 * Undefined `previousSuccess` (evidence saved before Wave 4) is unknown, so nothing is claimed as
 * new until the next success.
 */
export function isNewFinding(
  finding: Pick<Finding, "detectedAt">,
  previousSuccess: string | null | undefined,
  reviewedAt?: string,
  firstSuccess?: string,
): boolean {
  const detected = Date.parse(finding.detectedAt);
  if (previousSuccess === null) return false;
  if (firstSuccess !== undefined && !(detected > Date.parse(firstSuccess))) return false;
  if (reviewedAt !== undefined) return detected > Date.parse(reviewedAt);
  return previousSuccess !== undefined && detected > Date.parse(previousSuccess);
}

/**
 * The latest detection among findings on screen: what "Mark all as seen" records, so one that
 * arrives while the owner is reading stays new. Null when no time can be read.
 */
export function newestDetection(findings: readonly Pick<Finding, "detectedAt">[]): string | null {
  return findings.reduce<string | null>(
    (newest, { detectedAt }) =>
      !Number.isNaN(Date.parse(detectedAt)) &&
      (newest === null || Date.parse(detectedAt) > Date.parse(newest))
        ? detectedAt
        : newest,
    null,
  );
}

/** An advisory's ID, which its link ends with. */
/** Where an advisory identifier is described: OSV holds every identifier a scan records, GitHub's included. */
export const advisoryPage = (id: string) =>
  `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;
export const advisoryName = (url: string) => url.split("/").filter(Boolean).at(-1) ?? "Advisory";

/** The advisory's title without the package name it repeats and its Markdown code marks. */
export const advisoryTitle = (finding: Pick<Finding, "description" | "name">) => {
  const title = finding.description.replaceAll("`", "");
  const prefix = `${finding.name}:`;
  return title.toLowerCase().startsWith(prefix.toLowerCase())
    ? title.slice(prefix.length).trim()
    : title;
};

/** Dependencies whose update a snooze or ignore rule hides, so bulk commands leave them out. */
export function heldDependencies(
  project: Pick<Project, "dependencies">,
  findings: readonly Finding[],
): Set<string> {
  // Few findings are hidden by a rule, so only those are matched against each dependency.
  const hidden = findings.filter(
    (finding) => finding.kind === "update" && finding.ruleId !== undefined,
  );
  return new Set(
    project.dependencies
      .filter((dependency) => dependencyFindings(dependency, hidden).length > 0)
      .map((dependency) => dependency.id),
  );
}

type GlobalTool = Pick<
  Installation,
  "name" | "packageId" | "version" | "source" | "availableVersion" | "origin"
>;

/**
 * A global tool's own findings on this PC: its advisories, its deprecation notice and its update to
 * the candidate it has now. A finding for another candidate is stale, so a row or sheet never marks it and Update now
 * never asks about it.
 */
export function installationFindings(
  findings: readonly Finding[],
  deviceId: string,
  installation: GlobalTool,
): Finding[] {
  return findings.filter(
    (finding) =>
      finding.subjectId === deviceId &&
      (finding.kind === "lifecycle" ||
        finding.kind === "advisory" ||
        (finding.kind === "update" &&
          installation.availableVersion !== null &&
          finding.availableVersion === installation.availableVersion)) &&
      finding.name === installation.name &&
      finding.packageName === (installation.packageId ?? null) &&
      finding.installedVersion === installation.version &&
      // An advisory names OSV as its source, so the package and version alone place it.
      (finding.kind === "advisory"
        ? installation.origin === "registry"
        : finding.source === installation.source),
  );
}

/** A global tool's open advisories, one per advisory, without those a snooze or ignore rule hides. */
export function installationAdvisories(
  findings: readonly Finding[],
  deviceId: string,
  installation: GlobalTool,
): Finding[] {
  const open = installationFindings(findings, deviceId, installation).filter(
    (finding) => finding.kind === "advisory" && finding.ruleId === undefined,
  );
  return [...new Map(open.map((finding) => [finding.advisoryUrl ?? finding.id, finding])).values()];
}

/**
 * A PC's own findings that no row of its tool list shows, such as a runtime near end of life. An
 * update always belongs to a row: one that matches none is for a candidate since replaced.
 */
export function unlistedPcFindings(
  snapshot: Pick<MonitoringSnapshot, "device" | "findings" | "inventory">,
): Finding[] {
  const { device, findings, inventory } = snapshot;
  const listed = new Set(
    inventory.installations.flatMap((item) => installationFindings(findings, device.id, item)),
  );
  return findings
    .filter(
      (finding) =>
        finding.subjectId === device.id &&
        finding.kind !== "update" &&
        finding.ruleId === undefined &&
        !listed.has(finding),
    )
    .sort(compareFindings);
}

/** The update finding for the release this global tool would be updated to, if there is one. */
export function installationUpdate(
  findings: readonly Finding[],
  deviceId: string,
  installation: GlobalTool,
): Finding | undefined {
  return installationFindings(findings, deviceId, installation).find(
    (finding) => finding.kind === "update",
  );
}

/**
 * A project's runtime notices, most severe first: lifecycle findings about a runtime line, which
 * name no package and so have no dependency row to appear on.
 */
export function runtimeNotices(findings: readonly Finding[]): Finding[] {
  return findings
    .filter((finding) => finding.kind === "lifecycle" && finding.packageName === null)
    .sort(compareFindings);
}

export type UpgradeOption = { where: string; command: string; version: string };

/** The command for a dependency's checked candidate: the compatible release, else the latest. */
export function dependencyUpgradeOption(
  project: Pick<Project, "packageManager" | "pnpmWorkspace" | "dependencies">,
  dependency: Dependency,
): UpgradeOption | null {
  const version =
    dependency.versionStatus === "checked"
      ? (dependency.availableVersion ?? dependency.latestVersion)
      : null;
  const command = dependencyUpgradeCommand(project, dependency, version);
  return command && version
    ? { where: workspaceLabel(dependency.importer), command, version }
    : null;
}

/**
 * Whether the PC's update results are unverified or in flux (a failed or running scan or check),
 * so that nothing built from them should be offered. The desktop's Update now is blocked by the
 * same condition, plus a lost connection.
 */
export function pcUpdatesUnverified(
  snapshot: Pick<MonitoringSnapshot, "inventory" | "scanProgress">,
): boolean {
  const { evidence, updateEvidence } = snapshot.inventory;
  return (
    evidence.status === "scanning" ||
    evidence.status === "failed" ||
    updateEvidence?.status === "failed" ||
    snapshot.scanProgress?.active?.kind === "pc" ||
    (snapshot.scanProgress?.queued.some((target) => target.kind === "pc") ?? false)
  );
}

/**
 * Why the desktop's Update now and the commands built from the PC's update results are held back,
 * as the start of a sentence: a lost connection, or unverified or in-flux results. Null otherwise.
 */
export function pcUpdateHold(
  connected: boolean,
  snapshot: Pick<MonitoringSnapshot, "inventory" | "scanProgress"> | null,
): string | null {
  if (!connected) return "Reconnect to the coordinator";
  return snapshot !== null && pcUpdatesUnverified(snapshot) ? "Finish a successful PC scan" : null;
}

/**
 * Upgrade commands for a finding, one per distinct place it applies. A finding does not name its
 * workspace or manager, so every dependency record or installation it matches contributes one.
 * An advisory offers its dependency's update only when that reaches the provider-listed fixed
 * boundary: none when no fixed version is listed or the boundary cannot be compared, since an
 * update is not known to fix it. The boundary is not a target itself. PC commands are withheld
 * while its update results are unverified.
 */
export function findingUpgradeCommands(
  finding: Finding,
  project: Project | null,
  pc: Pick<MonitoringSnapshot, "inventory" | "scanProgress">,
): UpgradeOption[] {
  const options = new Map<string, UpgradeOption>();
  if (project) {
    for (const dependency of project.dependencies) {
      const option = dependencyFindings(dependency, [finding]).length
        ? dependencyUpgradeOption(project, dependency)
        : null;
      // An update's own candidate always answers it; an advisory needs its provider-listed fixed
      // boundary, and with none listed no update is known to fix it.
      if (
        option &&
        (finding.kind === "update" ||
          (finding.availableVersion !== null &&
            versionAtLeast(option.version, finding.availableVersion)))
      )
        options.set(option.command, option);
    }
  } else if (
    (finding.kind === "update" || finding.kind === "advisory") &&
    !pcUpdatesUnverified(pc)
  ) {
    for (const tool of pc.inventory.installations) {
      if (
        tool.updateStatus !== "available" ||
        tool.name !== finding.name ||
        (tool.packageId ?? tool.name) !== (finding.packageName ?? finding.name) ||
        tool.version !== finding.installedVersion ||
        // As for a project: an advisory offers the tool's update only when it reaches the listed fix.
        (finding.kind === "update"
          ? tool.availableVersion !== finding.availableVersion
          : tool.origin !== "registry" ||
            finding.availableVersion === null ||
            !versionAtLeast(tool.availableVersion, finding.availableVersion))
      )
        continue;
      const command = globalUpgradeCommand(tool, tool.availableVersion);
      if (command && tool.availableVersion)
        options.set(command, {
          where: tool.system
            ? tool.source
            : tool.vendor
              ? vendorTools[tool.vendor].source
              : globalManagerNames[tool.manager ?? "npm"],
          command,
          version: tool.availableVersion,
        });
    }
  }
  return [...options.values()];
}

/**
 * Whether a target's findings were kept from earlier scans rather than confirmed by its last one:
 * a failed or unsupported scan keeps them, so they read "previous, unverified".
 */
export function findingsRetained(status: ScanEvidence["status"]): boolean {
  return status === "failed" || status === "unsupported";
}

/** What a dialog built from earlier evidence adds when the latest scan did not confirm it; null when it did. */
export function latestScanNotice(status: ScanEvidence["status"]): string | null {
  return findingsRetained(status)
    ? `The latest scan ${status === "failed" ? "failed" : "is unsupported"}.`
    : null;
}

/**
 * Whether a project's inputs (its manifests and lockfile) differ between its last two scans that
 * read them; `history` is newest first. Null with fewer than two readings: unknown, not "unchanged".
 */
export function inputsNote(
  history: readonly Pick<ScanRecord, "targetId" | "inputFingerprint">[],
  targetId: string,
): string | null {
  const [latest, before] = history.flatMap((item) =>
    item.targetId === targetId && item.inputFingerprint ? [item.inputFingerprint] : [],
  );
  if (latest === undefined || before === undefined) return null;
  return latest === before
    ? "The inputs are the same as at the scan before it."
    : "The inputs changed since the scan before it.";
}

/** What a status badge means and whether scanning again can help; null for a clean result or a running scan. */
export function evidenceStatusNote(status: ScanEvidence["status"]): string | null {
  if (status === "partial")
    return "Some checks did not finish, so the result may have gaps. Retry failed checks runs it again.";
  if (status === "failed")
    return "The last scan did not finish. Earlier findings are kept, and Retry failed checks runs it again.";
  if (status === "unsupported")
    return "Versionstead cannot check this target as it is, for example a project with no supported lockfile. It is not retried by Retry failed checks; scan again once that changes.";
  if (status === "not-scanned")
    return "No scan has finished yet. Nothing is known about this target, good or bad.";
  return null;
}

const retryable = (evidence: ScanEvidence | undefined) =>
  evidence?.status === "failed" || evidence?.status === "partial";

/** Targets whose last attempt failed or left gaps: what Retry failed checks rescans (the coordinator applies the same rule). */
export function failedTargetCount(snapshot: {
  inventory: Pick<MonitoringSnapshot["inventory"], "evidence" | "updateEvidence">;
  projects: readonly Pick<Project, "evidence">[];
}): number {
  const pc = retryable(snapshot.inventory.evidence) || retryable(snapshot.inventory.updateEvidence);
  return (pc ? 1 : 0) + snapshot.projects.filter((project) => retryable(project.evidence)).length;
}

/**
 * Targets other than `except` whose checks failed or left gaps. The idle scan line names only the
 * last scan, so without this a success would cover up a failure just before it.
 */
export function unfinishedTargetCount(
  snapshot: Pick<MonitoringSnapshot, "device" | "inventory" | "projects">,
  matches: (target: { kind: "pc" | "project"; targetId: string }) => boolean,
  except: string,
): number {
  const { evidence, updateEvidence } = snapshot.inventory;
  return [
    {
      kind: "pc" as const,
      targetId: snapshot.device.id,
      failed: retryable(evidence) || retryable(updateEvidence),
    },
    ...snapshot.projects.map((project) => ({
      kind: "project" as const,
      targetId: project.id,
      failed: retryable(project.evidence),
    })),
  ].filter((target) => target.failed && target.targetId !== except && matches(target)).length;
}

export type AttentionGroup = {
  id: string;
  label: string;
  kind: "pc" | "project";
  project: Project | null;
  /** This PC's global tools; empty for a project. */
  tools: readonly Installation[];
  evidence: ScanEvidence;
  findings: Finding[];
  counts: ReturnType<typeof findingCounts>;
  active: boolean;
  queued: boolean;
  /** Its evidence is out of date and no scan of it is running or waiting. */
  stale: boolean;
};

/** Pass `now` to also list, under all, targets with nothing to show but evidence that is out of date. */
export function attentionGroups(
  snapshot: MonitoringSnapshot,
  filter: AttentionFilter = "all",
  query = "",
  now?: number,
): AttentionGroup[] {
  const search = query.trim().toLowerCase();
  const kind = filter === "updates" ? "update" : filter === "advisories" ? "advisory" : filter;
  // New and Resolved show every kind; Resolved lists the coordinator's resolved findings instead.
  const everyKind =
    kind === "all" || kind === "suppressed" || kind === "new" || kind === "resolved";
  const source: readonly Finding[] =
    filter === "resolved" ? (snapshot.resolvedFindings ?? []) : snapshot.findings;
  // Snoozed and ignored findings appear only in their own view.
  const hiddenView = filter === "suppressed";
  return attentionTargets(snapshot, now, filter === "updates").flatMap((target) => {
    const { active, queued, stale } = target;
    const matchesTarget = `${target.label} ${target.project?.path ?? ""}`
      .toLowerCase()
      .includes(search);
    const findings = source
      .filter(
        (finding) =>
          finding.subjectId === target.id &&
          (finding.ruleId !== undefined) === hiddenView &&
          (everyKind || finding.kind === kind) &&
          (filter !== "new" ||
            isNewFinding(
              finding,
              target.newSince,
              snapshot.settings.reviewedAt,
              target.baseline,
            )) &&
          (matchesTarget ||
            `${finding.name} ${finding.packageName ?? ""} ${finding.source} ${finding.description}`
              .toLowerCase()
              .includes(search)),
      )
      .sort(compareFindings);
    const diagnosticMatch =
      matchesTarget ||
      [...target.evidence.errors, ...target.evidence.coverage].some((text) =>
        text.toLowerCase().includes(search),
      );
    if (
      findings.length === 0 &&
      !(
        diagnosticMatch &&
        ((filter === "all" && (target.incomplete || active || queued || stale)) ||
          (filter === "coverage" && target.incomplete))
      )
    )
      return [];
    const counts = findingCounts(findings, snapshot.device.id);
    return [
      {
        id: target.id,
        label: target.label,
        kind: target.kind,
        project: target.project,
        tools: target.kind === "pc" ? snapshot.inventory.installations : [],
        evidence: target.evidence,
        findings,
        counts: {
          ...counts,
          incomplete: Math.max(counts.incomplete, target.incomplete ? 1 : 0),
        },
        active,
        queued,
        stale,
      },
    ];
  });
}

/** Views only this PC can fill: a connected PC's evidence carries neither its snooze and ignore rules nor its resolved history. */
export const localOnlyFilter = (filter: AttentionFilter) =>
  filter === "suppressed" || filter === "resolved";

/** The Projects selection that stands for Version drift instead of one project. */
export const driftView = "drift";
const attentionFilters: readonly AttentionFilter[] = [
  "all",
  "new",
  "updates",
  "advisories",
  "lifecycle",
  "coverage",
  "suppressed",
  "resolved",
];
export function attentionSearch(search: Record<string, unknown>): {
  filter?: AttentionFilter;
  /** The finding whose evidence a notification's link opens. */
  finding?: string;
} {
  const filter = attentionFilters.find((item) => item === search.filter);
  const { finding } = search;
  return {
    ...(filter ? { filter } : {}),
    ...(typeof finding === "string" && finding.length > 0 && finding.length <= 200
      ? { finding }
      : {}),
  };
}

const ruleDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const ruleDateAndYear = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

/** What a rule by pattern covers, in words. */
export function patternText(pattern: NonNullable<FindingRule["pattern"]>): string {
  return `${pattern.level ? `${pattern.level} updates` : "every update"} of ${pattern.packages}${
    pattern.everywhere ? ", in every project and on This PC" : ""
  }`;
}

/**
 * What a rule says about its finding: until when it is snoozed, or why it is ignored, and for a
 * rule by pattern what it covers.
 */
export function ruleLabel(
  rule: Pick<FindingRule, "mode" | "until" | "untilVersion" | "reason" | "pattern">,
  now = Date.now(),
): string {
  const base = ruleEnd(rule, now);
  return rule.pattern ? `${base} — rule for ${patternText(rule.pattern)}` : base;
}

function ruleEnd(
  rule: Pick<FindingRule, "mode" | "until" | "untilVersion" | "reason">,
  now: number,
): string {
  if (rule.mode === "ignore") return rule.reason ? `Ignored: ${rule.reason}` : "Ignored";
  if (rule.untilVersion !== undefined)
    return `Snoozed until a version newer than ${rule.untilVersion}`;
  // A date that cannot be read says only that the finding is snoozed; it never fails the page.
  const until = Date.parse(rule.until ?? "");
  if (Number.isNaN(until)) return "Snoozed";
  const sameYear = new Date(until).getFullYear() === new Date(now).getFullYear();
  return `Snoozed until ${(sameYear ? ruleDate : ruleDateAndYear).format(until)}`;
}

/** How many findings a snooze or ignore rule hides now. */
export const suppressedCount = (snapshot: Pick<MonitoringSnapshot, "findings">) =>
  snapshot.findings.filter((finding) => finding.ruleId !== undefined).length;

/**
 * The findings that were announced, newest first: the events a shown summary covered, each with
 * whether its finding is still open. The coordinator keeps the newest 200.
 */
export function notificationHistory(snapshot: {
  notifications: MonitoringSnapshot["notifications"];
  findings: readonly Pick<Finding, "id">[];
}) {
  const open = new Set(snapshot.findings.map((finding) => finding.id));
  // A time that cannot be read sorts last instead of dropping its event.
  const at = (value: string) => Date.parse(value) || 0;
  return snapshot.notifications
    .flatMap((event) =>
      event.deliveredAt === null
        ? []
        : [{ ...event, deliveredAt: event.deliveredAt, open: open.has(event.findingId) }],
    )
    .sort((a, b) => at(b.deliveredAt) - at(a.deliveredAt));
}

/** What the Background service page says about notifications waiting to be delivered, and whether a summary is pending. */
export function deliveryStatus(
  snapshot: Pick<
    MonitoringSnapshot,
    "notifications" | "notificationsWaiting" | "notificationSummary" | "settings"
  >,
): { text: string; pending: boolean } {
  const { notificationSummary: summary, settings } = snapshot;
  // The coordinator counts the events that can still become a summary; an older one reports them all.
  const waiting =
    snapshot.notificationsWaiting ??
    snapshot.notifications.filter((item) => !item.deliveredAt).length;
  if (summary)
    return {
      text: `${plural(summary.updateCount, "update")} and ${plural(summary.advisoryCount, "advisory finding")} are ready to review.${summary.endOfLifeCount ? ` ${plural(summary.endOfLifeCount, "runtime")} reached end of life.` : ""}${summary.quiet ? " The desktop notification waits until quiet hours end." : ""}`,
      pending: true,
    };
  if (waiting > 0)
    return {
      text: settings.digestAt
        ? `New findings are waiting for the daily digest at ${settings.digestAt}.`
        : "New findings are being combined into the next summary.",
      pending: true,
    };
  return { text: "No new findings are waiting.", pending: false };
}

export type SnoozeChoice = {
  label: string;
  body: { mode: "snooze"; days: 7 | 30 | 90 } | { mode: "snooze"; untilNewerVersion: true };
};

/** The snoozes a finding offers: 7, 30, or 90 days, and for an update with a SemVer candidate, until a newer version. */
export function snoozeChoices(finding: Pick<Finding, "kind" | "availableVersion">): SnoozeChoice[] {
  return [
    ...([7, 30, 90] as const).map((days) => ({
      label: `Snooze ${days} days`,
      body: { mode: "snooze" as const, days },
    })),
    ...(finding.kind === "update" && parseSemver(finding.availableVersion)
      ? [
          {
            label: `Snooze until a version newer than ${finding.availableVersion}`,
            body: { mode: "snooze" as const, untilNewerVersion: true as const },
          },
        ]
      : []),
  ];
}

/** Incomplete checks can be snoozed but never ignored, so a gap always comes back. */
export const canIgnore = (finding: Pick<Finding, "kind">) => finding.kind !== "coverage";

export function filterInstallations(
  installations: readonly Installation[],
  filter: InventoryFilter,
  source: string,
  query: string,
): Installation[] {
  const search = query.trim().toLowerCase();
  return installations.filter(
    (item) =>
      (filter === "all" ||
        item.updateStatus ===
          (filter === "updates" ? "available" : filter === "current" ? "current" : "unknown")) &&
      (source === "all" ||
        (source === "vendor" ? item.vendor !== undefined : item.manager === source)) &&
      `${item.name} ${item.manager ?? item.source} ${item.version}`.toLowerCase().includes(search),
  );
}

export type InstallationGroup = {
  source: "vendor" | "npm" | "bun" | "pnpm" | "other";
  items: Installation[];
};

/** The list by where each tool came from, always in this order; within a group, updates come first. */
export function groupInstallations(installations: readonly Installation[]): InstallationGroup[] {
  const groups: InstallationGroup[] = [
    { source: "vendor", items: [] },
    { source: "npm", items: [] },
    { source: "bun", items: [] },
    { source: "pnpm", items: [] },
    { source: "other", items: [] },
  ];
  for (const item of installations) {
    const source = item.vendor ? "vendor" : (item.manager ?? "other");
    groups.find((group) => group.source === source)!.items.push(item);
  }
  const rank = (item: Installation) => (item.updateStatus === "available" ? 0 : 1);
  for (const { items } of groups)
    items.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, "en"));
  return groups;
}

/**
 * What a PC's last scan says about known vulnerabilities in installed tools, read from its
 * coverage note. `vulnerable` is how many listed tools have an advisory. Without the note no
 * check ran (an older coordinator, or no tool from the public npm registry), and it says so.
 */
export function pcAdvisoryNote(
  inventory: Pick<MonitoringSnapshot["inventory"], "evidence" | "updateEvidence">,
  vulnerable: number,
): string {
  const counts = (inventory.updateEvidence ?? inventory.evidence).coverage
    .map((note) => /^OSV npm version queries: (\d+)\/(\d+) global tools$/.exec(note))
    .find((match) => match !== null);
  if (!counts)
    return "Installed versions are not checked for known vulnerabilities; only the version an update would install is.";
  const [checked, total] = [Number(counts[1]), Number(counts[2])];
  const found = vulnerable
    ? `${vulnerable} ${vulnerable === 1 ? "has" : "have"} a known advisory`
    : "";
  return checked < total
    ? `Installed versions of ${checked} of ${total} npm, Bun and pnpm tools were checked for known vulnerabilities; ${found ? `${found}, and ` : ""}the rest are unknown.`
    : `${total === 1 ? "The installed version of 1 npm, Bun or pnpm tool was" : `Installed versions of ${total} npm, Bun and pnpm tools were`} checked for known vulnerabilities; ${found || "none has a known advisory"}. Tools installed another way are not checked.`;
}

/**
 * A PC's one-line result. "Up to date" only when every tool was checked and is current, and never
 * for results `retained` from a paired PC that cannot be read now.
 */
export function pcHeadline(
  inventory: MonitoringSnapshot["inventory"],
  retained = false,
): {
  tone: "success" | "info" | "neutral" | "warning";
  text: string;
} {
  const { installations, evidence, updateEvidence } = inventory;
  const updates = installations.filter((item) => item.updateStatus === "available").length;
  if (updateEvidence?.status === "failed")
    return { tone: "warning", text: plural(updates, "previously recorded global tool update") };
  if (updateEvidence?.status !== "complete" && updateEvidence?.status !== "partial")
    return {
      tone: "neutral",
      text:
        evidence.status === "scanning"
          ? "Checking global tool updates"
          : updateEvidence?.status === "not-scanned"
            ? "Ready to check for updates"
            : "Update checks unavailable",
    };
  if (retained)
    return { tone: "warning", text: plural(updates, "previously recorded global tool update") };
  if (updates > 0) return { tone: "info", text: `${plural(updates, "update")} available` };
  const count = installations.length;
  if (
    count > 0 &&
    evidence.status === "complete" &&
    updateEvidence.status === "complete" &&
    installations.every((item) => item.updateStatus === "current")
  )
    return {
      tone: "success",
      text: count === 1 ? "Your tool is up to date" : `All ${count} tools are up to date`,
    };
  return { tone: "neutral", text: "No confirmed updates" };
}

/**
 * Whether Update now (or its command) applies to a global tool. A registry package updates on
 * this PC or a paired one; a vendor CLI updates itself, only from the desktop app on this PC;
 * a system package only ever offers its command.
 */
export function canUpdateInstallation(item: Installation, remote: boolean): boolean {
  if (item.system) return item.updateStatus === "available";
  if (item.vendor) return !remote && vendorUpdatable(item);
  return (
    item.availableVersion !== null &&
    item.updateStatus === "available" &&
    item.origin === "registry"
  );
}

export function installationCandidate(
  installation: Pick<Installation, "availableVersion" | "updateStatus">,
  failed = false,
): string {
  return installation.availableVersion
    ? `${installation.availableVersion}${failed || installation.updateStatus === "unknown" ? " · previous, unverified" : ""}`
    : "";
}

export function pcUpdateState(inventory: MonitoringSnapshot["inventory"]): {
  title: string;
  description: string;
} {
  const evidence = inventory.updateEvidence;
  if (inventory.evidence.status === "scanning" || evidence?.status === "scanning")
    return {
      title: "Checking global tools for updates",
      description: "Previous evidence remains readable while this scan collects new results.",
    };
  if (evidence?.status === "failed" || inventory.evidence.status === "failed")
    return {
      title: "Update checking could not finish",
      description:
        "Review the failed checks below and scan again. Previous results remain unverified.",
    };
  const managers = inventory.managers ?? [];
  if (
    inventory.installations.length === 0 &&
    managers.length > 0 &&
    managers.every((item) => item.status === "not-installed")
  )
    return {
      title: "No npm or Bun installation detected",
      description:
        "There are no detected package managers to inspect. Scan again after npm or Bun is available on this PC.",
    };
  if (
    inventory.installations.length === 0 &&
    managers.some((item) => item.status === "detected") &&
    managers.every((item) => item.status !== "unavailable") &&
    inventory.evidence.status === "complete"
  )
    return {
      title: "No global tools found",
      description:
        "The detected package managers have no global packages in their checked installation locations.",
    };
  if (!evidence || evidence.status === "unsupported")
    return {
      title: "Global tool update checking unavailable",
      description:
        "Global tools have been collected, but this source has no verified update result. Choose All tools to inspect them and review coverage below.",
    };
  if (evidence.status === "not-scanned")
    return {
      title: "Scan this PC to check for updates",
      description:
        "No update check has completed yet. Choose All tools to inspect retained inventory.",
    };
  // The page shows this under Updates available, which leaves out every tool without an update.
  const count = inventory.installations.length;
  const hidden = count
    ? `${plural(count, "installed tool")} without a confirmed update ${noun(count, "is", "are")} hidden. Choose All tools to see ${noun(count, "it", "them")}. `
    : "";
  const result =
    evidence.status === "complete"
      ? "No updates were found at the checked sources. Private, linked and unsupported packages, and other copies, remain unverified; review source coverage below."
      : "Some checks could not complete. No update candidates are confirmed in the collected results; review coverage below.";
  return { title: "No confirmed updates found", description: hidden + result };
}

export function globalToolSourceState(source: GlobalToolSource): {
  label: string;
  tone: "neutral" | "warning";
  description: string;
} {
  if (source.status === "not-installed")
    return {
      label: "Not installed",
      tone: "neutral",
      description: "No installation was detected for this owner.",
    };
  if (source.status === "unavailable")
    return {
      label: "Unavailable",
      tone: "warning",
      description:
        source.error ?? "Detection or access could not finish. Previous evidence remains visible.",
    };
  return {
    label: `Detected${source.version ? ` · ${source.version}` : ""}`,
    tone: source.registry === "public" && source.blockedScopes.length === 0 ? "neutral" : "warning",
    description:
      source.registry === "public"
        ? "Public npm registry checks are available. Linked packages and excluded scopes remain unverified."
        : "Registry configuration could not be verified as public. Installed versions remain readable; upgrade checks are unverified.",
  };
}

export function scanStage(scan: Pick<ActiveScan, "stage" | "completed" | "total">): {
  label: string;
  value?: number;
  max?: number;
  count: string;
} {
  const labels: Record<ActiveScan["stage"], string> = {
    inventory: "Reading global tools",
    "pc-updates": "Checking global tool updates",
    "project-inputs": "Reading project inputs",
    advisories: "Checking advisories",
    "advisory-details": "Reading advisory details",
    "native-versions": "Checking updates with the package manager",
    versions: "Checking available versions",
    "release-facts": "Checking release age, license, and provenance",
    saving: "Saving scan evidence",
  };
  const known =
    scan.total !== null &&
    scan.completed !== null &&
    Number.isFinite(scan.total) &&
    Number.isFinite(scan.completed) &&
    scan.total > 0 &&
    scan.completed >= 0 &&
    scan.completed <= scan.total;
  return {
    label: labels[scan.stage],
    ...(known ? { value: scan.completed!, max: scan.total! } : {}),
    count: known
      ? `${scan.completed}/${scan.total}${scan.stage === "advisories" || scan.stage === "versions" || scan.stage === "native-versions" || scan.stage === "release-facts" ? " packages" : scan.stage === "advisory-details" ? " advisories" : ""}`
      : "",
  };
}

export function scanDuration(startedAt: string, endedAt: string): string {
  const duration = Date.parse(endedAt) - Date.parse(startedAt);
  if (!Number.isFinite(duration) || duration < 0) return "Elapsed time unavailable";
  const seconds = Math.floor(duration / 1_000);
  return seconds >= 60
    ? `${Math.floor(seconds / 60)}m ${seconds % 60}s elapsed`
    : `${seconds}s elapsed`;
}

/** Whether the sidebar shows the in-app updater: the bridge must be supported, and either the coordinator reports a release or the updater has moved past idle. */
/** Whether a newer Versionstead is on offer: a release the owner skipped is not. */
export const offersAppUpdate = (update: AppUpdate | undefined): boolean =>
  update?.status === "available" && !update.skipped;

export function showsAppUpdater(
  bridgeStatus: AppUpdateState["status"] | null,
  available: boolean,
): boolean {
  return (
    bridgeStatus !== null &&
    bridgeStatus !== "unsupported" &&
    (available || bridgeStatus !== "idle")
  );
}
