import type { Dependency, Finding, Project } from "@versionstead/contracts/monitoring";
import { compareFindings, dependencyFindings } from "./monitoring-view.ts";
import { updateKind } from "./versions.ts";

export type DependencyView =
  | "security"
  | "compatible"
  | "major"
  | "deprecated"
  | "unchecked"
  | "all";

/** Dependency records that read alike, one row however many workspaces use them. */
export type DependencyRow = {
  key: string;
  items: Dependency[];
  findings: Finding[];
  views: ReadonlySet<DependencyView>;
};

/** A lookup that failed or never ran for a dependency it applies to: its result is unknown, not clean. */
const unchecked = (dependency: Dependency) =>
  dependency.versionStatus === "failed" ||
  dependency.advisoryStatus === "failed" ||
  (dependency.origin === "registry" &&
    (dependency.advisoryStatus === "not-checked" ||
      (dependency.role !== "transitive" && dependency.versionStatus === "not-checked")));

/**
 * A project's dependencies as table rows. Workspaces that resolve one package to the same version,
 * candidate, and check results share a row; anything that differs keeps its own.
 */
export function dependencyRows(
  project: Pick<Project, "dependencies">,
  findings: readonly Finding[],
): DependencyRow[] {
  const byName = new Map<string, Finding[]>();
  for (const finding of findings) {
    const group = byName.get(finding.name);
    if (group) group.push(finding);
    else byName.set(finding.name, [finding]);
  }
  const rows = new Map<string, Dependency[]>();
  for (const item of project.dependencies) {
    const key = JSON.stringify([
      item.name,
      item.packageName,
      item.resolved,
      item.availableVersion ?? item.latestVersion,
      item.origin,
      item.role === "transitive",
      item.versionStatus,
      item.advisoryStatus,
      item.advisoryIds,
      // Without a resolved version the requested range is all there is to tell copies apart.
      item.resolved === null ? item.requested : null,
    ]);
    const group = rows.get(key);
    if (group) group.push(item);
    else rows.set(key, [item]);
  }
  return [...rows].map(([key, items]) => {
    const lead = items[0]!;
    const related = dependencyFindings(lead, byName.get(lead.name) ?? []);
    const candidate = lead.availableVersion ?? lead.latestVersion;
    const views = new Set<DependencyView>(["all"]);
    if (lead.advisoryIds.length || related.some((finding) => finding.kind === "advisory"))
      views.add("security");
    if (candidate)
      views.add(updateKind(lead.resolved, candidate) === "major" ? "major" : "compatible");
    if (related.some((finding) => finding.kind === "lifecycle")) views.add("deprecated");
    if (items.some(unchecked)) views.add("unchecked");
    return { key, items, findings: related, views };
  });
}

/** The project with the worst open advisory first; among equals, the one with most findings. */
export function compareProjects(
  a: { project: Pick<Project, "name">; open: readonly Finding[] },
  b: { project: Pick<Project, "name">; open: readonly Finding[] },
): number {
  const worst = (findings: readonly Finding[]) =>
    findings.filter((finding) => finding.kind === "advisory").sort(compareFindings)[0];
  const [left, right] = [worst(a.open), worst(b.open)];
  return (
    (left && right
      ? compareFindings({ ...left, name: "" }, { ...right, name: "" })
      : Number(right !== undefined) - Number(left !== undefined)) ||
    b.open.length - a.open.length ||
    a.project.name.localeCompare(b.project.name, "en")
  );
}
