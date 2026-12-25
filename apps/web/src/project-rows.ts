import type {
  Dependency,
  Finding,
  Project,
  ScanEvidence,
} from "@versionstead/contracts/monitoring";
import {
  compareFindings,
  dependencyFindings,
  findingCounts,
  findingsRetained,
  plural,
} from "./monitoring-view.ts";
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

/**
 * "41 advisories · 106 updates", from the findings no rule hides; without any, what that rests on.
 * Git and private packages, which no public source can check, are counted after it.
 */
export function projectSummary(
  evidence: Pick<ScanEvidence, "status" | "lastSuccess">,
  findings: readonly Finding[],
  deviceId: string,
  dependencies: readonly Pick<Dependency, "origin" | "packageName">[] = [],
): string {
  const outside = new Set(
    dependencies
      .filter((item) => item.origin === "git" || item.origin === "unknown")
      .map((item) => item.packageName),
  ).size;
  const limit = outside ? ` · ${plural(outside, "package")} outside public checks` : "";
  const counts = findingCounts(findings, deviceId);
  const found = [
    counts.advisories && plural(counts.advisories, "advisory", "advisories"),
    counts.updates && plural(counts.updates, "update"),
    counts.lifecycle && plural(counts.lifecycle, "lifecycle notice"),
  ].filter(Boolean);
  if (found.length) return found.join(" · ") + limit;
  if (evidence.lastSuccess === null) return "No successful scan yet";
  return (
    (findingsRetained(evidence.status)
      ? "No findings in earlier evidence"
      : "No recorded findings") + limit
  );
}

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
    // A deprecation finding, or the lockfile's own word for a package no lookup read.
    if (lead.deprecated !== undefined || related.some((finding) => finding.kind === "lifecycle"))
      views.add("deprecated");
    if (items.some(unchecked)) views.add("unchecked");
    return { key, items, findings: related, views };
  });
}

/** Pinned projects first; then the project with the worst open advisory, and among equals the one with most findings. */
export function compareProjects(
  a: { project: Pick<Project, "name" | "pinned">; open: readonly Finding[] },
  b: { project: Pick<Project, "name" | "pinned">; open: readonly Finding[] },
): number {
  const worst = (findings: readonly Finding[]) =>
    findings.filter((finding) => finding.kind === "advisory").sort(compareFindings)[0];
  const [left, right] = [worst(a.open), worst(b.open)];
  return (
    Number(b.project.pinned === true) - Number(a.project.pinned === true) ||
    (left && right
      ? compareFindings({ ...left, name: "" }, { ...right, name: "" })
      : Number(right !== undefined) - Number(left !== undefined)) ||
    b.open.length - a.open.length ||
    a.project.name.localeCompare(b.project.name, "en")
  );
}

const every = (minutes: number) =>
  minutes === 10080
    ? "every week"
    : minutes === 1440
      ? "every day"
      : minutes === 60
        ? "every hour"
        : minutes % 60 === 0
          ? `every ${minutes / 60} hours`
          : `every ${minutes} min`;
const sentence = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** The intervals every schedule control offers, in minutes, with the one in use among them. */
export const scanIntervalMinutes = (current?: number): number[] =>
  [...new Set([15, 60, 360, 720, 1440, ...(current === undefined ? [] : [current])])].sort(
    (a, b) => a - b,
  );

/** What one project's automatic scans can follow: the shared interval, its own, or none. */
export function scheduleChoices(
  schedule: Project["schedule"],
  sharedMinutes: number,
): { value: string; label: string }[] {
  const own = typeof schedule === "number" ? schedule : undefined;
  return [
    { value: "shared", label: `With the other projects (${every(sharedMinutes)})` },
    // A project that rarely changes can also wait a week.
    ...[...new Set([...scanIntervalMinutes(own), 10080])]
      .sort((a, b) => a - b)
      .map((minutes) => ({ value: String(minutes), label: sentence(every(minutes)) })),
    { value: "paused", label: "No automatic scans" },
  ];
}
export const scheduleValue = (schedule: Project["schedule"]): string =>
  schedule === undefined ? "shared" : String(schedule);
/** The change a chosen value asks for; null follows the shared interval again. */
export const scheduleChange = (value: string): "paused" | number | null =>
  value === "shared" ? null : value === "paused" ? "paused" : Number(value);
