import type {
  AttentionCounts,
  Dependency,
  Finding,
  Installation,
  MonitoringSnapshot,
  Project,
  ScanEvidence,
} from "./monitoring.ts";

// What needs attention, decided in one place: the Needs attention page lists it and the coordinator
// counts it for the tray, so the two can never disagree.

// Strict SemVer 2.0.0. Anything else is not classified or compared.
const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

type Semver = { core: number[]; pre: string[] };

export function parseSemver(value: string | null | undefined): Semver | null {
  const match = value ? semverPattern.exec(value) : null;
  if (!match) return null;
  const core = [Number(match[1]), Number(match[2]), Number(match[3])];
  return core.every(Number.isSafeInteger) ? { core, pre: match[4]?.split(".") ?? [] } : null;
}

// SemVer precedence: build metadata is ignored and a release outranks its own prereleases.
function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    const difference = a.core[i]! - b.core[i]!;
    if (difference) return Math.sign(difference);
  }
  if (!a.pre.length || !b.pre.length) return Math.sign(b.pre.length - a.pre.length);
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const numeric = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (numeric[0] && numeric[1]) return Math.sign(Number(x) - Number(y));
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Whether `version` is at least `minimum`; false when either is not SemVer. */
export function versionAtLeast(
  version: string | null | undefined,
  minimum: string | null | undefined,
): boolean {
  const a = parseSemver(version);
  const b = parseSemver(minimum);
  return !!a && !!b && compareSemver(a, b) >= 0;
}

// Commands for the owner to copy and run themselves; nothing in Versionstead runs them.
// Every value that reaches one is validated here, because it came from a lockfile.

// Mirrors the coordinator's package-name check (apps/server/src/adapters/projects.ts).
export const validName = (name: string) =>
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) && name.length <= 214;

const plainPath = /^[A-Za-z0-9._/-]+$/;
// Anything else a workspace name may hold is double-quoted, and only from this alphabet: letters
// and digits of any script, space, and @ + ~. Every other character yields no command, among them
// & | ; < > ^ % ! $ ` \ " ' ( ) # , = and wildcards, control or look-alike characters. Quoting
// is no defense for those: cmd.exe re-parses the arguments of a .cmd shim (npm, pnpm), and
// PowerShell passes a quoted word without its quotes, so an & ran the rest as another command.
const quotablePath = /^[\p{L}\p{N} ._/@+~-]+$/u;

/** A workspace path as one shell word: bare when plain, double-quoted when it needs it. */
function shellPath(importer: string, prefix = ""): string | null {
  // Not a workspace: an option, or a path with a blank segment (an absolute path has one) or a
  // segment ending in a dot (that covers ".."). pnpm also reads a trailing "..." in a filter as
  // "and its dependencies".
  if (
    !importer ||
    importer.startsWith("-") ||
    importer.split("/").some((segment) => !segment.trim() || segment.endsWith("."))
  )
    return null;
  const path = prefix + importer;
  return plainPath.test(path) ? path : quotablePath.test(path) ? `"${path}"` : null;
}

export type Role = Exclude<Dependency["role"], "transitive">;

const roleFlags = {
  npm: { production: "", development: "--save-dev", optional: "--save-optional" },
  pnpm: { production: "", development: "-D", optional: "-O" },
  bun: { production: "", development: "--dev", optional: "--optional" },
  yarn: { production: "", development: "--dev", optional: "--optional" },
} as const;

/**
 * `name@version` for a registry dependency at an exact version, or null when no command is safe:
 * aliases, workspace/git/local/unknown sources, transitive dependencies, an invalid name or version.
 */
export function upgradeSpec(
  dependency: Pick<Dependency, "name" | "packageName" | "requested" | "origin" | "role">,
  version: string | null,
): string | null {
  return dependency.origin !== "registry" ||
    dependency.role === "transitive" ||
    dependency.name !== dependency.packageName ||
    dependency.requested?.startsWith("npm:") ||
    !validName(dependency.packageName) ||
    version === null ||
    !parseSemver(version)
    ? null
    : `${dependency.packageName}@${version}`;
}

