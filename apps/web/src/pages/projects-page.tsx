import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { ChevronDown, Clock3, Copy, Package as PackageIcon, Plus, Search } from "lucide-react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  decodeProject,
  decodeAcceptedResponse,
  type Dependency,
  type Finding,
  type Project,
} from "@versionstead/contracts/monitoring";
import { useLiveMonitoringSnapshot, useMonitoring } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import { AddProjectDialog } from "../add-project";
import { ProjectBadge } from "../project-icons";
import { ProjectCommands } from "../project-settings";
import { Switch } from "../components/ui/switch";
import { parseSemver, versionCandidate } from "../versions";
import { upgradeEmptyText } from "../upgrade-commands";
import { copyAllText, projectUpgradePlan } from "../upgrade-plan";
import { behindFirst, usageAction, versionDrift, type DriftRow } from "../version-drift";
import {
  advisoryTone,
  compareFindings,
  findingSummary,
  latestScanNotice,
  pcUpdateHold,
  plural,
  attentionGroups,
  findingCounts,
  projectNeedsAttention,
  dependencyNeedsAttention,
  dependencyFindings,
  ruleLabel,
  runtimeNotices,
  workspaceLabel,
  uniqueRowLabels,
} from "../monitoring-view";
import {
  Badge,
  Button,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  CommandBlock,
  copyText,
  Dialog,
  EmptyState,
  Evidence,
  EvidenceBadge,
  FindingBadge,
  PageHeading,
  ReleaseFacts,
  RowActions,
  safeExternalUrl,
  ScanProgress,
  StaleBadge,
  Input,
  timestamp,
  UpdateKindBadge,
  useFailure,
  useNow,
  useStatusLine,
} from "../ui";
import {
  CancelScanButton,
  DependencyMenuItems,
  ExpandCollapseAll,
  ExportButton,
  FindingCounts,
  lookupLabels,
  maintenanceItems,
  matchesDependency,
  matchesProject,
  noFindings,
  PackageSignals,
  PagedTable,
  ScanButton,
  SelectControl,
  useGroupExpansion,
  WorkspaceSkeleton,
} from "./shared";
function DependencyDetails({
  dependency,
  project,
  close,
}: {
  dependency: Dependency;
  project: Project;
  close: () => void;
}) {
  const { snapshot } = useMonitoring();
  const cooldownDays = snapshot?.settings.releaseCooldownDays ?? 3;
  const related = dependencyFindings(
    dependency,
    snapshot?.findings.filter((finding) => finding.subjectId === project.id) ?? [],
  );
  const findings = [
    ...new Map(
      related.map((finding) => [
        JSON.stringify([
          finding.kind,
          finding.installedVersion,
          finding.availableVersion,
          finding.source,
          finding.advisoryUrl,
          finding.severity,
          finding.description,
          finding.lastSeenAt,
        ]),
        finding,
      ]),
    ).values(),
  ].sort(compareFindings);
  return (
    <Dialog title="Dependency evidence" onClose={close} drawer>
      <h3>{dependency.name}</h3>
      <dl className="details-list">
        <dt>Package identity</dt>
        <dd className="mono">{dependency.packageName}</dd>
        <dt>Requested range</dt>
        <dd className="mono">{dependency.requested ?? "Transitive dependency"}</dd>
        <dt>Resolved version</dt>
        <dd className="mono">{dependency.resolved ?? "Unknown"}</dd>
        <dt>Compatible candidate</dt>
        <dd className="mono">{versionCandidate(dependency, "compatible")}</dd>
        <dt>Latest at source</dt>
        <dd className="mono">{versionCandidate(dependency, "latest")}</dd>
        <dt>Version lookup</dt>
        <dd>
          {dependency.versionStatus === "checked"
            ? "Checked at scan time"
            : dependency.versionStatus === "failed"
              ? "Failed · previous candidates unverified"
              : dependency.versionStatus === "unsupported"
                ? "No registry version coverage"
                : "Not checked"}
        </dd>
        <dt>Origin</dt>
        <dd>{dependency.origin}</dd>
        <dt>Role</dt>
        <dd>{dependency.role}</dd>
        <dt>Workspace</dt>
        <dd className="mono">{workspaceLabel(dependency.importer)}</dd>
        <dt>Advisory lookup</dt>
        <dd>{lookupLabels[dependency.advisoryStatus]}</dd>
        <dt>Advisory identifiers</dt>
        <dd>
          {dependency.advisoryIds.length
            ? dependency.advisoryIds.join(", ")
            : dependency.advisoryStatus === "checked"
              ? "No known matches at scan time"
              : "Not established"}
        </dd>
        <dt>Lockfile input</dt>
        <dd className="mono">{project.lockfilePath ?? "Missing"}</dd>
      </dl>
      {findings.length > 0 && (
        <section className="detail-section">
          <h3>Package findings</h3>
          {findings.map((finding) => {
            const url = safeExternalUrl(finding.advisoryUrl);
            return (
              <article className="dependency-finding" key={finding.id}>
                <FindingBadge finding={finding} cooldownDays={cooldownDays} />
                <p>{finding.description}</p>
                <dl className="details-list">
                  <dt>Source</dt>
                  <dd>{finding.source}</dd>
                  <dt>Last seen</dt>
                  <dd>{timestamp(finding.lastSeenAt)}</dd>
                  {finding.kind === "advisory" && (
                    <>
                      <dt>Provider-listed fixed boundary</dt>
                      <dd className="mono">{finding.availableVersion ?? "Not established"}</dd>
                    </>
                  )}
                  {finding.kind === "update" && (
                    <ReleaseFacts finding={finding} cooldownDays={cooldownDays} />
                  )}
                </dl>
                {url && (
                  <a className="text-link" href={url} target="_blank" rel="noreferrer">
                    Open advisory source ↗
                  </a>
                )}
              </article>
            );
          })}
        </section>
      )}
      <Evidence
        level={3}
        evidence={project.evidence}
        inputFingerprint={project.inputFingerprint ?? null}
      />
      <p className="notice">
        Requested ranges and resolved versions are separate evidence. Git, workspace, local, and
        unsupported sources do not inherit registry update or advisory coverage.
      </p>
    </Dialog>
  );
}

