import type { ReactNode } from "react";
import { projectScanInterval } from "@versionstead/contracts/attention";
import type { Finding, MonitoringSnapshot, Project } from "@versionstead/contracts/monitoring";
import { ProjectBadge } from "../project-icons";
import { distinctAdvisories } from "../monitoring-view";
import { projectSummary } from "../project-rows";
import { Badge, EvidenceBadge, StaleBadge } from "../ui";
import { SeverityBar, SplitRow } from "./split-view";

/** One project in a list, for Projects and for a connected PC's page. */
export function ProjectRow({
  project,
  open,
  snapshot,
  current,
  onSelect,
  menu,
}: {
  project: Project;
  /** Its findings that no rule hides. */
  open: readonly Finding[];
  snapshot: MonitoringSnapshot;
  current: boolean;
  onSelect: () => void;
  menu: ReactNode;
}) {
  return (
    <SplitRow
      current={current}
      onSelect={onSelect}
      menu={menu}
      icon={<ProjectBadge project={project} />}
      title={project.name}
      detail={
        <>
          {projectSummary(project.evidence, open, snapshot.device.id, project.dependencies)}
          <SeverityBar advisories={distinctAdvisories(open, snapshot.device.id)} />
        </>
      }
      trailing={
        <>
          {project.evidence.status !== "complete" && (
            <EvidenceBadge status={project.evidence.status} />
          )}
          <StaleBadge
            lastSuccess={project.evidence.lastSuccess}
            intervalMinutes={projectScanInterval(project, snapshot.settings)}
          />
          {project.pinned && <Badge>Pinned</Badge>}
          {project.schedule === "paused" && <Badge>No automatic scans</Badge>}
          {snapshot.scanProgress?.queued.some((target) => target.targetId === project.id) && (
            <Badge tone="info">Queued</Badge>
          )}
        </>
      }
      rowProps={{ "data-project-id": project.id, "data-testid": "project-row" }}
    />
  );
}