/** One command adding exact specs to one workspace with one dependency role, or null when it cannot be built safely. */
export function addCommand(
  project: {
    packageManager: Project["packageManager"];
    pnpmWorkspace?: boolean | undefined;
    dependencies: readonly Pick<Dependency, "role" | "importer">[];
  },
  importer: string,
  role: Role,
  specs: readonly string[],
): string | null {
  const manager = project.packageManager;
  if (manager === "unknown" || specs.length === 0) return null;
  const flag = roleFlags[manager][role];
  const root = importer === ".";
  const path = root ? "" : shellPath(importer, manager === "pnpm" ? "./" : "");
  if (path === null) return null;
  const words =
    manager === "npm"
      ? ["npm install", ...specs, flag, root ? "" : `--workspace ${path}`]
      : manager === "bun"
        ? ["bun add", ...specs, flag, root ? "" : `--cwd ${path}`]
        : manager === "yarn"
          ? // Tried on Yarn 1.22 and Yarn 4.9. shortcut: Yarn 1 refuses the root of a workspace
            // project without -W, which Yarn 4 does not know, and says so; record which Yarn
            // wrote the lockfile if that root needs a command that runs as copied.
            [root ? "yarn add" : `yarn --cwd ${path} add`, ...specs, flag]
          : root
            ? [
                "pnpm add",
                ...specs,
                flag,
                // pnpm refuses to add to a workspace root without -w. Evidence from a coordinator before
                // pnpmWorkspace knows a workspace only from its packages' dependency records.
                project.pnpmWorkspace === true ||
                project.dependencies.some((d) => d.role !== "transitive" && d.importer !== ".")
                  ? "-w"
                  : "",
              ]
            : ["pnpm --filter", path, "add", ...specs, flag];
  return words.filter(Boolean).join(" ");
}

/**
 * The command that adds a registry dependency at an exact version, or null when none is safe:
 * aliases, workspace/git/local/unknown sources, transitive dependencies, an unknown package
 * manager, an invalid name or version, and workspace paths that cannot be quoted.
 */
export function dependencyUpgradeCommand(
  project: {
    packageManager: Project["packageManager"];
    pnpmWorkspace?: boolean | undefined;
    dependencies: readonly Pick<Dependency, "role" | "importer">[];
  },
  dependency: Pick<
    Dependency,
    "name" | "packageName" | "requested" | "origin" | "role" | "importer"
  >,
  version: string | null,
): string | null {
  const spec = upgradeSpec(dependency, version);
  return spec === null || dependency.role === "transitive"
    ? null
    : addCommand(project, dependency.importer, dependency.role, [spec]);
}

export function dependencyFindings(
  dependency: Dependency,
  findings: readonly Finding[],
): Finding[] {
  return findings.filter(
    (finding) =>
      dependency.origin === "registry" &&
      finding.kind !== "coverage" &&
      finding.packageName === dependency.packageName &&
      finding.name === dependency.name &&
      finding.installedVersion === dependency.resolved &&
      (finding.kind === "advisory" ||
        finding.kind === "lifecycle" ||
        finding.availableVersion === (dependency.availableVersion ?? dependency.latestVersion)),
  );
}

/** The highest of the listed fixed versions, or null when none can be compared. */
export function highestVersion(versions: readonly (string | null)[]): string | null {
  return versions.reduce<string | null>(
    (highest, version) =>
      parseSemver(version) && (highest === null || versionAtLeast(version, highest))
        ? version
        : highest,
    null,
  );
}

/**
 * The command that moves one direct copy to the highest fixed version its advisories list, or null
 * when none is listed or no command can safely reach it.
 */
export function listedFix(
  project: Pick<Project, "packageManager" | "pnpmWorkspace" | "dependencies">,
  dependency: Dependency,
  advisories: readonly Finding[],
): { from: string; to: string; command: string } | null {
  const to = highestVersion(
    dependencyFindings(dependency, advisories).map((finding) => finding.availableVersion),
  );
  const command = dependencyUpgradeCommand(project, dependency, to);
  return to && command && dependency.resolved ? { from: dependency.resolved, to, command } : null;
}

/**
 * The command that installs a global tool from the public registry at an exact version, or null
 * when no command is safe: a private, linked or unknown source, a tool installed under another
 * name, an invalid name or version.
 */
