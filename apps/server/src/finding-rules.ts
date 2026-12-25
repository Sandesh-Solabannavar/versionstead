import semver from "semver";
import type { CreateFindingRule, Finding, FindingRule } from "@versionstead/contracts/monitoring";
import { plainMessage } from "./adapters/lookups.ts";
import { identity, InputError } from "./adapters/projects.ts";

const day = 86_400_000;

/**
 * What a rule covers: the finding's subject, package (or name), and kind, plus the identity that
 * must not change: an advisory's identity, an incomplete check's exact text (as a digest), a
 * lifecycle finding's severity, or the id of a finding of an unknown kind (so a rule never covers
 * two different unknown kinds of one package). An update rule follows its package across new
 * candidates. An advisory rule also records the severity it was made at, which is not part of the
 * key: a lower or equal rating stays hidden, a higher one does not (see `applies`).
 */
export function ruleScope(finding: Finding): FindingRule["scope"] {
  const detail =
    finding.kind === "advisory"
      ? (finding.advisoryUrl ?? finding.id)
      : finding.kind === "coverage"
        ? identity(finding.description)
        : finding.kind === "lifecycle"
          ? finding.severity
          : finding.kind === "other"
            ? finding.id
            : undefined;
  return {
    subjectId: finding.subjectId,
    kind: finding.kind,
    packageName: finding.packageName ?? finding.name,
    ...(detail === undefined ? {} : { detail }),
    ...(finding.kind === "advisory" ? { severity: finding.severity } : {}),
  };
}

const scopeKey = (scope: FindingRule["scope"]) =>
  JSON.stringify([scope.subjectId, scope.kind, scope.packageName, scope.detail ?? null]);

type Pattern = NonNullable<FindingRule["pattern"]>;

/** What makes two rules the same rule: the scope, or for a rule by pattern what it covers. */
export const ruleKey = (rule: Pick<FindingRule, "scope" | "pattern">) =>
  rule.pattern
    ? JSON.stringify([
        "pattern",
        rule.pattern.everywhere === true ? null : rule.scope.subjectId,
        rule.pattern.packages,
        rule.pattern.level ?? null,
      ])
    : scopeKey(rule.scope);

// Where the rules by pattern sit in the index; no scope key is this text.
const patterns = "patterns";

/** Rules by scope, so matching every finding stays linear; the few rules by pattern are tried in turn. */
export function ruleIndex(rules: readonly FindingRule[]): Map<string, FindingRule[]> {
  const index = new Map<string, FindingRule[]>();
  for (const rule of rules) {
    const key = rule.pattern ? patterns : scopeKey(rule.scope);
    index.set(key, [...(index.get(key) ?? []), rule]);
  }
  return index;
}

