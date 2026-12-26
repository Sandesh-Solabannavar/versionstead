import {
  globalToolFix,
  highestVersion,
  listedFix,
  nothingChecked,
  toolAdvisories,
} from "@versionstead/contracts/attention";
import type {
  Dependency,
  Finding,
  Installation,
  Project,
} from "@versionstead/contracts/monitoring";
import { globalManagerNames } from "@versionstead/contracts/monitoring";
import {
  compareFindings,
  dependencyFindings,
  dependencyUpgradeOption,
  findingsRetained,
  workspaceLabel,
  type AttentionGroup,
  type UpgradeOption,
} from "./monitoring-view.ts";
import { updateKind, versionAtLeast } from "./versions.ts";

export { highestVersion };

/** One installed version of a package and the version its advisories list as fixed. */
export type FixStep = { from: string; to: string };
export type PackageFix = {
  steps: FixStep[];
  /** One exact-version command per workspace. Copy only. */
  commands: UpgradeOption[];
  /** Advisories whose listed fixed version these commands reach. */
  covered: number;
  /** A newer checked release than the fix, when one is known. */
  newer: string | null;
};
/** A package with known advisories in one target: one entry, however many advisories it has. */
export type PackageItem = {
  key: string;
  subjectId: string;
  subjectLabel: string;
  project: Project | null;
  name: string;
  packageName: string | null;
  /** One per advisory and installed version, most severe first. */
  advisories: Finding[];
  /** One per advisory: a snooze or ignore rule covers every installed version of it. */
  ruleTargets: Finding[];
  /** Direct records with an advisory; empty when only other packages bring it in. */
  direct: Dependency[];
  /** This PC's installed copies of a global tool with an advisory; empty in a project. */
  tools: Installation[];
  fix: PackageFix | null;
  /** The last scan did not confirm these findings. */
  retained: boolean;
};

const unique = <T>(items: readonly T[], key: (item: T) => string): T[] => [
  ...new Map(items.toReversed().map((item) => [key(item), item])).values(),
];
const advisoryId = (finding: Finding) => finding.advisoryUrl ?? finding.id;

// What a rule made from a finding covers, as the server's ruleScope keys it: an advisory in every
// installed version, a package's updates whatever the version. Other kinds are matched by themselves.
const ruleReach = (finding: Finding) =>
  JSON.stringify([
    finding.subjectId,
    finding.kind,
    finding.packageName ?? finding.name,
    finding.kind === "advisory"
      ? advisoryId(finding)
      : finding.kind === "update"
        ? null
        : finding.id,
  ]);
/** The findings among `open` that rules made from `targets` hide: the number the owner is told. */
export function hiddenBy(targets: readonly Finding[], open: readonly Finding[]): Finding[] {
  const reach = new Set(targets.map(ruleReach));
  // The targets themselves count even when `open` does not list them.
  return [...new Set([...targets, ...open.filter((finding) => reach.has(ruleReach(finding)))])];
}

/**
 * Commands that move each direct copy to the highest fixed version its advisories list. That is the
 * provider's boundary, so a reached boundary is reported as "listed fix", never as safe. A copy that
 * needs an alias, another source, or a path that cannot be quoted gets no command.
 */
function packageFix(
  project: Project | null,
  direct: readonly Dependency[],
  tools: readonly Installation[],
  advisories: readonly Finding[],
): PackageFix | null {
  const steps = new Map<string, FixStep>();
  const commands = new Map<string, UpgradeOption>();
  const newer: (string | null)[] = [];
  const add = (
    fix: { from: string; to: string; command: string } | null,
    where: string,
    update: string | null | undefined,
  ) => {
    if (!fix) return;
    const { from, to, command } = fix;
    steps.set(from, { from, to });
    commands.set(command, { where, command, version: to });
    if (update && update !== to && versionAtLeast(update, to)) newer.push(update);
  };
  if (project)
    for (const dependency of direct)
      add(
        listedFix(project, dependency, advisories),
        workspaceLabel(dependency.importer),
        dependencyUpgradeOption(project, dependency)?.version,
      );
  // A global tool is installed at the listed version with the manager that holds it.
  for (const tool of tools)
    add(
      globalToolFix(tool, advisories),
      globalManagerNames[tool.manager ?? "npm"],
      tool.availableVersion,
    );
  if (!commands.size) return null;
  return {
    steps: [...steps.values()],
    commands: [...commands.values()],
    covered: advisories.filter((finding) =>
      versionAtLeast(steps.get(finding.installedVersion ?? "")?.to, finding.availableVersion),
    ).length,
    newer: highestVersion(newer),
  };
}