// Collapsed projects stay mounted so browser find can reach their rows, and scan progress reaches
// the page every second. Stable props let memo skip re-rendering a table nothing changed in.
const ProjectDependencies = memo(function ProjectDependencies({
  project,
  findings,
  search,
  showAll,
  cooldownDays,
  setShowAll,
  clearSearch,
  select,
}: {
  project: Project;
  findings: readonly Finding[];
  search: string;
  showAll: boolean;
  cooldownDays: number;
  setShowAll: (projectId: string, showAll: boolean) => void;
  clearSearch: () => void;
  select: (projectId: string, dependencyId: string) => void;
}) {
  const rows = useMemo(() => {
    const projectMatches = matchesProject(project, search);
    return project.dependencies.filter(
      (item) =>
        (showAll || dependencyNeedsAttention(item, findings)) &&
        (projectMatches || matchesDependency(item, search)),
    );
  }, [project, findings, search, showAll]);
  // The same package can appear in several workspaces, so each row's menu is named by both.
  const names = useMemo(
    () =>
      uniqueRowLabels(
        rows,
        (item) =>
          `${item.name}${item.resolved ? ` ${item.resolved}` : ""} in ${workspaceLabel(item.importer)}`,
        (item) => item.id,
      ),
    [rows],
  );
  return (
    <>
      <div className="group-toolbar">
        <span>
          {rows.length} of {plural(project.dependencies.length, "dependency record")}
        </span>
        <div className="tabs" role="group" aria-label={project.name + " dependency visibility"}>
          <Button
            variant={!showAll ? "secondary" : "ghost"}
            size="compact"
            aria-pressed={!showAll}
            onClick={() => setShowAll(project.id, false)}
          >
            Needs attention
          </Button>
          <Button
            variant={showAll ? "secondary" : "ghost"}
            size="compact"
            aria-pressed={showAll}
            data-testid="dependency-filter-all"
            onClick={() => setShowAll(project.id, true)}
          >
            All dependencies
          </Button>
        </div>
      </div>
      {rows.length === 0 ? (
        <EmptyState
          level={3}
          title={
            search ? "No dependencies match this view" : "No package findings in collected evidence"
          }
          action={
            <Button
              onClick={() => {
                setShowAll(project.id, true);
                clearSearch();
              }}
            >
              Show all dependencies
            </Button>
          }
        >
          <p>
            Coverage gaps apply to the project independently of package findings. Review the scan
            evidence below.
          </p>
        </EmptyState>
      ) : (
        <PagedTable
          key={`${showAll}:${search}`}
          label={project.name + " dependencies"}
          head={
            <tr>
              <th scope="col">Dependency / workspace</th>
              <th scope="col">Requested</th>
              <th scope="col">Resolved</th>
              <th scope="col">Candidate</th>
              <th scope="col">Origin / role</th>
              <th scope="col">Checks & findings</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          }
          rows={rows}
          renderRow={(item) => (
            <tr key={item.id}>
              <td>
                <div className="package-label">
                  <PackageIcon size={14} aria-hidden="true" />
                  <button className="item-label" onClick={() => select(project.id, item.id)}>
                    {item.name}
                  </button>
                </div>
                <span className="table-subtext mono">{workspaceLabel(item.importer)}</span>
                {item.packageName !== item.name && (
                  <span className="table-subtext mono">Alias: {item.packageName}</span>
                )}
              </td>
              <td className="mono">{item.requested ?? "Transitive"}</td>
              <td className="mono">{item.resolved ?? "Unknown"}</td>
              <td className="mono">{versionCandidate(item)}</td>
              <td>
                {item.origin}
                <span className="table-subtext">{item.role}</span>
              </td>
              <td>
                <div className="package-checks">
                  {(item.availableVersion || item.latestVersion) && (
                    <>
                      <Badge tone="info">
                        {item.versionStatus === "checked" ? "Update available" : "Previous update"}
                      </Badge>
                      {item.versionStatus === "checked" && (
                        <UpdateKindBadge
                          installed={item.resolved}
                          candidate={item.availableVersion ?? item.latestVersion}
                        />
                      )}
                    </>
                  )}
                  <Badge
                    tone={
                      item.advisoryIds.length
                        ? advisoryTone(
                            dependencyFindings(item, findings).filter(
                              (finding) => finding.kind === "advisory",
                            ),
                          )
                        : item.advisoryStatus === "checked"
                          ? "neutral"
                          : "warning"
                    }
                  >
                    {item.advisoryIds.length
                      ? item.advisoryStatus === "checked"
                        ? plural(item.advisoryIds.length, "known advisory", "known advisories")
                        : plural(item.advisoryIds.length, "advisory", "advisories") +
                          " (previous, unverified)"
                      : item.advisoryStatus === "checked"
                        ? "No known matches"
                        : lookupLabels[item.advisoryStatus]}
                  </Badge>
                  <PackageSignals
                    findings={dependencyFindings(item, findings)}
                    cooldownDays={cooldownDays}
                  />
                </div>
              </td>
              <td>
                <RowActions label={`Actions for ${names.get(item.id)}`}>
                  <DependencyMenuItems dependency={item} project={project} />
                </RowActions>
              </td>
            </tr>
          )}
        />
      )}
    </>
  );
});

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

