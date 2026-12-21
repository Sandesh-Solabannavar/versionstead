import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { ChevronRight, GitCompareArrows, Plus, Search } from "lucide-react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  decodeAcceptedResponse,
  type Finding,
  type Project,
} from "@versionstead/contracts/monitoring";
import { useLiveMonitoringSnapshot, useMonitoring } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import { AddProjectDialog } from "../add-project";
import { ProjectBadge } from "../project-icons";
import { compareProjects } from "../project-rows";
import { versionDrift } from "../version-drift";
import { findingCounts, plural } from "../monitoring-view";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  EvidenceBadge,
  Input,
  PageHeading,
  ScanProgress,
  StaleBadge,
  useFailure,
} from "../ui";
import { VersionDriftDetails, VersionDriftTable } from "./drift-view";
import { DependencyDetails, ProjectDetail } from "./project-detail";
import {
  CancelScanButton,
  ExportButton,
  matchesDependency,
  matchesProject,
  noFindings,
  ScanButton,
  WorkspaceSkeleton,
} from "./shared";
import { SeverityBar, SplitGroup, SplitRow, SplitView, useSplitView } from "./split-view";

/** Confirms removing a project. A failure shows here, and the dialog stays until the request ends. */
function RemoveProjectDialog({
  project,
  close,
  removed,
}: {
  project: Project;
  close: () => void;
  removed: () => void;
}) {
  const { connection, pending, mutate } = useMonitoring();
  // The dialog owns its error, so each opening starts clean and a failure never reaches another dialog.
  const [error, fail, clearError] = useFailure();
  const key = actionKeys.removeProject(project.id);
  const removing = pending.has(key);
  return (
    <Dialog title={"Remove " + project.name + "?"} onClose={close} dismissible={!removing}>
      <p>
        Remove this folder from monitoring. Its source files and installed dependencies will remain
        untouched.
      </p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        <Button disabled={removing} onClick={close}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={connection !== "connected" || removing}
          onClick={() => {
            clearError();
            void mutate(
              "/api/projects/" + encodeURIComponent(project.id),
              {},
              decodeAcceptedResponse,
              "Project removed from monitoring.",
              "DELETE",
              { key, onError: fail },
            ).then((result) => {
              if (result) removed();
            });
          }}
        >
          Remove from monitoring
        </Button>
      </div>
    </Dialog>
  );
}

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

const driftView = "drift";

