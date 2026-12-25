import type { Finding, Project } from "@versionstead/contracts/monitoring";
import { dependencyFindings, relativeTime } from "./monitoring-view.ts";

const day = 86_400_000;

/** How an update's install-script evidence reads: it adds one, it does not, or it was not checked. */
export function installScriptText(value: boolean | undefined): string {
  return value === true
    ? "Adds an install script"
    : value === false
      ? "No new install script"
      : "Not checked";
}

/** How the candidate version's own deprecation reads: its message, not deprecated, or not checked. */
export function candidateDeprecationText(value: string | null | undefined): string {
  return value === undefined
    ? "Not checked"
    : value === null
      ? "Not deprecated"
      : `Deprecated: ${value}`;
}

/**
 * How the Node.js range the candidate declares reads: the range, with the Node.js in use it leaves
 * out when one is known. A range alone is not a claim that the candidate runs on the Node.js in use.
 */
export function candidateNodeText(
  range: string | null | undefined,
  conflict: string | undefined,
): string {
  return range === undefined
    ? "Not checked"
    : range === null
      ? "No requirement found"
      : conflict
        ? `${range} — does not include ${conflict}`
        : range;
}

/** How the candidate version's own advisories read: how many are known and which, none known, or not checked. */
export function candidateAdvisoriesText(value: readonly string[] | undefined): string {
  return value === undefined
    ? "Not checked"
    : value.length === 0
      ? "None known"
      : `${value.length} known: ${value.join(", ")}`;
}

/**
 * How the candidate's declared license reads, with the installed version's when that is known and
 * differs. A missing one is unknown, not a negative signal.
 */
export function licenseText(value: string | undefined, installed?: string): string {
  return `${value || "Unknown"}${installed && installed !== value ? ` — the installed version is ${installed}` : ""}`;
}

/**
 * How provenance reads: attested when deps.dev verified it. Absence is unknown, not "unattested",
 * and then an attested installed version is named.
 */
export function provenanceText(value: boolean | undefined, installed?: boolean): string {
  return value
    ? "Provenance attested"
    : `Unknown${installed ? " — the installed version is attested" : ""}`;
}

/**
 * When this PC first saw an update's candidate version: what the cooldown counts from when the
 * release date is unknown. `detectedAt` is when the package was first seen outdated, which is
 * earlier once a newer release has replaced the first one.
 */
export const candidateSeen = (finding: Pick<Finding, "detectedAt" | "candidateSeenAt">): string =>
  finding.candidateSeenAt ?? finding.detectedAt;

export type ReleaseAge =
  | { kind: "too-new"; label: string; untilLabel: string }
  | { kind: "unknown"; label: "Release age unknown" };

/**
 * Where a candidate stands against the cooldown: too new (and the day it is old enough), or unknown.
 * Null when the cooldown is off or the release is old enough. When deps.dev gave no release time, the
 * time Versionstead first saw the release counts instead: the release is at least that old, so it
 * waits until it has been known of for the cooldown (the owner's ruling of 2026-12-25, replacing
 * "an unknown age is never held back"). Unknown is left for a release with neither time.
 */
export function releaseAge(
  publishedAt: string | undefined,
  cooldownDays: number,
  now: number,
  firstSeenAt?: string,
): ReleaseAge | null {
  if (cooldownDays <= 0) return null;
  const instant = (value: string | undefined) =>
    value === undefined ? Number.NaN : Date.parse(value);
  const published = instant(publishedAt);
  const known = Number.isFinite(published);
  const from = known ? published : instant(firstSeenAt);
  if (!Number.isFinite(from)) return { kind: "unknown", label: "Release age unknown" };
  // A clock ahead of ours is not a release in the future: it was released, or seen, just now.
  const since = Math.min(from, now);
  const until = since + cooldownDays * day;
  if (until <= now) return null;
  // Built for each label, not once: a window left open follows the viewer's time zone as it is now.
  const untilLabel = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(
    until,
  );
  const age = relativeTime(new Date(since).toISOString(), now);
  return {
    kind: "too-new",
    label: `${known ? "Released" : "Release date unknown, first seen"} ${age} — wait until ${untilLabel}`,
    untilLabel,
  };
}

export type UpdateWarning = {
  kind:
    | "affected-candidate"
    | "install-script"
    | "too-new"
    | "deprecated-candidate"
    | "node-conflict"
    | "license-change"
    | "provenance-lost";
  text: string;
};