/** Copyable commands for a project's available updates, one per workspace and dependency type. Copy only. */
function UpgradeCommandsDialog({
  project,
  findings,
  cooldownDays,
  close,
}: {
  project: Project;
  findings: readonly Finding[];
  cooldownDays: number;
  close: () => void;
}) {
  const [major, setMajor] = useState(false);
  const [status, say] = useStatusLine();
  const now = useNow();
  const plan = useMemo(
    () => projectUpgradePlan(project, findings, major, cooldownDays, now),
    [project, findings, major, cooldownDays, now],
  );
  const scanNotice = latestScanNotice(project.evidence.status);
  return (
    <Dialog
      title={`Upgrade commands for ${project.name}`}
      description="Copy only. Versionstead never runs installs in project folders."
      onClose={close}
    >
      <div className="flex items-center gap-2">
        <Switch
          aria-label="Include major updates"
          checked={major}
          onCheckedChange={(checked) => {
            setMajor(checked);
            say("");
          }}
        />
        <span className="small">Include major updates</span>
      </div>
      <p className="muted small">
        {major
          ? "Each package moves to its latest release, including major versions."
          : "Compatible updates only: no package changes its major version."}
      </p>
      <p className="muted small">
        Based on the last successful scan, {timestamp(project.evidence.lastSuccess)}.
        {scanNotice && <span className="error-text"> {scanNotice}</span>}
      </p>
      {plan.commands.length > 0 ? (
        <>
          <ul className="mt-3 grid gap-2">
            {plan.commands.map((item) => (
              <li key={item.command} className="grid gap-1">
                <span className="small">
                  {item.where} · {plural(item.packages, "package")}
                </span>
                <CommandBlock
                  command={item.command}
                  label={`Copy upgrade command for ${item.where}`}
                  say={say}
                />
              </li>
            ))}
          </ul>
          <p className="muted small">
            Run from {project.repository ? "your clone of" : "the folder"}{" "}
            <span className="mono">{project.repository?.url ?? project.path}</span>.
          </p>
        </>
      ) : (
        <p className="muted">{upgradeEmptyText(plan.unchecked, major)}</p>
      )}
      {plan.unchecked > 0 && (
        <p className="muted small">
          {plural(plan.unchecked, "package")} could not be checked, so no command is offered for{" "}
          {plan.unchecked === 1 ? "it" : "them"}.
        </p>
      )}
      {plan.unsupported > 0 && (
        <p className="muted small">
          {plural(plan.unsupported, "package")} {plan.unsupported === 1 ? "has" : "have"} no safe
          command (an alias, a workspace path that cannot be quoted, or a package manager
          Versionstead has no command for); the row menu still copies the package name.
        </p>
      )}
      {plan.held > 0 && (
        <p className="muted small">
          {plural(plan.held, "snoozed or ignored package")} {plan.held === 1 ? "is" : "are"} left
          out.
        </p>
      )}
      {plan.tooNew > 0 && (
        <p className="muted small">
          {plural(plan.tooNew, "package")} released within the release cooldown{" "}
          {plan.tooNew === 1 ? "is" : "are"} left out until{" "}
          {plan.tooNew === 1 ? "it is" : "they are"} old enough (Settings › General); the Projects
          table says when.
        </p>
      )}
      {plan.commands.length > 0 && (
        <p className="muted small">
          The release cooldown holds back only releases with a known date. A release with no known
          date{major ? ", or a latest release newer than the compatible update," : ""} is included.
        </p>
      )}
      {status}
      <div className="form-actions">
        <Button onClick={close}>Close</Button>
        <Button
          variant="primary"
          disabled={plan.commands.length === 0}
          onClick={() => {
            void copyText(
              copyAllText(plan),
              plan.commands.length === 1 ? "Upgrade command copied." : "Upgrade commands copied.",
              say,
            );
          }}
        >
          <Copy size={13} aria-hidden="true" />
          Copy all
        </Button>
      </div>
    </Dialog>
  );
}

