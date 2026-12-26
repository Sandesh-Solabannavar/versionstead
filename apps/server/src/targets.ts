import type { Finding, MonitoringSnapshot, Project } from "@versionstead/contracts/monitoring";

/** What the command line and the MCP tools call this computer; every other target is a project id. */
export const THIS_PC = "this-pc";

// Advisories lead at equal severity; an unknown severity ranks above low so it is never buried.
const kinds: readonly Finding["kind"][] = ["advisory", "lifecycle", "update", "coverage", "other"];
export const severities: readonly Finding["severity"][] = [
  "critical",
  "high",
  "moderate",
  "unknown",
  "low",
  "info",
];
export const compare = (a: Finding, b: Finding) =>
  severities.indexOf(a.severity) - severities.indexOf(b.severity) ||
  kinds.indexOf(a.kind) - kinds.indexOf(b.kind) ||
  a.name.localeCompare(b.name);

/** One finding per package version: a project records one for every workspace that uses it. */
function distinct(findings: readonly Finding[], project: Project | null): Finding[] {
  if (!project) return [...findings];
  const key = (f: Finding) =>
    JSON.stringify([
      f.kind,
      f.packageName ?? f.id,
      f.installedVersion,
      f.availableVersion,
      f.kind === "advisory" ? (f.advisoryUrl ?? f.id) : null,
    ]);
  return [...new Map(findings.map((f) => [key(f), f])).values()];
}

// Git and private packages: no public source can check them, so they are counted, never called clean.
const outsidePublic = (item: Project["dependencies"][number]) =>
  item.origin === "git" || item.origin === "unknown";
/** The project has packages and none could be checked: its lack of findings says nothing. */
export const nothingChecked = (project: Pick<Project, "dependencies">) =>
  project.dependencies.length > 0 && project.dependencies.every(outsidePublic);

export function select(snapshot: MonitoringSnapshot, target: string) {
  const project = snapshot.projects.find((item) => item.id === target) ?? null;
  if (!project && target !== THIS_PC) return null;
  const subjectId = project?.id ?? snapshot.device.id;
  const all = snapshot.findings.filter((finding) => finding.subjectId === subjectId);
  const outside = (project?.dependencies ?? []).filter(outsidePublic);
  return {
    project,
    subjectId,
    outsidePublicChecks: new Set(outside.map((item) => item.packageName)).size,
    nothingChecked: !!project && nothingChecked(project),
    visible: distinct(
      all.filter((finding) => finding.ruleId === undefined),
      project,
    ),
    hidden: distinct(
      all.filter((finding) => finding.ruleId !== undefined),
      project,
    ),
  };
}
