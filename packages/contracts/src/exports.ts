import type {
  Finding,
  FindingRule,
  MonitoringSnapshot,
  Project,
  ScanEvidence,
} from "./monitoring.ts";

// How a finding is worded, the same in the window, in an export and on the command line.

export const severities = {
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

/**
 * Whether a target's findings were kept from earlier scans rather than confirmed by its last one:
 * a failed or unsupported scan keeps them, so they read "previous, unverified".
 */
export function findingsRetained(status: ScanEvidence["status"]): boolean {
  return status === "failed" || status === "unsupported";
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
  // A snooze has a reason only when a paired PC made it: that PC's name.
  const end = ruleEnd(rule, now);
  const base = rule.mode === "snooze" && rule.reason ? `${end} (${rule.reason})` : end;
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

// Exports are built from a snapshot the caller already holds; nothing is sent anywhere.

export type ExportScope =
  | { kind: "all" }
  | { kind: "pc" }
  | { kind: "project"; projectId: string }
  // Everything a connected PC sent. The snapshot exported is then that PC's own evidence.
  | { kind: "computer"; computerId: string };
export type ExportFormat = "markdown" | "csv" | "json";
export type ExportFile = { filename: string; mime: string; text: string };

/** The export dialog's scope menu values: "all", "pc", "project:<id>", or "computer:<id>". */
export const scopeChoice = (scope: ExportScope): string =>
  scope.kind === "project"
    ? `project:${scope.projectId}`
    : scope.kind === "computer"
      ? `computer:${scope.computerId}`
      : scope.kind;
export const choiceScope = (choice: string): ExportScope =>
  choice.startsWith("project:")
    ? { kind: "project", projectId: choice.slice("project:".length) }
    : choice.startsWith("computer:")
      ? { kind: "computer", computerId: choice.slice("computer:".length) }
      : choice === "pc"
        ? { kind: "pc" }
        : { kind: "all" };

const byteOrderMark = String.fromCodePoint(0xfeff);
/** What a copy puts on the clipboard: only a saved CSV file needs its byte order mark; pasted, it is a stray character. */
export const copyableText = (file: ExportFile): string =>
  file.text.startsWith(byteOrderMark) ? file.text.slice(byteOrderMark.length) : file.text;
type ExportSnapshot = Pick<
  MonitoringSnapshot,
  "device" | "inventory" | "projects" | "findings" | "findingRules"
>;
type Target = {
  kind: "pc" | "project";
  label: string;
  /** A repository project's provider address; local folder paths and global locations never leave. */
  repository: string | null;
  packageManager: string;
  evidence: ScanEvidence;
  /** This PC's global tool update checks. */
  updateEvidence: ScanEvidence | null;
  findings: Finding[];
};

const statusLabels: Record<ScanEvidence["status"], string> = {
  "not-scanned": "Not scanned",
  scanning: "Scanning",
  complete: "Collected",
  partial: "Partial",
  failed: "Failed",
  unsupported: "Unsupported",
};

/** At the top of every export, so an incomplete scan can never read as "all clear". */
export const exportNotice =
  "Each target lists its last successful scan, latest attempt, coverage, and incomplete checks. A target that is Partial, Failed, Unsupported, Scanning, or Not scanned was not fully checked, so a missing finding there is not evidence of safety. Snoozed and ignored findings are included and marked.";

// Control and format characters (bidirectional overrides, zero-width marks, joiners, tag characters,
// the byte order mark) become spaces, so exported text can neither hide nor reorder anything, nor
// break a line.
const invisible = /[\p{Cc}\p{Cf}]/gu;

/** Untrusted text as one plain line: invisible characters become spaces and whitespace collapses. */
export function plainText(value: string | null | undefined): string {
  return (value ?? "").replace(invisible, " ").replace(/\s+/g, " ").trim();
}

/**
 * Untrusted text as one line of Markdown with its syntax escaped: no emphasis, strikethrough, code,
 * links, images, HTML, character references, or table breaks. It is not fully inert: GitHub still
 * links bare web addresses, `www.` names, email addresses, `@handles`, and `#123` references in it.
 */
export function markdownText(value: string | null | undefined): string {
  return plainText(value).replace(/[\\`*_[\]<>|~&]/g, "\\$&");
}

// A spreadsheet runs a cell that starts with one of these as a formula, full-width forms included
// (OWASP CSV injection).
const formulaStart = new RegExp(
  `^[-=+@${[0xff1d, 0xff0b, 0xff0d, 0xff20].map((code) => String.fromCodePoint(code)).join("")}]`,
);

/** One CSV cell: plain text, a formula start neutralized with a leading apostrophe, always quoted. */
export function csvCell(value: string | null | undefined): string {
  const text = plainText(value);
  return `"${(formulaStart.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
}

// ponytail: the same check as safeExternalUrl in ui.tsx, which a plain Node test cannot import;
// share one copy when a non-React module can hold it.
const httpsUrl = (value: string | null) => {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
};
/**
 * A validated https address as a Markdown autolink, which no escaping reaches. A pipe is the one
 * character such an address can carry that would split a table row, so it is percent-encoded.
 */
const markdownLink = (value: string | null) => {
  const href = httpsUrl(value);
  return href ? `<${href.replaceAll("|", "%7C")}>` : null;
};
const shorten = (value: string, limit: number) => {
  const characters = Array.from(plainText(value));
  return characters.length > limit
    ? `${characters.slice(0, limit - 1).join("")}…`
    : characters.join("");
};
const issueTitles: Record<Finding["kind"], string> = {
  update: "Update available",
  advisory: "advisory",
  lifecycle: "Support change",
  coverage: "Incomplete check",
  other: "Finding",
};
// What a finding quotes from elsewhere goes in a code span, where a mention, a reference or markup stays text.
const codeSpan = (value: string, limit = 100) =>
  `\`${shorten(value, limit).replaceAll("`", "'")}\``;

/**
 * The address of a new issue in a finding's GitHub or GitLab repository with its title and body
 * filled in. Nothing is created until the owner submits it there, so it needs no write access.
 * Local paths and this PC's name are left out. Null when the repository name is not owner/name, or
 * the address would be longer than a server takes.
 */
export function newIssueUrl(
  repository: Pick<NonNullable<Project["repository"]>, "provider" | "name">,
  finding: Finding,
): string | null {
  const github = repository.provider === "github";
  if (
    !/^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)+$/.test(repository.name) ||
    (github && repository.name.split("/").length !== 2)
  )
    return null;
  const what =
    finding.kind === "advisory"
      ? `${finding.severity[0]!.toUpperCase()}${finding.severity.slice(1)} severity advisory`
      : issueTitles[finding.kind];
  const title = shorten(
    `${what}: ${finding.name}${finding.installedVersion ? ` ${finding.installedVersion}` : ""}`,
    120,
  );
  const advisory = httpsUrl(finding.advisoryUrl);
  const day = /^\d{4}-\d{2}-\d{2}/.exec(finding.detectedAt)?.[0];
  const body = [
    finding.packageName ? `- Package: ${codeSpan(finding.packageName)}` : null,
    finding.installedVersion ? `- Installed version: ${codeSpan(finding.installedVersion)}` : null,
    finding.availableVersion ? `- Available version: ${codeSpan(finding.availableVersion)}` : null,
    finding.kind === "advisory" ? `- Severity: ${finding.severity}` : null,
    `- Source: ${codeSpan(finding.source)}`,
    advisory && advisory.length <= 300 ? `- Advisory: <${advisory}>` : null,
    `- Details: ${codeSpan(finding.description, 500)}`,
    day ? `- First detected: ${day}` : null,
    "",
    "Found by Versionstead, which only reads. Check the source and the affected versions before acting.",
  ]
    .filter((line) => line !== null)
    .join("\n");
  const [titleKey, bodyKey] = github ? ["title", "body"] : ["issue[title]", "issue[description]"];
  const url = `https://${github ? "github.com" : "gitlab.com"}/${repository.name}/${
    github ? "" : "-/"
  }issues/new?${titleKey}=${encodeURIComponent(title)}&${bodyKey}=${encodeURIComponent(body)}`;
  // shortcut: an address past 6,000 characters is not offered, shorten the details further if that ever shows.
  return url.length <= 6000 ? url : null;
}

const packageLabel = (finding: Finding) =>
  finding.packageName && finding.packageName !== finding.name
    ? `${finding.name} (${finding.packageName})`
    : finding.name;

function exportTargets(snapshot: ExportSnapshot, scope: ExportScope): Target[] {
  const findings = (subjectId: string) =>
    snapshot.findings
      .filter((finding) => finding.subjectId === subjectId)
      .toSorted(compareFindings);
  const everything = scope.kind === "all" || scope.kind === "computer";
  const pc: Target = {
    kind: "pc",
    // A PC's name never leaves in an export, so a connected one is not named either.
    label: scope.kind === "computer" ? "Connected PC" : "This PC",
    repository: null,
    packageManager: "Global tools",
    evidence: snapshot.inventory.evidence,
    updateEvidence: snapshot.inventory.updateEvidence ?? null,
    findings: findings(snapshot.device.id),
  };
  const projects = snapshot.projects
    .filter((project) => everything || (scope.kind === "project" && project.id === scope.projectId))
    .map((project): Target => ({
      kind: "project",
      label: project.name,
      repository: project.repository?.url ?? null,
      packageManager: project.packageManager,
      evidence: project.evidence,
      updateEvidence: null,
      findings: findings(project.id),
    }));
  return scope.kind === "pc" ? [pc] : everything ? [pc, ...projects] : projects;
}

/**
 * Whether the findings listed for a target include ones kept from earlier scans: a failed or
 * unsupported scan keeps them, and so do failed or unsupported update checks on This PC.
 */
const findingsPrevious = (target: Target) =>
  findingsRetained(target.evidence.status) ||
  (target.updateEvidence !== null && findingsRetained(target.updateEvidence.status));

function ruleText(rules: ReadonlyMap<string, FindingRule>, finding: Finding): string {
  if (finding.ruleId === undefined) return "";
  const rule = rules.get(finding.ruleId);
  return rule ? ruleLabel(rule) : "Snoozed or ignored";
}

// A paired computer's evidence is not in the snapshot, so "all" never claims to be everything.
const scopeTitle = (snapshot: Pick<MonitoringSnapshot, "projects">, scope: ExportScope) =>
  scope.kind === "all"
    ? "This PC and all projects"
    : scope.kind === "pc"
      ? "This PC"
      : scope.kind === "computer"
        ? "A connected PC and its projects"
        : (uniqueRowLabels(
            snapshot.projects,
            (project) => project.name,
            (project) => project.id,
          ).get(scope.projectId) ?? "Project");

function markdown(
  title: string,
  targets: readonly Target[],
  rules: ReadonlyMap<string, FindingRule>,
  generatedAt: string,
): string {
  const lines = [
    `# Versionstead findings: ${markdownText(title)}`,
    "",
    `Generated ${markdownText(generatedAt)}. ${exportNotice}`,
  ];
  // Coverage notes are phrases and incomplete checks are sentences, so each joins the way it reads.
  const listed = (items: readonly string[], separator: string, empty: string) =>
    items.length ? markdownText(items.join(separator)) : empty;
  for (const target of targets) {
    lines.push(
      "",
      `## ${markdownText(target.label)} — ${statusLabels[target.evidence.status]}`,
      "",
    );
    // Anything that is not an https address stays escaped text, never a link.
    if (target.repository)
      lines.push(
        `- Repository: ${markdownLink(target.repository) ?? markdownText(target.repository)}`,
      );
    lines.push(
      `- Package manager: ${markdownText(target.packageManager)}`,
      `- Last successful scan: ${markdownText(target.evidence.lastSuccess ?? "Never")}`,
      `- Latest attempt: ${markdownText(target.evidence.lastAttempt ?? "Never")}`,
      `- Coverage: ${listed(target.evidence.coverage, "; ", "None recorded")}`,
      `- Incomplete checks: ${listed(target.evidence.errors, " ", "None reported")}`,
    );
    if (target.updateEvidence)
      lines.push(
        `- Global tool update checks: ${statusLabels[target.updateEvidence.status]}, last successful ${markdownText(target.updateEvidence.lastSuccess ?? "Never")}; incomplete checks: ${listed(target.updateEvidence.errors, " ", "None reported")}`,
      );
    if (findingsPrevious(target))
      lines.push("- Findings below are from an earlier scan (previous, unverified).");
    lines.push("");
    if (!target.findings.length) {
      lines.push("No findings recorded for this target.");
      continue;
    }
    lines.push(
      "| Package | Installed | Candidate or provider boundary | Finding | Source | Details | Last seen | Snoozed or ignored |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const finding of target.findings) {
      const advisory = markdownLink(finding.advisoryUrl);
      lines.push(
        `| ${[
          markdownText(packageLabel(finding)),
          // An incomplete check names no package version, so its Installed cell stays blank.
          markdownText(finding.kind === "coverage" ? "" : (finding.installedVersion ?? "Unknown")),
          markdownText(finding.availableVersion ?? ""),
          markdownText(findingSummary(finding)),
          markdownText(finding.source),
          `${markdownText(shorten(finding.description, 300))}${advisory ? ` ${advisory}` : ""}`,
          markdownText(finding.lastSeenAt),
          markdownText(ruleText(rules, finding)),
        ].join(" | ")} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

// Each row repeats its target's columns, so a filter never separates a finding from its scan state.
const targetColumns = [
  "target",
  "target_kind",
  "package_manager",
  "repository",
  "evidence_status",
  "last_successful_scan",
  "latest_attempt",
  "coverage_notes",
  "incomplete_checks",
  "update_checks_status",
  "update_checks_last_success",
] as const;
const findingColumns = [
  "finding",
  "kind",
  "severity",
  "package",
  "name",
  "installed_version",
  "candidate_or_provider_boundary",
  "source",
  "description",
  "advisory_url",
  "first_detected",
  "last_seen",
  "snoozed_or_ignored",
] as const;

function csv(
  targets: readonly Target[],
  rules: ReadonlyMap<string, FindingRule>,
  generatedAt: string,
): string {
  const rows: (string | null)[][] = [];
  for (const target of targets) {
    const base = [
      target.label,
      target.kind === "pc" ? "This PC" : "Project",
      target.packageManager,
      target.repository,
      statusLabels[target.evidence.status],
      target.evidence.lastSuccess ?? "Never",
      target.evidence.lastAttempt ?? "Never",
      target.evidence.coverage.join("; "),
      target.evidence.errors.join(" "),
      target.updateEvidence ? statusLabels[target.updateEvidence.status] : null,
      target.updateEvidence ? (target.updateEvidence.lastSuccess ?? "Never") : null,
    ];
    // A target without findings still gets a row, so its scan times and coverage are never lost.
    if (!target.findings.length)
      rows.push([...base, ...findingColumns.map(() => null), generatedAt]);
    for (const finding of target.findings)
      rows.push([
        ...base,
        findingSummary(finding),
        finding.kind,
        finding.severity,
        finding.packageName ?? finding.name,
        finding.name,
        finding.installedVersion,
        finding.availableVersion,
        finding.source,
        finding.description,
        httpsUrl(finding.advisoryUrl),
        finding.detectedAt,
        finding.lastSeenAt,
        ruleText(rules, finding) || null,
        generatedAt,
      ]);
  }
  const header = [...targetColumns, ...findingColumns, "generated_at"];
  // The byte order mark makes a spreadsheet read the file as UTF-8.
  return `${byteOrderMark}${[header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

// The Finding fields JSON carries. A field added to the contract stays out of the export until it is
// listed here. id, subjectId, subjectLabel, and ruleId are left out on purpose: they name this PC or
// join findings internally.
const findingFields = [
  "kind",
  "name",
  "packageName",
  "installedVersion",
  "availableVersion",
  "severity",
  "source",
  "description",
  "advisoryUrl",
  "detectedAt",
  "candidateSeenAt",
  "lastSeenAt",
  "effectiveDate",
  "installScript",
  "candidateDeprecated",
  "candidateNode",
  "candidateNodeConflict",
  "candidateAdvisories",
  "latest",
  "publishedAt",
  "license",
  "provenance",
  "sourceRepository",
  "installedRelease",
  "aliases",
  "advisoryPublishedAt",
  "advisoryModifiedAt",
  "cvss",
  "knownExploitedSince",
  "manifestPath",
  "developmentOnly",
  "broughtInBy",
  "refreshReachesFix",
] as const satisfies readonly (keyof Finding)[];

// JSON.stringify writes C1 controls, bidirectional overrides, zero-width marks, tag characters, and the
// line and paragraph separators as they are. As Unicode escapes they parse back to the same text but
// cannot hide or reorder anything in a viewer, or break a line. The raw newlines left alone are the
// indentation, since JSON.stringify already escapes every other C0 control.
const hiddenInJson = /(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const unicodeEscape = (characters: string) =>
  characters
    .split("")
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");

function json(
  title: string,
  scope: ExportScope,
  targets: readonly Target[],
  rules: ReadonlyMap<string, FindingRule>,
  generatedAt: string,
): string {
  const evidence = (value: ScanEvidence) => ({
    status: value.status,
    lastSuccess: value.lastSuccess,
    lastAttempt: value.lastAttempt,
    coverage: value.coverage,
    incompleteChecks: value.errors,
  });
  return `${JSON.stringify(
    {
      format: "versionstead-findings",
      version: 1,
      generatedAt,
      notice: exportNotice,
      scope: scope.kind === "project" ? { kind: "project", project: title } : { kind: scope.kind },
      targets: targets.map((target) => ({
        kind: target.kind,
        label: target.label,
        repository: target.repository,
        packageManager: target.packageManager,
        evidence: { ...evidence(target.evidence), findingsPrevious: findingsPrevious(target) },
        ...(target.updateEvidence ? { updateChecks: evidence(target.updateEvidence) } : {}),
        findings: target.findings.map((finding) => {
          // Only an https address leaves, as in the other formats.
          const recorded = { ...finding, advisoryUrl: httpsUrl(finding.advisoryUrl) };
          return {
            ...Object.fromEntries(findingFields.map((key) => [key, recorded[key]])),
            summary: findingSummary(finding),
            snoozedOrIgnored: ruleText(rules, finding) || null,
          };
        }),
      })),
    },
    null,
    2,
  ).replace(hiddenInJson, unicodeEscape)}\n`;
}

/** `versionstead-<scope>-<day>.<extension>`, with the scope reduced to letters, digits, and dashes. */
export function exportFilename(
  snapshot: Pick<MonitoringSnapshot, "projects">,
  scope: ExportScope,
  format: ExportFormat,
  generatedAt: string,
): string {
  const slug =
    scope.kind === "all"
      ? "this-pc-and-projects"
      : scope.kind === "pc"
        ? "this-pc"
        : scope.kind === "computer"
          ? "connected-pc"
          : scopeTitle(snapshot, scope)
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .slice(0, 40)
              .replace(/^-+|-+$/g, "") || "project";
  return `versionstead-${slug}-${generatedAt.slice(0, 10)}.${format === "markdown" ? "md" : format}`;
}

/** Findings for This PC, a project, or everything, with each target's scan times and coverage notes. */
export function exportFindings(
  snapshot: ExportSnapshot,
  scope: ExportScope,
  format: ExportFormat,
  generatedAt: string,
): ExportFile {
  const targets = exportTargets(snapshot, scope);
  const rules = new Map((snapshot.findingRules ?? []).map((rule) => [rule.id, rule]));
  const title = scopeTitle(snapshot, scope);
  return {
    filename: exportFilename(snapshot, scope, format, generatedAt),
    mime:
      format === "markdown"
        ? "text/markdown;charset=utf-8"
        : format === "csv"
          ? "text/csv;charset=utf-8"
          : "application/json;charset=utf-8",
    text:
      format === "markdown"
        ? markdown(title, targets, rules, generatedAt)
        : format === "csv"
          ? csv(targets, rules, generatedAt)
          : json(title, scope, targets, rules, generatedAt),
  };
}
