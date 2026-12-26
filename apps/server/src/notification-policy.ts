import type { Finding, MonitoringSettings } from "@versionstead/contracts/monitoring";
import { plainMessage } from "./adapters/lookups.ts";

// Worst first. An unrated advisory outranks a low one, as in Needs attention.
const worstFirst: readonly Finding["severity"][] = [
  "critical",
  "high",
  "moderate",
  "unknown",
  "low",
  "info",
];

/** The advisory that most needs a look; an unrated one outranks a low one. */
export const worstAdvisory = <T extends Pick<Finding, "severity">>(
  advisories: readonly T[],
): T | undefined =>
  [...advisories].sort(
    (a, b) => worstFirst.indexOf(a.severity) - worstFirst.indexOf(b.severity),
  )[0];

/**
 * "Critical advisory: lodash in shop-api, and 2 more": the worst of these advisories by name, so a
 * critical one does not arrive as a count. Names come from lockfiles and folders, so each is one
 * plain line of at most 60 characters.
 */
export function advisoryTitle(
  advisories: readonly Pick<Finding, "severity" | "name" | "subjectLabel">[],
): string {
  const worst = worstAdvisory(advisories);
  if (!worst) return "";
  const rating =
    worst.severity === "unknown"
      ? "Unrated"
      : worst.severity[0]!.toUpperCase() + worst.severity.slice(1);
  const more = advisories.length - 1;
  return `${rating} advisory: ${plainMessage(worst.name, 60)} in ${plainMessage(worst.subjectLabel, 60)}${more ? `, and ${more} more` : ""}`;
}

/** "End of life: Node.js 20 in shop-api, and 1 more": the runtimes that newly reached end of life. */
export function endOfLifeTitle(ended: readonly Pick<Finding, "name" | "subjectLabel">[]): string {
  const [first] = ended;
  if (!first) return "";
  const more = ended.length - 1;
  return `End of life: ${plainMessage(first.name, 60)} in ${plainMessage(first.subjectLabel, 60)}${more ? `, and ${more} more` : ""}`;
}

/**
 * Whether a finding may produce a notification: only updates and advisories, and a runtime that
 * has reached end of life when the owner asked for that; never one a snooze or ignore rule hides,
 * a watch-only project's only when the owner asked, and within "Notify about".
 * "High and critical" also takes an advisory without a rating: a missing rating is not evidence of
 * safety.
 */
export function notificationEligible(
  finding: Pick<Finding, "kind" | "severity"> & { packageName?: string | null },
  settings: Pick<MonitoringSettings, "notificationScope" | "notifyWatchOnly" | "notifyEndOfLife">,
  projectMode: "maintained" | "watch" | null,
  suppressed: boolean,
): boolean {
  if (suppressed || (projectMode === "watch" && settings.notifyWatchOnly !== true)) return false;
  // A runtime (no package name) rated high has reached end of life; its switch is its own scope.
  if (finding.kind === "lifecycle")
    return (
      settings.notifyEndOfLife === true &&
      finding.packageName === null &&
      finding.severity === "high"
    );
  if (finding.kind !== "update" && finding.kind !== "advisory") return false;
  const scope = settings.notificationScope ?? "all";
  return (
    scope === "all" ||
    (finding.kind === "advisory" &&
      (scope === "advisories" ||
        finding.severity === "high" ||
        finding.severity === "critical" ||
        finding.severity === "unknown"))
  );
}

const minuteOfDay = (value: string) => {
  const [hours, minutes] = value.split(":").map(Number) as [number, number];
  return hours * 60 + minutes;
};

/**
 * Whether `now` falls in a quiet-hours window, judged by the local wall clock: the start is inside, the
 * end is not, a window may cross midnight, and equal ends mean no window. Only the clock reading counts,
 * so a window over a repeated hour holds both times, and one over a skipped hour has no readings there.
 * Times are `HH:MM` that the settings schema has already checked.
 */
export function inQuietHours(
  quiet: { readonly start: string; readonly end: string } | null | undefined,
  now: Date,
): boolean {
  if (!quiet) return false;
  const start = minuteOfDay(quiet.start);
  const end = minuteOfDay(quiet.end);
  if (start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  return start < end ? current >= start && current < end : current >= start || current < end;
}

/**
 * The most recent local HH:MM at or before `now`: today's once it has passed, otherwise an earlier
 * day's. Days step by calendar date, not by 24 hours, so a daylight-saving change never moves the
 * wall-clock time. A time the clock skips is read with the offset from before the change (02:30 on the
 * night 02:00 jumps to 03:00 falls at 03:30), and a repeated time counts at its first occurrence, so
 * there is one per local day. `at` is `HH:MM` that the settings schema has already checked.
 */
export function latestDailyTime(at: string, now: Date): Date {
  const [hours, minutes] = at.split(":").map(Number) as [number, number];
  // A zone that skipped a whole day maps that day's time onto the next one, which can lie after `now`,
  // so keep stepping back until it does not. `!(a > b)` also ends the loop for an invalid time.
  for (let daysBack = 0; ; daysBack++) {
    const time = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - daysBack,
      hours,
      minutes,
    );
    if (!(time.getTime() > now.getTime())) return time;
  }
}
