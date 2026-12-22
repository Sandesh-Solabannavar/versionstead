import type { Finding, MonitoringSnapshot, Project } from "@versionstead/contracts/monitoring";
import { findingCounts, plural } from "../monitoring-view";
import { ProjectBadge } from "../project-icons";
import { Badge, EvidenceBadge, StaleBadge } from "../ui";
import { SeverityBar, SplitRow } from "./split-view";

/** "41 advisories · 106 updates", from the findings no rule hides. */
function projectSummary(findings: readonly Finding[], deviceId: string): string {
  const counts = findingCounts(findings, deviceId);
  return (
    [
      counts.advisories && plural(counts.advisories, "advisory", "advisories"),
      counts.updates && plural(counts.updates, "update"),
      counts.lifecycle && plural(counts.lifecycle, "lifecycle notice"),
    ]
      .filter(Boolean)
      .join(" · ") || "No recorded findings"
  );
}

/** One project in a list, for Projects and for a connected PC's page. */
export function ProjectRow({
  project,
  open,
  snapshot,
  current,
  onSelect,
}: {
  project: Project;
  /** Its findings that no rule hides. */
  open: readonly Finding[];
  snapshot: MonitoringSnapshot;
  current: boolean;
  onSelect: () => void;
}) {
  return (
    <SplitRow
      current={current}
      onSelect={onSelect}
      icon={<ProjectBadge project={project} />}
      title={project.name}
      detail={
        <>
          {projectSummary(open, snapshot.device.id)}
          <SeverityBar advisories={open.filter((finding) => finding.kind === "advisory")} />
        </>
      }
      trailing={
        <>
          {project.evidence.status !== "complete" && (
            <EvidenceBadge status={project.evidence.status} />
          )}
          <StaleBadge
            lastSuccess={project.evidence.lastSuccess}
            intervalMinutes={snapshot.settings.projectIntervalMinutes}
          />
          {snapshot.scanProgress?.queued.some((target) => target.targetId === project.id) && (
            <Badge tone="info">Queued</Badge>
          )}
        </>
      }
      rowProps={{ "data-project-id": project.id, "data-testid": "project-row" }}
    />
  );
}
