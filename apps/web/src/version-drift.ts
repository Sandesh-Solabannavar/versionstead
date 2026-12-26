import {
  globalManagerNames,
  type Dependency,
  type Installation,
  type MonitoringSnapshot,
  type Project,
} from "@versionstead/contracts/monitoring";
import { findingsRetained, workspaceLabel } from "./monitoring-view.ts";
import { dependencyUpgradeCommand, globalUpgradeCommand } from "./upgrade-commands.ts";
import { parseSemver, versionAtLeast } from "./versions.ts";

export type DriftUsage = {
  subjectId: string;
  subjectLabel: string;
  /** Where the copy lives: a workspace ("root", "packages/app"), or the global manager ("npm", "Bun", "pnpm"). */
  where: string;
  /** The name it is installed under; an alias differs from its package. */
  name: string;
  version: string;
  /** Older than the row's target. A copy at or newer than the target (a prerelease can be) is not behind. */
  behind: boolean;
  /** Moves this copy to the row's target; null unless it is behind and a safe command exists. */
  command: string | null;
  /** On a connected PC: there is never a command for it here. */
  elsewhere?: true;
};
export type DriftRow = {
  key: string;
  packageName: string;
  /**
   * "global" rows hold tool installations: This PC's (`subjectId` is the device id), whose commands
   * are built from PC results, and connected PCs' (`subjectId` is the connected PC's id), which
   * have none. "projects" rows hold only this PC's project dependencies.
   */
  scope: "projects" | "global";
  /**
   * The version the copies align to: the newest stable version in use, or the newest prerelease only
   * when no stable version is in use. A prerelease newer than a stable target is left as it is.
   */
  target: string;
  /** Distinct versions in use, newest first; a prerelease counts. */
  versions: string[];
  usages: DriftUsage[];
};

// One fixed collation, so the order is the same on every machine whatever its language
// (Estonian, for one, sorts "zod" before "tsx").
export const compareText = new Intl.Collator("en").compare;
// Newest first by SemVer precedence. Versions of equal precedence (build metadata only) are told
// apart by their text, so the order never depends on which copy came first in the snapshot.
// ponytail: such copies still count as separate versions; strip build metadata if that ever shows
// up in real evidence.
export const newestFirst = (a: string, b: string) =>
  versionAtLeast(a, b) ? (versionAtLeast(b, a) ? compareText(a, b) : -1) : 1;
// Projects can share a display name, so ties fall back to the project id and then the version. The
// project root and a workspace folder named "root" also read alike; their commands tell them apart.
const byPlace = (a: DriftUsage, b: DriftUsage) =>
  compareText(a.subjectLabel, b.subjectLabel) ||
  compareText(a.where, b.where) ||
  compareText(a.name, b.name) ||
  compareText(a.subjectId, b.subjectId) ||
  newestFirst(a.version, b.version) ||
  compareText(a.command ?? "", b.command ?? "");

/** The copies that need a change first, each group in place order, so the sheet opens on what there is to do. */
export const behindFirst = (usages: readonly DriftUsage[]): DriftUsage[] =>
  usages.toSorted((a, b) => Number(b.behind) - Number(a.behind));

/**
 * What the sheet offers for one copy: nothing when it needs no change, the reason when it has no
 * command, or its command. This PC's commands come from its update results, so they wait while
 * those are unverified or in flux or the coordinator is out of reach (`hold` says why).
 */
export function usageAction(
  row: Pick<DriftRow, "scope">,
  usage: Pick<DriftUsage, "behind" | "command" | "elsewhere">,
  hold: string | null,
): "unchanged" | "elsewhere" | "none" | "held" | "copy" {
  if (!usage.behind) return "unchanged";
  if (usage.elsewhere) return "elsewhere";
  if (!usage.command) return "none";
  return row.scope === "global" && hold !== null ? "held" : "copy";
}

/** The distinct versions, newest first, and the one the copies align to. */
function alignment(found: readonly string[]) {
  const versions = [...new Set(found)].sort(newestFirst);
  // Stable first, so no copy is ever moved onto a prerelease while a stable version is in use.
  const target = versions.find((version) => parseSemver(version)?.pre.length === 0) ?? versions[0]!;
  return { versions, target };
}

export function grouped<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
}

type Compared = Pick<MonitoringSnapshot, "device" | "projects" | "inventory">;
/** A connected PC and the evidence it sent, if any. Only its global tools are compared. */
export type OtherPc = {
  id: string;
  label: string;
  snapshot: Pick<MonitoringSnapshot, "inventory"> | null;
};

/**
 * Every copy that can be compared, by package: direct registry dependencies, and managed global
 * tools, on this PC (`pc` is null) and on each connected PC.
 */
