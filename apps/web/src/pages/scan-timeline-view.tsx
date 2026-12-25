import { Ban, Check, Laptop, Minus, RefreshCw, X } from "lucide-react";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { useApplication } from "../application";
import { plural } from "../monitoring-view";
import { ProjectBadge } from "../project-icons";
import { scanTimeline, type TimelineOutcome, type TimelineRow } from "../scan-timeline";
import { timestamp, useNow } from "../ui";

const outcomes = {
  complete: { label: "Complete", icon: Check },
  partial: { label: "Partial", icon: Minus },
  failed: { label: "Failed", icon: X },
  cancelled: { label: "Cancelled", icon: Ban },
  scanning: { label: "Scanning", icon: RefreshCw },
} as const satisfies Record<TimelineOutcome, unknown>;

const hour = 3_600_000;
const formats = {
  time: new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }),
  dayTime: new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric" }),
  day: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }),
  exact: new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }),
};

function Mark({ outcome }: { outcome: TimelineOutcome | "planned" }) {
  const Icon = outcome === "planned" ? null : outcomes[outcome].icon;
  return (
    <span className="timeline-mark" data-outcome={outcome}>
      {Icon && <Icon aria-hidden="true" />}
    </span>
  );
}

/** What a row's track shows, in words. */
function describe(row: TimelineRow): string {
  const past = row.marks.map(
    (mark) =>
      `${formats.exact.format(mark.at)}, ${outcomes[mark.outcome].label.toLowerCase()}${mark.count > 1 ? ` (${mark.count} scans)` : ""}`,
  );
  return `${row.label}. ${past.length ? `Recent scans: ${past.join("; ")}.` : "No recent scans."} ${
    row.planned.length
      ? `Planned: ${row.planned.map((at) => formats.exact.format(at)).join("; ")}.`
      : "None planned in this period."
  }`;
}

/** Recent and planned scans of this PC and each project, on one time axis. */
export function ScanTimeline({
  snapshot,
  connected,
  onOpen,
}: {
  snapshot: MonitoringSnapshot;
  connected: boolean;
  /** Shows one attempt of a target in the scan history. */
  onOpen: (targetId: string, scanId: string) => void;
}) {
  const now = useNow();
  const { snapshot: application } = useApplication();
  const repositoriesAutomatic = application?.preferences.automaticRepositoryScans ?? false;
  const { start, end, step, ticks, rows } = scanTimeline(
    snapshot,
    now,
    (project) => !project.repository || repositoriesAutomatic,
  );
  const place = (at: number) => ({ left: `${((at - start) / (end - start)) * 100}%` });
  const format =
    step >= 24 * hour ? formats.day : step >= 6 * hour ? formats.dayTime : formats.time;
  const shown = new Set(rows.flatMap((row) => row.marks.map((mark) => mark.outcome)));
  const legend: TimelineOutcome[] = ["complete", "partial", "failed"];
  if (shown.has("cancelled")) legend.push("cancelled");
  if (shown.has("scanning")) legend.push("scanning");
  const manual = rows.filter((row) => row.project?.repository && !repositoriesAutomatic).length;
  return (
    <section className="timeline panel">
      <div className="timeline-head">
        <h2>Scan timeline</h2>
        <ul>
          {legend.map((outcome) => (
            <li key={outcome}>
              <Mark outcome={outcome} />
              {outcomes[outcome].label}
            </li>
          ))}
          <li>
            <Mark outcome="planned" />
            Planned
          </li>
        </ul>
      </div>
      <div className="timeline-axis" aria-hidden="true">
        <div className="timeline-track">
          {ticks
            // A label needs room beside its neighbours, the edges, and Now.
            .filter(
              (at) =>
                Math.abs(at - now) > (end - start) * 0.09 &&
                at - start > (end - start) * 0.03 &&
                end - at > (end - start) * 0.03,
            )
            .map((at) => (
              <span key={at} style={place(at)}>
                {format.format(at)}
              </span>
            ))}
          <span className="timeline-now-label" style={place(now)}>
            Now
          </span>
        </div>
      </div>
      <ul className="timeline-rows">
        {rows.map((row) => (
          <li key={row.id}>
            <div className="timeline-target">
              {row.project ? (
                <ProjectBadge project={row.project} />
              ) : (
                <span className="target-icon" aria-hidden="true">
                  <Laptop />
                </span>
              )}
              <div>
                <strong>{row.label}</strong>
                <span className="table-subtext">
                  {row.latest ? (
                    <>
                      {outcomes[row.latest.outcome].label} ·{" "}
                      {timestamp(new Date(row.latest.at).toISOString())}
                    </>
                  ) : (
                    "No recorded scan"
                  )}
                </span>
              </div>
            </div>
            <div className="timeline-track" role="group" aria-label={describe(row)}>
              <span className="timeline-now" style={place(now)} />
              {row.marks.map((mark) => {
                const what = `${outcomes[mark.outcome].label}, ${formats.exact.format(mark.at)}${mark.count > 1 ? ` (${mark.count} scans)` : ""}`;
                return (
                  <button
                    type="button"
                    key={mark.at}
                    className="timeline-point"
                    style={place(mark.at)}
                    title={`${what}. Show in scan history`}
                    aria-label={`${row.label}: ${what}. Show in scan history`}
                    onClick={() => onOpen(row.id, mark.scanId)}
                  >
                    <Mark outcome={mark.outcome} />
                  </button>
                );
              })}
              {row.planned.map((at) => (
                <span
                  key={at}
                  className="timeline-point"
                  style={place(at)}
                  title={`Planned, ${formats.exact.format(at)}`}
                >
                  <Mark outcome="planned" />
                </span>
              ))}
            </div>
          </li>
        ))}
      </ul>
      <p className="timeline-note">
        {snapshot.settings.paused
          ? "Schedules are paused, so nothing is planned."
          : `Planned times are estimates: one interval after each target's last attempt.${
              connected ? "" : " This is the last-known schedule; its current state is unverified."
            }`}
        {!snapshot.settings.paused &&
          manual > 0 &&
          ` ${plural(manual, "repository scans", "repositories scan")} only when you ask.`}
      </p>
    </section>
  );
}