/** Packages with advisories, most severe first; among equals, the one with most advisories. */
export function packageItems(
  target: Pick<AttentionGroup, "id" | "label" | "project"> & {
    retained: boolean;
    tools?: readonly Installation[];
  },
  findings: readonly Finding[],
): PackageItem[] {
  const byName = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (finding.kind !== "advisory") continue;
    const group = byName.get(finding.name);
    if (group) group.push(finding);
    else byName.set(finding.name, [finding]);
  }
  const dependencies = new Map<string, Dependency[]>();
  for (const dependency of target.project?.dependencies ?? []) {
    if (dependency.role === "transitive" || !byName.has(dependency.name)) continue;
    const group = dependencies.get(dependency.name);
    if (group) group.push(dependency);
    else dependencies.set(dependency.name, [dependency]);
  }
  return [...byName].map(([name, all]) => {
    const advisories = unique(all, (finding) =>
      JSON.stringify([advisoryId(finding), finding.installedVersion]),
    ).sort(compareFindings);
    const direct = (dependencies.get(name) ?? []).filter(
      (dependency) => dependencyFindings(dependency, advisories).length > 0,
    );
    const tools = (target.tools ?? []).filter(
      (tool) => toolAdvisories(tool, advisories).length > 0,
    );
    return {
      key: `package:${target.id}:${name}`,
      subjectId: target.id,
      subjectLabel: target.label,
      project: target.project,
      name,
      packageName: advisories[0]!.packageName,
      advisories,
      ruleTargets: unique(advisories, advisoryId).sort(compareFindings),
      direct,
      tools,
      fix: packageFix(target.project, direct, tools, advisories),
      retained: target.retained,
    };
  });
}

/** Every advisory of the package says only development dependencies lead to it; unknown is not that. */
const developmentOnly = (item: PackageItem) =>
  item.advisories.every((finding) => finding.developmentOnly === true);

/** One of the package's advisories is on CISA's list of vulnerabilities known to be exploited. */
export const knownExploited = (item: PackageItem) =>
  item.advisories.some((finding) => finding.knownExploitedSince !== undefined);

const roleLabels = {
  production: "Dependency",
  development: "Dev dependency",
  optional: "Optional dependency",
  transitive: "Indirect dependency",
} as const;

/**
 * Only the repository's provider reported it (GitHub Dependabot alerts): it names a manifest but no
 * installed version, so nothing here knows whether the package is direct, or how to update it.
 */
export const providerReported = (item: PackageItem) =>
  item.direct.length === 0 &&
  item.tools.length === 0 &&
  item.advisories.every((finding) => finding.manifestPath !== undefined);

/** "Dev dependency in 2 workspaces", or that another package brings it in, and where it ends up. */
export function packageRole(item: PackageItem): string {
  if (!item.project) return "Global tool";
  if (providerReported(item)) return `In ${item.advisories[0]!.manifestPath}`;
  const lead = item.direct[0];
  if (!lead) return `${roleLabels.transitive}${developmentOnly(item) ? ", development only" : ""}`;
  const workspaces = new Set(item.direct.map((dependency) => dependency.importer)).size;
  const shipped =
    item.direct.every((dependency) => dependency.role === "development") &&
    item.advisories.some((finding) => finding.developmentOnly === false);
  return `${roleLabels[lead.role]}${workspaces > 1 ? ` in ${workspaces} workspaces` : ""}${
    shipped ? ", also needed by shipped code" : ""
  }`;
}

/**
 * Most severe first; at the same severity, what is known to be exploited, then what ships before
 * what only development uses.
 */
export const comparePackages = (a: PackageItem, b: PackageItem) =>
  compareFindings({ ...a.advisories[0]!, name: "" }, { ...b.advisories[0]!, name: "" }) ||
  Number(knownExploited(b)) - Number(knownExploited(a)) ||
  Number(developmentOnly(a)) - Number(developmentOnly(b)) ||
  b.advisories.length - a.advisories.length ||
  a.name.localeCompare(b.name, "en") ||
  a.subjectLabel.localeCompare(b.subjectLabel, "en");

export type FindingSection = { group: AttentionGroup; findings: Finding[] };
export type AttentionQueue = {
  /** Direct dependencies with a command that reaches a listed fix. */
  fixable: PackageItem[];
  /** Direct dependencies with no listed fix, or none a command can safely reach. */
  unresolved: PackageItem[];
  /** Packages only other packages bring in. */
  indirect: PackageItem[];
  updates: FindingSection[];
  lifecycle: FindingSection[];
  other: FindingSection[];
  /** Targets whose checks have gaps. Never empty because a filter hid them. */
  incomplete: AttentionGroup[];
};

