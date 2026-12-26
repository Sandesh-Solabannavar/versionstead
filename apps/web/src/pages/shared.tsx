import { useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useNavigate } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Copy, FileDown, RefreshCw } from "lucide-react";
import {
  decodeAcceptedResponse,
  decodeFindingRule,
  type Dependency,
  type Finding,
  type Project,
} from "@versionstead/contracts/monitoring";
import type { DesktopBridge } from "@versionstead/contracts/desktop";
import type { OpenProjectTarget } from "@versionstead/contracts/project-settings";
import { usePlaceState } from "../lib/place-state";
import { useApplication } from "../application";
import { useLiveMonitoringSnapshot, useMonitoring, useMonitoringProgress } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import {
  choiceScope,
  copyableText,
  exportFindings,
  newIssueUrl,
  plainText,
  scopeChoice,
  type ExportFile,
  type ExportFormat,
  type ExportScope,
} from "../exports";
import { MenuItem } from "../components/ui/menu";
import { undoToast } from "../undo";
import { npmPackageUrl } from "../upgrade-commands";
import {
  advisoryTone,
  failedTargetCount,
  findingSummary,
  findingUpgradeCommands,
  canIgnore,
  ruleLabel,
  snoozeChoices,
  uniqueRowLabels,
  type UpgradeOption,
} from "../monitoring-view";
import { scanIntervalMinutes } from "../project-rows";
import { candidateSeen } from "../release-signals";
import { Choice } from "../components/settings-controls";
import { openerChoices, readOpener } from "../project-openers";
import {
  AffectedCandidateBadge,
  Badge,
  Button,
  CopyMenuItem,
  copyText,
  Dialog,
  LinkMenuItem,
  ReleaseAgeBadge,
  reportError,
  useFocusPageOnUnmount,
  safeExternalUrl,
  Input,
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Table,
  useFailure,
  useStatusLine,
} from "../ui";
export const maintenanceItems = [
  { value: "maintained", label: "Maintained by me" },
  { value: "watch", label: "Watch only" },
];

export function intervalOptions(current: number) {
  return scanIntervalMinutes(current).map((value) => ({
    value: String(value),
    label:
      value === 60
        ? "Every hour"
        : "Every " + (value >= 60 ? value / 60 + " hours" : value + " min"),
  }));
}

export function SelectControl({
  label,
  value,
  items,
  disabled = false,
  onChange,
}: {
  label: string;
  value: string;
  items: { value: string; label: string }[];
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Select
      items={items}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === "string" && items.some((item) => item.value === next)) onChange(next);
      }}
    >
      <SelectTrigger aria-label={label} size="sm">
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

const pageSize = 200;

/** Shows rows 200 at a time; give it a new `key` when its filters or search change. */
export function PagedTable<T>({
  label,
  head,
  rows,
  renderRow,
}: {
  label: string;
  head: ReactNode;
  rows: readonly T[];
  renderRow: (item: T) => ReactNode;
}) {
  const [limit, setLimit] = useState(pageSize);
  const body = useRef<HTMLTableSectionElement>(null);
  const remaining = rows.length - limit;
  return (
    <>
      <Table label={label}>
        <thead>{head}</thead>
        <tbody ref={body}>{rows.slice(0, limit).map(renderRow)}</tbody>
      </Table>
      {remaining > 0 && (
        <Button
          size="sm"
          className="mt-3"
          onClick={() => {
            flushSync(() => setLimit(limit + pageSize));
            // Continue at the first revealed row instead of after the table: at its button, or at the
            // row itself (tabIndex -1) when it has none.
            const row = body.current?.rows[limit];
            (row?.querySelector("button") ?? row)?.focus();
          }}
        >
          Show {Math.min(pageSize, remaining)} more ({remaining} remaining)
        </Button>
      )}
    </>
  );
}

/**
 * Click-to-sort headings for a table. A heading sorts ascending, then descending, then gives the
 * rows back in the order they came in. `by` maps a column's name to its comparison and must keep
 * its identity between renders; `name` tells this table's order apart on its page.
 */
