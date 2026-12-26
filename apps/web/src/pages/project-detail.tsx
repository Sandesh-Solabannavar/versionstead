import { memo, useMemo, useRef, useState } from "react";
import { ArrowRight, ArrowUp, ArrowUpRight, Copy, ShieldAlert } from "lucide-react";
import { Link } from "@tanstack/react-router";
import {
  decodeProject,
  type Dependency,
  type Finding,
  type MonitoringSnapshot,
  type Project,
} from "@versionstead/contracts/monitoring";
import { comparePackages, packageItems } from "../attention-queue";
import { PathText } from "../components/path-text";
import { ToolIcon } from "../components/tool-icons";
import { MenuItem } from "../components/ui/menu";
import { Switch } from "../components/ui/switch";
import { usePlaceState } from "../lib/place-state";
import { useLiveMonitoringSnapshot, useMonitoring } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import {
  advisoryPage,
  advisoryTone,
  compareFindings,
  dependencyFindings,
  dependencyUpgradeOption,
  findingsRetained,
  findingSummary,
  inputsNote,
  latestScanNotice,
  plural,
  ruleLabel,
  advisoryTitle,
  runtimeNotices,
  uniqueRowLabels,
  workspaceLabel,
} from "../monitoring-view";
import { ProjectBadge } from "../project-icons";
import {
  dependencyRows,
  scheduleChange,
  scheduleChoices,
  scheduleValue,
  type DependencyRow,
  type DependencyView,
} from "../project-rows";
import { ProjectCommands } from "../project-settings";
import { upgradeEmptyText } from "../upgrade-commands";
import { copyAllText, projectUpgradePlan } from "../upgrade-plan";
import { versionCandidate } from "../versions";
import {
  Badge,
  Button,
  CommandBlock,
  copyText,
  Dialog,
  EmptyState,
  Evidence,
  EvidenceBadge,
  FindingBadge,
  ReleaseFacts,
  RowActions,
  RowContextMenu,
  safeExternalUrl,
  timestamp,
  UpdateKindBadge,
  useNow,
  useStatusLine,
} from "../ui";
import {
  lookupLabels,
  maintenanceItems,
  matchesDependency,
  matchesProject,
  PackageMenuItems,
  PackageSignals,
  byText,
  PagedTable,
  useTableSort,
  ScanButton,
  SelectControl,
  useOpenProject,
} from "./shared";

export function DependencyDetails({
  dependency,
  project,
  remote,
  close,
}: {
  dependency: Dependency;
  project: Project;
  /** The paired PC's evidence the project is from; this PC's own when absent. */
  remote?: MonitoringSnapshot;
  close: () => void;
}) {
  const { snapshot: own } = useMonitoring();
  const snapshot = remote ?? own;
  const cooldownDays = snapshot?.settings.releaseCooldownDays ?? 3;
  const recorded = snapshot?.findings.filter((finding) => finding.subjectId === project.id) ?? [];
  const related = dependencyFindings(dependency, recorded);
  // The table shows one row for workspaces that read alike, so its evidence lists each of them.
  const uses = dependencyRows(project, recorded).find((row) =>
    row.items.some((item) => item.id === dependency.id),
  )?.items ?? [dependency];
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
        {dependency.versionSource !== undefined && (
          <>
            <dt>Version source</dt>
            <dd>{dependency.versionSource}</dd>
          </>
        )}
        <dt>Origin</dt>
        <dd>{dependency.origin}</dd>
        {dependency.deprecated !== undefined && (
          <>
            <dt>Deprecation in the lockfile</dt>
            <dd>{dependency.deprecated}</dd>
          </>
        )}
        {dependency.installScript && (
          <>
            <dt>Install script</dt>
            <dd>Runs a script when installed</dd>
          </>
        )}
        {dependency.license !== undefined && (
          <>
            <dt>License in the lockfile</dt>
            <dd>{dependency.license}</dd>
          </>
        )}
        <dt>{uses.length > 1 ? "Workspaces" : "Workspace"}</dt>
        <dd>
          <ul className="dependency-uses">
            {uses.map((item) => (
              <li key={item.id}>
                <span className="mono">{workspaceLabel(item.importer)}</span>
                <span className="muted">
                  {item.role === "transitive"
                    ? "Transitive dependency"
                    : `${item.requested ?? "No range recorded"} · ${item.role}`}
                </span>
              </li>
            ))}
          </ul>
        </dd>
        <dt>Advisory lookup</dt>
        <dd>{lookupLabels[dependency.advisoryStatus]}</dd>
        <dt>Advisory identifiers</dt>
        <dd>
          {dependency.advisoryIds.length
            ? dependency.advisoryIds.map((id, index) => (
                <span key={id}>
                  {index > 0 && ", "}
                  <a className="text-link" href={advisoryPage(id)} target="_blank" rel="noreferrer">
                    {id}
                  </a>
                </span>
              ))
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
        inputs={inputsNote(snapshot?.history ?? [], project.id)}
      />
      <p className="notice">
        Requested ranges and resolved versions are separate evidence. Git, workspace, local, and
        unsupported sources do not inherit registry update or advisory coverage.
      </p>
    </Dialog>
  );
}