/** Why an update deserves a question before it runs; empty when none applies. */
export function updateWarnings(
  finding:
    | (Pick<
        Finding,
        | "installScript"
        | "candidateDeprecated"
        | "candidateAdvisories"
        | "availableVersion"
        | "publishedAt"
      > &
        Partial<
          Pick<
            Finding,
            | "detectedAt"
            | "candidateSeenAt"
            | "candidateNode"
            | "candidateNodeConflict"
            | "license"
            | "provenance"
            | "installedRelease"
          >
        >)
    | undefined,
  cooldownDays: number,
  now: number,
): UpdateWarning[] {
  if (!finding) return [];
  const age = releaseAge(
    finding.publishedAt,
    cooldownDays,
    now,
    finding.candidateSeenAt ?? finding.detectedAt,
  );
  const advisories = finding.candidateAdvisories ?? [];
  const was = finding.installedRelease;
  return [
    ...(advisories.length > 0
      ? [
          {
            kind: "affected-candidate" as const,
            text: `Version ${finding.availableVersion} is itself affected by ${advisories.length} known ${advisories.length === 1 ? "advisory" : "advisories"}: ${advisories.join(", ")}.`,
          },
        ]
      : []),
    ...(finding.installScript === true
      ? [
          {
            kind: "install-script" as const,
            text: "This update adds an install script, which runs during installation.",
          },
        ]
      : []),
    ...(age?.kind === "too-new" ? [{ kind: "too-new" as const, text: `${age.label}.` }] : []),
    ...(typeof finding.candidateDeprecated === "string"
      ? [
          {
            kind: "deprecated-candidate" as const,
            text: `Version ${finding.availableVersion} is deprecated by its publisher: ${finding.candidateDeprecated}`,
          },
        ]
      : []),
    ...(finding.candidateNode && finding.candidateNodeConflict
      ? [
          {
            kind: "node-conflict" as const,
            text: `Version ${finding.availableVersion} supports Node.js ${finding.candidateNode}, which does not include ${finding.candidateNodeConflict}.`,
          },
        ]
      : []),
    // Both licenses known: one known alone is unknown, not a change.
    ...(finding.license && was?.license && was.license !== finding.license
      ? [
          {
            kind: "license-change" as const,
            text: `The license changes from ${was.license} to ${finding.license}.`,
          },
        ]
      : []),
    // Only when deps.dev answered for the candidate (it has its publish time): unknown is not lost.
    ...(was?.provenance && finding.publishedAt && !finding.provenance
      ? [
          {
            kind: "provenance-lost" as const,
            text: `The installed version has attested provenance; deps.dev lists none for version ${finding.availableVersion}.`,
          },
        ]
      : []),
  ];
}

type Release = {
  publishedAt?: string | undefined;
  firstSeenAt?: string | undefined;
  advisories?: readonly string[] | undefined;
};
/** A dependency id to the versions a bulk command must not install. */
export type HeldReleases = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The releases of each direct dependency's current update finding that pass the test, by dependency
 * id: the candidate, the newer latest release that Include major updates installs instead, or both.
 */
function releasesWhere(
  project: Pick<Project, "dependencies">,
  findings: readonly Finding[],
  test: (release: Release) => boolean,
): Map<string, Set<string>> {
  const candidate = (finding: Finding): Release => ({
    publishedAt: finding.publishedAt,
    firstSeenAt: candidateSeen(finding),
    advisories: finding.candidateAdvisories,
  });
  // Few findings pass, so only those are matched against each dependency.
  const matching = findings.filter(
    (finding) =>
      finding.kind === "update" &&
      (test(candidate(finding)) || (finding.latest !== undefined && test(finding.latest))),
  );
  const held = new Map<string, Set<string>>();
  for (const dependency of project.dependencies) {
    const finding = dependencyFindings(dependency, matching)[0];
    if (!finding?.availableVersion) continue;
    const versions = [
      ...(test(candidate(finding)) ? [finding.availableVersion] : []),
      ...(finding.latest && test(finding.latest) ? [finding.latest.version] : []),
    ];
    if (versions.length) held.set(dependency.id, new Set(versions));
  }
  return held;
}

/**
 * Direct dependencies with a release inside the cooldown, by dependency id with those releases, so
 * a bulk command leaves out exactly them. A release with no known date counts from when Versionstead
 * first saw it.
 */
export function youngDependencies(
  project: Pick<Project, "dependencies">,
  findings: readonly Finding[],
  cooldownDays: number,
  now: number,
): HeldReleases {
  return releasesWhere(
    project,
    findings,
    (release) =>
      releaseAge(release.publishedAt, cooldownDays, now, release.firstSeenAt)?.kind === "too-new",
  );
}

/**
 * Direct dependencies with a release that has a known advisory of its own, by dependency id with
 * those releases, so a bulk command leaves out exactly them. A release that was not checked is not
 * left out: the dialog says so.
 */
export function affectedDependencies(
  project: Pick<Project, "dependencies">,
  findings: readonly Finding[],
): HeldReleases {
  return releasesWhere(project, findings, (release) => (release.advisories?.length ?? 0) > 0);
}