/**
 * Needs attention as a queue: what the owner can fix now, what needs another route, what can wait,
 * and what was not checked. `gaps` adds targets that are incomplete or out of date without a finding;
 * New and a search leave those out, because they list only what matched.
 */
export function attentionQueue(groups: readonly AttentionGroup[], gaps: boolean): AttentionQueue {
  const packages = groups
    .flatMap((group) =>
      packageItems({ ...group, retained: findingsRetained(group.evidence.status) }, group.findings),
    )
    .sort(comparePackages);
  const sections = (kind: Finding["kind"]) =>
    groups.flatMap((group) => {
      const findings = group.findings.filter((finding) => finding.kind === kind);
      return findings.length ? [{ group, findings }] : [];
    });
  return {
    fixable: packages.filter((item) => item.fix !== null),
    // Nothing brings a global tool in: This PC's packages are never indirect.
    unresolved: packages.filter(
      (item) =>
        item.fix === null &&
        (item.direct.length > 0 || item.project === null || providerReported(item)),
    ),
    indirect: packages.filter(
      (item) => item.project !== null && item.direct.length === 0 && !providerReported(item),
    ),
    updates: sections("update"),
    lifecycle: sections("lifecycle"),
    other: sections("other"),
    // Checks that failed come before targets that are only out of date.
    incomplete: groups
      .filter(
        (group) =>
          group.findings.some((finding) => finding.kind === "coverage") ||
          (gaps && (group.counts.incomplete > 0 || group.stale)),
      )
      .sort((a, b) => Number(onlyStale(a)) - Number(onlyStale(b))),
  };
}

/** Updates in a section that cross a major version, counted once per package and version. */
export const majorUpdates = (sections: readonly FindingSection[]): number =>
  new Set(
    sections.flatMap(({ findings }) =>
      findings
        .filter(
          (finding) => updateKind(finding.installedVersion, finding.availableVersion) === "major",
        )
        .map((finding) =>
          JSON.stringify([
            finding.subjectId,
            finding.packageName ?? finding.name,
            finding.source,
            finding.installedVersion,
            finding.availableVersion,
          ]),
        ),
    ),
  ).size;

/** Each installed version of a package with its advisory count and highest listed fix, oldest first. */
export function installedCopies(
  advisories: readonly Finding[],
): { version: string | null; advisories: number; fix: string | null; unlisted: number }[] {
  const copies = new Map<string | null, Finding[]>();
  for (const finding of advisories)
    copies.set(finding.installedVersion, [
      ...(copies.get(finding.installedVersion) ?? []),
      finding,
    ]);
  return [...copies]
    .map(([version, findings]) => ({
      version,
      advisories: findings.length,
      fix: highestVersion(findings.map((finding) => finding.availableVersion)),
      unlisted: findings.filter((finding) => finding.availableVersion === null).length,
    }))
    .sort((a, b) => (versionAtLeast(a.version, b.version) ? 1 : -1));
}

/** Direct packages whose version or advisory lookup failed, out of all direct packages. */
export function missedLookups(project: Project): { missed: number; total: number } {
  const direct = project.dependencies.filter((dependency) => dependency.role !== "transitive");
  const names = (dependencies: readonly Dependency[]) =>
    new Set(dependencies.map((dependency) => dependency.packageName)).size;
  return {
    missed: names(
      direct.filter(
        (dependency) =>
          dependency.versionStatus === "failed" || dependency.advisoryStatus === "failed",
      ),
    ),
    total: names(direct),
  };
}

/** Whether a target is listed only because its evidence is out of date: its last checks did finish. */
export const onlyStale = (group: Pick<AttentionGroup, "counts" | "stale">) =>
  group.stale && group.counts.incomplete === 0;

/** One line on what a target's checks missed. */
export function gapSummary({ evidence, project }: Pick<AttentionGroup, "evidence" | "project">) {
  if (evidence.status === "failed") return "The last check failed";
  if (evidence.status === "not-scanned") return "Not scanned yet";
  if (evidence.status === "unsupported") return "No supported inputs found";
  if (project && nothingChecked(project)) return "None of its packages could be checked";
  const lookups = project && missedLookups(project);
  return lookups?.missed
    ? `${lookups.missed} of ${lookups.total} packages not looked up`
    : "Some checks did not finish";
}