function comparableCopies(snapshot: Compared, others: readonly OtherPc[]) {
  const tools = (inventory: MonitoringSnapshot["inventory"], pc: OtherPc | null) =>
    inventory.installations
      .filter(
        (installation: Installation) =>
          installation.origin === "registry" &&
          installation.manager !== undefined &&
          parseSemver(installation.version) !== null,
      )
      .map((copy) => ({ copy, pc }));
  return {
    projects: grouped(
      snapshot.projects.flatMap((project) =>
        project.dependencies
          .filter(
            (dependency) =>
              dependency.origin === "registry" &&
              dependency.role !== "transitive" &&
              parseSemver(dependency.resolved) !== null,
          )
          .map((dependency): { project: Project; dependency: Dependency } => ({
            project,
            dependency,
          })),
      ),
      ({ dependency }) => dependency.packageName,
    ),
    global: grouped(
      [
        ...tools(snapshot.inventory, null),
        ...others.flatMap((pc) => (pc.snapshot ? tools(pc.snapshot.inventory, pc) : [])),
      ],
      ({ copy }) => copy.packageId ?? copy.name,
    ),
  };
}

/**
 * What a drift result rests on, so "none" is never said of nothing: how many packages had more than
 * one copy to compare, which targets have no evidence at all, and which only have earlier evidence.
 */
export function driftCoverage(
  snapshot: Compared,
  others: readonly OtherPc[] = [],
): {
  compared: number;
  unchecked: string[];
  earlier: string[];
} {
  const { projects, global } = comparableCopies(snapshot, others);
  const targets = [
    ...snapshot.projects.map(({ name, evidence }) => ({ name, evidence })),
    { name: "This PC", evidence: snapshot.inventory.evidence },
    // A connected PC that has sent nothing has no evidence to compare.
    ...others.map((pc) => ({ name: pc.label, evidence: pc.snapshot?.inventory.evidence ?? null })),
  ];
  const named = (matches: (evidence: Project["evidence"] | null) => boolean) =>
    targets.filter(({ evidence }) => matches(evidence)).map(({ name }) => name);
  return {
    compared: [...projects.values(), ...global.values()].filter((copies) => copies.length > 1)
      .length,
    unchecked: named((evidence) => !evidence || evidence.lastSuccess === null),
    earlier: named(
      (evidence) =>
        !!evidence && evidence.lastSuccess !== null && findingsRetained(evidence.status),
    ),
  };
}

/**
 * Packages in use at more than one version: direct registry dependencies across the selected
 * projects and their workspaces, and copies of the same global tool, on this PC and on the
 * connected PCs. Only SemVer versions from collected evidence are compared; this is a view, never a
 * notification.
 */
export function versionDrift(snapshot: Compared, others: readonly OtherPc[] = []): DriftRow[] {
  const rows: DriftRow[] = [];
  const { projects: uses, global: tools } = comparableCopies(snapshot, others);
  for (const [packageName, copies] of uses) {
    const { versions, target } = alignment(copies.map(({ dependency }) => dependency.resolved!));
    if (versions.length < 2) continue;
    rows.push({
      key: `projects:${packageName}`,
      packageName,
      scope: "projects",
      target,
      versions,
      usages: copies
        .map(({ project, dependency }) => {
          const behind = !versionAtLeast(dependency.resolved, target);
          return {
            subjectId: project.id,
            subjectLabel: project.name,
            where: workspaceLabel(dependency.importer),
            name: dependency.name,
            version: dependency.resolved!,
            behind,
            command: behind ? dependencyUpgradeCommand(project, dependency, target) : null,
          };
        })
        .sort(byPlace),
    });
  }
  for (const [packageName, copies] of tools) {
    const { versions, target } = alignment(copies.map(({ copy }) => copy.version));
    if (versions.length < 2) continue;
    rows.push({
      key: `global:${packageName}`,
      packageName,
      scope: "global",
      target,
      versions,
      usages: copies
        .map(({ copy, pc }): DriftUsage => {
          const behind = !versionAtLeast(copy.version, target);
          return {
            subjectId: pc ? pc.id : snapshot.device.id,
            subjectLabel: pc ? pc.label : "This PC",
            // ponytail: two global locations of one manager read alike here and share one generic
            // command, which installs where that manager installs; name the locations if that misleads.
            where: globalManagerNames[copy.manager ?? "npm"],
            name: copy.name,
            version: copy.version,
            behind,
            // This PC's update results back its command; another PC's copy is updated there.
            command: behind && !pc ? globalUpgradeCommand(copy, target) : null,
            ...(pc ? { elsewhere: true as const } : {}),
          };
        })
        .sort(byPlace),
    });
  }
  return rows.sort(
    (a, b) => compareText(a.packageName, b.packageName) || compareText(a.scope, b.scope),
  );
}
