import { useDeferredValue, useMemo, useRef, useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { RefreshCw, Search } from "lucide-react";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { useApplication } from "../application";
import { computerStatus, latestEvidence } from "../computer-evidence";
import {
  UpdateAllButton,
  UpdateAllProgress,
  useRemoteGlobalToolUpdates,
  type Updater,
} from "../global-tool-updates";
import { useMonitoring } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import { findingCounts, findingSummary, plural, unlistedPcFindings } from "../monitoring-view";
import { compareProjects } from "../project-rows";
import { Button, EmptyState, Input, PageHeading, ScanProgress, timestamp } from "../ui";
import { DependencyDetails, ProjectDetail, ProjectMenuItems } from "./project-detail";
import { ProjectRow } from "./project-row";
import { matchesDependency, matchesProject } from "./shared";
import { SplitGroup, SplitView, useSplitView } from "./split-view";
import { ToolCoverage, ToolList, ToolSheet } from "./tool-list";

/** A paired PC's projects, as Projects shows this PC's own, to read only. */
function ConnectedProjects({ snapshot }: { snapshot: MonitoringSnapshot }) {
  const [selection, setSelection] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query).trim().toLowerCase();
  const [dependencyId, setDependencyId] = useState<string | null>(null);
  const split = useSplitView();
  const projects = useMemo(
    () =>
      snapshot.projects
        .map((project) => {
          const findings = snapshot.findings.filter((finding) => finding.subjectId === project.id);
          return {
            project,
            findings,
            open: findings.filter((finding) => finding.ruleId === undefined),
          };
        })
        .sort(compareProjects),
    [snapshot],
  );
  const visible = projects.filter(
    ({ project }) =>
      matchesProject(project, search) ||
      project.dependencies.some((item) => matchesDependency(item, search)),
  );
  const current = visible.find(({ project }) => project.id === selection) ?? visible[0];
  const dependency = current?.project.dependencies.find((item) => item.id === dependencyId);
  return (
    <>
      <SplitView
        view={split}
        listLabel="Projects"
        detailLabel="Selected project"
        back="All projects"
        list={
          <SplitGroup title="Projects" count={visible.length} note="Read-only">
            <label className="monitoring-search split-search">
              <Search size={14} aria-hidden="true" />
              <span className="sr-only">Search projects and dependencies</span>
              <Input
                type="search"
                placeholder="Search projects or packages…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            {visible.length === 0 && (
              <p className="split-empty muted">No projects match this search.</p>
            )}
            {visible.map(({ project, open }) => (
              <ProjectRow
                key={project.id}
                project={project}
                open={open}
                snapshot={snapshot}
                current={project === current?.project}
                onSelect={() => {
                  setSelection(project.id);
                  split.show();
                }}
                menu={<ProjectMenuItems project={project} />}
              />
            ))}
          </SplitGroup>
        }
      >
        {current ? (
          <ProjectDetail
            key={current.project.id}
            project={current.project}
            findings={current.findings}
            search={search}
            select={(_, id) => setDependencyId(id)}
            remote={snapshot}
          />
        ) : (
          <EmptyState
            title="No projects match this search"
            action={<Button onClick={() => setQuery("")}>Show all projects</Button>}
          >
            <p>Search matches project names, folders, package managers, and packages.</p>
          </EmptyState>
        )}
      </SplitView>
      {current && dependency && (
        <DependencyDetails
          dependency={dependency}
          project={current.project}
          remote={snapshot}
          close={() => setDependencyId(null)}
        />
      )}
    </>
  );
}