export function useTableSort<T>(
  name: string,
  rows: readonly T[],
  by: Readonly<Record<string, (a: T, b: T) => number>>,
) {
  const [order, setOrder] = usePlaceState<{ column: string; descending: boolean } | null>(
    `sort.${name}`,
    null,
  );
  const compare = order ? by[order.column] : undefined;
  const descending = order?.descending === true;
  const sorted = useMemo(
    () => (compare ? rows.toSorted((a, b) => (descending ? compare(b, a) : compare(a, b))) : rows),
    [rows, compare, descending],
  );
  const th = (column: string) => {
    const active = order?.column === column && compare !== undefined;
    const Arrow = descending ? ArrowDown : ArrowUp;
    return (
      <th
        scope="col"
        key={column}
        aria-sort={active ? (descending ? "descending" : "ascending") : undefined}
      >
        <button
          type="button"
          className="sort-heading"
          onClick={() =>
            setOrder(
              !active
                ? { column, descending: false }
                : descending
                  ? null
                  : { column, descending: true },
            )
          }
        >
          {column}
          {active && <Arrow aria-hidden="true" />}
        </button>
      </th>
    );
  };
  return { rows: sorted, th };
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
/** Compares by a text each row gives, with numbers inside it in numeric order (1.9 before 1.10). */
export const byText =
  <T,>(read: (row: T) => string) =>
  (a: T, b: T) =>
    collator.compare(read(a), read(b));

// How a version or advisory lookup ended, in words rather than enum values.
export const lookupLabels = {
  checked: "Checked",
  "not-checked": "Not checked",
  failed: "Lookup failed",
  unsupported: "Not covered",
} as const;

export const matchesProject = (project: Project, search: string) =>
  `${project.name} ${project.path} ${project.packageManager}`.toLowerCase().includes(search);
export const matchesDependency = (item: Dependency, search: string) =>
  `${item.name} ${item.packageName} ${item.importer} ${item.origin}`.toLowerCase().includes(search);
export const noFindings: readonly Finding[] = [];

const openFailures: Readonly<Record<OpenProjectTarget, string>> = {
  folder: "The folder could not be opened. Check that it still exists.",
  terminal:
    "A terminal could not be opened. Check that the folder still exists and that this PC has a terminal app, or the one chosen in Settings.",
  editor:
    "An editor could not be opened. Check that the folder still exists and that the editor (the one chosen in Settings, if any) is installed with its command on PATH.",
};

/** Opens a project's folder, or a terminal or an editor in it; null where that is not possible. */
export function useOpenProject(project: Project | null) {
  const { snapshot } = useMonitoring();
  const openProject = window.versionstead?.openProject;
  // A paired PC's project has its folder on that PC, and a provider's repository has none. The path
  // is compared too, so the folder that opens is always the one shown.
  if (
    !openProject ||
    !project ||
    project.repository ||
    !snapshot?.projects.some(({ id, path }) => id === project.id && path === project.path)
  )
    return null;
  return (target: OpenProjectTarget, onError: (message: string) => void = reportError) => {
    const chosen =
      target === "folder" ? undefined : readOpener(target, window.versionstead?.platform);
    void (chosen ? openProject(project.id, target, chosen) : openProject(project.id, target)).catch(
      () => onError(openFailures[target]),
    );
  };
}

/** Where a package can be copied or opened from; items mount only while the menu is open. */
export function PackageMenuItems({
  packageName,
  upgrades,
  advisoryUrl = null,
  project,
  issueFor,
}: {
  packageName: string | null;
  upgrades: readonly UpgradeOption[];
  advisoryUrl?: string | null;
  project: Project | null;
  /** The finding a new issue in the project's repository would describe. */
  issueFor?: Finding | undefined;
}) {
  const npm = packageName ? npmPackageUrl(packageName) : null;
  const advisory = safeExternalUrl(advisoryUrl);
  const repository = safeExternalUrl(project?.repository?.url ?? null);
  const issue = project?.repository && issueFor ? newIssueUrl(project.repository, issueFor) : null;
  const openProject = useOpenProject(project);
  const navigate = useNavigate();
  return (
    <>
      {upgrades.map(({ where, command }) => (
        <CopyMenuItem
          key={command}
          label={upgrades.length > 1 ? `Copy upgrade command (${where})` : "Copy upgrade command"}
          text={command}
          done="Upgrade command copied."
        />
      ))}
      {/* Without a command to copy (an alias, a source that is not the registry, no candidate), the name is still useful. */}
      {upgrades.length === 0 && npm && packageName && (
        <CopyMenuItem label="Copy package name" text={packageName} done="Package name copied." />
      )}
      {/* Every project and PC that uses it, indirect copies and paired PCs included. */}
      {packageName && (
        <MenuItem onClick={() => void navigate({ to: "/find", search: { q: packageName } })}>
          Find everywhere
        </MenuItem>
      )}
      {npm && <LinkMenuItem label="Open on npm" href={npm} />}
      {advisory && <LinkMenuItem label="Open advisory" href={advisory} />}
      {repository && <LinkMenuItem label="Open repository" href={repository} />}
      {/* A draft in the repository's own tracker: the owner reads and submits it there. */}
      {issue && <LinkMenuItem label="Open an issue for this finding" href={issue} />}
      {project && !project.repository && (
        <CopyMenuItem label="Copy path" text={project.path} done="Path copied." />
      )}
      {openProject && (
        <>
          <MenuItem onClick={() => openProject("folder")}>Open folder</MenuItem>
          <MenuItem onClick={() => openProject("terminal")}>Open terminal here</MenuItem>
          {openerChoices("editor", window.versionstead?.platform) && (
            <MenuItem onClick={() => openProject("editor")}>Open in editor</MenuItem>
          )}
        </>
      )}
    </>
  );
}

/** Placeholder cards shown while the initial coordinator snapshot is loading. */
export function WorkspaceSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <section className="space-y-3" aria-busy="true" aria-label="Loading workspace evidence">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} shape="card" className="h-16 w-full" />
        ))}
      </div>
      <div className="space-y-2">
        {Array.from({ length: rows }, (_, index) => (
          <Skeleton key={index} shape="card" className="h-14 w-full" />
        ))}
      </div>
    </section>
  );
}