export function globalInstallCommand(
  tool: {
    manager?: Installation["manager"] | undefined;
    name: string;
    packageId?: string | undefined;
    origin?: Installation["origin"] | undefined;
  },
  version: string | null,
): string | null {
  const name = tool.packageId ?? tool.name;
  if (
    !tool.manager ||
    tool.origin !== "registry" ||
    // A package identity that differs from the installed name is an alias.
    name !== tool.name ||
    !validName(name) ||
    version === null ||
    !parseSemver(version)
  )
    return null;
  return tool.manager === "npm"
    ? `npm install --global ${name}@${version}`
    : tool.manager === "bun"
      ? `bun add --global ${name}@${version}`
      : `pnpm add -g ${name}@${version}`;
}

/**
 * The release cooldown a candidate is still inside: when it counts from, when it ends, and whether
 * the release date itself is known. Null when the cooldown is off or has passed; "unknown" when
 * neither the release date nor the time the release was first seen is known. Without a release
 * date the first sighting counts: the release is at least that old.
 */
export function releaseCooldown(
  publishedAt: string | undefined,
  cooldownDays: number,
  now: number,
  firstSeenAt?: string,
): { since: number; until: number; dated: boolean } | "unknown" | null {
  if (cooldownDays <= 0) return null;
  const instant = (value: string | undefined) =>
    value === undefined ? Number.NaN : Date.parse(value);
  const published = instant(publishedAt);
  const dated = Number.isFinite(published);
  const from = dated ? published : instant(firstSeenAt);
  if (!Number.isFinite(from)) return "unknown";
  // A clock ahead of ours is not a release in the future: it was released, or seen, just now.
  const since = Math.min(from, now);
  const until = since + cooldownDays * 86_400_000;
  return until <= now ? null : { since, until, dated };
}

/** A global tool's own advisories: about the published package and the version installed now. */
export function toolAdvisories(tool: Installation, findings: readonly Finding[]): Finding[] {
  return findings.filter(
    (finding) =>
      finding.kind === "advisory" &&
      tool.origin === "registry" &&
      finding.name === tool.name &&
      finding.packageName === (tool.packageId ?? null) &&
      finding.installedVersion === tool.version,
  );
}

/**
 * The command that moves one global tool to the highest fixed version its advisories list, or null
 * when none is listed or no command can safely reach it.
 */
export function globalToolFix(
  tool: Installation,
  advisories: readonly Finding[],
): { from: string; to: string; command: string } | null {
  const to = highestVersion(
    toolAdvisories(tool, advisories).map((finding) => finding.availableVersion),
  );
  const command = globalInstallCommand(tool, to);
  return to && command ? { from: tool.version, to, command } : null;
}

/**
 * Whether evidence is older than twice its scan interval. A pause does not make it fresher, and
 * a target that never succeeded has no age to call stale.
 */
// Git and private packages: no public source can check them, so they are counted, never called clean.
export const outsidePublic = (item: Dependency) =>
  item.origin === "git" || item.origin === "unknown";
/** The project has packages and none could be checked: its lack of findings says nothing. */
export const nothingChecked = (project: Pick<Project, "dependencies">) =>
  project.dependencies.length > 0 && project.dependencies.every(outsidePublic);

/**
 * Minutes between a project's automatic scans: its own, else the shared setting. A project whose
 * scans are paused is judged by the shared setting too, so its evidence still reads as out of date.
 */
export const projectScanInterval = (
  project: Pick<Project, "schedule">,
  settings: Pick<MonitoringSnapshot["settings"], "projectIntervalMinutes">,
): number =>
  typeof project.schedule === "number" ? project.schedule : settings.projectIntervalMinutes;

export function evidenceStale(
  lastSuccess: string | null,
  intervalMinutes: number,
  now: number,
): boolean {
  return now - (lastSuccess ? Date.parse(lastSuccess) : Number.NaN) > 2 * intervalMinutes * 60_000;
}

function incompleteEvidence(evidence: ScanEvidence): boolean {
  return evidence.status !== "complete" && evidence.status !== "scanning";
}