/** Packages in use at several versions; the package name opens its version matrix. */
function VersionDriftTable({
  rows,
  search,
  select,
}: {
  rows: readonly DriftRow[];
  search: string;
  select: (key: string) => void;
}) {
  const visible = useMemo(
    () =>
      rows.filter((row) =>
        `${row.packageName} ${row.usages.map((usage) => `${usage.subjectLabel} ${usage.name}`).join(" ")}`
          .toLowerCase()
          .includes(search),
      ),
    [rows, search],
  );
  if (!visible.length)
    return rows.length > 0 ? (
      <EmptyState title="No drifting packages match this search">
        <p>
          Search matches package names, aliases, and the projects that use them. Clear the search to
          see all {plural(rows.length, "drifting package")}.
        </p>
      </EmptyState>
    ) : (
      <EmptyState title="No version drift in collected evidence">
        <p>
          Every direct registry dependency resolves to one version across selected projects, and npm
          and Bun copies of each global tool match. Only SemVer versions from collected evidence are
          compared; failed or unscanned projects, and a PC scan that failed or never ran, contribute
          their last collected versions or none.
        </p>
      </EmptyState>
    );
  return (
    <PagedTable
      key={search}
      label="Version drift"
      head={
        <tr>
          <th scope="col">Package</th>
          <th scope="col">Align to</th>
          <th scope="col">Versions in use</th>
          <th scope="col">Behind</th>
        </tr>
      }
      rows={visible}
      renderRow={(row) => (
        <tr key={row.key}>
          <td>
            <div className="package-label">
              <PackageIcon size={14} aria-hidden="true" />
              <button className="item-label" onClick={() => select(row.key)}>
                {row.packageName}
              </button>
            </div>
            <span className="table-subtext">
              {row.scope === "global"
                ? `This PC · ${[...new Set(row.usages.map((usage) => usage.where))].join(" and ")}`
                : plural(new Set(row.usages.map((usage) => usage.subjectId)).size, "project")}
            </span>
          </td>
          <td className="mono">{row.target}</td>
          <td className="mono">{row.versions.join(" · ")}</td>
          <td>
            {plural(row.usages.filter((usage) => usage.behind).length, "copy", "copies")} behind
          </td>
        </tr>
      )}
    />
  );
}