export function FindingMenuItems({
  finding,
  project,
  snoozeUntil,
  ignore,
  onRuleApplied,
}: {
  finding: Finding;
  project: Project | null;
  snoozeUntil: (findings: readonly Finding[]) => void;
  ignore: (finding: Finding) => void;
  onRuleApplied?: (findingId: string) => void;
}) {
  const snapshot = useLiveMonitoringSnapshot();
  return (
    <>
      <PackageMenuItems
        packageName={finding.packageName}
        upgrades={snapshot ? findingUpgradeCommands(finding, project, snapshot) : []}
        advisoryUrl={finding.advisoryUrl}
        project={project}
        issueFor={finding}
      />
      <RuleMenuItems
        finding={finding}
        snoozeUntil={snoozeUntil}
        ignore={ignore}
        {...(onRuleApplied ? { onRuleApplied } : {})}
      />
    </>
  );
}

/** Snooze, ignore, or bring back a finding; the coordinator derives the rule's scope from the finding. */
export function RuleMenuItems({
  finding,
  snoozeUntil,
  ignore,
  onRuleApplied,
}: {
  finding: Finding;
  snoozeUntil: (findings: readonly Finding[]) => void;
  ignore: (finding: Finding) => void;
  onRuleApplied?: (findingId: string) => void;
}) {
  const { snapshot, connection, pending, mutate } = useMonitoring();
  const key = actionKeys.findingRule(finding.id);
  const busy = connection !== "connected" || pending.has(key);
  const ruleId = finding.ruleId;
  if (ruleId !== undefined) {
    const rule = snapshot?.findingRules?.find((item) => item.id === ruleId);
    // One rule can hide several findings: an advisory in each installed version.
    const back = snapshot?.findings.filter((item) => item.ruleId === ruleId).length ?? 1;
    return (
      <MenuItem
        disabled={busy}
        onClick={() => {
          void mutate(
            `/api/findings/rules/${encodeURIComponent(ruleId)}`,
            {},
            decodeAcceptedResponse,
            back > 1
              ? `${back} findings are back in Needs attention.`
              : "The finding is back in Needs attention.",
            "DELETE",
            { key },
          ).then((result) => {
            if (result) onRuleApplied?.(finding.id);
          });
        }}
      >
        {rule?.mode === "ignore" ? "Stop ignoring" : "Unsnooze"}
      </MenuItem>
    );
  }
  return (
    <>
      {snoozeChoices(finding).map((choice) => (
        <MenuItem
          key={choice.label}
          disabled={busy}
          onClick={() => {
            void mutate(
              "/api/findings/rules",
              { findingId: finding.id, ...choice.body },
              decodeFindingRule,
              "",
              "POST",
              { key },
            ).then((result) => {
              if (!result) return;
              onRuleApplied?.(finding.id);
              undoToast({
                id: `finding-rule-${result.id}`,
                title: "Finding snoozed. It is listed under Snoozed & ignored.",
                type: "success",
                timeout: 5000,
                undo: () => {
                  void mutate(
                    `/api/findings/rules/${encodeURIComponent(result.id)}`,
                    {},
                    decodeAcceptedResponse,
                    "Snooze undone. The finding is back in Needs attention.",
                    "DELETE",
                    { key },
                  );
                },
              });
            });
          }}
        >
          {choice.label}
        </MenuItem>
      ))}
      <MenuItem disabled={busy} onClick={() => snoozeUntil([finding])}>
        Snooze until a date…
      </MenuItem>
      {canIgnore(finding) && (
        <MenuItem disabled={busy} onClick={() => ignore(finding)}>
          Ignore…
        </MenuItem>
      )}
    </>
  );
}

