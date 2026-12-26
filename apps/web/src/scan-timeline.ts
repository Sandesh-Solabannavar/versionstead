import { projectScanInterval } from "@versionstead/contracts/attention";
import type { MonitoringSnapshot, Project, ScanRecord } from "@versionstead/contracts/monitoring";

export type TimelineOutcome = "complete" | "partial" | "failed" | "cancelled" | "scanning";
export type TimelineMark = {
  at: number;
  outcome: TimelineOutcome;
  count: number;
  /** The attempt the outcome comes from, so the mark can open it in the history. */
  scanId: string;
};
export type TimelineRow = {
  id: string;
  label: string;
  project: Project | null;
  /** The newest recorded attempt, inside the window or not. */
  latest: { at: number; outcome: TimelineOutcome } | null;
  marks: TimelineMark[];
  planned: number[];
};
export type ScanTimeline = {
  start: number;
  end: number;
  /** Distance between ticks: the shortest schedule in use. */
  step: number;
  ticks: number[];
  rows: TimelineRow[];
};

const minute = 60_000;
// Most in need of a look first, so joining near marks never hides one behind a clean scan.
const ranks: readonly TimelineOutcome[] = [
  "failed",
  "partial",
  "scanning",
  "cancelled",
  "complete",
];

/** The inputs were read but no package could be checked: such a scan is never shown as a clean one. */
export const uncheckedScan = (scan: Pick<ScanRecord, "status" | "findings">) =>
  scan.status === "complete" && scan.findings?.nothingChecked === true;

const outcome = (scan: Pick<ScanRecord, "status" | "cancelled" | "findings">): TimelineOutcome =>
  scan.cancelled
    ? "cancelled"
    : uncheckedScan(scan)
      ? "partial"
      : scan.status === "complete" || scan.status === "scanning" || scan.status === "failed"
        ? scan.status
        : "partial";

/**
 * Recent and planned scans for each current target, over about three schedule steps back and two
 * ahead. Planned times are the last attempt plus the target's interval, as the coordinator counts
 * them: an estimate, moved to now when overdue, and absent while schedules are paused.
 */
export function scanTimeline(
  snapshot: Pick<MonitoringSnapshot, "device" | "settings" | "projects" | "inventory" | "history">,
  now: number,
  automatic: (project: Project) => boolean = () => true,
): ScanTimeline {
  const { settings, projects } = snapshot;
  // At least a minute, so a bad interval can never loop forever.
  const interval = (minutes: number) => Math.max(1, minutes) * minute;
  const step = interval(
    Math.min(
      settings.pcIntervalMinutes,
      ...projects.map((project) => projectScanInterval(project, settings)),
    ),
  );
  const start = now - 3.2 * step;
  const end = now + 2 * step;
  // Ticks sit on round local times, so an hourly schedule reads 9:00 and not 9:17.
  const offset = new Date(now).getTimezoneOffset() * minute;
  const ticks: number[] = [];
  for (let at = Math.ceil((start - offset) / step) * step + offset; at <= end; at += step)
    ticks.push(at);
  const near = (end - start) * 0.03;
  const row = (
    id: string,
    label: string,
    project: Project | null,
    lastAttempt: string | null,
    every: number,
  ): TimelineRow => {
    const scans = snapshot.history
      .filter((scan) => scan.targetId === id)
      .map((scan) => ({ at: Date.parse(scan.startedAt), outcome: outcome(scan), id: scan.id }))
      .filter((scan) => !Number.isNaN(scan.at))
      .sort((a, b) => a.at - b.at);
    const marks: TimelineMark[] = [];
    for (const scan of scans) {
      if (scan.at < start || scan.at > now) continue;
      const previous = marks.at(-1);
      if (previous && scan.at - previous.at < near) {
        previous.at = scan.at;
        previous.count += 1;
        if (ranks.indexOf(scan.outcome) < ranks.indexOf(previous.outcome)) {
          previous.outcome = scan.outcome;
          previous.scanId = scan.id;
        }
      } else marks.push({ at: scan.at, outcome: scan.outcome, count: 1, scanId: scan.id });
    }
    const planned: number[] = [];
    const last = lastAttempt ? Date.parse(lastAttempt) : Number.NaN;
    if (
      !settings.paused &&
      !Number.isNaN(last) &&
      (!project || (project.schedule !== "paused" && automatic(project)))
    )
      for (let at = Math.max(now, last + every); at <= end; at += every) planned.push(at);
    return { id, label, project, latest: scans.at(-1) ?? null, marks, planned };
  };
  return {
    start,
    end,
    step,
    ticks,
    rows: [
      row(
        snapshot.device.id,
        "This PC",
        null,
        snapshot.inventory.evidence.lastAttempt,
        interval(settings.pcIntervalMinutes),
      ),
      ...projects.map((project) =>
        row(
          project.id,
          project.name,
          project,
          project.evidence.lastAttempt,
          interval(projectScanInterval(project, settings)),
        ),
      ),
    ],
  };
}

/** Scan history narrowed to one target ("all" for every target) and one outcome ("any" for every outcome). */
export function filterScans<
  T extends Pick<ScanRecord, "targetId" | "status" | "cancelled" | "findings">,
>(history: readonly T[], target: string, result: string): T[] {
  return history.filter(
    (scan) =>
      (target === "all" || scan.targetId === target) &&
      (result === "any" || outcome(scan) === result),
  );
}

/** The targets scan history holds, each once, under the name of its newest attempt. */
export function scanTargets(
  history: readonly Pick<ScanRecord, "targetId" | "targetLabel">[],
): { value: string; label: string }[] {
  const targets = new Map<string, string>();
  for (const scan of history)
    if (!targets.has(scan.targetId)) targets.set(scan.targetId, scan.targetLabel);
  return [...targets].map(([value, label]) => ({ value, label }));
}

/** What an attempt left for its target, in words; null when the attempt recorded no counts. */
export function scanFindings(
  scan: Pick<ScanRecord, "findings">,
): { open: string; change: string | null } | null {
  if (!scan.findings) return null;
  const { open, opened, resolved, nothingChecked } = scan.findings;
  const change = [opened && `${opened} new`, resolved && `${resolved} resolved`].filter(Boolean);
  return {
    open: open ? `${open} open` : nothingChecked ? "Nothing checked" : "None open",
    change: change.join(" · ") || null,
  };
}
