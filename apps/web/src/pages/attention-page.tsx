import { useCallback, useDeferredValue, useMemo, useRef, useState } from "react";
import { ArrowUp, CalendarClock, ChevronRight, CircleDashed, Info, Search } from "lucide-react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  decodeAcceptedResponse,
  decodeFindingRule,
  decodeMonitoringSettings,
  type Finding,
} from "@versionstead/contracts/monitoring";
import {
  attentionQueue,
  gapSummary,
  hiddenBy,
  knownExploited,
  majorUpdates,
  onlyStale,
  type FindingSection,
  type PackageItem,
} from "../attention-queue";
import { usePlaceState } from "../lib/place-state";
import { RequestError, request, useMonitoring, useScanTargetsSnapshot } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import { useApplication } from "../application";
import { latestEvidence } from "../computer-evidence";
import { AddProjectDialog } from "../add-project";
import { ToolIcon } from "../components/tool-icons";
import {
  attentionGroups,
  findingTrends,
  findingsRetained,
  findingTotal,
  localOnlyFilter,
  newestDetection,
  plural,
  suppressedCount,
  uniqueRowLabels,
  type AttentionFilter,
  type AttentionGroup,
} from "../monitoring-view";
import { toast } from "../components/ui/toast";
import { undoToast } from "../undo";
import {
  Badge,
  Button,
  ConfirmDialog,
  copyText,
  EmptyState,
  Input,
  PageHeading,
  ScanProgress,
  timestamp,
  useFailure,
  useNow,
} from "../ui";
import {
  FindingSections,
  GapDetail,
  PackageDetail,
  PackageRowMenu,
  TargetIcon,
} from "./attention-detail";
import {
  BulkIgnoreDialog,
  EMPTY_SELECTION,
  FindingDetails,
  ResolvedTable,
  SnoozeUntilDialog,
} from "./finding-views";
import {
  CancelScanButton,
  ExportButton,
  IgnoreFindingDialog,
  PatternRules,
  RetryFailedButton,
  ScanButton,
  SelectControl,
  WorkspaceSkeleton,
} from "./shared";
import { Severity, SplitGroup, SplitRow, SplitView, useSplitView } from "./split-view";
import { focusNeighborRow } from "../lib/workspace-focus";

const indirectLimit = 5;
const gapKey = (group: Pick<AttentionGroup, "id">) => `gap:${group.id}`;
const queueKind = (filter: AttentionFilter) =>
  filter === "updates" || filter === "advisories" || filter === "lifecycle" || filter === "coverage"
    ? filter
    : null;
const chevron = <ChevronRight className="split-chevron" aria-hidden="true" />;
const sectionNotes = {
  updates: "Newer releases with no advisory behind them. Copy a command from a row's menu.",
  lifecycle: "Runtimes near or past end of support, and packages their publisher deprecated.",
  other: "Reported by a newer Versionstead than this one.",
} as const;