/** Asks why a finding is ignored; the reason stays listed with the rule. */
export function IgnoreFindingDialog({
  finding,
  close,
  onIgnored,
}: {
  finding: Finding;
  close: () => void;
  onIgnored?: (findingId: string) => void;
}) {
  const { connection, pending, mutate } = useMonitoring();
  const [error, fail, clearError] = useFailure();
  const [reason, setReason] = useState("");
  // An update can be ignored together with the others like it; the coordinator checks the pattern.
  const update = finding.kind === "update";
  const [packages, setPackages] = useState(finding.packageName ?? finding.name);
  const [level, setLevel] = useState("every");
  const [where, setWhere] = useState("here");
  const key = actionKeys.findingRule(finding.id);
  const saving = pending.has(key);
  // The coordinator keeps a reason without control, zero-width and bidirectional characters, so the
  // length that counts is the cleaned one.
  const trimmed = plainText(reason);
  return (
    <Dialog
      title={`Ignore ${finding.name}?`}
      description={`${findingSummary(finding)} in ${finding.subjectLabel}. It leaves Needs attention, counts, and notifications until you stop ignoring it. Find it under Snoozed & ignored.`}
      onClose={close}
      dismissible={!saving}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed.length < 3) return;
          clearError();
          void mutate(
            "/api/findings/rules",
            {
              findingId: finding.id,
              mode: "ignore",
              reason: trimmed,
              ...(update
                ? {
                    pattern: {
                      packages: packages.trim(),
                      ...(level === "every" ? {} : { level }),
                      ...(where === "everywhere" ? { everywhere: true } : {}),
                    },
                  }
                : {}),
            },
            decodeFindingRule,
            "",
            "POST",
            { key, onError: fail },
          ).then((result) => {
            if (!result) return;
            close();
            onIgnored?.(finding.id);
            undoToast({
              id: `finding-rule-${result.id}`,
              title: "Finding ignored. It is listed under Snoozed & ignored.",
              type: "success",
              timeout: 5000,
              undo: () => {
                void mutate(
                  `/api/findings/rules/${encodeURIComponent(result.id)}`,
                  {},
                  decodeAcceptedResponse,
                  "Ignore undone. The finding is back in Needs attention.",
                  "DELETE",
                  { key },
                );
              },
            });
          });
        }}
      >
        <label className="field">
          <span>Reason (3 to 200 characters)</span>
          <Input
            value={reason}
            maxLength={200}
            minLength={3}
            required
            autoComplete="off"
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        {update && (
          <>
            <label className="field">
              <span>Packages</span>
              <Input
                value={packages}
                maxLength={214}
                required
                autoComplete="off"
                spellCheck={false}
                aria-describedby="rule-packages-hint"
                onChange={(event) => setPackages(event.target.value)}
              />
            </label>
            <p className="muted small" id="rule-packages-hint">
              A * stands for any characters: @types/* covers every package under @types.
            </p>
            <label className="field">
              <span>Updates</span>
              <Choice
                label="Updates to ignore"
                value={level}
                disabled={saving}
                items={[
                  { value: "every", label: "Every update" },
                  { value: "major", label: "Major updates only" },
                  { value: "minor", label: "Minor updates only" },
                  { value: "patch", label: "Patch updates only" },
                ]}
                onChange={setLevel}
              />
            </label>
            <label className="field">
              <span>Where</span>
              <Choice
                label="Where to ignore them"
                value={where}
                disabled={saving}
                items={[
                  { value: "here", label: `Only ${finding.subjectLabel}` },
                  { value: "everywhere", label: "Every project and This PC" },
                ]}
                onChange={setWhere}
              />
            </label>
            <p className="muted small">
              Changing any of these makes a rule that also hides later updates it covers. It stays
              listed under Snoozed &amp; ignored until you remove it.
            </p>
          </>
        )}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <Button disabled={saving} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            disabled={connection !== "connected" || saving || trimmed.length < 3}
          >
            Ignore finding
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * The rules by pattern, each with its way out. Unlike other rules they stay while they hide
 * nothing, so they are listed by themselves and not only beside a hidden finding.
 */
export function PatternRules() {
  const { snapshot, connection, pending, mutate } = useMonitoring();
  const rules = (snapshot?.findingRules ?? []).filter((rule) => rule.pattern);
  if (!snapshot || !rules.length) return null;
  const target = (id: string) =>
    id === snapshot.device.id
      ? "This PC"
      : (snapshot.projects.find((project) => project.id === id)?.name ?? "a removed project");
  return (
    <section className="notice group-coverage" aria-label="Rules by pattern">
      <strong>Rules by pattern</strong>
      <ul>
        {rules.map((rule) => {
          const key = actionKeys.findingRule(rule.id);
          return (
            <li key={rule.id}>
              {ruleLabel(rule)}
              {!rule.pattern?.everywhere && `, in ${target(rule.scope.subjectId)}`}{" "}
              <Button
                size="sm"
                variant="outline"
                disabled={connection !== "connected" || pending.has(key)}
                onClick={() =>
                  void mutate(
                    `/api/findings/rules/${encodeURIComponent(rule.id)}`,
                    {},
                    decodeAcceptedResponse,
                    "Rule removed. What it hid is back in Needs attention.",
                    "DELETE",
                    { key },
                  )
                }
              >
                Remove rule
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A package's deprecation, affected-update, install-script, and release-age markers, from its own findings. */
export function PackageSignals({
  findings,
  cooldownDays,
}: {
  findings: readonly Finding[];
  cooldownDays: number;
}) {
  const deprecations = findings.filter(
    (finding) => finding.kind === "lifecycle" && finding.packageName !== null,
  );
  const update = findings.find((finding) => finding.kind === "update");
  return (
    <>
      {/* Toned by severity, as its finding is in Needs attention. */}
      {deprecations.length > 0 && <Badge tone={advisoryTone(deprecations)}>Deprecated</Badge>}
      <AffectedCandidateBadge advisories={update?.candidateAdvisories} />
      {update?.installScript === true && <Badge tone="warning">Adds an install script</Badge>}
      {update?.candidateNodeConflict !== undefined && (
        <Badge tone="warning">Needs another Node.js</Badge>
      )}
      {update && (
        <ReleaseAgeBadge
          publishedAt={update.publishedAt}
          firstSeenAt={candidateSeen(update)}
          cooldownDays={cooldownDays}
        />
      )}
    </>
  );
}

declare global {
  interface Window {
    versionstead?: DesktopBridge;
  }
}

export function ScanButton({
  target,
  projectId,
  label = "Scan now",
  compact = false,
  variant = compact ? "outline" : "primary",
  subject,
}: {
  target: "pc" | "projects" | "all";
  projectId?: string;
  label?: string;
  compact?: boolean;
  variant?: "outline" | "primary";
  /** What a repeated button scans, so each one has its own accessible name. */
  subject?: string;
}) {
  const { snapshot, connection, pending, mutate } = useMonitoring();
  const progress = useMonitoringProgress();
  const scanProgress = progress?.scanProgress ?? snapshot?.scanProgress;
  // Requesting a scan holds back only this scan button, not every other control.
  const key = actionKeys.scan(target, projectId);
  const unsupportedPc =
    !!snapshot && target !== "projects" && snapshot.inventory.collector !== "npm-bun-global-v1";
  const matches = (item: { kind: "pc" | "project"; targetId: string }) =>
    target === "all" ||
    (target === "pc"
      ? item.kind === "pc"
      : item.kind === "project" && (!projectId || projectId === item.targetId));
  const queued = scanProgress?.queued.some(matches);
  const scanning =
    target === "pc"
      ? snapshot?.inventory.evidence.status === "scanning" || scanProgress?.active?.kind === "pc"
      : target === "all"
        ? snapshot?.inventory.evidence.status === "scanning" ||
          Boolean(scanProgress?.active) ||
          snapshot?.projects.some((project) => project.evidence.status === "scanning")
        : snapshot?.projects.some(
            (project) =>
              (!projectId || project.id === projectId) &&
              (project.evidence.status === "scanning" ||
                scanProgress?.active?.targetId === project.id),
          );
  const text = scanning ? "Scanning…" : queued ? "Queued…" : label;
  return (
    <Button
      variant={variant}
      size={compact ? "compact" : "sm"}
      // The name starts with the visible text, as speech-control users say what they see.
      aria-label={subject ? `${text.replace("…", "")}: ${subject}` : undefined}
      disabled={
        connection !== "connected" || pending.has(key) || scanning || queued || unsupportedPc
      }
      onClick={() => {
        void mutate(
          "/api/scans",
          { target, ...(projectId ? { projectId } : {}) },
          decodeAcceptedResponse,
          "Scan requested. Results will appear as collection finishes.",
          "POST",
          { key },
        );
      }}
    >
      <RefreshCw size={13} aria-hidden="true" />
      {text}
    </Button>
  );
}

/** Stops the running scan before it writes evidence; the coordinator keeps the evidence it had. */
export function CancelScanButton() {
  const { snapshot } = useMonitoring();
  const progress = useMonitoringProgress();
  const active = (progress?.scanProgress ?? snapshot?.scanProgress)?.active;
  return active && !active.writing ? (
    <CancelButton scanId={active.scanId} label={active.targetLabel} />
  ) : null;
}

// Mounted only while the scan can be cancelled, so keyboard focus on it goes to the page when the
// scan ends or starts writing.
function CancelButton({ scanId, label }: { scanId: string; label: string }) {
  const { connection, pending, mutate } = useMonitoring();
  const button = useRef<HTMLButtonElement>(null);
  useFocusPageOnUnmount(button);
  return (
    <Button
      ref={button}
      variant="outline"
      size="compact"
      aria-label={`Cancel scan: ${label}`}
      disabled={connection !== "connected" || pending.has(actionKeys.cancelScan)}
      onClick={(event) => {
        const clicked = event.currentTarget;
        void mutate(
          "/api/scans/cancel",
          { scanId },
          decodeAcceptedResponse,
          "Scan cancelled. The previous evidence is kept.",
          "POST",
          { key: actionKeys.cancelScan },
        ).then((result) => {
          // The button goes with the scan, so keyboard focus moves into the page (as Dismiss does),
          // unless the owner has already moved on to another control.
          const focused = document.activeElement;
          if (result && (!focused || focused === document.body || focused === clicked))
            document.getElementById("content")?.focus({ preventScroll: true });
        });
      }}
    >
      Cancel scan
    </Button>
  );
}

/** Rescans every target whose last attempt failed or left gaps. */
export function RetryFailedButton() {
  const { snapshot, connection, pending, mutate } = useMonitoring();
  const count = snapshot ? failedTargetCount(snapshot) : 0;
  const key = actionKeys.scan("failed");
  if (count === 0) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={connection !== "connected" || pending.has(key)}
      onClick={() => {
        // The coordinator decides which targets to rescan when the request arrives, so this says
        // what was asked, not what was queued; the scan progress shows what runs.
        void mutate(
          "/api/scans",
          { target: "failed" },
          decodeAcceptedResponse,
          "Retry requested. Targets that are already scanning or have recovered are skipped.",
          "POST",
          { key },
        );
      }}
    >
      <RefreshCw size={13} aria-hidden="true" />
      Retry failed checks ({count})
    </Button>
  );
}

/** Hands a generated file to the browser's download; the desktop asks where to save it. */
function saveFile(file: ExportFile) {
  const url = URL.createObjectURL(new Blob([file.text], { type: file.mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  link.click();
  // ponytail: the object URL lives a minute after the click; revoke on download completion if memory matters.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const exportFormats = [
  { value: "markdown", label: "Markdown, for an issue or pull request" },
  { value: "csv", label: "CSV, for a spreadsheet" },
  { value: "json", label: "JSON" },
];

/** Findings with every target's scan times, coverage, and incomplete checks, built here from the current snapshot. */
export function ExportDialog({
  initialScope,
  close,
}: {
  initialScope: ExportScope;
  close: () => void;
}) {
  const { snapshot, connection } = useMonitoring();
  const { snapshot: application, computerEvidence } = useApplication();
  const [scope, setScope] = useState<string>(scopeChoice(initialScope));
  const [format, setFormat] = useState<ExportFormat>("markdown");
  const [status, say] = useStatusLine();
  const build = () => {
    const chosen = choiceScope(scope);
    // A connected PC is exported from the evidence it sent, which is a snapshot of its own.
    const source =
      chosen.kind === "computer" ? computerEvidence.get(chosen.computerId)?.snapshot : snapshot;
    return source ? exportFindings(source, chosen, format, new Date().toISOString()) : null;
  };
  // Folders can share a name; the list numbers the ones that do ("twin (1 of 2)").
  const projectLabels = uniqueRowLabels(
    snapshot?.projects ?? [],
    (project) => project.name,
    (project) => project.id,
  );
  return (
    <Dialog
      title="Export findings"
      description="Built in this window from the evidence it holds, with each target's scan times, coverage, and incomplete checks. Snoozed and ignored findings are included and marked. Local folder paths, global tool locations, and this PC's name are left out; project and package names are not, nor is the reason of a snooze or ignore rule, which names the paired PC that made it, so read it before you share it."
      onClose={close}
    >
      <div className="grid gap-3">
        <label className="filter-control">
          <span>Include</span>
          <SelectControl
            label="Include"
            value={scope}
            items={[
              // A paired computer's evidence is not in this snapshot, so "all" is not "everything".
              { value: "all", label: "This PC and all projects" },
              { value: "pc", label: "This PC" },
              ...(snapshot?.projects ?? []).map((project) => ({
                value: `project:${project.id}`,
                label: projectLabels.get(project.id) ?? project.name,
              })),
              // Only a PC that has sent evidence: there is nothing to export of the others.
              ...(application?.computers ?? [])
                .filter((computer) => computerEvidence.has(computer.id))
                .map((computer) => ({
                  value: `computer:${computer.id}`,
                  label: `${computer.label} and its projects`,
                })),
            ]}
            onChange={(value) => {
              setScope(value);
              say("");
            }}
          />
        </label>
        <label className="filter-control">
          <span>Format</span>
          <SelectControl
            label="Format"
            value={format}
            items={exportFormats}
            onChange={(value) => {
              setFormat(value as ExportFormat);
              say("");
            }}
          />
        </label>
      </div>
      {connection !== "connected" && (
        <p className="muted small">
          The coordinator is not connected, so this holds the last evidence received; each target's
          scan times show how old it is.
        </p>
      )}
      {status}
      <div className="form-actions">
        <Button onClick={close}>Close</Button>
        <Button
          aria-label="Copy export"
          disabled={!snapshot}
          onClick={() => {
            const file = build();
            if (file) void copyText(copyableText(file), "Export copied.", say);
          }}
        >
          <Copy size={13} aria-hidden="true" />
          Copy
        </Button>
        <Button
          variant="primary"
          disabled={!snapshot}
          onClick={() => {
            const file = build();
            if (!file) return;
            saveFile(file);
            close();
          }}
        >
          <FileDown size={13} aria-hidden="true" />
          Save file…
        </Button>
      </div>
    </Dialog>
  );
}

/** Opens Export at a starting scope; the dialog can switch to This PC, a project, or everything. */
export function ExportButton({ initialScope }: { initialScope: ExportScope }) {
  const { snapshot } = useMonitoring();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" disabled={!snapshot} onClick={() => setOpen(true)}>
        <FileDown size={13} aria-hidden="true" />
        Export
      </Button>
      {open && <ExportDialog initialScope={initialScope} close={() => setOpen(false)} />}
    </>
  );
}
