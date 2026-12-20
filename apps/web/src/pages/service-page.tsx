import { decodeMonitoringSettings } from "@versionstead/contracts/monitoring";
import { useLiveMonitoringSnapshot, useMonitoring } from "../monitoring";
import { actionKeys } from "../monitoring-actions";
import { Switch } from "../components/ui/switch";
import {
  deliveryStatus,
  lifecycleNote,
  lifecycleRows,
  plural,
  backgroundSetup,
} from "../monitoring-view";
import {
  Badge,
  Button,
  CommandBlock,
  EmptyState,
  EvidenceBadge,
  PageHeading,
  ScanProgress,
  Table,
  timestamp,
} from "../ui";
import {
  CancelScanButton,
  intervalOptions,
  ScanButton,
  SelectControl,
  WorkspaceSkeleton,
} from "./shared";
export function Service() {
  const { connection, pending, refreshing, refresh, mutate } = useMonitoring();
  const snapshot = useLiveMonitoringSnapshot();
  if (!snapshot)
    return (
      <>
        <PageHeading
          title="Background service"
          description="Process health, schedules, startup configuration, and pending notifications."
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
  return (
    <>
      <PageHeading
        title="Background service"
        description="Monitoring continues independently of the main window; scan freshness remains visible."
        actions={
          <>
            <Button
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
      <section className="service-status">
        <span className={`status-dot ${connected ? "" : "unknown"}`} aria-hidden="true" />
        <div>
          <h2>{connected ? "Coordinator running" : "Coordinator health unknown"}</h2>
          <p className="muted">
            {connected
              ? settings.paused
                ? "Schedules paused; scan-now remains available."
                : "Scheduled read-only monitoring enabled."
              : "Showing the last received settings and evidence. Current process state is unverified."}
          </p>
        </div>
        <Badge tone={connected ? "success" : "warning"}>
          {connected ? "Connected" : "Disconnected"}
        </Badge>
      </section>
      <div className="settings-grid">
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
          {setup && (
            <details className="startup-help">
              <summary>{setup.summary}</summary>
              <p>{setup.intro}</p>
              <CommandBlock className="mt-2.5" command={setup.command} label={setup.label} />
              <p>{setup.note}</p>
            </details>
          )}
        </section>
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
                items={intervalOptions([15, 60, 360, 720, 1440, settings.pcIntervalMinutes])}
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
                items={intervalOptions([15, 60, 360, 1440, settings.projectIntervalMinutes])}
                onChange={(value) =>
                  changeSetting(
                    "projectIntervalMinutes",
                    Number(value),
                    "Project scan interval saved.",
                  )
                }
              />
            </div>
            <div className="setting-row">
              <div>
                <h3>Next scheduled work</h3>
                <p>
                  {connected
                    ? "Schedules reconcile overdue work after restart."
                    : "Last-known schedule; current state is unverified."}
                </p>
              </div>
              <span className="small muted">
                {settings.paused ? "Paused" : timestamp(snapshot.runtime.nextScanAt)}
              </span>
            </div>
          </section>
          <section className="settings-section">
            <h2>Notifications</h2>
            <div className="setting-row">
              <div>
                <h3>Notify with a summary</h3>
                <p>
                  New updates and advisories are grouped into one count-based notification after
                  scanning, or into one daily digest when Settings › General sets Notification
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
            <div className="setting-row">
              <div>
                <h3>Waiting for delivery</h3>
                <p>{delivery.text}</p>
                {snapshot.notificationNextAt && (
                  <p>Next eligible summary: {timestamp(snapshot.notificationNextAt)}</p>
                )}
              </div>
              <Badge tone={delivery.pending ? "info" : "neutral"}>
                {delivery.pending ? "1 summary pending" : "None pending"}
              </Badge>
            </div>
            <p className="settings-note">
              Findings collected while the desktop is closed stay saved. Reopening delivers one
              summary of the backlog; it does not replay an alert for each package.
            </p>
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
          <Table label="Scan history">
            <thead>
              <tr>
                <th scope="col">Target</th>
                <th scope="col">Started / finished</th>
                <th scope="col">Outcome</th>
                <th scope="col">Coverage & errors</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.history.map((scan) => (
                <tr key={scan.id}>
                  <td>
                    {scan.targetLabel}
                    <span className="table-subtext">
                      {scan.kind === "pc" ? "This PC" : "Project"}
                    </span>
                  </td>
                  <td>
                    {timestamp(scan.startedAt)}
                    <span className="table-subtext">
                      {scan.finishedAt ? timestamp(scan.finishedAt) : "Not finished"}
                    </span>
                  </td>
                  <td>
                    {scan.cancelled ? (
                      <Badge>Cancelled</Badge>
                    ) : (
                      <EvidenceBadge status={scan.status} />
                    )}
                  </td>
                  <td className="wrap-cell">
                    {scan.coverage.join(" · ") || "No coverage recorded"}
                    {scan.errors.map((error, index) => (
                      <span
                        className={
                          scan.cancelled && index === 0
                            ? "table-subtext"
                            : "table-subtext error-text"
                        }
                        key={error}
                      >
                        {error}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>
    </>
  );
}