/** Every copy of one package, its version, and the command that moves it to the version the row aligns to. */
function VersionDriftDetails({ row, close }: { row: DriftRow; close: () => void }) {
  const { connection } = useMonitoring();
  const snapshot = useLiveMonitoringSnapshot();
  const hold = pcUpdateHold(connection === "connected", snapshot);
  const basis =
    parseSemver(row.target)?.pre.length === 0
      ? "the newest stable version in use"
      : "the newest prerelease in use, since no stable version is in use";
  return (
    <Dialog title="Version drift" onClose={close} drawer>
      <h3 className="detail-title">{row.packageName}</h3>
      <p>
        Copies align to <span className="mono">{row.target}</span>: {basis}.
      </p>
      <p>
        Each command moves one older copy to it; run a project command in that project's folder. A
        copy at or newer than it is left as it is. Versionstead never runs these commands.
      </p>
      <p className="muted small">
        Versions come from each target's latest collected evidence; a target that failed or was
        never scanned may be out of date.
        {row.scope === "global" && snapshot?.inventory.evidence.status === "partial" && (
          <>
            {" "}
            This PC's last scan was partial: a global location it could not read keeps the copies
            from an earlier scan, so a copy listed here may be out of date.
          </>
        )}
      </p>
      {/* A list, not a table: the sheet is too narrow for four columns beside a command. */}
      <ul aria-label={`${row.packageName} copies`} className="mt-4 grid gap-3">
        {behindFirst(row.usages).map((usage, index) => {
          const action = usageAction(row, usage, hold);
          return (
            // The project root and a workspace folder named "root" read alike, and copies identical
            // in everything shown can only be told apart by their position.
            <li
              key={`${usage.subjectId}:${usage.where}:${usage.name}:${usage.version}:${usage.command ?? ""}:${index}`}
              className="grid gap-1.5 border-b border-border pb-3 last:border-b-0 last:pb-0"
            >
              <div className="flex flex-wrap items-baseline gap-x-2">
                <strong>{usage.subjectLabel}</strong>
                <span className="mono small">{usage.where}</span>
              </div>
              {usage.name !== row.packageName && (
                <span className="muted small mono">Alias: {usage.name}</span>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <span className="mono">{usage.version}</span>
                {usage.behind && (
                  <UpdateKindBadge installed={usage.version} candidate={row.target} />
                )}
              </div>
              {action === "unchanged" ? (
                <span className="muted small">No change needed</span>
              ) : action === "none" ? (
                <span className="small">
                  No safe command (an alias, a source that is not the registry, or a workspace path
                  that cannot be quoted)
                </span>
              ) : action === "held" ? (
                <span className="small">{hold} before copying a command.</span>
              ) : (
                <CommandBlock
                  command={usage.command!}
                  label={`Copy align command for ${usage.subjectLabel} ${usage.where}`}
                />
              )}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}

export function Projects() {
  const { connection, pending, mutate } = useMonitoring();
  const snapshot = useLiveMonitoringSnapshot();
  const [filter, setFilter] = useState<"attention" | "all" | "drift">("attention");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [adding, setAdding] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [upgradingId, setUpgradingId] = useState<string | null>(null);
  const canAdd = connection === "connected" && !pending.has(actionKeys.addProject);
  const [selectedDependency, setSelectedDependency] = useState<{
    projectId: string;
    dependencyId: string;
  } | null>(null);
  const [allDependencies, setAllDependencies] = useState<Record<string, boolean>>({});
  const projects = snapshot?.projects ?? [];
  const findings = snapshot?.findings ?? noFindings;
  const cooldownDays = snapshot?.settings.releaseCooldownDays ?? 3;
  const rules = useMemo(
    () => new Map((snapshot?.findingRules ?? []).map((rule) => [rule.id, rule])),
    [snapshot?.findingRules],
  );
  const attentionProjects = projects.filter((project) =>
    projectNeedsAttention(project, findings, snapshot?.scanProgress),
  );
  const search = deferredQuery.trim().toLowerCase();
  const visibleProjects = (filter === "all" ? projects : attentionProjects).filter(
    (project) =>
      matchesProject(project, search) ||
      project.dependencies.some((item) => matchesDependency(item, search)),
  );
  // Stable per-project lists let each open table keep its memoized rows across polls.
  const findingsByProject = useMemo(() => {
    const groups = new Map<string, Finding[]>();
    for (const finding of findings) {
      const group = groups.get(finding.subjectId);
      if (group) group.push(finding);
      else groups.set(finding.subjectId, [finding]);
    }
    return groups;
  }, [findings]);
  const projectGroups = useMemo(
    () => (snapshot ? attentionGroups(snapshot).filter((group) => group.kind === "project") : []),
    [snapshot],
  );
  const drift = useMemo(() => (snapshot ? versionDrift(snapshot) : []), [snapshot]);
  const [driftKey, setDriftKey] = useState<string | null>(null);
  const driftRow = drift.find((row) => row.key === driftKey);
  const expansion = useGroupExpansion();
  // A link to a project or one of its dependencies (the command palette, Add project from it) lists
  // every project, opens that one and the dependency's evidence sheet once, then leaves the address.
  const { project: requestedProject, dependency: requestedDependency } = useSearch({
    from: "/projects",
  });
  const navigate = useNavigate({ from: "/projects" });
  const request = requestedProject ? `${requestedProject}/${requestedDependency ?? ""}` : undefined;
  const [appliedRequest, setAppliedRequest] = useState<string | undefined>(undefined);
  if (request !== appliedRequest) {
    setAppliedRequest(request);
    if (requestedProject) {
      setFilter("all");
      setQuery("");
      expansion.setOpen(requestedProject, true);
      if (requestedDependency)
        setSelectedDependency({ projectId: requestedProject, dependencyId: requestedDependency });
    }
  }
  useEffect(() => {
    if (!requestedProject) return;
    // After the route's own focus move, so the project keeps focus (a sheet takes its own). A timer,
    // not an animation frame: a hidden window runs none. The list can still be the previous search's,
    // or not loaded yet, so look again for a second. ponytail: after that the project stays expanded
    // but unfocused; wait for the list itself if a slow workspace ever misses.
    let attempts = 0;
    let timer = 0;
    const focusProject = () => {
      const trigger = document.querySelector<HTMLElement>(
        `[data-project-id="${CSS.escape(requestedProject)}"] [data-testid="project-disclosure"]`,
      );
      if (!trigger && ++attempts < 20) {
        timer = window.setTimeout(focusProject, 50);
        return;
      }
      trigger?.scrollIntoView({ block: "nearest" });
      if (!requestedDependency) trigger?.focus({ preventScroll: true });
      void navigate({ search: {}, replace: true, resetScroll: false });
    };
    timer = window.setTimeout(focusProject);
    return () => window.clearTimeout(timer);
  }, [requestedProject, requestedDependency, navigate]);
  const setShowAll = useCallback(
    (projectId: string, showAll: boolean) =>
      setAllDependencies((previous) => ({ ...previous, [projectId]: showAll })),
    [],
  );
  const clearSearch = useCallback(() => setQuery(""), []);
  const selectDependency = useCallback(
    (projectId: string, dependencyId: string) => setSelectedDependency({ projectId, dependencyId }),
    [],
  );
  const removing = projects.find((project) => project.id === removingId);
  const upgrading = projects.find((project) => project.id === upgradingId);
  const selectedProject = projects.find((project) => project.id === selectedDependency?.projectId);
  const dependency = selectedProject?.dependencies.find(
    (item) => item.id === selectedDependency?.dependencyId,
  );
  const projectIds = new Set(projects.map((project) => project.id));
  const counts = {
    ...findingCounts(
      findings.filter(
        (finding) => projectIds.has(finding.subjectId) && finding.ruleId === undefined,
      ),
      snapshot?.device.id ?? "",
    ),
    incomplete: projectGroups.reduce((total, group) => total + group.counts.incomplete, 0),
  };
  return (
    <>
      <PageHeading
        title="Projects"
        description="Selected folders and repositories, dependencies needing review, and the evidence behind every check."
        actions={
          <div className="action-row">
            <ExportButton initialScope={{ kind: "all" }} />
            <ScanButton target="projects" label="Scan projects" />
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
          <FindingCounts counts={counts} />
          <div className="monitoring-toolbar">
            <div className="tabs" role="group" aria-label="Project visibility">
              <Button
                variant={filter === "attention" ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={filter === "attention"}
                onClick={() => setFilter("attention")}
              >
                Needs attention<Badge>{attentionProjects.length}</Badge>
              </Button>
              <Button
                variant={filter === "all" ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={filter === "all"}
                onClick={() => setFilter("all")}
              >
                All projects<Badge>{projects.length}</Badge>
              </Button>
              <Button
                variant={filter === "drift" ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={filter === "drift"}
                onClick={() => setFilter("drift")}
              >
                Version drift<Badge>{drift.length}</Badge>
              </Button>
            </div>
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
          {filter !== "drift" && (
            <div className="monitoring-summary">
              <span>
                {visibleProjects.length} of {plural(projects.length, "selected project")} shown ·
                Complete projects with no recorded findings remain available in All projects.
              </span>
              <ExpandCollapseAll
                ids={visibleProjects.map((item) => item.id)}
                expansion={expansion}
              />
            </div>
          )}
          {filter === "drift" ? (
            <>
              <p className="monitoring-summary">
                Packages resolved at different versions across selected projects, and npm and Bun
                copies of the same global tool. Computed from collected evidence; this view creates
                no notifications.
              </p>
              <VersionDriftTable rows={drift} search={search} select={setDriftKey} />
            </>
          ) : visibleProjects.length === 0 ? (
            <EmptyState
              title={
                query.trim()
                  ? "No projects match this search"
                  : "No projects need review in recorded evidence"
              }
              action={
                <Button
                  onClick={() => {
                    setFilter("all");
                    setQuery("");
                  }}
                >
                  Show all projects
                </Button>
              }
            >
              <p>
                Review all selected folders to inspect coverage, change maintenance intent, scan, or
                remove a project. Collected results do not establish universal safety.
              </p>
            </EmptyState>
          ) : (
            <div className="target-groups">
              {visibleProjects.map((project) => {
                const projectFindings = findingsByProject.get(project.id) ?? noFindings;
                const projectCounts = findingCounts(projectFindings, snapshot.device.id);
                const notices = runtimeNotices(projectFindings);
                const queued = snapshot.scanProgress?.queued.some(
                  (target) => target.targetId === project.id,
                );
                const scanning =
                  project.evidence.status === "scanning" ||
                  snapshot.scanProgress?.active?.targetId === project.id;
                return (
                  <Collapsible
                    key={project.id}
                    className="target-group project-group"
                    data-testid="project-group"
                    data-project-id={project.id}
                    open={expansion.isOpen(project.id)}
                    onOpenChange={(open) => expansion.setOpen(project.id, open)}
                  >
                    <div className="target-group-header">
                      <h2 className="target-group-heading">
                        <CollapsibleTrigger
                          className="target-group-trigger"
                          data-testid="project-disclosure"
                        >
                          <ChevronDown className="target-chevron" size={15} aria-hidden="true" />
                          <span className="target-group-icon">
                            <ProjectBadge project={project} />
                          </span>
                          <span className="target-group-title">
                            <strong>{project.name}</strong>
                            <span>
                              {project.packageManager} ·{" "}
                              {project.mode === "maintained" ? "Maintained by me" : "Watch only"}
                            </span>
                          </span>
                          <span className="target-group-badges">
                            {projectCounts.updates > 0 && (
                              <Badge tone="info">
                                {plural(
                                  projectCounts.updates,
                                  "update available",
                                  "updates available",
                                )}
                              </Badge>
                            )}
                            {projectCounts.advisories > 0 && (
                              <Badge
                                tone={advisoryTone(
                                  projectFindings.filter((finding) => finding.kind === "advisory"),
                                )}
                              >
                                {plural(projectCounts.advisories, "advisory", "advisories")}
                              </Badge>
                            )}
                            {projectCounts.lifecycle > 0 && (
                              <Badge
                                tone={advisoryTone(
                                  projectFindings.filter((finding) => finding.kind === "lifecycle"),
                                )}
                              >
                                {plural(projectCounts.lifecycle, "lifecycle finding")}
                              </Badge>
                            )}
                            <EvidenceBadge status={project.evidence.status} />
                            <StaleBadge
                              lastSuccess={project.evidence.lastSuccess}
                              intervalMinutes={snapshot.settings.projectIntervalMinutes}
                            />
                            {queued && <Badge tone="info">Queued</Badge>}
                            {!projectNeedsAttention(project, findings, snapshot.scanProgress) && (
                              <Badge>No recorded findings</Badge>
                            )}
                          </span>
                          <span className="target-group-time">
                            <Clock3 size={12} aria-hidden="true" />
                            <span>
                              Last success
                              <br />
                              {timestamp(project.evidence.lastSuccess)}
                            </span>
                          </span>
                        </CollapsibleTrigger>
                      </h2>
                      <div className="target-group-actions">
                        <ScanButton
                          compact
                          target="projects"
                          projectId={project.id}
                          subject={project.name}
                        />
                      </div>
                    </div>
                    <CollapsiblePanel className="target-group-panel" hiddenUntilFound>
                      <section
                        className="target-group-body project-detail"
                        aria-label={project.name + " project details"}
                      >
                        <div className="group-context">
                          <p className="muted mono path">{project.path}</p>
                          <div className="action-row">
                            <SelectControl
                              label={"Maintenance intent for " + project.name}
                              value={project.mode}
                              items={maintenanceItems}
                              disabled={
                                connection !== "connected" ||
                                pending.has(actionKeys.projectMode(project.id))
                              }
                              onChange={(mode) => {
                                void mutate(
                                  "/api/projects/" + encodeURIComponent(project.id),
                                  { mode },
                                  decodeProject,
                                  "Maintenance intent saved.",
                                  "PATCH",
                                  { key: actionKeys.projectMode(project.id) },
                                );
                              }}
                            />
                            <Button
                              variant="ghost"
                              size="compact"
                              disabled={
                                connection !== "connected" ||
                                pending.has(actionKeys.removeProject(project.id))
                              }
                              onClick={() => setRemovingId(project.id)}
                            >
                              Remove
                            </Button>
                            {project.dependencies.length > 0 && (
                              <Button
                                variant="ghost"
                                size="compact"
                                aria-label={`Upgrade commands: ${project.name}`}
                                onClick={() => setUpgradingId(project.id)}
                              >
                                Upgrade commands
                              </Button>
                            )}
                            <ProjectCommands project={project} />
                          </div>
                        </div>
                        {project.evidence.errors.length > 0 && (
                          <section className="notice warning group-coverage">
                            <h3>Incomplete checks</h3>
                            <ul>
                              {project.evidence.errors.map((message) => (
                                <li key={message}>{message}</li>
                              ))}
                            </ul>
                          </section>
                        )}
                        {notices.length > 0 && (
                          <section className="notice">
                            <h3>Runtime support</h3>
                            <ul>
                              {notices.map((notice) => (
                                <li key={notice.id}>
                                  {notice.name}: {findingSummary(notice)}
                                  {notice.ruleId !== undefined &&
                                    rules.get(notice.ruleId) &&
                                    ` (${ruleLabel(rules.get(notice.ruleId)!)})`}
                                </li>
                              ))}
                            </ul>
                            <div className="mt-2">
                              <Link
                                className="text-link"
                                to="/"
                                search={{
                                  filter: notices.some((notice) => notice.ruleId === undefined)
                                    ? "lifecycle"
                                    : "suppressed",
                                }}
                                aria-label={`Review in Needs attention: ${project.name}`}
                              >
                                Review in Needs attention
                              </Link>
                            </div>
                          </section>
                        )}
                        {project.dependencies.length === 0 ? (
                          scanning ? (
                            <p className="muted" role="status">
                              Scanning… dependency records appear when this scan finishes.
                            </p>
                          ) : (
                            <EmptyState
                              level={3}
                              title={
                                project.evidence.status === "not-scanned"
                                  ? "This project has not been scanned"
                                  : "No dependency records collected"
                              }
                              action={<ScanButton target="projects" projectId={project.id} />}
                            >
                              <p>
                                {project.evidence.status === "not-scanned"
                                  ? "Run a read-only scan to verify access and inspect supported project inputs."
                                  : "Review coverage and errors. Missing or unsupported inputs leave resolved dependency coverage incomplete."}
                              </p>
                            </EmptyState>
                          )
                        ) : (
                          <ProjectDependencies
                            project={project}
                            findings={projectFindings}
                            search={search}
                            showAll={allDependencies[project.id] === true}
                            cooldownDays={cooldownDays}
                            setShowAll={setShowAll}
                            clearSearch={clearSearch}
                            select={selectDependency}
                          />
                        )}
                        <details className="group-evidence">
                          <summary>Project inputs, scan evidence & coverage</summary>
                          {project.repository && (
                            <p className="muted">
                              {project.repository.provider === "github" ? "GitHub" : "GitLab"} ·{" "}
                              {project.repository.ref} · Commit{" "}
                              {project.repository.commit ?? "not yet checked"}
                            </p>
                          )}
                          {project.git && (
                            <p className="muted">
                              Git · {project.git.branch ?? "Detached HEAD"} ·{" "}
                              {project.git.commit ?? "No commit"} ·{" "}
                              {project.git.dirty
                                ? "Working tree has tracked changes"
                                : "No tracked changes"}
                            </p>
                          )}
                          <div className="input-summary">
                            <span>
                              Package manager: <strong>{project.packageManager}</strong>
                            </span>
                            <span>
                              Manifest:{" "}
                              <strong className="mono">
                                {project.manifestPath ?? "Not inspected"}
                              </strong>
                            </span>
                            <span>
                              Lockfile:{" "}
                              <strong className="mono">
                                {project.lockfilePath ?? "Not inspected"}
                              </strong>
                            </span>
                          </div>
                          <Evidence
                            level={3}
                            evidence={project.evidence}
                            inputFingerprint={project.inputFingerprint ?? null}
                          />
                        </details>
                      </section>
                    </CollapsiblePanel>
                  </Collapsible>
                );
              })}
            </div>
          )}
        </>
      )}
      {adding && (
        <AddProjectDialog
          close={() => setAdding(false)}
          added={(id) => {
            setFilter("all");
            setQuery("");
            expansion.setOpen(id, true);
          }}
        />
      )}
      {removing && (
        <RemoveProjectDialog
          project={removing}
          close={() => setRemovingId(null)}
          removed={() => {
            setRemovingId(null);
            if (selectedDependency?.projectId === removing.id) setSelectedDependency(null);
          }}
        />
      )}
      {upgrading && (
        <UpgradeCommandsDialog
          project={upgrading}
          findings={findingsByProject.get(upgrading.id) ?? noFindings}
          cooldownDays={cooldownDays}
          close={() => setUpgradingId(null)}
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