/** "Node.js, Electron and 3 more" */
function findingNames(sections: readonly FindingSection[]): string {
  const names = [
    ...new Set(sections.flatMap(({ findings }) => findings.map((finding) => finding.name))),
  ];
  return names.length > 3
    ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`
    : names.join(", ");
}

export function Attention() {
  const { connection, pending, refresh, mutate } = useMonitoring();
  const now = useNow();
  const snapshot = useScanTargetsSnapshot();
  const { snapshot: application, computerEvidence, unreadableEvidence } = useApplication();
  const { filter = "all", finding: linked } = useSearch({ from: "/" });
  const navigate = useNavigate({ from: "/" });
  const [query, setQuery] = usePlaceState("attention.query", "");
  const search = useDeferredValue(query);
  const searching = search.trim() !== "";
  const [targetId, setTargetId] = usePlaceState("attention.target", "all");
  const [selection, setSelection] = usePlaceState("attention.selection", { key: "", index: 0 });
  const [showAll, setShowAll] = usePlaceState("attention.all", false);
  const page = useRef<HTMLDivElement>(null);
  // Updates, Advisories, Lifecycle, and Incomplete checks are links into the open queue.
  const kind = queueKind(filter);
  const view = kind ? "all" : filter;
  const [shownKind, setShownKind] = useState(kind);
  const split = useSplitView(kind !== null);
  if (kind !== shownKind) {
    setShownKind(kind);
    if (kind) split.setOpen(true);
  }
  // A notification's link names the finding to open; one that is gone by then opens nothing.
  const [selectedId, setSelectedId] = useState<string | null>(linked ?? null);
  const [opened, setOpened] = useState(linked);
  if (linked !== opened) {
    setOpened(linked);
    if (linked) setSelectedId(linked);
  }
  const [ignoring, setIgnoring] = useState<Finding | null>(null);
  const [adding, setAdding] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, failRestore, clearRestoreError] = useFailure();
  const [triageIds, setTriageIds] = useState<ReadonlySet<string>>(EMPTY_SELECTION);
  // Frozen snapshots of the findings a dialog opened for, so background pushes cannot mutate them mid-save.
  const [bulkIgnoring, setBulkIgnoring] = useState<readonly Finding[] | null>(null);
  const [snoozing, setSnoozing] = useState<readonly Finding[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const findings = snapshot?.findings ?? [];
  const cooldownDays = snapshot?.settings.releaseCooldownDays ?? 3;
  const trends = snapshot ? findingTrends(snapshot, now) : [];
  // These tabs count what they list, from the same views.
  const changes = useMemo(() => {
    if (!snapshot) return { new: 0, resolved: 0 };
    const total = (change: "new" | "resolved") =>
      findingTotal(
        attentionGroups(snapshot, change).flatMap((group) => group.findings),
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
  const target =
    targetId === snapshot?.device.id || snapshot?.projects.some((item) => item.id === targetId)
      ? targetId
      : "all";
  const groups = useMemo(
    () =>
      snapshot
        ? attentionGroups(snapshot, view, search, now).filter(
            (group) => target === "all" || group.id === target,
          )
        : [],
    [snapshot, view, search, target, now],
  );
  const bulkSelectable = !localOnlyFilter(view);
  // What Snoozed & ignored lists now, under the search and target chosen, and the rules behind it.
  const hiddenShown =
    view === "suppressed"
      ? groups.flatMap((group) => group.findings.filter((finding) => finding.ruleId !== undefined))
      : [];
  const hiddenRules = [...new Set(hiddenShown.map((finding) => finding.ruleId!))];
  const queue = useMemo(
    () => attentionQueue(bulkSelectable ? groups : [], view === "all" && !searching),
    [bulkSelectable, groups, view, searching],
  );
  const selectableFindings = useMemo(
    () =>
      bulkSelectable
        ? groups.flatMap((group) => group.findings.filter((finding) => finding.kind !== "coverage"))
        : [],
    [bulkSelectable, groups],
  );
  // A rule hides an advisory in every installed version, so what the owner is told counts those.
  const hiddenByRules = (targets: readonly Finding[]) =>
    hiddenBy(
      targets,
      groups.flatMap((group) => group.findings.filter((finding) => finding.ruleId === undefined)),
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
  // The commands of every selected package by target, each once, in the order the list shows them.
  const selectedCommands = new Map<string, Set<string>>();
  for (const item of [...queue.fixable, ...queue.unresolved, ...queue.indirect]) {
    if (!item.fix || !item.ruleTargets.some((finding) => activeSelectionSet.has(finding.id)))
      continue;
    const commands = selectedCommands.get(item.subjectLabel) ?? new Set();
    for (const { command } of item.fix.commands) commands.add(command);
    if (commands.size > 0) selectedCommands.set(item.subjectLabel, commands);
  }
  const commandCount = [...selectedCommands.values()].reduce((sum, set) => sum + set.size, 0);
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
  /** The rows on screen, in order; a package row stands for one finding per advisory. */
  const visibleRows = () =>
    [...(page.current?.querySelectorAll<HTMLElement>("[data-finding-row]") ?? [])].flatMap(
      (row) => row.dataset.findingRow ?? [],
    );
  const recoverFocus = (
    rows: readonly string[],
    removed: (row: string) => boolean,
    only?: string,
  ) => {
    const index = rows.findIndex(removed);
    if (index === -1 && only !== undefined) return;
    window.requestAnimationFrame(() => {
      // Every row is still here, so only focus that was lost needs a place.
      if (index === -1 && document.activeElement !== document.body) return;
      focusNeighborRow(
        page.current,
        rows.filter((row) => !removed(row)),
        Math.max(0, index),
        only,
      );
      // In a narrow window the queue is hidden beside its detail and cannot take focus.
      if (document.activeElement === document.body)
        split.detail.current?.focus({ preventScroll: true });
    });
  };
  const applyBulkRule = async (
    targets: readonly Finding[],
    payload:
      | { mode: "snooze"; days: 7 | 30 | 90 }
      | { mode: "snooze"; until: string }
      | { mode: "ignore"; reason: string },
    /** Shows a complete failure in the dialog that asked, while it is open. */
    fail?: (message: string) => void,
  ) => {
    if (targets.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    // Counted before the rules exist: afterwards the hidden findings have left this list.
    const hiddenCount = (ids: Iterable<string>) => {
      const chosen = new Set(ids);
      return hiddenByRules(targets.filter((finding) => chosen.has(finding.id))).length;
    };
    const rows = visibleRows();
    const rowFindings = new Map([
      ...[...queue.fixable, ...queue.unresolved, ...queue.indirect].map(
        (item) => [item.key, item.ruleTargets.map((finding) => finding.id)] as const,
      ),
      ...queue.incomplete.map(
        (group) =>
          [
            gapKey(group),
            group.findings.flatMap((item) => (item.kind === "coverage" ? item.id : [])),
          ] as const,
      ),
    ]);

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
      setTriageIds((previous) => {
        const next = new Set([...previous].filter((id) => !succeededIds.has(id)));
        return next.size === 0 ? EMPTY_SELECTION : next;
      });
      if (succeededIds.size > 0 || unauthorized) await refresh();
      if (succeededIds.size === 0) {
        if (unauthorized) {
          setBulkIgnoring(null);
          setSnoozing(null);
          return;
        }
        const message = firstError ?? "Selected findings could not be updated.";
        if (fail) fail(message);
        else toast.add({ id: "action-feedback", title: message, type: "error" });
        return;
      }
      setBulkIgnoring(null);
      setSnoozing(null);
      recoverFocus(rows, (row) => {
        const ids = rowFindings.get(row) ?? [row];
        // A target listed only as stale has no findings to hide, so its row stays.
        return ids.length > 0 && ids.every((id) => succeededIds.has(id));
      });
      const verb = payload.mode === "snooze" ? "snoozed" : "ignored";
      undoToast({
        id: `bulk-finding-rule-${Date.now()}-${undoRuleIds[0]}`,
        title:
          failedIds.length > 0
            ? `${plural(hiddenCount(succeededIds), "finding")} ${verb}; ${plural(hiddenCount(failedIds), "finding")} failed.${firstError ? ` ${firstError}` : ""}`
            : `${plural(hiddenCount(succeededIds), "finding")} ${verb}. Listed under Snoozed & ignored.`,
        type: failedIds.length > 0 ? "warning" : "success",
        timeout: 6000,
        undo: () => {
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
                  : `${payload.mode === "snooze" ? "Snooze" : "Ignore"} undone for ${plural(hiddenCount(succeededIds), "finding")}.`,
              type: undoFailed > 0 ? "warning" : "success",
            });
          })();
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
  const rules = useMemo(
    () => new Map((snapshot?.findingRules ?? []).map((rule) => [rule.id, rule])),
    [snapshot?.findingRules],
  );
  const projectLabels = uniqueRowLabels(
    snapshot?.projects ?? [],
    (project) => project.name,
    (project) => project.id,
  );
  const hidden = snapshot ? suppressedCount(snapshot) : 0;
  const reviewedAt = snapshot?.settings.reviewedAt;
  const newest = newestDetection(findings);
  const markAllSeen = async () => {
    const saved = await mutate(
      "/api/settings",
      { reviewedAt: newest },
      decodeMonitoringSettings,
      "Marked all findings as seen.",
      "PATCH",
      { key: actionKeys.setting("reviewedAt") },
    );
    // The button leaves with the last new finding, so focus moves to the tab it belongs to.
    if (saved) page.current?.querySelector<HTMLElement>('.tabs [aria-pressed="true"]')?.focus();
  };
  const selected = findings.find((finding) => finding.id === selectedId);
  const queueRows = [
    ...queue.fixable.map((item) => item.key),
    ...queue.unresolved.map((item) => item.key),
    ...queue.indirect.map((item) => item.key),
    ...(["updates", "lifecycle", "other"] as const).filter((key) => queue[key].length > 0),
    ...queue.incomplete.map(gapKey),
  ];
  // A row that leaves hands over to the one now in its place. A link to a kind with nothing in it
  // says so, instead of showing something else.
  const kept = queueRows.includes(selection.key)
    ? selection.key
    : (queueRows[Math.min(selection.index, queueRows.length - 1)] ?? null);
  const firstOf = {
    updates: queueRows.find((key) => key === "updates"),
    lifecycle: queueRows.find((key) => key === "lifecycle"),
    advisories: queueRows.find((key) => key.startsWith("package:")),
    coverage: queueRows.find((key) => key.startsWith("gap:")),
  };
  const current = kind ? (firstOf[kind] ?? null) : kept;
  const choose = (key: string) => {
    setSelection({ key, index: queueRows.indexOf(key) });
    if (kind) void navigate({ search: {} });
    split.show();
  };
  const packages = [...queue.fixable, ...queue.unresolved, ...queue.indirect];
  const currentPackage = packages.find((item) => item.key === current);
  const currentGap = queue.incomplete.find((group) => gapKey(group) === current);
  const currentSection =
    current === "updates" || current === "lifecycle" || current === "other" ? current : null;
  const table = {
    cooldownDays,
    rules,
    selectable: bulkSelectable,
    selectedIds: activeSelectionSet,
    onToggleSelect: toggleSelectFinding,
    onToggleGroup: toggleSelectGroup,
    select: setSelectedId,
    snoozeUntil: setSnoozing,
    ignore: setIgnoring,
  };
  const updateCount = queue.updates.reduce((total, { group }) => total + group.counts.updates, 0);
  const majorCount = majorUpdates(queue.updates);
  const lifecycleCount = queue.lifecycle.reduce(
    (total, { group }) => total + group.counts.lifecycle,
    0,
  );
  const otherCount = queue.other.reduce((total, { group }) => total + group.counts.other, 0);
  // A selected row never hides behind Show more.
  const indirectOpen =
    showAll ||
    searching ||
    queue.indirect.findIndex((item) => item.key === current) >= indirectLimit;
  const packageRow = (item: PackageItem) => {
    const ids = item.ruleTargets.map((finding) => finding.id);
    return (
      <SplitRow
        key={item.key}
        current={item.key === current}
        onSelect={() => choose(item.key)}
        icon={<ToolIcon item={{ name: item.name, packageId: item.packageName ?? item.name }} />}
        title={item.name}
        detail={item.subjectLabel}
        trailing={
          <>
            {knownExploited(item) && <Badge tone="error">Known exploited</Badge>}
            <Severity severity={item.advisories[0]!.severity} />
            <span className="split-row-detail">
              {plural(item.advisories.length, "advisory", "advisories")}
            </span>
          </>
        }
        select={{
          label: `Select ${item.name} in ${item.subjectLabel}`,
          checked: ids.every((id) => activeSelectionSet.has(id)),
          onChange: (checked) => toggleSelectGroup(ids, checked),
        }}
        menu={
          <PackageRowMenu
            item={item}
            busy={bulkBusy}
            snooze={(targets, days) => void applyBulkRule(targets, { mode: "snooze", days })}
            snoozeUntil={setSnoozing}
            ignore={setBulkIgnoring}
          />
        }
        rowProps={{ "data-finding-row": item.key }}
      />
    );
  };
  const collected =
    !!snapshot &&
    (snapshot.inventory.evidence.lastAttempt !== null ||
      snapshot.projects.some((project) => project.evidence.lastAttempt !== null));
  return (
    <div ref={page}>
      <PageHeading
        title="Needs attention"
        description="What you can fix now, what can wait, and what was not checked."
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
                        {/* The reason itself, which already says the evidence is kept: a PC that ended the pairing is not unreachable. */}
                        {computer.error ? ` · ${computer.error}` : ""}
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
          <div className="monitoring-toolbar">
            <div className="tabs" role="group" aria-label="Filter findings">
              {(
                [
                  ["all", "Open", null],
                  ["new", "New", changes.new],
                  ["suppressed", "Snoozed & ignored", hidden],
                  ["resolved", "Resolved", changes.resolved],
                ] as const
              ).map(([item, label, count]) => (
                <Button
                  key={item}
                  variant={view === item ? "secondary" : "ghost"}
                  size="sm"
                  aria-pressed={view === item}
                  onClick={() => {
                    if (item !== view) split.setOpen(false);
                    void navigate({ search: item === "all" ? {} : { filter: item } });
                  }}
                >
                  {label}
                  {count !== null && <Badge>{count}</Badge>}
                </Button>
              ))}
            </div>
            <div className="toolbar-filters">
              {/* It covers every finding, so it is offered only while every new one is listed. */}
              {view === "new" && changes.new > 0 && target === "all" && !searching && newest && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    connection !== "connected" || pending.has(actionKeys.setting("reviewedAt"))
                  }
                  onClick={() => void markAllSeen()}
                >
                  Mark all as seen
                </Button>
              )}
              <SelectControl
                label="Show findings for"
                value={target}
                items={[
                  { value: "all", label: "All targets" },
                  { value: snapshot.device.id, label: "This PC" },
                  ...snapshot.projects.map((project) => ({
                    value: project.id,
                    label: projectLabels.get(project.id) ?? project.name,
                  })),
                ]}
                onChange={setTargetId}
              />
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
          </div>
          {view === "suppressed" && <PatternRules />}
          {hiddenShown.length > 1 && (
            <div className="row-actions">
              <Button
                size="sm"
                variant="outline"
                disabled={connection !== "connected"}
                onClick={() => {
                  clearRestoreError();
                  setRestoring(true);
                }}
              >
                Bring all {hiddenShown.length} back
              </Button>
            </div>
          )}
          {view === "resolved" && trends.some((trend) => trend.opened || trend.resolved) && (
            <section className="notice group-coverage" aria-label="Trends">
              <strong>Trends</strong>
              <ul>
                {trends.map((trend) => (
                  <li key={trend.days}>
                    Last {trend.days} days: {trend.opened || "none"} opened,{" "}
                    {trend.resolved || "none"} resolved.
                    {trend.fix && ` Typical time to fix: ${trend.fix}.`}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {activeSelection.length > 0 && (
            <section className="bulk-triage-bar" aria-label="Bulk finding actions">
              <span
                className="bulk-triage-count"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                {plural(hiddenByRules(activeSelection).length, "finding")} selected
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
                  onClick={() => setSnoozing(activeSelection)}
                >
                  Snooze until…
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={bulkBusy || connection !== "connected"}
                  onClick={() => setBulkIgnoring(activeSelection)}
                >
                  Ignore…
                </Button>
                {commandCount > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void copyText(
                        // Projects have their own folders, so each one's commands sit under a comment naming it.
                        [...selectedCommands]
                          .flatMap(([label, commands]) => [
                            ...(selectedCommands.size > 1 ? [`# ${label}`] : []),
                            ...commands,
                          ])
                          .join("\n"),
                        commandCount === 1 ? "Upgrade command copied." : "Upgrade commands copied.",
                      )
                    }
                  >
                    Copy {plural(commandCount, "command")}
                  </Button>
                )}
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
          {(bulkSelectable ? queueRows.length === 0 && kind === null : groups.length === 0) ? (
            <EmptyState
              title={
                searching || target !== "all"
                  ? "No findings match this view"
                  : groups.length > 0
                    ? "Collection is in progress"
                    : view === "new"
                      ? reviewedAt
                        ? "Nothing new since you last marked findings as seen"
                        : "Nothing new since each target's previous scan"
                      : view === "resolved"
                        ? "No resolved findings recorded"
                        : "No recorded findings"
              }
            >
              <p>
                Change your filters to inspect other evidence. Missing or unsupported checks cannot
                establish safety.
              </p>
              {view === "new" &&
                (reviewedAt ? (
                  <p>
                    You marked everything detected up to {timestamp(reviewedAt)} as seen. Anything
                    found after that is listed here until you mark it too, except what a target's
                    first scan finds: that is its starting point.
                  </p>
                ) : (
                  <p>
                    New means first detected after the target's previous successful scan. A target's
                    first scan is its starting point, so what it finds is not listed as new. Targets
                    last scanned by an older version start comparing at their next successful scan.
                  </p>
                ))}
              {view === "resolved" && (
                <p>
                  A finding is listed for 30 days after a successful check stops reporting it.
                  Resolutions from before this version, and on connected PCs, are not listed.
                </p>
              )}
              {bulkSelectable && hidden > 0 && (
                <p>
                  {plural(hidden, "snoozed or ignored finding")} {hidden === 1 ? "is" : "are"}{" "}
                  hidden; review {hidden === 1 ? "it" : "them"} under Snoozed &amp; ignored.
                </p>
              )}
            </EmptyState>
          ) : bulkSelectable ? (
            <SplitView
              view={split}
              listLabel="Findings"
              detailLabel="Selected finding"
              back="All findings"
              list={
                <>
                  {queue.fixable.length > 0 && (
                    <SplitGroup
                      title="Fix now"
                      count={queue.fixable.length}
                      note="You can update these yourself"
                    >
                      {queue.fixable.map(packageRow)}
                    </SplitGroup>
                  )}
                  {queue.unresolved.length > 0 && (
                    <SplitGroup
                      title="No direct fix"
                      count={queue.unresolved.length}
                      note="No update command to offer"
                    >
                      {queue.unresolved.map(packageRow)}
                    </SplitGroup>
                  )}
                  {queue.indirect.length > 0 && (
                    <SplitGroup
                      title="Indirect"
                      count={queue.indirect.length}
                      note="Another package brings these in"
                    >
                      {(indirectOpen ? queue.indirect : queue.indirect.slice(0, indirectLimit)).map(
                        packageRow,
                      )}
                      {queue.indirect.length > indirectLimit && (showAll || !indirectOpen) && (
                        <button
                          type="button"
                          className="text-link split-more"
                          aria-expanded={showAll}
                          onClick={() => setShowAll(!showAll)}
                        >
                          {showAll
                            ? "Show fewer"
                            : `Show ${queue.indirect.length - indirectLimit} more`}
                        </button>
                      )}
                    </SplitGroup>
                  )}
                  {(updateCount > 0 || lifecycleCount > 0 || otherCount > 0) && (
                    <SplitGroup title="Later">
                      {updateCount > 0 && (
                        <SplitRow
                          current={current === "updates"}
                          onSelect={() => choose("updates")}
                          icon={<ArrowUp className="split-glyph" aria-hidden="true" />}
                          title={plural(updateCount, "routine update")}
                          detail={
                            majorCount
                              ? `${majorCount} ${majorCount === 1 ? "is a major version" : "are major versions"}`
                              : "None is a major version"
                          }
                          trailing={chevron}
                        />
                      )}
                      {lifecycleCount > 0 && (
                        <SplitRow
                          current={current === "lifecycle"}
                          onSelect={() => choose("lifecycle")}
                          icon={<CalendarClock className="split-glyph" aria-hidden="true" />}
                          title={plural(lifecycleCount, "lifecycle notice")}
                          detail={findingNames(queue.lifecycle)}
                          trailing={chevron}
                        />
                      )}
                      {otherCount > 0 && (
                        <SplitRow
                          current={current === "other"}
                          onSelect={() => choose("other")}
                          icon={<Info className="split-glyph" aria-hidden="true" />}
                          title={plural(otherCount, "other finding")}
                          detail={findingNames(queue.other)}
                          trailing={chevron}
                        />
                      )}
                    </SplitGroup>
                  )}
                  {queue.incomplete.length > 0 && (
                    <SplitGroup
                      title="Not checked"
                      count={queue.incomplete.length}
                      note="Could hide a problem"
                    >
                      {queue.incomplete.map((group) => (
                        <SplitRow
                          key={group.id}
                          current={gapKey(group) === current}
                          onSelect={() => choose(gapKey(group))}
                          icon={<CircleDashed className="split-glyph" aria-hidden="true" />}
                          title={group.kind === "pc" ? "This PC" : group.label}
                          detail={
                            onlyStale(group) ? (
                              <>Last checked {timestamp(group.evidence.lastSuccess)}</>
                            ) : (
                              gapSummary(group)
                            )
                          }
                          trailing={chevron}
                          rowProps={{ "data-finding-row": gapKey(group) }}
                        />
                      ))}
                    </SplitGroup>
                  )}
                </>
              }
            >
              {currentPackage ? (
                <PackageDetail
                  key={currentPackage.key}
                  item={currentPackage}
                  checkedAt={
                    groups.find((group) => group.id === currentPackage.subjectId)?.evidence
                      .lastSuccess ?? null
                  }
                  alsoIn={packages.filter(
                    (item) => item.name === currentPackage.name && item !== currentPackage,
                  )}
                  busy={bulkBusy}
                  openPackage={choose}
                  openFinding={setSelectedId}
                  snooze={(targets, days) => void applyBulkRule(targets, { mode: "snooze", days })}
                  snoozeUntil={setSnoozing}
                  ignore={setBulkIgnoring}
                />
              ) : currentGap ? (
                <GapDetail
                  key={currentGap.id}
                  group={currentGap}
                  snoozeUntil={setSnoozing}
                  ignore={setIgnoring}
                  openFinding={setSelectedId}
                  onRuleApplied={() =>
                    recoverFocus(visibleRows(), (row) => row === gapKey(currentGap))
                  }
                />
              ) : currentSection ? (
                <>
                  <div className="split-detail-head">
                    <div>
                      <h2>
                        {
                          {
                            updates: "Routine updates",
                            lifecycle: "Lifecycle notices",
                            other: "Other findings",
                          }[currentSection]
                        }
                      </h2>
                      <p className="muted">{sectionNotes[currentSection]}</p>
                    </div>
                  </div>
                  <FindingSections
                    key={currentSection}
                    sections={queue[currentSection]}
                    tableKey={`${view}:${search}`}
                    compact
                    retained={(group) =>
                      findingsRetained(
                        (currentSection === "updates" && group.kind === "pc"
                          ? (snapshot.inventory.updateEvidence ?? group.evidence)
                          : group.evidence
                        ).status,
                      )
                    }
                    {...table}
                  />
                </>
              ) : (
                kind && (
                  <EmptyState
                    title={
                      {
                        updates: "No updates in recorded evidence",
                        advisories: "No advisories in recorded evidence",
                        lifecycle: "No lifecycle notices in recorded evidence",
                        coverage: "No incomplete checks recorded",
                      }[kind]
                    }
                  >
                    <p>Missing or unsupported checks cannot establish safety.</p>
                  </EmptyState>
                )
              )}
            </SplitView>
          ) : view === "resolved" ? (
            groups.map((group) => (
              <section className="finding-section finding-card" key={group.id}>
                <div className="finding-section-head">
                  <TargetIcon group={group} />
                  <h2>{group.kind === "pc" ? "This PC" : group.label}</h2>
                  <Badge>{plural(group.findings.length, "resolved finding")}</Badge>
                </div>
                <ResolvedTable
                  key={search}
                  label={`${group.label} resolved findings`}
                  findings={group.findings}
                  resolvedAt={resolvedAt}
                />
              </section>
            ))
          ) : (
            <FindingSections
              sections={groups.map((group) => ({ group, findings: group.findings }))}
              tableKey={`${view}:${search}`}
              level={2}
              retained={(group) => findingsRetained(group.evidence.status)}
              {...table}
            />
          )}
        </>
      )}
      {selected && <FindingDetails finding={selected} close={() => setSelectedId(null)} />}
      {ignoring && (
        <IgnoreFindingDialog
          finding={ignoring}
          close={() => setIgnoring(null)}
          onIgnored={(findingId) => {
            recoverFocus(visibleRows(), (row) => row === findingId, findingId);
          }}
        />
      )}
      {bulkIgnoring && bulkIgnoring.length > 0 && (
        <BulkIgnoreDialog
          findings={hiddenByRules(bulkIgnoring)}
          saving={bulkBusy}
          close={() => {
            setBulkIgnoring(null);
          }}
          onSubmit={(reason, fail) =>
            void applyBulkRule(bulkIgnoring, { mode: "ignore", reason }, fail)
          }
        />
      )}
      {snoozing && (
        <SnoozeUntilDialog
          findings={snoozing}
          saving={bulkBusy}
          close={() => {
            setSnoozing(null);
          }}
          onSubmit={(until, fail) => void applyBulkRule(snoozing, { mode: "snooze", until }, fail)}
        />
      )}
      {restoring && (
        <ConfirmDialog
          title={`Bring ${plural(hiddenShown.length, "finding")} back?`}
          description={`${plural(hiddenRules.length, "rule")} that ${hiddenRules.length === 1 ? "snoozes or ignores" : "snooze or ignore"} them ${hiddenRules.length === 1 ? "is" : "are"} removed, with any reason given. A rule by pattern stops hiding everything it covers, listed here or not.`}
          confirmLabel="Bring back"
          pending={pending.has(actionKeys.findingRule("all"))}
          error={restoreError}
          onClose={() => setRestoring(false)}
          onConfirm={() => {
            clearRestoreError();
            void mutate(
              "/api/findings/rules",
              { ids: hiddenRules },
              decodeAcceptedResponse,
              `${plural(hiddenShown.length, "finding")} ${hiddenShown.length === 1 ? "is" : "are"} back in Needs attention.`,
              "DELETE",
              { key: actionKeys.findingRule("all"), onError: failRestore },
            ).then((result) => {
              if (result) setRestoring(false);
            });
          }}
        />
      )}
      {adding && <AddProjectDialog close={() => setAdding(false)} added={() => {}} />}
    </div>
  );
}
