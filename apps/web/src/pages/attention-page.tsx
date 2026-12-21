import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Clock3, Folder, Laptop, Package as PackageIcon, Search } from "lucide-react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  decodeAcceptedResponse,
  decodeFindingRule,
  type Finding,
  type FindingRule,
  type Project,
} from "@versionstead/contracts/monitoring";
import { plainText } from "../exports";
import { RequestError, request, useMonitoring, useScanTargetsSnapshot } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import { useApplication } from "../application";
import { latestEvidence } from "../computer-evidence";
import { AddProjectDialog } from "../add-project";
import { ProjectBadge } from "../project-icons";
import {
  advisoryTone,
  findingSummary,
  findingsRetained,
  isEffectiveDay,
  plural,
  attentionGroups,
  findingTotal,
  localOnlyFilter,
  ruleLabel,
  suppressedCount,
  uniqueRowLabels,
} from "../monitoring-view";
import { toast } from "../components/ui/toast";
import {
  Badge,
  Button,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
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
} from "../ui";
import {
  CancelScanButton,
  ExpandCollapseAll,
  ExportButton,
  FindingCounts,
  FindingMenuItems,
  IgnoreFindingDialog,
  PagedTable,
  RetryFailedButton,
  RuleMenuItems,
  ScanButton,
  useGroupExpansion,
  WorkspaceSkeleton,
} from "./shared";
import { focusNeighborRow } from "../lib/workspace-focus";
function FindingDetails({ finding, close }: { finding: Finding; close: () => void }) {
  const { snapshot } = useMonitoring();
  const cooldownDays = snapshot?.settings.releaseCooldownDays ?? 3;
  const project = snapshot?.projects.find((item) => item.id === finding.subjectId);
  const evidence =
    project?.evidence ??
    (finding.kind === "update"
      ? (snapshot?.inventory.updateEvidence ?? snapshot?.inventory.evidence)
      : snapshot?.inventory.evidence);
  const url = safeExternalUrl(finding.advisoryUrl);
  const lifecycle = finding.kind === "lifecycle";
  const runtime = lifecycle && finding.packageName === null;
  return (
    <Dialog title="Finding evidence" onClose={close} drawer>
      <FindingBadge finding={finding} cooldownDays={cooldownDays} />
      <h3 className="detail-title">{finding.name}</h3>
      <p>{finding.description}</p>
      <dl className="details-list">
        <dt>Affected target</dt>
        <dd>{finding.subjectLabel}</dd>
        <dt>{runtime ? "Declared or installed version" : "Observed version"}</dt>
        <dd className="mono">{finding.installedVersion ?? "Unknown"}</dd>
        {runtime ? (
          <>
            <dt>Effective date</dt>
            <dd>
              {/* A day, not a moment: a local-time tooltip would show the evening before west of UTC. */}
              {isEffectiveDay(finding.effectiveDate) ? (
                <time dateTime={finding.effectiveDate}>{finding.effectiveDate}</time>
              ) : (
                "No date announced"
              )}
            </dd>
          </>
        ) : (
          // npm publishes no date for a deprecation, so there is nothing to show for one.
          !lifecycle && (
            <>
              <dt>
                {finding.kind === "advisory"
                  ? "Provider-listed fixed boundary"
                  : "Candidate version"}
              </dt>
              <dd className="mono">{finding.availableVersion ?? "Not established"}</dd>
            </>
          )
        )}
        <dt>Source</dt>
        <dd>{finding.source}</dd>
        <dt>First detected</dt>
        <dd>{timestamp(finding.detectedAt)}</dd>
        <dt>Last seen</dt>
        <dd>{timestamp(finding.lastSeenAt)}</dd>
        {finding.kind === "update" && (
          <ReleaseFacts finding={finding} cooldownDays={cooldownDays} />
        )}
      </dl>
      {evidence && (
        <Evidence
          level={3}
          evidence={evidence}
          {...(project ? { inputFingerprint: project.inputFingerprint ?? null } : {})}
        />
      )}
      {finding.kind === "advisory" && (
        <p className="notice warning">
          A provider-listed fixed boundary does not establish that a candidate release resolves
          every advisory. Review affected ranges, release branches, and all findings before
          updating.
        </p>
      )}
      <section className="detail-section">
        <h3>What you can do next</h3>
        <p className="muted">
          {finding.kind === "other"
            ? "A newer Versionstead reported this kind of finding. Review its description and source, or update this app to see it in full."
            : finding.kind === "coverage"
              ? "Review the missing input or access limitation, then request a new read-only scan. Previous evidence remains visible."
              : runtime
                ? "Plan a move to a release line with longer support. Versionstead does not change runtimes or project files."
                : lifecycle
                  ? "Read the publisher's message and plan a replacement or a supported version. Versionstead does not change project files."
                  : "Review the source evidence before choosing an update. Versionstead does not install software or change project files during monitoring."}
        </p>
        {url && (
          <a className="text-link" href={url} target="_blank" rel="noreferrer">
            Open advisory source ↗
          </a>
        )}
      </section>
    </Dialog>
  );
}

