import { toolAdvisories } from "@versionstead/contracts/attention";
import type { MonitoringSnapshot, Project, ScanEvidence } from "@versionstead/contracts/monitoring";
import {
  advisoryName,
  advisoryTitle,
  findingsRetained,
  uniqueRowLabels,
  workspaceLabel,
} from "./monitoring-view.ts";
import { compareText, grouped, newestFirst } from "./version-drift.ts";

/** One PC's evidence to search: this PC (`computerId` null) or a paired one, whose evidence may not be read yet. */
export type FindSource = {
  computerId: string | null;
  label: string;
  snapshot: Pick<MonitoringSnapshot, "device" | "projects" | "inventory" | "findings"> | null;
};
/** One project, or one PC's global tools, that holds the package. */
export type FindPlace = {
  key: string;
  computerId: string | null;
  computer: string;
  /** Null for a PC's global tools. */
  projectId: string | null;
  target: string;
  role: "direct" | "indirect" | "global";
  /** The workspaces that ask for it directly, or the global locations it sits in. */
  where: string[];
  packageName: string;
  /** Newest first. For an advisory, only the versions it affects. */
  versions: string[];
  /** The IDs its advisories are filed under. */
  advisories: string[];
  /** For an advisory: the fixed version it lists, when it lists one. */
  fixedIn: string | null;
  /** The target's own evidence, so every place says how fresh it is. */
  status: ScanEvidence["status"];
  checkedAt: string | null;
  /** The dependency or installation whose evidence opens from this place. */
  openId: string | null;
};
export type FindMatch = {
  kind: "package" | "advisory";
  key: string;
  name: string;
  /** For an advisory: its other IDs and its title. */
  detail: string;
  places: FindPlace[];
};
export type FindResult = {
  matches: FindMatch[];
  /** Matches past the limit. */
  more: number;
  /** Projects and global tool sets that were searched. */
  targets: number;
  /** Paired PCs whose evidence this window does not hold. */
  unread: string[];
  /** Targets with no successful scan, so nothing of theirs could be searched. */
  unchecked: string[];
  /** Targets searched from an earlier scan because the latest one did not succeed. */
  earlier: string[];
};

const unique = <T>(items: readonly T[]) => [...new Set(items)];

/**
 * Every place a package is used, or an advisory applies, across this PC and the paired PCs whose
 * evidence this window holds: each project (direct or indirect) and each PC's global tools, with
 * that target's own scan status and time. Text matches part of a package name, or part of an
 * advisory's ID or one of its other IDs. What could not be searched is named, never left out.
 */
