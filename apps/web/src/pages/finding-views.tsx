import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Package as PackageIcon } from "lucide-react";
import type { Finding, FindingRule, Project } from "@versionstead/contracts/monitoring";
import { plainText } from "../exports";
import { useMonitoring } from "../monitoring";
import {
  advisoryName,
  findingSummary,
  dayLabel,
  isEffectiveDay,
  plural,
  ruleLabel,
  uniqueRowLabels,
} from "../monitoring-view";
import {
  Button,
  Dialog,
  Evidence,
  FindingBadge,
  Input,
  ReleaseFacts,
  RowActions,
  RowContextMenu,
  safeExternalUrl,
  timestamp,
  useFailure,
  useNow,
} from "../ui";
import { byText, FindingMenuItems, PagedTable, useTableSort } from "./shared";
import { focusNeighborRow } from "../lib/workspace-focus";

export function FindingDetails({ finding, close }: { finding: Finding; close: () => void }) {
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
  const rule = snapshot?.findingRules?.find((item) => item.id === finding.ruleId);
  return (
    <Dialog title="Finding evidence" onClose={close} drawer>
      <FindingBadge finding={finding} cooldownDays={cooldownDays} />
      <h3 className="detail-title">{finding.name}</h3>
      <p>{finding.description}</p>
      <dl className="details-list">
        <dt>Affected target</dt>
        <dd>{finding.subjectLabel}</dd>
        {rule && (
          <>
            <dt>Snoozed or ignored</dt>
            <dd>
              {ruleLabel(rule)}, made {timestamp(rule.createdAt)}
            </dd>
          </>
        )}
        {finding.manifestPath !== undefined && (
          <>
            <dt>Reported for</dt>
            <dd className="mono">{finding.manifestPath}</dd>
          </>
        )}
        <dt>{runtime ? "Declared or installed version" : "Observed version"}</dt>
        <dd className="mono">
          {finding.installedVersion ??
            (finding.manifestPath !== undefined ? "Not reported by the provider" : "Unknown")}
        </dd>
        {runtime ? (
          <>
            <dt>Effective date</dt>
            <dd>
              {/* A day, not a moment: a local-time tooltip would show the evening before west of UTC. */}
              {isEffectiveDay(finding.effectiveDate) ? (
                <time dateTime={finding.effectiveDate}>{dayLabel(finding.effectiveDate)}</time>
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
        {finding.aliases?.length ? (
          <>
            <dt>Also known as</dt>
            <dd className="mono">{finding.aliases.join(", ")}</dd>
          </>
        ) : null}
        {finding.kind === "advisory" && finding.advisoryUrl && (
          <>
            <dt>Other places</dt>
            <dd>
              <Link
                className="text-link"
                to="/find"
                search={{ q: advisoryName(finding.advisoryUrl) }}
              >
                Find everywhere it applies
              </Link>
            </dd>
          </>
        )}
        {finding.cvss && (
          <>
            <dt>CVSS</dt>
            <dd>
              {finding.cvss.score !== undefined && `${finding.cvss.score.toFixed(1)} · `}
              <span className="mono">{finding.cvss.vector}</span>
            </dd>
          </>
        )}
        {finding.knownExploitedSince && (
          <>
            <dt>Known exploited</dt>
            <dd>
              On CISA's list since{" "}
              <time dateTime={finding.knownExploitedSince}>
                {dayLabel(finding.knownExploitedSince)}
              </time>
            </dd>
          </>
        )}
        {finding.advisoryPublishedAt && (
          <>
            <dt>Advisory published</dt>
            <dd>{timestamp(finding.advisoryPublishedAt)}</dd>
          </>
        )}
        {finding.advisoryModifiedAt && (
          <>
            <dt>Advisory last changed</dt>
            <dd>{timestamp(finding.advisoryModifiedAt)}</dd>
          </>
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

export const EMPTY_SELECTION: ReadonlySet<string> = new Set();

export function BulkIgnoreDialog({
  findings,
  saving,
  onSubmit,
  close,
}: {
  findings: readonly Finding[];
  saving: boolean;
  onSubmit: (reason: string, fail: (message: string) => void) => void;
  close: () => void;
}) {
  const [error, fail, clearError] = useFailure();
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
          clearError();
          onSubmit(trimmed, fail);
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

/** What a date field holds for a day here, not in UTC: "2026-11-07". */
const dayValue = (date: Date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");

/** Asks for the day findings come back; `onSubmit` gets the moment that day starts here. */
export function SnoozeUntilDialog({
  findings,
  saving,
  onSubmit,
  close,
}: {
  findings: readonly Finding[];
  saving: boolean;
  onSubmit: (until: string, fail: (message: string) => void) => void;
  close: () => void;
}) {
  const { connection } = useMonitoring();
  const [error, fail, clearError] = useFailure();
  const [day, setDay] = useState("");
  const today = new Date(useNow());
  const [year, month, date] = [today.getFullYear(), today.getMonth(), today.getDate()];
  const what = findings.length === 1 ? findings[0]!.name : plural(findings.length, "finding");
  return (
    <Dialog
      title={`Snooze ${what}?`}
      description={`${findings.length === 1 ? "It leaves" : "They leave"} Needs attention, counts, and notifications until the day you choose begins. Until then, look under Snoozed & ignored.`}
      onClose={close}
      dismissible={!saving}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          clearError();
          // Without a zone, a date and time are read as local time.
          onSubmit(new Date(`${day}T00:00`).toISOString(), fail);
        }}
      >
        <label className="field">
          <span>Snooze until</span>
          <Input
            type="date"
            value={day}
            min={dayValue(new Date(year, month, date + 1))}
            max={dayValue(new Date(year + 1, month, date))}
            required
            onChange={(event) => setDay(event.target.value)}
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
          <Button
            variant="primary"
            type="submit"
            disabled={connection !== "connected" || saving || !day}
          >
            {saving ? "Snoozing…" : "Snooze"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

// Scan progress reaches the page every second. Skipping a re-render unless this table's own findings
// change keeps that cheap, and rows page 200 at a time so opening it has a ceiling. Give it a new
// `key` when the filter or search changes.
export const FindingsTable = memo(
  function FindingsTable({
    label,
    findings,
    project,
    retained,
    cooldownDays,
    rules,
    selectable,
    compact = false,
    selectedIds,
    onToggleSelect,
    onToggleGroup,
    select,
    snoozeUntil,
    ignore,
  }: {
    label: string;
    findings: readonly Finding[];
    project: Project | null;
    retained: boolean;
    cooldownDays: number;
    rules: ReadonlyMap<string, FindingRule>;
    selectable: boolean;
    /** Beside the queue, source and last seen stay in the evidence sheet. */
    compact?: boolean;
    selectedIds: ReadonlySet<string>;
    onToggleSelect: (findingId: string) => void;
    onToggleGroup: (findingIds: readonly string[], checked: boolean) => void;
    select: (findingId: string) => void;
    snoozeUntil: (findings: readonly Finding[]) => void;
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
            {!compact && (
              <>
                <th scope="col">Source</th>
                <th scope="col">Last seen</th>
              </>
            )}
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        }
        rows={findings}
        renderRow={(finding) => {
          const menu = (
            <FindingMenuItems
              finding={finding}
              project={project}
              snoozeUntil={snoozeUntil}
              ignore={ignore}
              onRuleApplied={handleRuleApplied}
            />
          );
          const cells = (
            <tr data-finding-row={finding.id} tabIndex={-1}>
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
                  <span className="table-subtext">Effective {dayLabel(finding.effectiveDate)}</span>
                )}
                {retained && <span className="table-subtext">Previous, unverified</span>}
              </td>
              <td>
                <FindingBadge finding={finding} cooldownDays={cooldownDays} />
                {finding.ruleId !== undefined && rules.get(finding.ruleId) && (
                  <span className="table-subtext">
                    {ruleLabel(rules.get(finding.ruleId)!)}, made{" "}
                    {timestamp(rules.get(finding.ruleId)!.createdAt)}
                  </span>
                )}
              </td>
              {!compact && (
                <>
                  <td className="muted">{finding.source}</td>
                  <td className="muted">{timestamp(finding.lastSeenAt)}</td>
                </>
              )}
              <td>
                <RowActions label={`Actions for ${names.get(finding.id)}`}>{menu}</RowActions>
              </td>
            </tr>
          );
          return <RowContextMenu key={finding.id} row={cells} items={menu} />;
        }}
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
    previous.compact === next.compact &&
    previous.selectedIds === next.selectedIds &&
    previous.onToggleSelect === next.onToggleSelect &&
    previous.onToggleGroup === next.onToggleGroup &&
    previous.select === next.select &&
    previous.snoozeUntil === next.snoozeUntil &&
    previous.ignore === next.ignore &&
    sameFindings(previous.findings, next.findings),
);

/** Findings a later successful check stopped reporting, with when; read-only. */
export function ResolvedTable({
  label,
  findings,
  resolvedAt,
}: {
  label: string;
  findings: readonly Finding[];
  resolvedAt: ReadonlyMap<string, string>;
}) {
  const sorts = useMemo(
    () => ({
      "Affected package": byText((finding: Finding) => finding.name),
      Resolved: byText((finding: Finding) => resolvedAt.get(finding.id) ?? ""),
    }),
    [resolvedAt],
  );
  const sort = useTableSort(`resolved.${label}`, findings, sorts);
  return (
    <PagedTable
      label={label}
      head={
        <tr>
          {sort.th("Affected package")}
          <th scope="col">Version evidence</th>
          <th scope="col">Reported as</th>
          {sort.th("Resolved")}
        </tr>
      }
      rows={sort.rows}
      renderRow={(finding) => {
        const advisory = finding.kind === "advisory" && safeExternalUrl(finding.advisoryUrl);
        return (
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
            <td>
              {findingSummary(finding)}
              {advisory && (
                <>
                  {" · "}
                  <a className="text-link" href={advisory} target="_blank" rel="noreferrer">
                    {advisoryName(advisory)}
                  </a>
                </>
              )}
            </td>
            <td className="muted">{timestamp(resolvedAt.get(finding.id) ?? null)}</td>
          </tr>
        );
      }}
    />
  );
}