/** The parts of a snapshot that decide what needs attention. */
export type AttentionState = Pick<
  MonitoringSnapshot,
  "device" | "settings" | "inventory" | "projects" | "findings" | "scanProgress"
>;

/**
 * This PC and each project with what its last checks missed. `updates` prefers this PC's update
 * check over its inventory; without `now` nothing is called out of date.
 */
export function attentionTargets(snapshot: AttentionState, now?: number, updates = false) {
  // A snoozed incomplete check takes its target out of the incomplete count, while the target's
  // evidence keeps its Partial or Failed status.
  const snoozedGaps = new Set(
    snapshot.findings
      .filter((finding) => finding.kind === "coverage" && finding.ruleId !== undefined)
      .map((finding) => finding.subjectId),
  );
  const { evidence: pcEvidence, updateEvidence } = snapshot.inventory;
  const targets = [
    {
      id: snapshot.device.id,
      label: snapshot.device.label,
      kind: "pc" as const,
      project: null,
      evidence:
        updateEvidence &&
        (updates || (!incompleteEvidence(pcEvidence) && incompleteEvidence(updateEvidence)))
          ? updateEvidence
          : pcEvidence,
      gaps:
        incompleteEvidence(pcEvidence) || (!!updateEvidence && incompleteEvidence(updateEvidence)),
      newSince: pcEvidence.previousSuccess,
      baseline: pcEvidence.firstSuccess,
    },
    ...snapshot.projects.map((project) => ({
      id: project.id,
      label: project.name,
      kind: "project" as const,
      project,
      evidence: project.evidence,
      gaps:
        incompleteEvidence(project.evidence) ||
        project.dependencies.some(
          (dependency) =>
            dependency.versionStatus === "failed" || dependency.advisoryStatus === "failed",
        ),
      newSince: project.evidence.previousSuccess,
      baseline: project.evidence.firstSuccess,
    })),
  ];
  return targets.map(({ gaps, ...target }) => {
    const active =
      snapshot.scanProgress?.active?.targetId === target.id ||
      target.evidence.status === "scanning";
    const queued =
      snapshot.scanProgress?.queued.some((item) => item.targetId === target.id) ?? false;
    return {
      ...target,
      incomplete: gaps && !snoozedGaps.has(target.id),
      active,
      queued,
      stale:
        now !== undefined &&
        !active &&
        !queued &&
        evidenceStale(
          target.evidence.lastSuccess,
          target.kind === "pc"
            ? snapshot.settings.pcIntervalMinutes
            : projectScanInterval(target.project, snapshot.settings),
          now,
        ),
    };
  });
}

/** How many packages Needs attention lists under Fix now, and how many targets under Not checked. */
export function attentionCounts(snapshot: AttentionState, now: number): AttentionCounts {
  const advisories = new Map<string, Map<string, Finding[]>>();
  const reported = new Set<string>();
  for (const finding of snapshot.findings) {
    if (finding.ruleId !== undefined) continue;
    if (finding.kind === "coverage") reported.add(finding.subjectId);
    if (finding.kind !== "advisory") continue;
    const packages = advisories.get(finding.subjectId) ?? new Map<string, Finding[]>();
    advisories.set(finding.subjectId, packages);
    packages.set(finding.name, [...(packages.get(finding.name) ?? []), finding]);
  }
  let fixable = 0;
  for (const project of snapshot.projects) {
    const packages = advisories.get(project.id);
    if (!packages) continue;
    fixable += new Set(
      project.dependencies
        .filter((dependency) => {
          const found = packages.get(dependency.name);
          return found && listedFix(project, dependency, found) !== null;
        })
        .map((dependency) => dependency.name),
    ).size;
  }
  // This PC's global tools, one entry per tool name however many roots hold it.
  const tools = advisories.get(snapshot.device.id);
  if (tools)
    fixable += new Set(
      snapshot.inventory.installations
        .filter((tool) => {
          const found = tools.get(tool.name);
          return found && globalToolFix(tool, found) !== null;
        })
        .map((tool) => tool.name),
    ).size;
  return {
    fixable,
    incomplete: attentionTargets(snapshot, now).filter(
      (target) => target.incomplete || target.stale || reported.has(target.id),
    ).length,
  };
}