/** Copyable commands for a project's available updates, one per workspace and dependency type. Copy only. */
export function UpgradeCommandsDialog({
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
  const openProject = useOpenProject(project);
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
            Run from{" "}
            {project.repository?.directory ? (
              <>
                the folder <span className="mono">{project.repository.directory}</span> in your
                clone of
              </>
            ) : project.repository ? (
              "your clone of"
            ) : (
              "the folder"
            )}{" "}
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
      {plan.affected > 0 && (
        <p className="muted small">
          {plural(plan.affected, "package")} {plan.affected === 1 ? "is" : "are"} left out because
          the version {plan.affected === 1 ? "it" : "each"} would move to has a known advisory of
          its own; {plan.affected === 1 ? "its" : "their"} details name it.
        </p>
      )}
      {plan.tooNew > 0 && (
        <p className="muted small">
          {plural(plan.tooNew, "package")} inside the release cooldown{" "}
          {plan.tooNew === 1 ? "is" : "are"} left out until{" "}
          {plan.tooNew === 1 ? "it is" : "they are"} old enough (Settings › Scanning);{" "}
          {plan.tooNew === 1 ? "its" : "their"} details say when.
        </p>
      )}
      {plan.commands.length > 0 && (
        <p className="muted small">
          A release with no known date waits until Versionstead has known of it for the release
          cooldown. A version is left out for its own advisories only when that check ran. Each
          package's details say what was checked.
        </p>
      )}
      {status}
      <div className="form-actions">
        <Button onClick={close}>Close</Button>
        {openProject && plan.commands.length > 0 && (
          <Button onClick={() => openProject("terminal", say)}>Open terminal here</Button>
        )}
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

const viewLabels: Record<DependencyView, string> = {
  security: "Security",
  compatible: "Compatible",
  major: "Major",
  deprecated: "Deprecated",
  unchecked: "Not checked",
  all: "All",
};
const views = Object.keys(viewLabels) as DependencyView[];

/** "root, apps/web and 3 more"; a package only others bring in has no workspace to name. */
function usedIn(items: readonly Dependency[]): string {
  if (items.every((item) => item.role === "transitive")) return "Indirect";
  const names = [...new Set(items.map((item) => workspaceLabel(item.importer)))];
  return names.length > 3
    ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`
    : names.join(", ");
}

// Scan progress reaches the page every second; stable props let memo skip a table nothing changed in.
const DependencyTable = memo(function DependencyTable({
  project,
  rows,
  cooldownDays,
  select,
}: {
  project: Project;
  rows: readonly DependencyRow[];
  cooldownDays: number;
  select: (projectId: string, dependencyId: string) => void;
}) {
  // The same package can appear at several versions, so each row's menu is named by both.
  const names = useMemo(
    () =>
      uniqueRowLabels(
        rows,
        ({ items }) =>
          `${items[0]!.name}${items[0]!.resolved ? ` ${items[0]!.resolved}` : ""} in ${usedIn(items)}`,
        (row) => row.key,
      ),
    [rows],
  );
  const sort = useTableSort("dependencies", rows, dependencySorts);
  return (
    <PagedTable
      label={`${project.name} dependencies`}
      head={
        <tr>
          {Object.keys(dependencySorts).map(sort.th)}
          <th scope="col">Checks and findings</th>
          <th scope="col">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      }
      rows={sort.rows}
      renderRow={(row) => {
        const lead = row.items[0]!;
        const candidate = lead.availableVersion ?? lead.latestVersion;
        const upgrades = [
          ...new Map(
            row.items
              .flatMap((item) => dependencyUpgradeOption(project, item) ?? [])
              .map((option) => [option.command, option]),
          ).values(),
        ];
        const menu = (
          <PackageMenuItems
            packageName={lead.origin === "registry" ? lead.packageName : null}
            upgrades={upgrades}
            project={project}
          />
        );
        const cells = (
          <tr tabIndex={-1}>
            <td>
              <div className="dependency-name">
                <ToolIcon item={{ name: lead.name, packageId: lead.packageName }} />
                <div>
                  <button className="item-label" onClick={() => select(project.id, lead.id)}>
                    {lead.name}
                  </button>
                  <span className="table-subtext">{usedIn(row.items)}</span>
                  {lead.packageName !== lead.name && (
                    <span className="table-subtext mono">Alias: {lead.packageName}</span>
                  )}
                </div>
              </div>
            </td>
            <td>
              <span className="version-change">
                <span className={candidate ? "muted" : undefined}>
                  {lead.resolved ?? "Unknown"}
                </span>
                {candidate && (
                  <>
                    <ArrowRight aria-hidden="true" />
                    <span className="sr-only">to</span>
                    <strong>{candidate}</strong>
                  </>
                )}
              </span>
              {/* A direct package's lookup that found nothing, failed, or never ran says which. */}
              {lead.role !== "transitive" && (!candidate || lead.versionStatus !== "checked") && (
                <span className="table-subtext">
                  {candidate ? "Previous, unverified" : versionCandidate(lead)}
                </span>
              )}
            </td>
            <td>
              <div className="package-checks">
                {candidate && lead.versionStatus === "checked" && (
                  <UpdateKindBadge installed={lead.resolved} candidate={candidate} />
                )}
                {lead.advisoryIds.length > 0 ? (
                  <Badge
                    tone={advisoryTone(
                      row.findings.filter((finding) => finding.kind === "advisory"),
                    )}
                  >
                    {lead.advisoryStatus === "checked"
                      ? plural(lead.advisoryIds.length, "known advisory", "known advisories")
                      : `${plural(lead.advisoryIds.length, "advisory", "advisories")} (previous, unverified)`}
                  </Badge>
                ) : (
                  lead.advisoryStatus !== "checked" && (
                    <Badge tone="warning">
                      Advisories: {lookupLabels[lead.advisoryStatus].toLowerCase()}
                    </Badge>
                  )
                )}
                <PackageSignals findings={row.findings} cooldownDays={cooldownDays} />
                {/* From the lockfile itself, where no deprecation finding already says so. */}
                {lead.deprecated !== undefined &&
                  !row.findings.some((finding) => finding.kind === "lifecycle") && (
                    <Badge>Deprecated</Badge>
                  )}
                {lead.installScript && <Badge>Install script</Badge>}
              </div>
            </td>
            <td>
              <RowActions label={`Actions for ${names.get(row.key)}`}>{menu}</RowActions>
            </td>
          </tr>
        );
        return <RowContextMenu key={row.key} row={cells} items={menu} />;
      }}
    />
  );
});

const copyLabel = (count: number) => (count === 1 ? "Copy command" : `Copy ${count} commands`);

/** The three things there are to do in a project: fix, update, and review. */
function NextSteps({
  project,
  rows,
  findings,
  cooldownDays,
  show,
  showCommands,
}: {
  project: Project;
  rows: readonly DependencyRow[];
  findings: readonly Finding[];
  cooldownDays: number;
  show: (view: DependencyView) => void;
  showCommands: () => void;
}) {
  const now = useNow();
  const plan = useMemo(
    () => projectUpgradePlan(project, findings, false, cooldownDays, now),
    [project, findings, cooldownDays, now],
  );
  const vulnerable = useMemo(
    () =>
      packageItems(
        {
          id: project.id,
          label: project.name,
          project,
          retained: findingsRetained(project.evidence.status),
        },
        findings.filter((finding) => finding.ruleId === undefined),
      ).sort(comparePackages),
    [project, findings],
  );
  const fixes = vulnerable.flatMap(({ name, fix, advisories }) =>
    fix ? [{ name, fix, advisories }] : [],
  );
  const commands = fixes.flatMap(({ fix }) => fix.commands.map((option) => option.command));
  const covered = fixes.reduce((total, { fix }) => total + fix.covered, 0);
  const count = (view: DependencyView) => rows.filter((row) => row.views.has(view)).length;
  const [compatible, major] = [count("compatible"), count("major")];
  const copy = (list: readonly string[]) =>
    void copyText(list.join("\n"), list.length === 1 ? "Command copied." : "Commands copied.");
  const first = fixes[0];
  return (
    <div className="next-steps">
      <section>
        <ShieldAlert className="split-glyph" aria-hidden="true" />
        <h3>
          {fixes.length
            ? plural(fixes.length, "security fix", "security fixes")
            : vulnerable.length
              ? "No direct security fix"
              : "No advisories recorded"}
        </h3>
        <p>
          {first && fixes.length === 1
            ? `${first.name} ${[...new Set(first.fix.steps.map((step) => step.to))].join(", ")} is the listed fix for ${plural(covered, "advisory", "advisories")}.`
            : first
              ? `Listed fixes for ${plural(covered, "advisory", "advisories")}.`
              : vulnerable.length
                ? `${plural(vulnerable.length, "package has", "packages have")} advisories, with no command to offer.`
                : "Packages that were not checked may have some."}
        </p>
        {commands.length > 0 ? (
          <Button
            size="sm"
            variant="primary"
            aria-label={`${copyLabel(commands.length)}: security fixes for ${project.name}`}
            onClick={() => copy(commands)}
          >
            <Copy size={13} aria-hidden="true" />
            {copyLabel(commands.length)}
          </Button>
        ) : (
          vulnerable.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Review security findings for ${project.name}`}
              onClick={() => show("security")}
            >
              Review
            </Button>
          )
        )}
      </section>
      <section>
        <div className="next-step-head">
          <ArrowUp className="split-glyph" aria-hidden="true" />
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Details: upgrade commands for ${project.name}`}
            onClick={showCommands}
          >
            Details
          </Button>
        </div>
        <h3>{compatible ? plural(compatible, "compatible update") : "No compatible updates"}</h3>
        <p>
          Same major version.
          {cooldownDays > 0 && ` Releases under ${plural(cooldownDays, "day")} old are held back.`}
        </p>
        {plan.commands.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            aria-label={`${copyLabel(plan.commands.length)}: compatible updates for ${project.name}`}
            onClick={() => copy(plan.commands.map((item) => item.command))}
          >
            <Copy size={13} aria-hidden="true" />
            {copyLabel(plan.commands.length)}
          </Button>
        )}
      </section>
      <section>
        <ArrowUpRight className="split-glyph" aria-hidden="true" />
        <h3>{major ? plural(major, "major update") : "No major updates"}</h3>
        <p>May break your code. Review one at a time.</p>
        {major > 0 && (
          <Button
            size="sm"
            variant="outline"
            aria-label={`Review major updates for ${project.name}`}
            onClick={() => show("major")}
          >
            Review
          </Button>
        )}
      </section>
    </div>
  );
}

const byName = (a: DependencyRow, b: DependencyRow) =>
  a.items[0]!.name.localeCompare(b.items[0]!.name, "en");
const dependencySorts = {
  Package: byName,
  Version: byText((row: DependencyRow) => row.items[0]!.resolved ?? ""),
};
/** Worst advisory first, then by name. */
function bySeverity(a: DependencyRow, b: DependencyRow): number {
  const worst = (row: DependencyRow) =>
    row.findings.filter((finding) => finding.kind === "advisory").sort(compareFindings)[0];
  const [left, right] = [worst(a), worst(b)];
  return left && right
    ? compareFindings(left, right)
    : Number(right !== undefined) - Number(left !== undefined) || byName(a, b);
}

/** What can be done with a project: its "…" menu and its row's right-click menu. */
export function ProjectMenuItems({
  project,
  remove,
}: {
  project: Project;
  remove?: (() => void) | undefined;
}) {
  const { connection, pending, mutate } = useMonitoring();
  return (
    <>
      <PackageMenuItems packageName={null} upgrades={[]} project={project} />
      {/* Only this PC's own projects: a paired PC keeps its own list and order. */}
      {remove && (
        <MenuItem
          disabled={connection !== "connected" || pending.has(actionKeys.projectMode(project.id))}
          onClick={() =>
            void mutate(
              "/api/projects/" + encodeURIComponent(project.id),
              { pinned: !project.pinned },
              decodeProject,
              project.pinned ? "Unpinned." : "Pinned to the top of Projects.",
              "PATCH",
              { key: actionKeys.projectMode(project.id) },
            )
          }
        >
          {project.pinned ? "Unpin" : "Pin to top"}
        </MenuItem>
      )}
      {remove && (
        <MenuItem
          disabled={connection !== "connected" || pending.has(actionKeys.removeProject(project.id))}
          onClick={remove}
        >
          Remove from monitoring…
        </MenuItem>
      )}
    </>
  );
}

/** Everything about one selected project: what to do next, its packages, and the evidence behind them. */
export function ProjectDetail({
  project,
  findings,
  search,
  select,
  remove,
  remote,
  scan,
}: {
  project: Project;
  findings: readonly Finding[];
  search: string;
  select: (projectId: string, dependencyId: string) => void;
} & (
  | { remove: () => void; remote?: undefined; scan?: undefined }
  // A paired PC's project is view-only here: its settings belong to that PC, and a scan is asked
  // of it (`scan`, absent while that PC cannot be asked).
  | { remove?: undefined; remote: MonitoringSnapshot; scan: (() => void) | undefined }
)) {
  const { connection, pending, mutate } = useMonitoring();
  const own = useLiveMonitoringSnapshot();
  const snapshot = remote ?? own;
  // Kept like the selected row is: a reload or Back shows the view that was open.
  const [chosen, setChosen] = usePlaceState<DependencyView | null>(
    `project.view.${project.id}`,
    null,
  );
  const [upgrading, setUpgrading] = useState(false);
  const tabs = useRef<HTMLDivElement>(null);
  const cooldownDays = snapshot?.settings.releaseCooldownDays ?? 3;
  const rows = useMemo(() => dependencyRows(project, findings).sort(byName), [project, findings]);
  const matching = useMemo(
    () =>
      matchesProject(project, search)
        ? rows
        : rows.filter((row) => row.items.some((item) => matchesDependency(item, search))),
    [project, rows, search],
  );
  const counts = new Map(
    views.map((view) => [view, matching.filter((row) => row.views.has(view)).length]),
  );
  // Without a choice, or when nothing is left in it, the table opens on the first view with rows.
  const view =
    chosen && counts.get(chosen) ? chosen : (views.find((item) => counts.get(item)) ?? "all");
  const inView = matching.filter((row) => row.views.has(view));
  const visible = view === "security" ? inView.toSorted(bySeverity) : inView;
  const rules = new Map((snapshot?.findingRules ?? []).map((rule) => [rule.id, rule]));
  const notices = runtimeNotices(findings);
  // What the repository's provider reported has no package row: it names no installed version.
  const alerts = findings.filter(
    (finding) => finding.kind === "advisory" && finding.manifestPath !== undefined,
  );
  const scanning =
    project.evidence.status === "scanning" ||
    snapshot?.scanProgress?.active?.targetId === project.id;
  const workspaces = new Set(
    project.dependencies.filter((item) => item.role !== "transitive").map((item) => item.importer),
  ).size;
  const branch = project.repository?.ref ?? project.git?.branch;
  return (
    <div className="project-detail" data-project-id={project.id}>
      <div className="split-detail-head">
        <ProjectBadge project={project} />
        <div>
          <h2>{project.name}</h2>
          <p className="muted">
            {project.packageManager !== "unknown" && `${project.packageManager} · `}
            {branch && `${branch} · `}
            {workspaces > 1 && `${workspaces} workspaces · `}
            {project.evidence.lastSuccess ? (
              <>checked {timestamp(project.evidence.lastSuccess)}</>
            ) : project.evidence.lastAttempt ? (
              "No successful scan yet"
            ) : (
              "Not scanned yet"
            )}
          </p>
        </div>
        <div className="split-detail-actions">
          <EvidenceBadge status={project.evidence.status} />
          {!remote && (
            <ScanButton compact target="projects" projectId={project.id} subject={project.name} />
          )}
          <RowActions label={`More actions for ${project.name}`}>
            <ProjectMenuItems project={project} remove={remove} />
            {remote && (
              <MenuItem disabled={!scan} onClick={scan}>
                Scan this project now
              </MenuItem>
            )}
          </RowActions>
        </div>
      </div>
      <div className="group-context">
        <div className="muted mono path">
          <PathText path={project.path} />
        </div>
        {!remote && (
          <div className="action-row">
            <SelectControl
              label={"Maintenance intent for " + project.name}
              value={project.mode}
              items={maintenanceItems}
              disabled={
                connection !== "connected" || pending.has(actionKeys.projectMode(project.id))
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
            <SelectControl
              label={"Automatic scans for " + project.name}
              value={scheduleValue(project.schedule)}
              items={scheduleChoices(
                project.schedule,
                snapshot?.settings.projectIntervalMinutes ?? 60,
              )}
              disabled={
                connection !== "connected" || pending.has(actionKeys.projectMode(project.id))
              }
              onChange={(value) => {
                void mutate(
                  "/api/projects/" + encodeURIComponent(project.id),
                  { schedule: scheduleChange(value) },
                  decodeProject,
                  "Scan schedule saved.",
                  "PATCH",
                  { key: actionKeys.projectMode(project.id) },
                );
              }}
            />
            <ProjectCommands project={project} />
          </div>
        )}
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
          {!remote && (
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
          )}
        </section>
      )}
      {alerts.length > 0 && (
        <section className="notice">
          <h3>{alerts[0]!.source}</h3>
          <ul>
            {alerts.map((alert) => (
              <li key={alert.id}>
                {alert.name}: {advisoryTitle(alert)} In {alert.manifestPath}.
                {alert.ruleId !== undefined &&
                  rules.get(alert.ruleId) &&
                  ` (${ruleLabel(rules.get(alert.ruleId)!)})`}
              </li>
            ))}
          </ul>
          {!remote && (
            <div className="mt-2">
              <Link
                className="text-link"
                to="/"
                search={
                  alerts.some((alert) => alert.ruleId === undefined) ? {} : { filter: "suppressed" }
                }
                aria-label={`Review in Needs attention: ${project.name} alerts`}
              >
                Review in Needs attention
              </Link>
            </div>
          )}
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
            action={!remote && <ScanButton target="projects" projectId={project.id} />}
          >
            <p>
              {project.evidence.status === "not-scanned"
                ? "Run a read-only scan to verify access and inspect supported project inputs."
                : "Review coverage and errors. Missing or unsupported inputs leave resolved dependency coverage incomplete."}
            </p>
          </EmptyState>
        )
      ) : (
        <>
          <NextSteps
            project={project}
            rows={rows}
            findings={findings}
            cooldownDays={cooldownDays}
            show={(next) => {
              setChosen(next);
              tabs.current?.querySelector<HTMLElement>(`[data-view="${next}"]`)?.focus();
            }}
            showCommands={() => setUpgrading(true)}
          />
          <h3 className="sr-only">Dependencies</h3>
          <div
            className="tabs"
            ref={tabs}
            role="group"
            aria-label={project.name + " dependency visibility"}
          >
            {views
              .filter((item) => item === "all" || counts.get(item))
              .map((item) => (
                <Button
                  key={item}
                  variant={view === item ? "secondary" : "ghost"}
                  size="sm"
                  aria-pressed={view === item}
                  data-view={item}
                  onClick={() => setChosen(item)}
                >
                  {viewLabels[item]}
                  <Badge>{counts.get(item)}</Badge>
                </Button>
              ))}
          </div>
          {visible.length > 0 ? (
            <DependencyTable
              key={`${view}:${search}`}
              project={project}
              rows={visible}
              cooldownDays={cooldownDays}
              select={select}
            />
          ) : (
            <EmptyState level={3} title="No dependencies match this search">
              <p>Search matches package names, workspaces, and where a package comes from.</p>
            </EmptyState>
          )}
        </>
      )}
      <details className="group-evidence">
        <summary>Project inputs, scan evidence & coverage</summary>
        {project.repository && (
          <p className="muted">
            {project.repository.provider === "github" ? "GitHub" : "GitLab"} ·{" "}
            {project.repository.ref}
            {project.repository.directory && ` · Folder ${project.repository.directory}`} · Commit{" "}
            {project.repository.commit ?? "not yet checked"}
          </p>
        )}
        {project.git && (
          <p className="muted">
            Git · {project.git.branch ?? "Detached HEAD"} · {project.git.commit ?? "No commit"} ·{" "}
            {project.git.dirty ? "Working tree has tracked changes" : "No tracked changes"}
          </p>
        )}
        <div className="input-summary">
          <span>
            Package manager: <strong>{project.packageManager}</strong>
          </span>
          <span>
            Manifest: <strong className="mono">{project.manifestPath ?? "Not inspected"}</strong>
          </span>
          <span>
            Lockfile: <strong className="mono">{project.lockfilePath ?? "Not inspected"}</strong>
          </span>
        </div>
        <Evidence
          level={3}
          evidence={project.evidence}
          inputFingerprint={project.inputFingerprint ?? null}
          inputs={inputsNote(snapshot?.history ?? [], project.id)}
        />
      </details>
      {upgrading && (
        <UpgradeCommandsDialog
          project={project}
          findings={findings}
          cooldownDays={cooldownDays}
          close={() => setUpgrading(false)}
        />
      )}
    </div>
  );
}