export function findEverywhere(
  query: string,
  sources: readonly FindSource[],
  limit = 20,
): FindResult {
  const text = query.trim().toLowerCase();
  const packages = new Map<string, FindPlace[]>();
  const advisories = new Map<string, { detail: string; places: Map<string, FindPlace> }>();
  const result: FindResult = {
    matches: [],
    more: 0,
    targets: 0,
    unread: [],
    unchecked: [],
    earlier: [],
  };
  for (const source of sources) {
    const { snapshot } = source;
    if (!snapshot) {
      result.unread.push(source.label);
      continue;
    }
    const labels = uniqueRowLabels(
      snapshot.projects,
      (project) => project.name,
      (project) => project.id,
    );
    const projects = snapshot.projects
      .map((project) => ({ project, label: labels.get(project.id) ?? project.name }))
      .sort((a, b) => compareText(a.label, b.label));
    const targets = [
      ...projects.map(({ project, label }) => ({ label, evidence: project.evidence })),
      { label: "Global tools", evidence: snapshot.inventory.evidence },
    ];
    result.targets += targets.length;
    for (const { label, evidence } of targets) {
      const named = source.computerId === null ? label : `${label} (${source.label})`;
      if (evidence.lastSuccess === null) result.unchecked.push(named);
      else if (findingsRetained(evidence.status)) result.earlier.push(named);
    }
    const place = (
      project: { project: Project; label: string } | null,
      packageName: string,
    ): Omit<FindPlace, "role" | "where" | "versions" | "advisories" | "openId"> => {
      const evidence = project?.project.evidence ?? snapshot.inventory.evidence;
      return {
        key: `${source.computerId ?? ""}\n${project?.project.id ?? ""}\n${packageName}`,
        computerId: source.computerId,
        computer: source.label,
        projectId: project?.project.id ?? null,
        target: project?.label ?? "Global tools",
        packageName,
        fixedIn: null,
        status: evidence.status,
        checkedAt: evidence.lastSuccess,
      };
    };
    // A single letter is in nearly every name.
    if (text.length > 1) {
      const add = (name: string, found: FindPlace) => {
        const places = packages.get(name);
        if (places) places.push(found);
        else packages.set(name, [found]);
      };
      for (const entry of projects) {
        const copies = grouped(
          entry.project.dependencies.filter((item) =>
            item.packageName.toLowerCase().includes(text),
          ),
          (item) => item.packageName,
        );
        for (const [name, items] of copies) {
          const direct = items.filter((item) => item.role !== "transitive");
          add(name, {
            ...place(entry, name),
            role: direct.length ? "direct" : "indirect",
            where: unique(direct.map((item) => workspaceLabel(item.importer))),
            versions: unique(items.flatMap((item) => item.resolved ?? [])).sort(newestFirst),
            advisories: unique(items.flatMap((item) => item.advisoryIds)),
            openId: (direct[0] ?? items[0]!).id,
          });
        }
      }
      const tools = grouped(
        snapshot.inventory.installations.filter((item) =>
          (item.packageId ?? item.name).toLowerCase().includes(text),
        ),
        (item) => item.packageId ?? item.name,
      );
      for (const [name, items] of tools)
        add(name, {
          ...place(null, name),
          role: "global",
          where: unique(items.map((item) => item.source)),
          versions: unique(items.map((item) => item.version)).sort(newestFirst),
          advisories: unique(
            items.flatMap((item) =>
              toolAdvisories(item, snapshot.findings).flatMap((finding) =>
                finding.advisoryUrl ? advisoryName(finding.advisoryUrl) : [],
              ),
            ),
          ),
          openId: items[0]!.id,
        });
    }
    // Nearly every ID holds any one or two letters.
    if (text.length > 2)
      for (const finding of snapshot.findings) {
        if (finding.kind !== "advisory" || !finding.advisoryUrl) continue;
        const filed = advisoryName(finding.advisoryUrl);
        const others = finding.aliases ?? [];
        if (![filed, ...others].some((id) => id.toLowerCase().includes(text))) continue;
        const entry = projects.find(({ project }) => project.id === finding.subjectId);
        if (!entry && finding.subjectId !== snapshot.device.id) continue;
        const packageName = finding.packageName ?? finding.name;
        const match = advisories.get(filed) ?? {
          detail: [...others, advisoryTitle(finding)].join(" · "),
          places: new Map<string, FindPlace>(),
        };
        advisories.set(filed, match);
        const base = place(entry ?? null, packageName);
        // The copies at the affected version: a project's dependencies, or a PC's global tools.
        const dependencies = (entry?.project.dependencies ?? []).filter(
          (item) => item.packageName === packageName && item.resolved === finding.installedVersion,
        );
        const tools = entry
          ? []
          : snapshot.inventory.installations.filter(
              (item) =>
                (item.packageId ?? item.name) === packageName &&
                item.version === finding.installedVersion,
            );
        const direct = dependencies.filter((item) => item.role !== "transitive");
        const earlier = match.places.get(base.key);
        match.places.set(base.key, {
          ...base,
          role: !entry
            ? "global"
            : direct.length || earlier?.role === "direct"
              ? "direct"
              : "indirect",
          where: unique([
            ...(earlier?.where ?? []),
            ...direct.map((item) => workspaceLabel(item.importer)),
            ...tools.map((item) => item.source),
          ]),
          versions: unique([
            ...(earlier?.versions ?? []),
            ...(finding.installedVersion ? [finding.installedVersion] : []),
          ]).sort(newestFirst),
          advisories: [filed],
          fixedIn:
            [earlier?.fixedIn, finding.availableVersion]
              .flatMap((version) => version ?? [])
              .sort(newestFirst)[0] ?? null,
          openId: earlier?.openId ?? (direct[0] ?? dependencies[0] ?? tools[0])?.id ?? null,
        });
      }
  }
  // The exact name, then names that start with the text, then the rest; advisories after packages.
  const rank = (name: string) =>
    name.toLowerCase() === text ? 0 : name.toLowerCase().startsWith(text) ? 1 : 2;
  const all: FindMatch[] = [
    ...[...packages]
      .sort(([a], [b]) => rank(a) - rank(b) || compareText(a, b))
      .map(([name, places]) => ({
        kind: "package" as const,
        key: `package:${name}`,
        name,
        detail: "",
        places,
      })),
    ...[...advisories]
      .sort(([a], [b]) => compareText(a, b))
      .map(([name, { detail, places }]) => ({
        kind: "advisory" as const,
        key: `advisory:${name}`,
        name,
        detail,
        places: [...places.values()],
      })),
  ];
  result.matches = all.slice(0, limit);
  result.more = all.length - result.matches.length;
  return result;
}