const sameFindings = (a: readonly Finding[], b: readonly Finding[]) =>
  a.length === b.length && a.every((finding, index) => finding === b[index]);

const EMPTY_SELECTION: ReadonlySet<string> = new Set();

function BulkIgnoreDialog({
  findings,
  saving,
  error,
  onSubmit,
  close,
}: {
  findings: readonly Finding[];
  saving: boolean;
  error: string | null;
  onSubmit: (reason: string) => void;
  close: () => void;
}) {
  const [reason, setReason] = useState("");
  const trimmed = plainText(reason);
  return (
    <Dialog
      title={`Ignore ${plural(findings.length, "finding")}?`}
      description="Selected findings leave Needs attention, counts, and notifications until you stop ignoring them. Find them under Snoozed & ignored."
      onClose={close}
      dismissible={!saving}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed.length < 3) return;
          onSubmit(trimmed);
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
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <Button disabled={saving} onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" disabled={saving || trimmed.length < 3}>
            {saving ? "Ignoring…" : `Ignore ${plural(findings.length, "finding")}`}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

// Collapsed groups stay mounted so browser find can reach their rows, and scan progress reaches
// the page every second. Skipping a re-render unless this table's own findings change keeps both
// cheap, and rows page 200 at a time so entering the page has a ceiling. Give it a new `key` when
// the filter or search changes.
const FindingsTable = memo(
  function FindingsTable({
    label,
    findings,
    project,
    retained,
    cooldownDays,
    rules,
    selectable,
    selectedIds,
    onToggleSelect,
    onToggleGroup,
    select,
    ignore,
  }: {
    label: string;
    findings: readonly Finding[];
    project: Project | null;
    retained: boolean;
    cooldownDays: number;
    rules: ReadonlyMap<string, FindingRule>;
    selectable: boolean;
    selectedIds: ReadonlySet<string>;
    onToggleSelect: (findingId: string) => void;
    onToggleGroup: (findingIds: readonly string[], checked: boolean) => void;
    select: (findingId: string) => void;
    ignore: (finding: Finding) => void;
  }) {
    const names = useMemo(
      () =>
        uniqueRowLabels(
          findings,
          (finding) => `${finding.name}, ${findingSummary(finding)}`,
          (finding) => finding.id,
        ),
      [findings],
    );
    const allIds = useMemo(() => findings.map((finding) => finding.id), [findings]);
    const selectedCount = useMemo(
      () => findings.reduce((count, finding) => count + (selectedIds.has(finding.id) ? 1 : 0), 0),
      [findings, selectedIds],
    );
    const allSelected = findings.length > 0 && selectedCount === findings.length;
    const someSelected = selectedCount > 0 && selectedCount < findings.length;
    const headerCheckboxRef = useRef<HTMLInputElement>(null);
    useEffect(() => {
      if (headerCheckboxRef.current) headerCheckboxRef.current.indeterminate = someSelected;
    }, [someSelected]);
    const handleRuleApplied = useCallback(
      (findingId: string) => {
        const removedIndex = findings.findIndex((item) => item.id === findingId);
        if (removedIndex === -1) return;
        const remainingIds = findings
          .filter((item) => item.id !== findingId)
          .map((item) => item.id);
        window.requestAnimationFrame(() => {
          focusNeighborRow(document, remainingIds, removedIndex, findingId);
        });
      },
      [findings],
    );
    return (
      <PagedTable
        label={label}
        head={
          <tr>
            {selectable && (
              <th scope="col" className="table-select-col">
                <input
                  ref={headerCheckboxRef}
                  type="checkbox"
                  aria-label={`Select all findings in ${label}`}
                  checked={allSelected}
                  onChange={(event) => onToggleGroup(allIds, event.target.checked)}
                />
              </th>
            )}
            <th scope="col">Affected package</th>
            <th scope="col">Version evidence</th>
            <th scope="col">Finding</th>
            <th scope="col">Source</th>
            <th scope="col">Last seen</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        }
        rows={findings}
        renderRow={(finding) => (
          <tr key={finding.id} data-finding-row={finding.id} tabIndex={-1}>
            {selectable && (
              <td className="table-select-col">
                <input
                  type="checkbox"
                  aria-label={`Select ${names.get(finding.id) ?? finding.name}`}
                  checked={selectedIds.has(finding.id)}
                  onChange={() => onToggleSelect(finding.id)}
                />
              </td>
            )}
            <td>
              <div className="package-label">
                <PackageIcon size={14} aria-hidden="true" />
                <button className="item-label" onClick={() => select(finding.id)}>
                  {finding.name}
                </button>
              </div>
              {finding.packageName && finding.packageName !== finding.name && (
                <span className="table-subtext mono">{finding.packageName}</span>
              )}
            </td>
            <td className="mono">
              {finding.installedVersion ?? "Unknown"}
              {finding.availableVersion &&
                (finding.kind === "advisory" ? (
                  <span className="table-subtext">
                    Provider boundary: {finding.availableVersion}
                  </span>
                ) : (
                  <> → {finding.availableVersion}</>
                ))}
              {finding.kind === "lifecycle" && isEffectiveDay(finding.effectiveDate) && (
                <span className="table-subtext">Effective {finding.effectiveDate}</span>
              )}
              {retained && <span className="table-subtext">Previous, unverified</span>}
            </td>
            <td>
              <FindingBadge finding={finding} cooldownDays={cooldownDays} />
              {finding.ruleId !== undefined && rules.get(finding.ruleId) && (
                <span className="table-subtext">{ruleLabel(rules.get(finding.ruleId)!)}</span>
              )}
            </td>
            <td className="muted">{finding.source}</td>
            <td className="muted">{timestamp(finding.lastSeenAt)}</td>
            <td>
              <RowActions label={`Actions for ${names.get(finding.id)}`}>
                <FindingMenuItems
                  finding={finding}
                  project={project}
                  ignore={ignore}
                  onRuleApplied={handleRuleApplied}
                />
              </RowActions>
            </td>
          </tr>
        )}
      />
    );
  },
  (previous, next) =>
    previous.label === next.label &&
    previous.project === next.project &&
    previous.retained === next.retained &&
    previous.cooldownDays === next.cooldownDays &&
    previous.rules === next.rules &&
    previous.selectable === next.selectable &&
    previous.selectedIds === next.selectedIds &&
    previous.onToggleSelect === next.onToggleSelect &&
    previous.onToggleGroup === next.onToggleGroup &&
    previous.select === next.select &&
    previous.ignore === next.ignore &&
    sameFindings(previous.findings, next.findings),
);

/** Findings a later successful check stopped reporting, with when; read-only. */
function ResolvedTable({
  label,
  findings,
  resolvedAt,
}: {
  label: string;
  findings: readonly Finding[];
  resolvedAt: ReadonlyMap<string, string>;
}) {
  return (
    <PagedTable
      label={label}
      head={
        <tr>
          <th scope="col">Affected package</th>
          <th scope="col">Version evidence</th>
          <th scope="col">Reported as</th>
          <th scope="col">Resolved</th>
        </tr>
      }
      rows={findings}
      renderRow={(finding) => (
        <tr key={finding.id} tabIndex={-1}>
          <td>
            {finding.name}
            {finding.packageName && finding.packageName !== finding.name && (
              <span className="table-subtext mono">{finding.packageName}</span>
            )}
          </td>
          <td className="mono">
            {finding.installedVersion ?? "Unknown"}
            {finding.kind === "update" && finding.availableVersion && (
              <> → {finding.availableVersion}</>
            )}
          </td>
          <td>{findingSummary(finding)}</td>
          <td className="muted">{timestamp(resolvedAt.get(finding.id) ?? null)}</td>
        </tr>
      )}
    />
  );
}

export function Attention() {
  const { connection, pending, refresh } = useMonitoring();
  const snapshot = useScanTargetsSnapshot();
  const { snapshot: application, computerEvidence, unreadableEvidence } = useApplication();
  const { filter = "all" } = useSearch({ from: "/" });
  const navigate = useNavigate({ from: "/" });
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [ignoring, setIgnoring] = useState<Finding | null>(null);
  const [adding, setAdding] = useState(false);
  const [triageIds, setTriageIds] = useState<ReadonlySet<string>>(EMPTY_SELECTION);
  // Frozen snapshot of findings when opening BulkIgnoreDialog so background pushes cannot mutate it mid-save.
  const [bulkIgnoring, setBulkIgnoring] = useState<readonly Finding[] | null>(null);
  const [bulkIgnoreError, setBulkIgnoreError] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const findings = snapshot?.findings ?? [];
  const cooldownDays = snapshot?.settings.releaseCooldownDays ?? 3;
  const allGroups = useMemo(() => (snapshot ? attentionGroups(snapshot) : []), [snapshot]);
  // These tabs count what they list, from the same views.
  const changes = useMemo(() => {
    if (!snapshot) return { new: 0, resolved: 0 };
    const total = (view: "new" | "resolved") =>
      findingTotal(
        attentionGroups(snapshot, view).flatMap((group) => group.findings),
        snapshot.device.id,
      );
    return { new: total("new"), resolved: total("resolved") };
  }, [snapshot]);
  const resolvedAt = useMemo(
    () =>
      new Map(
        (snapshot?.resolvedFindings ?? []).map((finding) => [finding.id, finding.resolvedAt]),
      ),
    [snapshot?.resolvedFindings],
  );
  const groups = useMemo(
    () => (snapshot ? attentionGroups(snapshot, filter, search) : []),
    [snapshot, filter, search],
  );
  const bulkSelectable = filter !== "suppressed" && filter !== "resolved";
  const selectableFindings = useMemo(
    () =>
      bulkSelectable
        ? groups.flatMap((group) => group.findings.filter((finding) => finding.kind !== "coverage"))
        : [],
    [bulkSelectable, groups],
  );
  const activeSelection = useMemo(() => {
    if (!bulkSelectable || triageIds.size === 0) return [];
    return selectableFindings.filter((finding) => triageIds.has(finding.id));
  }, [bulkSelectable, selectableFindings, triageIds]);
  const activeSelectionSet = useMemo<ReadonlySet<string>>(
    () =>
      activeSelection.length === 0 ? EMPTY_SELECTION : new Set(activeSelection.map((f) => f.id)),
    [activeSelection],
  );
  const toggleSelectFinding = useCallback((findingId: string) => {
    setTriageIds((previous) => {
      const next = new Set(previous);
      if (next.has(findingId)) next.delete(findingId);
      else next.add(findingId);
      return next.size === 0 ? EMPTY_SELECTION : next;
    });
  }, []);
  const toggleSelectGroup = useCallback((findingIds: readonly string[], checked: boolean) => {
    setTriageIds((previous) => {
      const next = new Set(previous);
      for (const id of findingIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next.size === 0 ? EMPTY_SELECTION : next;
    });
  }, []);
  const applyBulkRule = async (
    targets: readonly Finding[],
    payload: { mode: "snooze"; days: 7 | 30 | 90 } | { mode: "ignore"; reason: string },
  ) => {
    if (targets.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    setBulkIgnoreError(null);
    const visibleIds = groups.flatMap((group) => group.findings.map((item) => item.id));
    const removedIndices = targets
      .map((finding) => visibleIds.indexOf(finding.id))
      .filter((index) => index !== -1);
    const firstRemovedIndex = removedIndices.length > 0 ? Math.min(...removedIndices) : 0;

    // Deduplicate surviving rule IDs by canonical rule scope: multiple selected findings (e.g.
    // the same package in two workspaces) share one rule scope, so addFindingRule replaces the
    // earlier rule ID on the server. Keeping the last ID per scope ensures Undo deletes every
    // surviving rule without reporting false 404 failures.
    const ruleIdByScope = new Map<string, string>();
    const succeededIds = new Set<string>();
    const failedIds: string[] = [];
    let firstError: string | null = null;
    let unauthorized = false;
    try {
      for (const finding of targets) {
        if (unauthorized) {
          failedIds.push(finding.id);
          continue;
        }
        try {
          const rule = await request("/api/findings/rules", decodeFindingRule, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ findingId: finding.id, ...payload }),
            signal: AbortSignal.timeout(15_000),
          });
          const scopeKey = JSON.stringify(
            Object.entries(rule.scope).sort(([a], [b]) => a.localeCompare(b)),
          );
          ruleIdByScope.set(scopeKey, rule.id);
          succeededIds.add(finding.id);
        } catch (error) {
          failedIds.push(finding.id);
          if (error instanceof RequestError && error.status === 401) {
            unauthorized = true;
          }
          if (!firstError) {
            firstError =
              error instanceof Error ? error.message : "Selected findings could not be updated.";
          }
        }
      }
      const undoRuleIds = [...ruleIdByScope.values()];
      // Keep any failed findings selected so the owner can see and retry them.
      setTriageIds(failedIds.length > 0 ? new Set(failedIds) : EMPTY_SELECTION);
      if (succeededIds.size > 0 || unauthorized) await refresh();
      if (succeededIds.size === 0) {
        if (unauthorized) {
          setBulkIgnoring(null);
          return;
        }
        if (payload.mode === "ignore") {
          setBulkIgnoreError(firstError ?? "Selected findings could not be ignored.");
          return;
        }
        toast.add({
          id: "action-feedback",
          title: firstError ?? "Selected findings could not be updated.",
          type: "error",
        });
        return;
      }
      setBulkIgnoring(null);
      const remainingIds = visibleIds.filter((id) => !succeededIds.has(id));
      window.requestAnimationFrame(() => {
        focusNeighborRow(document, remainingIds, firstRemovedIndex, "");
      });
      const verb = payload.mode === "snooze" ? "snoozed" : "ignored";
      const toastId = `bulk-finding-rule-${Date.now()}-${undoRuleIds[0]}`;
      toast.add({
        id: toastId,
        title:
          failedIds.length > 0
            ? `${plural(succeededIds.size, "finding")} ${verb}; ${plural(failedIds.length, "finding")} failed.${firstError ? ` ${firstError}` : ""}`
            : `${plural(succeededIds.size, "finding")} ${verb}. Listed under Snoozed & ignored.`,
        type: failedIds.length > 0 ? "warning" : "success",
        timeout: 6000,
        actionProps: {
          children: "Undo",
          onClick: () => {
            toast.close(toastId);
            void (async () => {
              let undoFailed = 0;
              for (const ruleId of undoRuleIds) {
                try {
                  await request(
                    `/api/findings/rules/${encodeURIComponent(ruleId)}`,
                    decodeAcceptedResponse,
                    {
                      method: "DELETE",
                      headers: { "Content-Type": "application/json" },
                      body: "{}",
                      signal: AbortSignal.timeout(15_000),
                    },
                  );
                } catch {
                  undoFailed++;
                }
              }
              await refresh();
              toast.add({
                id: "action-feedback",
                title:
                  undoFailed > 0
                    ? `Undid ${plural(undoRuleIds.length - undoFailed, "rule")}; ${plural(undoFailed, "rule")} could not be removed.`
                    : `${payload.mode === "snooze" ? "Snooze" : "Ignore"} undone for ${plural(succeededIds.size, "finding")}.`,
                type: undoFailed > 0 ? "warning" : "success",
              });
            })();
          },
        },
      });
    } finally {
      setBulkBusy(false);
    }
  };
  // A rule and a resolved history live on the PC that made them, so Snoozed & ignored and Resolved
  // list only this PC's own findings: a connected PC's evidence carries neither, and its row would
  // read "0 targets need attention" for data that was never shared.
  // ponytail: a connected PC's hidden and resolved findings are reviewed on that PC; list them here
  // only if rules or resolved history are ever shared between PCs.
  const remoteGroups = useMemo(
    () =>
      new Map(
        application?.computers.map((computer) => {
          const evidence = computerEvidence.get(computer.id);
          return [
            computer.id,
            evidence && !localOnlyFilter(filter)
              ? attentionGroups(evidence.snapshot, filter, search)
              : [],
          ] as const;
        }),
      ),
    [application, computerEvidence, filter, search],
  );
  const expansion = useGroupExpansion();
  const rules = useMemo(
    () => new Map((snapshot?.findingRules ?? []).map((rule) => [rule.id, rule])),
    [snapshot?.findingRules],
  );
  const hidden = snapshot ? suppressedCount(snapshot) : 0;
  const selected = findings.find((finding) => finding.id === selectedId);
  const counts = allGroups.reduce(
    (total, group) => ({
      packages: total.packages + group.counts.packages,
      updates: total.updates + group.counts.updates,
      advisories: total.advisories + group.counts.advisories,
      lifecycle: total.lifecycle + group.counts.lifecycle,
      other: total.other + group.counts.other,
      incomplete: total.incomplete + group.counts.incomplete,
    }),
    { packages: 0, updates: 0, advisories: 0, lifecycle: 0, other: 0, incomplete: 0 },
  );
  const tabCounts = {
    all: counts.updates + counts.advisories + counts.lifecycle + counts.other + counts.incomplete,
    new: changes.new,
    updates: counts.updates,
    advisories: counts.advisories,
    lifecycle: counts.lifecycle,
    coverage: counts.incomplete,
    suppressed: hidden,
    resolved: changes.resolved,
  };
  const collected =
    !!snapshot &&
    (snapshot.inventory.evidence.lastAttempt !== null ||
      snapshot.projects.some((project) => project.evidence.lastAttempt !== null));
  return (
    <>
      <PageHeading
        title="Needs attention"
        description="Review updates, advisories, lifecycle findings, and incomplete checks, grouped by your PC and selected projects."
        actions={
          <>
            <ExportButton initialScope={{ kind: "all" }} />
            <RetryFailedButton />
            <ScanButton target="all" />
          </>
        }
      />
      <ScanProgress
        snapshot={snapshot}
        connected={connection === "connected"}
        live
        cancel={<CancelScanButton />}
      />
      {application &&
        !localOnlyFilter(filter) &&
        application.computers.some(
          (computer) =>
            computer.error ||
            !computerEvidence.has(computer.id) ||
            latestEvidence(computer, computerEvidence, unreadableEvidence) === "failed" ||
            remoteGroups.get(computer.id)?.length,
        ) && (
          <section className="setting-section" aria-label="Connected PC attention">
            <h2>Connected PCs</h2>
            <div className="setting-group">
              {application.computers.flatMap((computer) => {
                const remote = remoteGroups.get(computer.id) ?? [];
                const received = computerEvidence.has(computer.id);
                const latest = latestEvidence(computer, computerEvidence, unreadableEvidence);
                if (!remote.length && !computer.error && received && latest !== "failed") return [];
                return (
                  <div className="preference-row" key={computer.id}>
                    <div>
                      <h3>{computer.label}</h3>
                      <p className="muted small">
                        {received
                          ? `${plural(remote.length, "target")} ${remote.length === 1 ? "needs" : "need"} attention${
                              latest === "current"
                                ? ""
                                : ` in earlier evidence; the latest ${latest === "failed" ? "could not be read" : "is being read"}`
                            }`
                          : latest === "none"
                            ? "No evidence received"
                            : latest === "failed"
                              ? "Evidence could not be read"
                              : "Loading evidence…"}{" "}
                        · Last received {timestamp(computer.checkedAt)}
                        {computer.error ? " · Unreachable, evidence retained" : ""}
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      render={
                        <Link to="/computers/$computerId" params={{ computerId: computer.id }} />
                      }
                    >
                      View evidence
                    </Button>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      {!snapshot ? (
        connection === "connecting" ? (
          <WorkspaceSkeleton />
        ) : (
          <EmptyState title="Waiting for your coordinator">
            <p>
              Connect to read saved evidence. Software health cannot be established until a scan
              completes.
            </p>
          </EmptyState>
        )
      ) : !collected && findings.length === 0 && snapshot.projects.length === 0 ? (
        <EmptyState
          title="Your monitoring starts here"
          action={
            <>
              <ScanButton target="pc" label="Scan this PC" />
              <Button
                disabled={connection !== "connected" || pending.has(actionKeys.addProject)}
                onClick={() => setAdding(true)}
              >
                Select project folders
              </Button>
              <Button variant="ghost" render={<Link to="/welcome" />}>
                Open setup checklist
              </Button>
            </>
          }
        >
          <p>
            Collect a read-only inventory of this PC and select the projects you want to monitor. No
            evidence has been collected yet.
          </p>
        </EmptyState>
      ) : (
        <>
          <FindingCounts counts={counts} />
          <div className="monitoring-toolbar">
            <div className="tabs" role="group" aria-label="Filter findings">
              {(
                [
                  "all",
                  "new",
                  "updates",
                  "advisories",
                  "lifecycle",
                  "coverage",
                  "suppressed",
                  "resolved",
                ] as const
              ).map((item) => (
                <Button
                  key={item}
                  variant={filter === item ? "secondary" : "ghost"}
                  size="sm"
                  aria-pressed={filter === item}
                  onClick={() => {
                    void navigate({ search: item === "all" ? {} : { filter: item } });
                  }}
                >
                  {
                    {
                      all: "All findings",
                      new: "New since last scan",
                      updates: "Updates",
                      advisories: "Advisories",
                      lifecycle: "Lifecycle",
                      coverage: "Incomplete checks",
                      suppressed: "Snoozed & ignored",
                      resolved: "Resolved",
                    }[item]
                  }
                  <Badge>{tabCounts[item]}</Badge>
                </Button>
              ))}
            </div>
            <label className="monitoring-search">
              <Search size={14} aria-hidden="true" />
              <span className="sr-only">Search findings and targets</span>
              <Input
                type="search"
                placeholder="Search packages or projects…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          </div>
          <div className="monitoring-summary">
            <span>{plural(groups.length, "target")} shown</span>
            <ExpandCollapseAll ids={groups.map((group) => group.id)} expansion={expansion} />
          </div>
          {activeSelection.length > 0 && (
            <section className="bulk-triage-bar" aria-label="Bulk finding actions">
              <span
                className="bulk-triage-count"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                {plural(activeSelection.length, "finding")} selected
              </span>
              <div className="row-actions">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={bulkBusy || connection !== "connected"}
                  onClick={() => void applyBulkRule(activeSelection, { mode: "snooze", days: 7 })}
                >
                  Snooze 7 days
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={bulkBusy || connection !== "connected"}
                  onClick={() => void applyBulkRule(activeSelection, { mode: "snooze", days: 30 })}
                >
                  Snooze 30 days
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={bulkBusy || connection !== "connected"}
                  onClick={() => void applyBulkRule(activeSelection, { mode: "snooze", days: 90 })}
                >
                  Snooze 90 days
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={bulkBusy || connection !== "connected"}
                  onClick={() => {
                    setBulkIgnoreError(null);
                    setBulkIgnoring([...activeSelection]);
                  }}
                >
                  Ignore…
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={bulkBusy}
                  onClick={() => setTriageIds(EMPTY_SELECTION)}
                >
                  Clear
                </Button>
              </div>
            </section>
          )}
          {groups.length === 0 ? (
            <EmptyState
              title={
                filter === "new" && !search.trim()
                  ? "Nothing new since each target's previous scan"
                  : filter === "resolved" && !search.trim()
                    ? "No resolved findings recorded"
                    : filter === "all" && !search.trim()
                      ? "No recorded findings"
                      : "No findings match this view"
              }
            >
              <p>
                Change your filters to inspect other evidence. Missing or unsupported checks cannot
                establish safety.
              </p>
              {filter === "new" && (
                <p>
                  New means first detected after the target's previous successful scan. Targets last
                  scanned by an older version start comparing at their next successful scan.
                </p>
              )}
              {filter === "resolved" && (
                <p>
                  A finding is listed for 30 days after a successful check stops reporting it.
                  Resolutions from before this version, and on connected PCs, are not listed.
                </p>
              )}
              {filter !== "suppressed" && filter !== "resolved" && hidden > 0 && (
                <p>
                  {plural(hidden, "snoozed or ignored finding")} {hidden === 1 ? "is" : "are"}{" "}
                  hidden; review {hidden === 1 ? "it" : "them"} under Snoozed &amp; ignored.
                </p>
              )}
            </EmptyState>
          ) : (
            <div className="target-groups">
              {groups.map((group) => {
                const packageFindings = group.findings.filter(
                  (finding) => finding.kind !== "coverage",
                );
                const coverageFindings = group.findings.filter(
                  (finding) => finding.kind === "coverage",
                );
                return (
                  <Collapsible
                    key={group.id}
                    className="target-group"
                    open={expansion.isOpen(group.id)}
                    onOpenChange={(open) => expansion.setOpen(group.id, open)}
                  >
                    <div className="target-group-header">
                      <h2 className="target-group-heading">
                        <CollapsibleTrigger className="target-group-trigger">
                          <ChevronDown className="target-chevron" size={15} aria-hidden="true" />
                          <span className="target-group-icon">
                            {group.kind === "pc" ? (
                              <Laptop size={19} aria-hidden="true" />
                            ) : group.project ? (
                              <ProjectBadge project={group.project} />
                            ) : (
                              <Folder size={19} aria-hidden="true" />
                            )}
                          </span>
                          <span className="target-group-title">
                            <strong>{group.kind === "pc" ? "This PC" : group.label}</strong>
                            <span>
                              {group.project
                                ? group.project.packageManager +
                                  " · " +
                                  (group.project.mode === "maintained"
                                    ? "Maintained by me"
                                    : "Watch only")
                                : "Global tools · " + group.label}
                            </span>
                          </span>
                          <span className="target-group-badges">
                            {filter === "resolved" ? (
                              // These findings are gone: live counts would read as open problems.
                              <Badge>{plural(packageFindings.length, "resolved finding")}</Badge>
                            ) : filter === "suppressed" ? (
                              // A rule hides these: live counts would read as open problems.
                              <Badge>
                                {plural(group.findings.length, "snoozed or ignored finding")}
                              </Badge>
                            ) : (
                              <>
                                {group.counts.updates > 0 && (
                                  <Badge tone="info">
                                    {plural(
                                      group.counts.updates,
                                      "update available",
                                      "updates available",
                                    )}
                                  </Badge>
                                )}
                                {group.counts.advisories > 0 && (
                                  <Badge
                                    tone={advisoryTone(
                                      packageFindings.filter(
                                        (finding) => finding.kind === "advisory",
                                      ),
                                    )}
                                  >
                                    {plural(group.counts.advisories, "advisory", "advisories")}
                                  </Badge>
                                )}
                                {group.counts.lifecycle > 0 && (
                                  <Badge
                                    tone={advisoryTone(
                                      packageFindings.filter(
                                        (finding) => finding.kind === "lifecycle",
                                      ),
                                    )}
                                  >
                                    {plural(group.counts.lifecycle, "lifecycle finding")}
                                  </Badge>
                                )}
                              </>
                            )}
                            <EvidenceBadge status={group.evidence.status} />
                            <StaleBadge
                              lastSuccess={group.evidence.lastSuccess}
                              intervalMinutes={
                                group.kind === "pc"
                                  ? snapshot.settings.pcIntervalMinutes
                                  : snapshot.settings.projectIntervalMinutes
                              }
                            />
                            {group.queued && <Badge tone="info">Queued</Badge>}
                          </span>
                          <span className="target-group-time">
                            <Clock3 size={12} aria-hidden="true" />
                            <span>
                              Last success
                              <br />
                              {timestamp(group.evidence.lastSuccess)}
                            </span>
                          </span>
                        </CollapsibleTrigger>
                      </h2>
                      <div className="target-group-actions">
                        <ScanButton
                          compact
                          target={group.kind === "pc" ? "pc" : "projects"}
                          {...(group.project ? { projectId: group.id } : {})}
                          subject={group.kind === "pc" ? "this PC" : group.label}
                        />
                      </div>
                    </div>
                    <CollapsiblePanel className="target-group-panel" hiddenUntilFound>
                      <div className="target-group-body">
                        {group.project && (
                          <div className="group-context">
                            <span className="mono path">{group.project.path}</span>
                            <Link className="text-link" to="/projects">
                              Manage selected projects →
                            </Link>
                          </div>
                        )}
                        {coverageFindings.length > 0 ? (
                          <section className="notice warning group-coverage">
                            <h3>Incomplete checks</h3>
                            {coverageFindings.map((finding) => (
                              <div key={finding.id} data-finding-row={finding.id} tabIndex={-1}>
                                <p>{finding.description}</p>
                                {finding.ruleId !== undefined && rules.get(finding.ruleId) && (
                                  <p>{ruleLabel(rules.get(finding.ruleId)!)}</p>
                                )}
                                <div className="action-row">
                                  <Button
                                    variant="ghost"
                                    size="compact"
                                    onClick={() => setSelectedId(finding.id)}
                                  >
                                    View scan details
                                  </Button>
                                  <RowActions
                                    label={`Snooze options for ${group.kind === "pc" ? "this PC" : group.label} incomplete checks`}
                                  >
                                    <RuleMenuItems
                                      finding={finding}
                                      ignore={setIgnoring}
                                      onRuleApplied={(findingId) => {
                                        const visibleIds = group.findings.map((item) => item.id);
                                        const removedIndex = visibleIds.indexOf(findingId);
                                        if (removedIndex === -1) return;
                                        const remainingIds = visibleIds.filter(
                                          (id) => id !== findingId,
                                        );
                                        window.requestAnimationFrame(() => {
                                          focusNeighborRow(
                                            document,
                                            remainingIds,
                                            removedIndex,
                                            findingId,
                                          );
                                        });
                                      }}
                                    />
                                  </RowActions>
                                </div>
                              </div>
                            ))}
                          </section>
                        ) : group.evidence.errors.length > 0 ? (
                          <section className="notice warning group-coverage">
                            <h3>Incomplete checks</h3>
                            <ul>
                              {group.evidence.errors.map((error) => (
                                <li key={error}>{error}</li>
                              ))}
                            </ul>
                          </section>
                        ) : null}
                        {packageFindings.length > 0 && filter === "resolved" ? (
                          <ResolvedTable
                            key={search}
                            label={group.label + " resolved findings"}
                            findings={packageFindings}
                            resolvedAt={resolvedAt}
                          />
                        ) : packageFindings.length > 0 ? (
                          <FindingsTable
                            key={`${filter}:${search}`}
                            label={group.label + " findings"}
                            findings={packageFindings}
                            project={group.project}
                            retained={findingsRetained(group.evidence.status)}
                            cooldownDays={cooldownDays}
                            rules={rules}
                            selectable={bulkSelectable}
                            selectedIds={activeSelectionSet}
                            onToggleSelect={toggleSelectFinding}
                            onToggleGroup={toggleSelectGroup}
                            select={setSelectedId}
                            ignore={setIgnoring}
                          />
                        ) : coverageFindings.length === 0 && group.evidence.errors.length === 0 ? (
                          <EmptyState
                            level={3}
                            title={
                              group.evidence.status === "not-scanned"
                                ? "No evidence collected for this target"
                                : group.active || group.queued
                                  ? "Collection is in progress"
                                  : "No package findings in this view"
                            }
                          >
                            <p>
                              {group.evidence.status === "not-scanned"
                                ? "Request a read-only scan to inspect supported inputs. No findings have been established yet."
                                : "Review scan coverage and timestamps before drawing a conclusion."}
                            </p>
                          </EmptyState>
                        ) : null}
                        <details className="group-evidence">
                          <summary>Scan evidence & coverage</summary>
                          <Evidence
                            level={3}
                            evidence={group.evidence}
                            {...(group.project
                              ? { inputFingerprint: group.project.inputFingerprint ?? null }
                              : {})}
                          />
                          {group.kind === "pc" && snapshot.inventory.updateEvidence && (
                            <Evidence
                              level={3}
                              evidence={snapshot.inventory.updateEvidence}
                              title="Global tool upgrade checks"
                            />
                          )}
                        </details>
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>
                );
              })}
            </div>
          )}
        </>
      )}
      {selected && <FindingDetails finding={selected} close={() => setSelectedId(null)} />}
      {ignoring && (
        <IgnoreFindingDialog
          finding={ignoring}
          close={() => setIgnoring(null)}
          onIgnored={(findingId) => {
            const visibleIds = groups.flatMap((group) => group.findings.map((item) => item.id));
            const removedIndex = visibleIds.indexOf(findingId);
            if (removedIndex === -1) return;
            const remainingIds = visibleIds.filter((id) => id !== findingId);
            window.requestAnimationFrame(() => {
              focusNeighborRow(document, remainingIds, removedIndex, findingId);
            });
          }}
        />
      )}
      {bulkIgnoring && bulkIgnoring.length > 0 && (
        <BulkIgnoreDialog
          findings={bulkIgnoring}
          saving={bulkBusy}
          error={bulkIgnoreError}
          close={() => {
            setBulkIgnoring(null);
            setBulkIgnoreError(null);
          }}
          onSubmit={(reason) => void applyBulkRule(bulkIgnoring, { mode: "ignore", reason })}
        />
      )}
      {adding && <AddProjectDialog close={() => setAdding(false)} added={() => {}} />}
    </>
  );
}