/** Whether a name matches a pattern in which * stands for any run of characters. Linear, no regular expression. */
function nameMatches(pattern: string, name: string) {
  const parts = pattern.split("*");
  if (parts.length === 1) return name === pattern;
  const first = parts[0]!;
  const last = parts.at(-1)!;
  const end = name.length - last.length;
  if (end < first.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

/**
 * The size of an update by caret rules, as the window labels it (`updateKind` in
 * apps/web/src/versions.ts): a 0.x minor and a 0.0.x patch are major. Null when a version cannot
 * be read, the candidate is not newer, or only the prerelease tag differs.
 */
function updateLevel(installed: string | null, candidate: string | null) {
  const from = installed === null ? null : semver.parse(installed);
  const to = candidate === null ? null : semver.parse(candidate);
  if (!from || !to || !semver.gt(to, from)) return null;
  if (to.major === from.major && to.minor === from.minor && to.patch === from.patch)
    return to.prerelease.length ? null : "patch";
  if (to.major !== from.major) return "major";
  if (from.major === 0 && (to.minor !== from.minor || from.minor === 0)) return "major";
  return to.minor !== from.minor ? "minor" : "patch";
}

/** Whether a rule by pattern made for `subjectId` covers a finding: updates only. */
function covers(pattern: Pattern, subjectId: string, finding: Finding) {
  return (
    finding.kind === "update" &&
    (pattern.everywhere === true || finding.subjectId === subjectId) &&
    nameMatches(pattern.packages, finding.packageName ?? finding.name) &&
    (pattern.level === undefined ||
      updateLevel(finding.installedVersion, finding.availableVersion) === pattern.level)
  );
}

// Lowest to highest. An advisory whose details could not be read is "unknown" and ranks lowest, so
// a failed lookup never shows a hidden advisory again, while a rating that becomes known does.
const severities: readonly Finding["severity"][] = [
  "unknown",
  "info",
  "low",
  "moderate",
  "high",
  "critical",
];

/** Whether a rule is still in force at this moment, whatever it hides. */
function inForce(rule: FindingRule, now: number) {
  // A snooze has an end; one with neither a date nor a version (only from edited data) would hide for ever.
  if (rule.mode === "snooze" && rule.until === undefined && rule.untilVersion === undefined)
    return false;
  return rule.until === undefined || Date.parse(rule.until) > now;
}

function applies(rule: FindingRule, finding: Finding, now: number) {
  if (!inForce(rule, now)) return false;
  // Rated higher than when it was hidden, an advisory shows again.
  if (
    rule.scope.severity !== undefined &&
    severities.indexOf(finding.severity) > severities.indexOf(rule.scope.severity)
  )
    return false;
  if (rule.untilVersion === undefined) return true;
  // Hidden only while the candidate is not newer than the snoozed version; anything unparseable shows.
  return (
    finding.availableVersion !== null &&
    semver.valid(finding.availableVersion) !== null &&
    semver.valid(rule.untilVersion) !== null &&
    semver.lte(finding.availableVersion, rule.untilVersion)
  );
}

/** The rule that hides a finding now, if any. */
export function matchingRule(
  index: ReadonlyMap<string, readonly FindingRule[]>,
  finding: Finding,
  now: number,
): FindingRule | undefined {
  return (
    index.get(scopeKey(ruleScope(finding)))?.find((rule) => applies(rule, finding, now)) ??
    index
      .get(patterns)
      ?.find((rule) => covers(rule.pattern!, rule.scope.subjectId, finding) && inForce(rule, now))
  );
}

/** The pattern a request asks for, checked; undefined when it asks for none. */
function requestedPattern(request: CreateFindingRule, finding: Finding): Pattern | undefined {
  const asked = request.pattern;
  // The finding's own package, every size, in its target is the ordinary rule.
  if (
    !asked ||
    (asked.packages === (finding.packageName ?? finding.name) &&
      asked.level === undefined &&
      asked.everywhere !== true)
  )
    return undefined;
  if (finding.kind !== "update")
    throw new InputError("Only updates can be hidden by a package pattern.");
  if (!/^[A-Za-z0-9@/._~*-]{1,214}$/.test(asked.packages))
    throw new InputError(
      "A package pattern is a package name in which * stands for any characters, such as @types/*.",
    );
  // A direct caller bypasses the request schema.
  if (asked.level !== undefined && !["major", "minor", "patch"].includes(asked.level))
    throw new InputError("Choose major, minor, patch, or every update.");
  if (request.untilNewerVersion !== undefined)
    throw new InputError("A rule by pattern cannot wait for a newer version.");
  const pattern: Pattern = {
    packages: asked.packages,
    ...(asked.level ? { level: asked.level } : {}),
    ...(asked.everywhere === true ? { everywhere: true } : {}),
  };
  if (!covers(pattern, finding.subjectId, finding))
    throw new InputError("This pattern does not cover the update it was made from.");
  return pattern;
}

/** A validated rule for a finding; anything the request does not allow is an InputError. */
export function createRule(
  request: CreateFindingRule,
  finding: Finding,
  now: number,
  id: string,
): FindingRule {
  const raw = request.reason ?? "";
  if (raw.length > 200) throw new InputError("Keep the reason to 200 characters.");
  // Control, zero-width and bidirectional characters are not text: a reason made of them is no reason.
  const reason = plainMessage(raw, 200);
  const createdAt = new Date(now).toISOString();
  const pattern = requestedPattern(request, finding);
  const widened = pattern ? { pattern } : {};
  if (request.mode === "ignore") {
    if (finding.kind === "coverage")
      throw new InputError("Incomplete checks can be snoozed but not ignored.");
    if (
      request.days !== undefined ||
      request.until !== undefined ||
      request.untilNewerVersion !== undefined
    )
      throw new InputError("An ignore rule has no end date or version.");
    if (reason.length < 3)
      throw new InputError("Say why this finding is ignored, in at least 3 characters.");
    return { id, scope: ruleScope(finding), ...widened, mode: "ignore", reason, createdAt };
  }
  const byVersion = request.untilNewerVersion === true;
  const ends = [request.days !== undefined, request.until !== undefined, byVersion];
  if (ends.filter(Boolean).length !== 1)
    throw new InputError("Snooze for 7, 30, or 90 days, until a date, or until a newer version.");
  // A direct caller bypasses the request schema, which allows only these lengths.
  if (request.days !== undefined && ![7, 30, 90].includes(request.days))
    throw new InputError("Snooze for 7, 30, or 90 days, until a date, or until a newer version.");
  const until =
    request.days !== undefined ? now + request.days * day : Date.parse(request.until ?? "");
  // A snooze for ever would be an ignore without its reason. The same date next year is up to 366 days
  // away, and a little more when clocks go back in between.
  if (
    !byVersion &&
    (!(until > now && until <= now + 367 * day) ||
      // Date.parse reads February 31 as March 3, which would hide the finding longer than asked.
      (request.until !== undefined && new Date(until).toISOString() !== request.until))
  )
    throw new InputError("Snooze until a date after now and within a year.");
  const candidate = finding.availableVersion;
  if (
    byVersion &&
    (finding.kind !== "update" || candidate === null || semver.valid(candidate) === null)
  )
    throw new InputError("Only an update with a known candidate version can wait for a newer one.");
  return {
    id,
    scope: ruleScope(finding),
    ...widened,
    mode: "snooze",
    ...(byVersion ? { untilVersion: candidate! } : { until: new Date(until).toISOString() }),
    ...(reason ? { reason } : {}),
    createdAt,
  };
}

/**
 * Rules that hide nothing now: their target is gone, or no current finding matches them. That
 * covers a passed date, a newer candidate than the snoozed version, a resolved finding, and a
 * changed identity or severity, and it only ever errs toward showing a finding. A rule is judged
 * against every current finding, so one copy of a package cannot expire a snooze that still hides
 * another copy. A rule by pattern is a standing choice: it stays while it hides nothing, and leaves
 * only with its date or, when it covers one target, with that target.
 */
export function expiredRuleIds(
  rules: readonly FindingRule[],
  findings: readonly Finding[],
  subjects: ReadonlySet<string>,
  now: number,
): Set<string> {
  const index = ruleIndex(rules);
  const hiding = new Set<string>();
  for (const finding of findings) {
    const rule = matchingRule(index, finding, now);
    if (rule) hiding.add(rule.id);
  }
  return new Set(
    rules
      .filter((rule) =>
        rule.pattern
          ? !inForce(rule, now) ||
            (rule.pattern.everywhere !== true && !subjects.has(rule.scope.subjectId))
          : !subjects.has(rule.scope.subjectId) || !hiding.has(rule.id),
      )
      .map((rule) => rule.id),
  );
}