export function Projects() {
  const { connection, pending } = useMonitoring();
  const snapshot = useLiveMonitoringSnapshot();
  // A project's id, or the drift view; before a choice, the project with the worst findings.
  const [selection, setSelection] = useState<string | null>(null);
  const split = useSplitView();
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query).trim().toLowerCase();
  const [adding, setAdding] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [selectedDependency, setSelectedDependency] = useState<{
    projectId: string;
    dependencyId: string;
  } | null>(null);
  const [driftKey, setDriftKey] = useState<string | null>(null);
  const canAdd = connection === "connected" && !pending.has(actionKeys.addProject);
  const findings = snapshot?.findings ?? noFindings;
  // Stable per-project lists let the open table keep its memoized rows across polls.
  const findingsByProject = useMemo(() => {
    const groups = new Map<string, Finding[]>();
    for (const finding of findings) {
      const group = groups.get(finding.subjectId);
      if (group) group.push(finding);
      else groups.set(finding.subjectId, [finding]);
    }
    return groups;
  }, [findings]);
  const projects = useMemo(() => {
    const open = (project: Project) =>
      (findingsByProject.get(project.id) ?? []).filter((finding) => finding.ruleId === undefined);
    return (snapshot?.projects ?? [])
      .map((project) => ({ project, open: open(project) }))
      .sort(compareProjects);
  }, [snapshot?.projects, findingsByProject]);
  const visible = projects.filter(
    ({ project }) =>
      matchesProject(project, search) ||
      project.dependencies.some((item) => matchesDependency(item, search)),
  );
  const drift = useMemo(() => (snapshot ? versionDrift(snapshot) : []), [snapshot]);
  const driftRow = drift.find((row) => row.key === driftKey);
  const current =
    selection === driftView
      ? null
      : (visible.find(({ project }) => project.id === selection) ?? visible[0])?.project;
  const choose = (key: string) => {
    setSelection(key);
    split.show();
  };
  // A link to a project or one of its dependencies (the command palette, Add project from it) opens
  // that project and the dependency's evidence sheet once, then leaves the address.
  const { project: requestedProject, dependency: requestedDependency } = useSearch({
    from: "/projects",
  });
  const navigate = useNavigate({ from: "/projects" });
  const request = requestedProject ? `${requestedProject}/${requestedDependency ?? ""}` : undefined;
  const [appliedRequest, setAppliedRequest] = useState<string | undefined>(undefined);
  if (request !== appliedRequest) {
    setAppliedRequest(request);
    if (requestedProject) {
      setSelection(requestedProject);
      setQuery("");
      split.setOpen(true);
      if (requestedDependency)
        setSelectedDependency({ projectId: requestedProject, dependencyId: requestedDependency });
    }
  }
  const { detail } = split;
  useEffect(() => {
    if (!requestedProject) return;
    // After the route's own focus move, so the project keeps focus (a sheet takes its own). A timer,
    // not an animation frame: a hidden window runs none. The list can still be the previous search's,
    // or not loaded yet, so look again for a second. ponytail: after that the project stays selected
    // but unfocused; wait for the list itself if a slow workspace ever misses.
    let attempts = 0;
    let timer = 0;
    const focusProject = () => {
      const row = document.querySelector<HTMLElement>(
        `.split-list [data-project-id="${CSS.escape(requestedProject)}"] button`,
      );
      if (!row && ++attempts < 20) {
        timer = window.setTimeout(focusProject, 50);
        return;
      }
      // In a narrow window the list is hidden behind the project it opened.
      const target = row?.getClientRects().length ? row : detail.current;
      target?.scrollIntoView({ block: "nearest" });
      if (!requestedDependency) target?.focus({ preventScroll: true });
      void navigate({ search: {}, replace: true, resetScroll: false });
    };
    timer = window.setTimeout(focusProject);
    return () => window.clearTimeout(timer);
  }, [requestedProject, requestedDependency, navigate, detail]);
  const selectDependency = useCallback(
    (projectId: string, dependencyId: string) => setSelectedDependency({ projectId, dependencyId }),
    [setSelectedDependency],
  );
  const removing = snapshot?.projects.find((project) => project.id === removingId);
  const selectedProject = snapshot?.projects.find(
    (project) => project.id === selectedDependency?.projectId,
  );
  const dependency = selectedProject?.dependencies.find(
    (item) => item.id === selectedDependency?.dependencyId,
  );
  return (
    <>
      <PageHeading
        title="Projects"
        description="What to fix, update, and review in each project, and the versions they do not share."
        actions={
          <div className="action-row">
            <ExportButton initialScope={{ kind: "all" }} />
            <ScanButton target="projects" label="Scan projects" variant="outline" />
            <Button variant="primary" size="sm" disabled={!canAdd} onClick={() => setAdding(true)}>
              <Plus size={14} aria-hidden="true" />
              Add project
            </Button>
          </div>
        }
      />
      <ScanProgress
        snapshot={snapshot}
        connected={connection === "connected"}
        kind="project"
        live
        cancel={<CancelScanButton />}
      />
      {!snapshot ? (
        connection === "connecting" ? (
          <WorkspaceSkeleton />
        ) : (
          <EmptyState title="Waiting for your coordinator">
            <p>Connect to read your selected folders and saved project evidence.</p>
          </EmptyState>
        )
      ) : projects.length === 0 ? (
        <EmptyState
          title="Select your first project"
          action={
            <Button variant="primary" disabled={!canAdd} onClick={() => setAdding(true)}>
              Add project
            </Button>
          }
        >
          <p>
            Start with an npm, pnpm, or Bun project. Supported manifests and lockfiles provide
            requested ranges, resolved versions, and source identities. No folder is scanned until
            you select it.
          </p>
        </EmptyState>
      ) : (
        <>
          <div className="monitoring-toolbar">
            <label className="monitoring-search">
              <Search size={14} aria-hidden="true" />
              <span className="sr-only">Search projects and dependencies</span>
              <Input
                type="search"
                placeholder="Search projects or packages…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          </div>
          <SplitView
            view={split}
            listLabel="Projects"
            detailLabel={selection === driftView ? "Version drift" : "Selected project"}
            back="All projects"
            list={
              <>
                <SplitGroup title="Projects" count={visible.length}>
                  {visible.length === 0 && (
                    <p className="split-empty muted">No projects match this search.</p>
                  )}
                  {visible.map(({ project, open }) => (
                    <SplitRow
                      key={project.id}
                      current={project === current}
                      onSelect={() => choose(project.id)}
                      icon={<ProjectBadge project={project} />}
                      title={project.name}
                      detail={
                        <>
                          {projectSummary(open, snapshot.device.id)}
                          <SeverityBar
                            advisories={open.filter((finding) => finding.kind === "advisory")}
                          />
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
                          {snapshot.scanProgress?.queued.some(
                            (target) => target.targetId === project.id,
                          ) && <Badge tone="info">Queued</Badge>}
                        </>
                      }
                      rowProps={{ "data-project-id": project.id, "data-testid": "project-row" }}
                    />
                  ))}
                </SplitGroup>
                <SplitGroup title="Across projects">
                  <SplitRow
                    current={selection === driftView}
                    onSelect={() => choose(driftView)}
                    icon={<GitCompareArrows className="split-glyph" aria-hidden="true" />}
                    title="Version drift"
                    detail={
                      drift.length
                        ? `${plural(drift.length, "package")} at different versions`
                        : "None in collected evidence"
                    }
                    trailing={<ChevronRight className="split-chevron" aria-hidden="true" />}
                  />
                </SplitGroup>
              </>
            }
          >
            {selection === driftView ? (
              <>
                <div className="split-detail-head">
                  <div>
                    <h2>Version drift</h2>
                    <p className="muted">
                      Packages your projects use at different versions, and npm and Bun copies of
                      the same global tool. Computed from collected evidence; it creates no
                      notifications.
                    </p>
                  </div>
                </div>
                <VersionDriftTable
                  rows={drift}
                  projects={snapshot.projects}
                  deviceId={snapshot.device.id}
                  search={search}
                  select={setDriftKey}
                />
              </>
            ) : current ? (
              <ProjectDetail
                key={current.id}
                project={current}
                findings={findingsByProject.get(current.id) ?? noFindings}
                search={search}
                select={selectDependency}
                remove={() => setRemovingId(current.id)}
              />
            ) : (
              <EmptyState
                title="No projects match this search"
                action={<Button onClick={() => setQuery("")}>Show all projects</Button>}
              >
                <p>
                  Search matches project names, folders, package managers, and the packages each
                  project uses.
                </p>
              </EmptyState>
            )}
          </SplitView>
        </>
      )}
      {adding && (
        <AddProjectDialog
          close={() => setAdding(false)}
          added={(id) => {
            setQuery("");
            setSelection(id);
            split.setOpen(true);
          }}
        />
      )}
      {removing && (
        <RemoveProjectDialog
          project={removing}
          close={() => setRemovingId(null)}
          removed={() => {
            setRemovingId(null);
            split.setOpen(false);
            if (selectedDependency?.projectId === removing.id) setSelectedDependency(null);
          }}
        />
      )}
      {driftRow && <VersionDriftDetails row={driftRow} close={() => setDriftKey(null)} />}
      {dependency && selectedProject && (
        <DependencyDetails
          dependency={dependency}
          project={selectedProject}
          close={() => setSelectedDependency(null)}
        />
      )}
    </>
  );
}
