import { useState } from "react";
import { flushSync } from "react-dom";
import { LogIn } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { decodeMonitoringSettings } from "@versionstead/contracts/monitoring";
import type { MonitoringSnapshot } from "@versionstead/contracts/monitoring";
import { useLiveMonitoringSnapshot, useMonitoring } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import { Switch } from "../components/ui/switch";
import {
  deliveryStatus,
  notificationHistory,
  silentHostNote,
  lifecycleNote,
  lifecycleRows,
  plural,
  backgroundSetup,
  scanDuration,
} from "../monitoring-view";
import {
  Badge,
  Button,
  CommandBlock,
  EmptyState,
  EvidenceBadge,
  PageHeading,
  ScanProgress,
  timestamp,
  useNow,
} from "../ui";
import {
  CancelScanButton,
  byText,
  intervalOptions,
  PagedTable,
  ScanButton,
  SelectControl,
  useTableSort,
  WorkspaceSkeleton,
} from "./shared";
import { filterScans, scanFindings, scanTargets, uncheckedScan } from "../scan-timeline";
import { ScanTimeline } from "./scan-timeline-view";
import { useLoginItem } from "../login-item";
import { useApplication } from "../application";

export function Service() {
  const { connection, pending, refreshing, refresh, mutate } = useMonitoring();
  const snapshot = useLiveMonitoringSnapshot();
  const now = useNow();
  const [shown, setShown] = useState<ScansShown>({ target: "all", result: "any" });
  const [openAtLogin] = useLoginItem();
  const { snapshot: application } = useApplication();
  if (!snapshot)
    return (
      <>
        <PageHeading
          title="Background service"
          description="When scans run, how they ended, and what starts them."
          actions={
            <Button
              disabled={refreshing}
              onClick={() => {
                void refresh();
              }}
            >
              Retry connection
            </Button>
          }
        />
        {connection === "connecting" ? (
          <WorkspaceSkeleton rows={2} />
        ) : (
          <EmptyState title="Coordinator health unknown">
            <p>
              Connect before changing monitoring schedules. A disconnected UI cannot establish
              whether background work is running.
            </p>
          </EmptyState>
        )}
      </>
    );
  const settings = snapshot.settings;
  const connected = connection === "connected";
  const delivery = deliveryStatus(snapshot);
  const announced = notificationHistory(snapshot);
  const silent = silentHostNote(
    snapshot.runtime.host,
    openAtLogin,
    application?.outbound?.configured === true,
  );
  // Each setting waits only for its own save, so changing one never holds back another.
  const changeSetting = (field: string, value: boolean | number, message: string) => {
    void mutate("/api/settings", { [field]: value }, decodeMonitoringSettings, message, "PATCH", {
      key: actionKeys.setting(field),
    });
  };
  const unavailable = (field: string) => !connected || pending.has(actionKeys.setting(field));
  // The host's platform decides what startup and sign-out can mean; only the desktop has a tray.
  const platform = snapshot.runtime.platform;
  const setup = backgroundSetup(platform, snapshot.runtime.packaged === true);
  const boot = snapshot.runtime.host === "boot-task";
  const last = snapshot.history[0];
  const next = snapshot.runtime.nextScanAt;
  return (
    <>
      <PageHeading
        title="Background service"
        description="When scans run, how they ended, and what starts them."
        actions={
          <>
            <Button
              size="sm"
              disabled={unavailable("paused")}
              onClick={() =>
                changeSetting(
                  "paused",
                  !settings.paused,
                  settings.paused
                    ? "Scheduled scans resumed."
                    : "Scheduled scans paused. The coordinator remains running.",
                )
              }
            >
              {settings.paused ? "Resume schedules" : "Pause schedules"}
            </Button>
            <ScanButton target="all" />
          </>
        }
      />
      <ScanProgress snapshot={snapshot} connected={connected} live cancel={<CancelScanButton />} />
      <dl className="service-facts">
        <div>
          <dt>Coordinator</dt>
          <dd>
            <span className={`status-dot ${connected ? "" : "unknown"}`} aria-hidden="true" />
            {connected ? "Running" : "Unknown"}
          </dd>
          <dd>
            {!connected
              ? "Disconnected. Showing the last received evidence."
              : boot
                ? "Starts when you sign in"
                : "Only while Versionstead runs, window open or closed"}
          </dd>
        </div>
        <div>
          <dt>Next scan</dt>
          <dd>
            {settings.paused
              ? "Paused"
              : connected && next !== null && Date.parse(next) <= now
                ? "Due now"
                : timestamp(next)}
          </dd>
          <dd>
            {settings.paused
              ? "Scan now still works"
              : connected
                ? "Overdue work runs after a restart"
                : "Last-known schedule, unverified"}
          </dd>
        </div>
        <div>
          <dt>Last scan</dt>
          <dd>{last ? timestamp(last.startedAt) : "Not yet"}</dd>
          <dd>
            {last ? (
              <>
                {last.targetLabel} <ScanOutcome scan={last} />
              </>
            ) : (
              "No scans have been attempted"
            )}
          </dd>
        </div>
        <div>
          <dt>Notifications waiting</dt>
          <dd>{delivery.pending ? "1 summary" : "None"}</dd>
          <dd>
            {delivery.text}
            {snapshot.notificationNextAt && (
              <> Next eligible summary: {timestamp(snapshot.notificationNextAt)}.</>
            )}
          </dd>
        </div>
      </dl>
      <ScanTimeline
        snapshot={snapshot}
        connected={connected}
        onOpen={(target, scanId) => {
          // The target's attempts always fit the table's first page, so the row is there to focus.
          flushSync(() => setShown({ target, result: "any" }));
          document.getElementById(`scan-${scanId}`)?.focus();
        }}
      />
      <div className="settings-grid">
        <div>
          <section className="settings-section">
            <h2>Scan schedule</h2>
            <div className="setting-row">
              <div>
                <h3>Global tools on this PC</h3>
                <p>
                  Read-only global tool collection and update checks for npm, Bun and AI coding
                  CLIs.
                </p>
              </div>
              <SelectControl
                label="PC scan interval"
                value={String(settings.pcIntervalMinutes)}
                disabled={unavailable("pcIntervalMinutes")}
                items={intervalOptions(settings.pcIntervalMinutes)}
                onChange={(value) =>
                  changeSetting("pcIntervalMinutes", Number(value), "PC scan interval saved.")
                }
              />
            </div>
            <div className="setting-row">
              <div>
                <h3>Selected projects</h3>
                <p>Manifest, supported lockfile, and verified lookups.</p>
              </div>
              <SelectControl
                label="Project scan interval"
                value={String(settings.projectIntervalMinutes)}
                disabled={unavailable("projectIntervalMinutes")}
                items={intervalOptions(settings.projectIntervalMinutes)}
                onChange={(value) =>
                  changeSetting(
                    "projectIntervalMinutes",
                    Number(value),
                    "Project scan interval saved.",
                  )
                }
              />
            </div>
          </section>
          <section className="settings-section">
            <h2>Notifications</h2>
            <div className="setting-row">
              <div>
                <h3>Notify with a summary</h3>
                <p>
                  New updates and advisories are grouped into one count-based notification after
                  scanning, or into one daily digest when Settings › Notifications sets Notification
                  delivery to a digest. Unchanged rescans stay quiet; closely spaced discoveries are
                  combined during a five-minute cooldown. Quiet hours hold only the native
                  notification.
                </p>
              </div>
              <Switch
                aria-label="Notify on new findings"
                checked={settings.notifyNewFindings}
                disabled={unavailable("notifyNewFindings")}
                onCheckedChange={(value) =>
                  changeSetting("notifyNewFindings", value, "Notification preference saved.")
                }
              />
            </div>
            <p className="settings-note">
              Findings collected while the desktop is closed stay saved. Reopening delivers one
              summary of the backlog; it does not replay an alert for each package.
            </p>
            {silent && (
              <p className="settings-note" role="status">
                {silent} <Link to="/settings/general">Open General settings</Link>
              </p>
            )}
          </section>
        </div>
        <div>
          {!boot && setup && (
            <section className="service-setup">
              <h2>
                <LogIn size={15} aria-hidden="true" />
                Keep scanning after you quit
              </h2>
              <p>{setup.intro}</p>
              <CommandBlock command={setup.command} label={setup.label} />
              <p>{setup.note}</p>
            </section>
          )}
          <section className="settings-section">
            <h2>Lifecycle & access</h2>
            {lifecycleRows(
              platform,
              snapshot.runtime.host,
              Boolean(window.versionstead),
              snapshot.runtime.packaged === true,
            ).map((row) => (
              <div className="setting-row" key={row.title}>
                <div>
                  <h3>{row.title}</h3>
                  <p>{row.text}</p>
                </div>
                {row.badge && <Badge tone={row.badge.tone}>{row.badge.label}</Badge>}
              </div>
            ))}
            <p className="settings-note">
              {lifecycleNote(platform, snapshot.runtime.packaged === true)}
            </p>
            {boot && setup && (
              <details className="startup-help">
                <summary>{setup.summary}</summary>
                <p>{setup.intro}</p>
                <CommandBlock className="mt-2.5" command={setup.command} label={setup.label} />
                <p>{setup.note}</p>
              </details>
            )}
          </section>
        </div>
      </div>
      <section className="history">
        <div className="section-head">
          <h2>Scan history</h2>
          <span className="small muted">{plural(snapshot.history.length, "recorded attempt")}</span>
        </div>
        {snapshot.history.length === 0 ? (
          <p className="muted">No scans have been attempted yet.</p>
        ) : (
          <ScanHistory history={snapshot.history} shown={shown} setShown={setShown} />
        )}
      </section>
      <section className="history">
        <div className="section-head">
          <h2>Notification history</h2>
          <span className="small muted">{plural(announced.length, "announced finding")}</span>
        </div>
        {announced.length === 0 ? (
          <p className="muted">Nothing has been announced yet.</p>
        ) : (
          <PagedTable
            label="Notification history"
            head={
              <tr>
                <th scope="col">Finding</th>
                <th scope="col">Announced</th>
                <th scope="col">What it said</th>
              </tr>
            }
            rows={announced}
            renderRow={(event) => (
              <tr key={event.id}>
                <td>
                  {event.open ? (
                    <Link to="/" search={{ finding: event.findingId }}>
                      {event.title}
                    </Link>
                  ) : (
                    <>
                      {event.title}
                      <span className="table-subtext">No longer open</span>
                    </>
                  )}
                </td>
                <td>{timestamp(event.deliveredAt)}</td>
                <td className="wrap-cell">{event.body}</td>
              </tr>
            )}
          />
        )}
      </section>
    </>
  );
}