/** What a paired PC last sent: its tools as This PC lists them, then its projects. */
function ConnectedEvidence({
  snapshot,
  updater,
  retained,
}: {
  snapshot: MonitoringSnapshot;
  updater: Updater;
  retained: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const projects = useRef<HTMLElement>(null);
  const notices = useMemo(() => unlistedPcFindings(snapshot), [snapshot]);
  const counts = useMemo(
    () =>
      findingCounts(
        snapshot.findings.filter(
          (finding) => finding.subjectId !== snapshot.device.id && finding.ruleId === undefined,
        ),
        snapshot.device.id,
      ),
    [snapshot],
  );
  const { inventory } = snapshot;
  return (
    <>
      {/* The tools come first and can be many, so advisories below them are announced here. */}
      {counts.advisories > 0 && (
        <section className="notice warning connected-notice">
          <p>{plural(counts.advisories, "advisory", "advisories")} in this PC&apos;s projects</p>
          <Button
            size="compact"
            variant="outline"
            onClick={() => {
              projects.current?.scrollIntoView({ block: "start" });
              projects.current?.focus({ preventScroll: true });
            }}
          >
            Go to projects
          </Button>
        </section>
      )}
      {notices.length > 0 && (
        <section className="notice connected-notice">
          <div>
            <h2>Also needs attention on this PC</h2>
            <ul>
              {notices.map((finding) => (
                <li key={finding.id}>
                  {finding.name}: {findingSummary(finding)}. {finding.description}
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}
      {inventory.evidence.lastAttempt === null && inventory.installations.length === 0 ? (
        <EmptyState title="This PC's global tools have not been scanned">
          <p>Scan now asks that PC for a read-only scan of its tools and selected projects.</p>
        </EmptyState>
      ) : (
        <ToolList
          snapshot={snapshot}
          updater={updater}
          retained={retained}
          select={setSelectedId}
        />
      )}
      {snapshot.projects.length > 0 && (
        <section
          className="connected-projects"
          ref={projects}
          tabIndex={-1}
          aria-label="Projects on this PC"
        >
          <ConnectedProjects snapshot={snapshot} />
        </section>
      )}
      <ToolCoverage snapshot={snapshot} />
      <ToolSheet
        snapshot={snapshot}
        updater={updater}
        retained={retained}
        id={selectedId}
        close={() => setSelectedId(null)}
      />
    </>
  );
}

export function ComputerPage() {
  const { computerId } = useParams({ from: "/computers/$computerId" });
  const {
    snapshot: app,
    computerEvidence,
    unreadableEvidence,
    retryEvidence,
    error,
    refresh,
    change,
  } = useApplication();
  const { pending, connection } = useMonitoring();
  const computer = app?.computers.find((c) => c.id === computerId);
  // The provider reads a PC's evidence when its digest changes, which includes this page's Refresh.
  const snapshot = computer && computerEvidence.get(computer.id)?.snapshot;
  const updater = useRemoteGlobalToolUpdates(computer, snapshot ?? null);
  // Until the coordinator's settings arrive, no PC is known to be missing.
  if (!app)
    return error ? (
      <EmptyState
        title="Paired PCs could not be read"
        action={
          <Button
            onClick={() => {
              void refresh();
            }}
          >
            Retry
          </Button>
        }
      >
        {error}
      </EmptyState>
    ) : connection === "connected" ? (
      <EmptyState title="Loading…">Reading this PC from your local coordinator.</EmptyState>
    ) : (
      <EmptyState title="Waiting for your coordinator">
        Connect to your local coordinator to read paired PCs.
      </EmptyState>
    );
  if (!computer)
    return (
      <EmptyState title="PC is not connected">
        <Link to="/settings/connections" className="text-link">
          Open Connections to pair a PC
        </Link>
        .
      </EmptyState>
    );
  // The page's actions and Connections' environment menu share one key, so they wait for each other.
  const key = actionKeys.environment(computer.id);
  const unavailable = pending.has(key) || connection !== "connected" || computer.enabled === false;
  const status = computerStatus(computer);
  // Held evidence of an earlier digest is not what this PC last sent, so it says so.
  const latest = latestEvidence(computer, computerEvidence, unreadableEvidence);
  const retry = (
    <Button
      size="sm"
      disabled={connection !== "connected"}
      onClick={() => retryEvidence(computer.id)}
    >
      Retry
    </Button>
  );
  return (
    <>
      <PageHeading
        title={computer.label}
        description={
          <>
            <span className="connected-status">
              <span className="status-dot" data-tone={status.tone} aria-hidden="true" />
              {status.label}
            </span>{" "}
            · {computer.ssh ? `SSH · ${computer.ssh.host}` : computer.origin} · Last received{" "}
            {timestamp(computer.checkedAt)}
          </>
        }
        actions={
          <>
            <UpdateAllButton updater={updater} />
            <Button
              size="sm"
              disabled={unavailable}
              onClick={() => {
                void change(
                  "computers/refresh",
                  { id: computer.id },
                  "Paired evidence refreshed.",
                  "POST",
                  { key },
                );
              }}
            >
              Refresh
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={unavailable}
              onClick={() => {
                void change(
                  "computers/scan",
                  { id: computer.id },
                  "Paired scan requested.",
                  "POST",
                  { key },
                );
              }}
            >
              <RefreshCw size={13} aria-hidden="true" />
              Scan now
            </Button>
          </>
        }
      />
      {computer.enabled === false && (
        <p className="notice connected-notice">
          This environment is disabled. Enable it in Connections to resume refreshing and scanning.
          Saved evidence is retained.
        </p>
      )}
      {computer.error && (
        <div className="notice warning connected-notice" role="status">
          <p>
            {computer.error}
            {snapshot && " Showing what this PC last sent."}
          </p>
        </div>
      )}
      {!snapshot ? (
        latest === "none" ? (
          <EmptyState title="No evidence received">
            Check that the other PC is running and reachable on your LAN or tailnet.
          </EmptyState>
        ) : latest === "failed" ? (
          <EmptyState title="Evidence could not be read" action={retry}>
            Your coordinator holds what this PC last sent, but reading it failed.
          </EmptyState>
        ) : (
          <EmptyState title="Loading evidence">Reading what this PC last sent.</EmptyState>
        )
      ) : (
        <>
          {latest !== "current" && (
            <div
              className={`notice connected-notice${latest === "failed" ? " warning" : ""}`}
              role="status"
            >
              <p>
                {latest === "failed"
                  ? "The latest evidence this PC sent could not be read. Earlier evidence is shown."
                  : "Earlier evidence is shown while the latest this PC sent is read."}
              </p>
              {latest === "failed" && retry}
            </div>
          )}
          <ScanProgress
            snapshot={snapshot}
            connected={!computer.error && connection === "connected"}
          />
          {updater.error && (
            <p role="alert" className="error-text small mb-4">
              {updater.error}
            </p>
          )}
          <UpdateAllProgress updater={updater} />
          {/* Keyed by the PC, so a filter, search, or open sheet never carries over to another. */}
          <ConnectedEvidence
            key={computer.id}
            snapshot={snapshot}
            updater={updater}
            retained={Boolean(computer.error) || computer.enabled === false || latest === "failed"}
          />
        </>
      )}
    </>
  );
}