type Scan = MonitoringSnapshot["history"][number];
const elapsed = (scan: Scan) =>
  scan.finishedAt ? Date.parse(scan.finishedAt) - Date.parse(scan.startedAt) : Infinity;
// One comparison per sortable heading; ISO times sort as text.
const scanSorts = {
  Target: byText((scan: Scan) => scan.targetLabel),
  Started: byText((scan: Scan) => scan.startedAt),
  Duration: (a: Scan, b: Scan) => (elapsed(a) === elapsed(b) ? 0 : elapsed(a) - elapsed(b)),
  Outcome: byText((scan: Scan) => (scan.cancelled ? "cancelled" : scan.status)),
};

const anyOutcome = [
  { value: "any", label: "Any outcome" },
  { value: "complete", label: "Complete" },
  { value: "partial", label: "Partial" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
];

type ScansShown = { target: string; result: string };

function ScanHistory({
  history,
  shown: { target, result },
  setShown,
}: {
  history: readonly Scan[];
  shown: ScansShown;
  setShown: (shown: ScansShown) => void;
}) {
  const targets = scanTargets(history);
  // A target whose attempts have all left the history shows every target again.
  const chosen = targets.some((item) => item.value === target) ? target : "all";
  const scans = filterScans(history, chosen, result);
  const sort = useTableSort("history", scans, scanSorts);
  return (
    <>
      <div className="action-row">
        <SelectControl
          label="Target shown in scan history"
          value={chosen}
          items={[{ value: "all", label: "All targets" }, ...targets]}
          onChange={(next) => setShown({ target: next, result })}
        />
        <SelectControl
          label="Outcome shown in scan history"
          value={result}
          items={anyOutcome}
          onChange={(next) => setShown({ target, result: next })}
        />
      </div>
      {scans.length === 0 ? (
        <p className="muted">No attempt matches.</p>
      ) : (
        <ScanTable sort={sort} />
      )}
    </>
  );
}

function ScanTable({ sort }: { sort: ReturnType<typeof useTableSort<Scan>> }) {
  return (
    <PagedTable
      label="Scan history"
      head={
        <tr>
          {Object.keys(scanSorts).map(sort.th)}
          <th scope="col">Findings</th>
          <th scope="col">Coverage and errors</th>
        </tr>
      }
      rows={sort.rows}
      renderRow={(scan) => (
        <tr key={scan.id} id={`scan-${scan.id}`} tabIndex={-1}>
          <td>
            {scan.targetLabel}
            <span className="table-subtext">{scan.kind === "pc" ? "This PC" : "Project"}</span>
          </td>
          <td>
            {timestamp(scan.startedAt)}
            {scan.trigger && (
              <span className="table-subtext">
                {scan.requestedBy
                  ? `Asked by ${scan.requestedBy}`
                  : scan.trigger === "manual"
                    ? "By you"
                    : "Automatic"}
              </span>
            )}
          </td>
          <td>
            {scan.finishedAt
              ? scanDuration(scan.startedAt, scan.finishedAt).replace(" elapsed", "")
              : "Not finished"}
          </td>
          <td>
            <ScanOutcome scan={scan} />
          </td>
          <td>
            <ScanFindings scan={scan} />
          </td>
          <td className="wrap-cell">
            {scan.errors.map((error, index) => (
              <span
                className={
                  scan.cancelled && index === 0 ? "table-subtext" : "table-subtext error-text"
                }
                key={error}
              >
                {error}
              </span>
            ))}
            {scan.coverage.length > 0 ? (
              <details className="scan-coverage">
                <summary>{plural(scan.coverage.length, "coverage note")}</summary>
                {scan.coverage.join(" · ")}
              </details>
            ) : (
              <span className="muted">No coverage recorded</span>
            )}
          </td>
        </tr>
      )}
    />
  );
}

function ScanOutcome({ scan }: { scan: Pick<Scan, "status" | "cancelled" | "findings"> }) {
  if (scan.cancelled) return <Badge>Cancelled</Badge>;
  // Not the reassuring "Collected": the inputs were read, and nothing in them could be checked.
  if (uncheckedScan(scan)) return <Badge tone="warning">Not checked</Badge>;
  return <EvidenceBadge status={scan.status} />;
}

function ScanFindings({ scan }: { scan: Scan }) {
  const findings = scanFindings(scan);
  if (!findings) return <span className="muted">Not recorded</span>;
  return (
    <>
      {findings.open}
      {findings.change && <span className="table-subtext">{findings.change}</span>}
    </>
  );
}
