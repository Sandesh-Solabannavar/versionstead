import { useEffect, useState } from "react";
import { Link, useMatch } from "@tanstack/react-router";
import {
  type ApplicationSnapshot,
  type ProviderKind,
  type ProviderSlot,
} from "@versionstead/contracts/application";
import {
  decodeCommandItemState,
  decodeLoginItemState,
  decodeShowShortcutState,
  type ShowShortcutState,
  type CommandItemState,
} from "@versionstead/contracts/desktop";
import {
  decodeDiagnostics,
  decodeMonitoringSettings,
  isHourMinute,
  type Diagnostics,
  type MonitoringSettings,
  type MonitoringSnapshot,
} from "@versionstead/contracts/monitoring";
import { useApplication } from "./application";
import { healthChecks, windowSandboxCheck, type HealthCheck } from "@versionstead/contracts/health";
import { databaseText, diagnosticsReport, fileSize } from "./diagnostics";
import { request, useMonitoring } from "./monitoring";
import { actionKeys } from "./monitoring-actions";
import { useAppearance } from "./theme";
import notices from "../../../THIRD_PARTY_NOTICES.md?raw";
import { ConnectionsSettings } from "./connections-settings";
import { ProjectSettings } from "./project-settings";
import { AppearanceSettings } from "./appearance-settings";
import { SettingRow, SettingGroup, Choice } from "./components/settings-controls";
import { SourceControlRow } from "./components/source-control-row";
import { GitIcon, GitHubIcon, GitLabIcon } from "./components/source-control-icons";
import {
  credentialStorageLocation,
  credentialStorageMessage,
  providerPresentation,
} from "./source-control-status";
import { AddProjectDialog } from "./add-project";
import { RedactedSensitiveText } from "./components/redacted-sensitive-text";
import { RefreshIcon } from "./components/ui/refresh-icon";
import { Tooltip, TooltipTrigger, TooltipPopup } from "./components/ui/tooltip";
import {
  commands,
  commandModifiers,
  defaultBindings,
  bindingConflict,
  formatShortcut,
  isMac,
  keyChord,
  type Command,
} from "./keybindings";
import { Switch } from "./components/ui/switch";
import {
  Button,
  ConfirmDialog,
  Dialog,
  Input,
  useFailure,
  EmptyState,
  EvidenceBadge,
  copyText,
  reportError,
  timestamp,
} from "./ui";
import { toast } from "./components/ui/toast";
import { hostLabel, silentHostNote } from "./monitoring-view";
import { useLoginItem } from "./login-item";
import { scanIntervalMinutes } from "./project-rows";
import { settingsSections } from "./settings-navigation";
import { SettingsSearchTargets } from "./components/settings-controls";
import { openerChoices, readOpener, saveOpener } from "./project-openers";
import { showShortcutNote } from "./show-shortcut";

// These route pages load on demand; the always-visible settings chrome lives in router.tsx.

/** One account of a provider: its first, or with `slot` its second. */
type Account = { kind: ProviderKind; slot: ProviderSlot };
const providerName = (kind: ProviderKind, slot?: ProviderSlot) =>
  `${kind === "github" ? "GitHub" : "GitLab"}${slot ? " (second account)" : ""}`;
const accountKey = ({ kind, slot }: Account) => actionKeys.provider(slot ? `${kind}:2` : kind);

function scanIntervals(current: number) {
  return scanIntervalMinutes(current).map((value) => ({
    value: String(value),
    label: value < 60 ? `${value} minutes` : `${value / 60} ${value === 60 ? "hour" : "hours"}`,
  }));
}

function cooldownChoices(current: number) {
  return [...new Set([0, 1, 2, 3, 7, 14, current])]
    .sort((a, b) => a - b)
    .map((days) => ({
      value: String(days),
      label: days === 0 ? "Off" : `${days} ${days === 1 ? "day" : "days"}`,
    }));
}

// Typed against the contract, so a value the coordinator would reject cannot be offered.
const notificationScopes: readonly {
  value: NonNullable<MonitoringSettings["notificationScope"]>;
  label: string;
}[] = [
  { value: "all", label: "All updates and advisories" },
  { value: "advisories", label: "Advisories only" },
  { value: "high-advisories", label: "High, critical and unrated advisories" },
];

/** Desktop only: the OS entry that opens the tray app hidden at login, read back from the OS. */
function LoginItemRow() {
  const api = window.versionstead;
  const [openAtLogin, setOpenAtLogin] = useLoginItem();
  const [pending, setPending] = useState(false);
  const { snapshot } = useMonitoring();
  const { snapshot: app } = useApplication();
  const setLoginItem = api?.setLoginItem;
  if (!api?.loginItem || !setLoginItem) return null;
  const silent =
    snapshot &&
    silentHostNote(snapshot.runtime.host, openAtLogin, app?.outbound?.configured === true);
  return (
    <SettingRow
      label="Open Versionstead at login"
      description={
        <>
          Start the tray app hidden when you sign in. The switch shows what the operating system has
          registered for this app and checkout.
          {silent && (
            <span role="status" className="block">
              {silent}
            </span>
          )}
        </>
      }
    >
      <Switch
        aria-label="Open Versionstead at login"
        checked={openAtLogin ?? false}
        disabled={openAtLogin === null || pending}
        onCheckedChange={(value) => {
          setPending(true);
          void setLoginItem(value)
            .then((result) => setOpenAtLogin(decodeLoginItemState(result).openAtLogin))
            .catch((failure: unknown) =>
              reportError(
                failure instanceof Error
                  ? failure.message
                  : "The login setting could not be changed.",
              ),
            )
            .finally(() => setPending(false));
        }}
      />
    </SettingRow>
  );
}

const commandDescriptions: Record<CommandItemState["status"], string> = {
  this: "Installed for your user. Open a new terminal to run versionstead status or versionstead service install.",
  absent: "Not installed. Install puts versionstead on your PATH for your user.",
  other:
    "A versionstead command from another copy of Versionstead is on your PATH. Install points it at this app.",
  foreign: "Another program named versionstead is on your PATH, so Versionstead leaves it alone.",
};

/** The installed app only: the `versionstead` command on the user's PATH. */
function CommandItemRow({
  state,
  onChange,
}: {
  state: CommandItemState;
  onChange: (state: CommandItemState) => void;
}) {
  const setCommandItem = window.versionstead?.setCommandItem;
  const [pending, setPending] = useState(false);
  if (!setCommandItem || !state.available) return null;
  const installed = state.status === "this";
  return (
    <SettingRow label="versionstead command" description={commandDescriptions[state.status]}>
      <Button
        variant="secondary"
        disabled={pending || state.status === "foreign"}
        onClick={() => {
          setPending(true);
          void setCommandItem(!installed)
            .then((result) => onChange(decodeCommandItemState(result)))
            .catch((failure: unknown) =>
              reportError(
                failure instanceof Error
                  ? failure.message
                  : "The versionstead command could not be changed.",
              ),
            )
            .finally(() => setPending(false));
        }}
      >
        {installed ? "Remove" : "Install"}
      </Button>
    </SettingRow>
  );
}

/** Desktop only: a shortcut that shows the window from any application, read back from the app. */
function ShowShortcutRow() {
  const api = window.versionstead;
  const [state, setState] = useState<ShowShortcutState | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!api?.showShortcut) return;
    let active = true;
    void api
      .showShortcut()
      .then((value) => {
        if (active) setState(decodeShowShortcutState(value));
      })
      .catch(() => {
        if (active) reportError("The shortcut setting could not be read.");
      });
    return () => {
      active = false;
    };
  }, [api]);
  const change = api?.setShowShortcut;
  if (!api?.showShortcut || !change) return null;
  return (
    <SettingRow
      label="Show Versionstead from any app"
      description={
        state && (
          <span role={state.enabled && !state.registered ? "status" : undefined}>
            {showShortcutNote(state, isMac())}
          </span>
        )
      }
    >
      <Switch
        aria-label="Show Versionstead from any app"
        checked={state?.enabled ?? false}
        disabled={!state?.available || pending}
        onCheckedChange={(value) => {
          setPending(true);
          void change(value)
            .then((result) => setState(decodeShowShortcutState(result)))
            .catch(() => reportError("The shortcut setting could not be changed."))
            .finally(() => setPending(false));
        }}
      />
    </SettingRow>
  );
}

/** Desktop on Linux and macOS: which editor or terminal Open in editor and Open terminal here start. */
function OpenerRow({ kind }: { kind: "editor" | "terminal" }) {
  const platform = window.versionstead?.platform;
  const choices = window.versionstead?.openProject ? openerChoices(kind, platform) : null;
  const [value, setValue] = useState(() => readOpener(kind, platform) ?? "automatic");
  if (!choices) return null;
  const label = kind === "editor" ? "Editor for projects" : "Terminal for projects";
  return (
    <SettingRow
      label={label}
      description={
        kind === "editor"
          ? "What Open in editor starts in a project's folder. Automatic uses the first of these found on this PC. The editor's command must be on PATH."
          : "What Open terminal here starts. Automatic uses the terminal chosen for the desktop, then the first one found."
      }
    >
      <Choice
        label={label}
        value={value}
        items={choices}
        onChange={(next) => {
          saveOpener(kind, next);
          setValue(next);
        }}
      />
    </SettingRow>
  );
}

/** One "Desktop app" group for whichever desktop rows this app offers. */
function DesktopAppSettings() {
  const api = window.versionstead;
  const [command, setCommand] = useState<CommandItemState | null>(null);
  useEffect(() => {
    if (!api?.commandItem) return;
    let active = true;
    void api
      .commandItem()
      .then((value) => {
        if (active) setCommand(decodeCommandItemState(value));
      })
      .catch(() => {
        if (active) reportError("The versionstead command could not be read.");
      });
    return () => {
      active = false;
    };
  }, [api]);
  const openers = api?.openProject && openerChoices("editor", api.platform);
  if (!api?.loginItem && !command?.available && !openers && !api?.showShortcut) return null;
  return (
    <SettingGroup title="Desktop app">
      <LoginItemRow />
      <ShowShortcutRow />
      {command && <CommandItemRow state={command} onChange={setCommand} />}
      <OpenerRow kind="editor" />
      <OpenerRow kind="terminal" />
    </SettingGroup>
  );
}

/** Saves for the coordinator's settings and preferences. Each control waits only for its own save. */
function useSettingsSaves() {
  const { snapshot, connection, pending, mutate } = useMonitoring();
  const { snapshot: app, change } = useApplication();
  return {
    snapshot,
    app,
    connection,
    pending,
    change,
    unavailable: (key: string) => connection !== "connected" || pending.has(key),
    update: (field: string, value: unknown) => {
      void mutate(
        "/api/settings",
        { [field]: value },
        decodeMonitoringSettings,
        "Monitoring preferences saved.",
        "PATCH",
        { key: actionKeys.setting(field) },
      );
    },
    preference: (field: string, value: boolean, message: string) => {
      void change("preferences", { [field]: value }, message, "PATCH", {
        key: actionKeys.preference(field),
      });
    },
  };
}

function ScanningSettings() {
  const { snapshot, app, unavailable, update, preference } = useSettingsSaves();
  if (!snapshot || !app) return null;
  const cooldown = snapshot.settings.releaseCooldownDays ?? 3;
  return (
    <>
      <SettingGroup title="Schedule">
        <SettingRow
          label="Scheduled scans"
          description="Keep checking selected projects and global tools when the window is closed."
        >
          <Switch
            aria-label="Scheduled scans"
            checked={!snapshot.settings.paused}
            disabled={unavailable(actionKeys.setting("paused"))}
            onCheckedChange={(value) => update("paused", !value)}
          />
        </SettingRow>
        <SettingRow
          label="PC scan interval"
          description="Check installed global tools at this interval."
        >
          <Choice
            label="PC scan interval"
            value={String(snapshot.settings.pcIntervalMinutes)}
            items={scanIntervals(snapshot.settings.pcIntervalMinutes)}
            disabled={unavailable(actionKeys.setting("pcIntervalMinutes"))}
            onChange={(value) => update("pcIntervalMinutes", Number(value))}
          />
        </SettingRow>
        <SettingRow
          label="Project scan interval"
          description="Check selected folders and connected repositories at this interval."
        >
          <Choice
            label="Project scan interval"
            value={String(snapshot.settings.projectIntervalMinutes)}
            items={scanIntervals(snapshot.settings.projectIntervalMinutes)}
            disabled={unavailable(actionKeys.setting("projectIntervalMinutes"))}
            onChange={(value) => update("projectIntervalMinutes", Number(value))}
          />
        </SettingRow>
        <SettingRow
          label="Scan selected repositories automatically"
          description="Start a scan after selection, then follow the project schedule. Account access alone never selects a repository."
        >
          <Switch
            aria-label="Scan selected repositories automatically"
            checked={app.preferences.automaticRepositoryScans}
            disabled={unavailable(actionKeys.preference("automaticRepositoryScans"))}
            onCheckedChange={(value) =>
              preference("automaticRepositoryScans", value, "Repository scan preference saved.")
            }
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Update safety">
        <SettingRow
          label="Release cooldown"
          description="An update candidate released more recently than this is marked, and Update now asks before installing it. A release with no known date waits until Versionstead has known of it for this long. Off removes the age check."
        >
          <Choice
            label="Release cooldown"
            value={String(cooldown)}
            items={cooldownChoices(cooldown)}
            disabled={unavailable(actionKeys.setting("releaseCooldownDays"))}
            onChange={(value) => update("releaseCooldownDays", Number(value))}
          />
        </SettingRow>
        <SettingRow
          label="Use deps.dev for release age, license and provenance"
          description="Sends the package name and version of each public npm update candidate to deps.dev. Off leaves release age, license, and provenance unknown. A change applies from the next scan."
        >
          <Switch
            aria-label="Use deps.dev for release age, license and provenance"
            checked={snapshot.settings.useDepsDev ?? true}
            disabled={unavailable(actionKeys.setting("useDepsDev"))}
            onCheckedChange={(value) => update("useDepsDev", value)}
          />
        </SettingRow>
      </SettingGroup>
    </>
  );
}

function NotificationSettings() {
  const { snapshot, connection, pending, unavailable, update } = useSettingsSaves();
  // Only the desktop app can show a native notification, and an older one has no such channel.
  const sendTest = window.versionstead?.sendTestNotification;
  if (!snapshot) return null;
  const quiet = snapshot.settings.quietHours ?? null;
  const digestAt = snapshot.settings.digestAt ?? null;
  // A time field is read-only, not disabled, while it saves, so Tab from one into the next keeps focus.
  const timeField = (key: string) => ({
    disabled: connection !== "connected",
    readOnly: pending.has(key),
  });
  return (
    <>
      <SettingGroup title="What">
        <SettingRow
          label="Notify about new findings"
          description="One count summary after scans settle. Unchanged findings stay quiet; updates and advisories remain separate."
        >
          <Switch
            aria-label="Notify about new findings"
            checked={snapshot.settings.notifyNewFindings}
            disabled={unavailable(actionKeys.setting("notifyNewFindings"))}
            onCheckedChange={(value) => update("notifyNewFindings", value)}
          />
        </SettingRow>
        <SettingRow
          label="Notify about"
          description="Which new findings produce a notification; this applies only while Notify about new findings is on. Every finding stays in Needs attention either way. High, critical and unrated includes advisories with no severity rating, since a missing rating is not evidence of safety."
        >
          <Choice
            label="Notify about"
            value={snapshot.settings.notificationScope ?? "all"}
            items={notificationScopes}
            disabled={unavailable(actionKeys.setting("notificationScope"))}
            onChange={(value) => update("notificationScope", value)}
          />
        </SettingRow>
        <SettingRow
          label="Notify about watch-only projects"
          description="Watch-only projects stay in Needs attention; turn this on to be notified about their new findings too. This applies only while Notify about new findings is on."
        >
          <Switch
            aria-label="Notify about watch-only projects"
            checked={snapshot.settings.notifyWatchOnly ?? false}
            disabled={unavailable(actionKeys.setting("notifyWatchOnly"))}
            onCheckedChange={(value) => update("notifyWatchOnly", value)}
          />
        </SettingRow>
        <SettingRow
          label="Notify when a runtime reaches end of life"
          description="A runtime a project declares or this PC runs, such as Node.js or Bun, that has reached end of life is then announced once, whatever Notify about says. One that is only nearing it, and a deprecated package, stay in Needs attention. This applies only while Notify about new findings is on."
        >
          <Switch
            aria-label="Notify when a runtime reaches end of life"
            checked={snapshot.settings.notifyEndOfLife ?? false}
            disabled={unavailable(actionKeys.setting("notifyEndOfLife"))}
            onCheckedChange={(value) => update("notifyEndOfLife", value)}
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="When">
        <SettingRow
          label="Quiet hours"
          description="Native notifications wait until quiet hours end; summaries inside Versionstead still appear. The window may cross midnight, and its start and end must differ."
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            {quiet && (
              <>
                <Input
                  key={`start-${quiet.start}`}
                  type="time"
                  className="w-28 shrink-0"
                  aria-label="Quiet hours start"
                  defaultValue={quiet.start}
                  {...timeField(actionKeys.setting("quietHours"))}
                  onBlur={(event) => {
                    const start = event.currentTarget.value;
                    // A value that cannot be saved is not left showing as if it were.
                    if (!isHourMinute(start) || start === quiet.end)
                      event.currentTarget.value = quiet.start;
                    else if (start !== quiet.start) update("quietHours", { ...quiet, start });
                  }}
                />
                <span className="muted small">to</span>
                <Input
                  key={`end-${quiet.end}`}
                  type="time"
                  className="w-28 shrink-0"
                  aria-label="Quiet hours end"
                  defaultValue={quiet.end}
                  {...timeField(actionKeys.setting("quietHours"))}
                  onBlur={(event) => {
                    const end = event.currentTarget.value;
                    if (!isHourMinute(end) || end === quiet.start)
                      event.currentTarget.value = quiet.end;
                    else if (end !== quiet.end) update("quietHours", { ...quiet, end });
                  }}
                />
              </>
            )}
            <Switch
              aria-label="Quiet hours"
              checked={quiet !== null}
              disabled={unavailable(actionKeys.setting("quietHours"))}
              onCheckedChange={(value) =>
                update("quietHours", value ? { start: "22:00", end: "07:00" } : null)
              }
            />
          </div>
        </SettingRow>
        <SettingRow
          label="Notification delivery"
          description="After each scan cycle, or one daily digest of everything new since the last one."
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            {digestAt !== null && (
              <Input
                key={digestAt}
                type="time"
                className="w-28 shrink-0"
                aria-label="Daily digest time"
                defaultValue={digestAt}
                {...timeField(actionKeys.setting("digestAt"))}
                onBlur={(event) => {
                  const value = event.currentTarget.value;
                  if (!isHourMinute(value)) event.currentTarget.value = digestAt;
                  else if (value !== digestAt) update("digestAt", value);
                }}
              />
            )}
            <Choice
              label="Notification delivery"
              value={digestAt === null ? "cycle" : "digest"}
              items={[
                { value: "cycle", label: "After each scan cycle" },
                { value: "digest", label: "Daily digest" },
              ]}
              disabled={unavailable(actionKeys.setting("digestAt"))}
              onChange={(value) =>
                update("digestAt", value === "digest" ? (digestAt ?? "18:00") : null)
              }
            />
          </div>
        </SettingRow>
        {sendTest && (
          <SettingRow
            label="Test notification"
            description="Shows one desktop notification now, whatever Notify about and quiet hours say, so you can check that your system lets Versionstead through."
          >
            <Button
              onClick={() =>
                void sendTest().then(
                  () =>
                    toast.add({
                      id: "action-feedback",
                      title:
                        "A test notification was sent. If you did not see it, check Do Not Disturb and your system's notification settings.",
                      type: "success",
                    }),
                  // The system's own reason can name a path, so it is not repeated here.
                  () =>
                    reportError(
                      "The system did not show the test notification. Check that notifications are allowed for Versionstead.",
                    ),
                )
              }
            >
              Send a test notification
            </Button>
          </SettingRow>
        )}
      </SettingGroup>
      <OutboundAddress />
    </>
  );
}

/** The owner's ntfy (or plain-POST webhook) address, which gets each summary besides the desktop. */
function OutboundAddress() {
  const { snapshot, change } = useApplication();
  const { pending } = useMonitoring();
  const [address, setAddress] = useState("");
  const [error, fail, clearError] = useFailure();
  // An older coordinator has no such channel.
  const outbound = snapshot?.outbound;
  if (!snapshot || !outbound) return null;
  const saving = pending.has(actionKeys.outbound);
  const storageNote = credentialStorageMessage(snapshot);
  const send = (value: string | null, done: string) => {
    clearError();
    return change("outbound", { address: value }, done, "POST", {
      key: actionKeys.outbound,
      onError: fail,
    });
  };
  return (
    <SettingGroup title="Elsewhere">
      <SettingRow
        label="Notification address"
        description="An https address that takes a plain POST, such as an ntfy topic. It receives each summary too, for example on your phone, under the same quiet hours and delivery choice. The message names packages and projects and goes to the server you choose. The address is kept in protected credential storage, so nothing is sent while that is locked."
      >
        <div className="grid justify-items-end gap-1">
          {outbound.configured ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <span className="muted small">
                {outbound.lastSentAt ? <>Last sent {timestamp(outbound.lastSentAt)}</> : "Set"}
              </span>
              <Button
                disabled={saving}
                onClick={() => void send(null, "Notification address removed.")}
              >
                Remove
              </Button>
            </div>
          ) : (
            <form
              className="flex flex-wrap items-center justify-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void send(
                  address.trim(),
                  "A test message was sent, and the address is saved.",
                ).then((result) => {
                  if (result) setAddress("");
                });
              }}
            >
              <Input
                type="password"
                className="w-64"
                aria-label="Notification address"
                placeholder="https://ntfy.sh/your-topic"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                value={address}
                onChange={(event) => setAddress(event.target.value)}
              />
              <Button
                type="submit"
                disabled={saving || !snapshot.credentialStorageAvailable || !address.trim()}
              >
                Save
              </Button>
            </form>
          )}
          {(error ?? outbound.error ?? (outbound.configured ? null : storageNote)) && (
            <p className="error-text small" role="alert">
              {error ?? outbound.error ?? storageNote}
            </p>
          )}
        </div>
      </SettingRow>
    </SettingGroup>
  );
}

/** The checks `versionstead doctor` makes on a running coordinator, on request. */
function DiagnosticsSettings({
  snapshot,
  app,
}: {
  snapshot: MonitoringSnapshot;
  app: ApplicationSnapshot;
}) {
  const { connection } = useMonitoring();
  const [result, setResult] = useState<Diagnostics | null>(null);
  // Judged when the owner asks, with the files, so the report and the time shown cover both.
  const [checks, setChecks] = useState<HealthCheck[]>([]);
  const problems = checks.filter((item) => item.state === "problem").length;
  const [checking, setChecking] = useState(false);
  const openLogsFolder = window.versionstead?.openLogsFolder;
  const check = async () => {
    setChecking(true);
    try {
      setResult(
        await request("/api/diagnostics", decodeDiagnostics, {
          signal: AbortSignal.timeout(30_000),
        }),
      );
      const sandbox = windowSandboxCheck(
        await window.versionstead?.windowSandbox?.().catch(() => undefined),
      );
      setChecks([...healthChecks(app, snapshot, Date.now()), ...(sandbox ? [sandbox] : [])]);
    } catch (failure) {
      reportError(failure instanceof Error ? failure.message : "The checks could not run.");
    } finally {
      setChecking(false);
    }
  };
  return (
    <SettingGroup title="Diagnostics">
      <SettingRow
        label="Health checks"
        description={
          <>
            Checks the files Versionstead keeps its data in, and what it last recorded about
            sign-ins, Network access, connected PCs, accounts, package managers and scans. It
            changes and sends nothing.
            <span role="status" className="block">
              {/* Keyed, so a check that finds the same is announced again. */}
              {result && (
                <span key={result.checkedAt}>
                  {databaseText(result.database)}{" "}
                  {result.logBytes === null
                    ? "No log could be read."
                    : `The log holds ${fileSize(result.logBytes)}.`}
                  {problems > 0 &&
                    ` ${problems} other check${problems === 1 ? "" : "s"} found a problem.`}
                </span>
              )}
            </span>
            {/* Spans, not a list element: this sits inside the row's paragraph. */}
            {result && (
              <span role="list" aria-label="Other checks" className="block">
                {checks.map((item) => (
                  <span role="listitem" key={item.id} className="block">
                    {item.title}: {item.state === "problem" && <strong>Problem. </strong>}
                    {item.detail}
                  </span>
                ))}
              </span>
            )}
            {/* Outside the status: this counts up, and would be read out each minute. */}
            {result && <span className="block">Checked {timestamp(result.checkedAt)}.</span>}
          </>
        }
      >
        <div className="row-actions">
          {result && (
            <Button
              variant="ghost"
              onClick={() =>
                void copyText(
                  diagnosticsReport(
                    result,
                    snapshot.runtime,
                    app.update.currentVersion,
                    Boolean(window.versionstead),
                    checks,
                  ),
                  "Report copied. It holds no paths or names.",
                )
              }
            >
              Copy report
            </Button>
          )}
          <Button
            disabled={checking || connection !== "connected"}
            onClick={() => {
              void check();
            }}
          >
            {checking ? "Checking…" : "Run checks"}
          </Button>
        </div>
      </SettingRow>
      {openLogsFolder && (
        <SettingRow
          label="Logs folder"
          description="Logs record starts, stops, failed scans, connection changes and errors, without access codes or full paths."
        >
          <Button
            onClick={() =>
              void openLogsFolder().catch(() => reportError("The logs folder could not be opened."))
            }
          >
            Open logs folder
          </Button>
        </SettingRow>
      )}
    </SettingGroup>
  );
}

function GeneralSettings() {
  const { snapshot, app, change, unavailable, preference } = useSettingsSaves();
  const [showNotices, setShowNotices] = useState(false);
  if (!snapshot || !app) return null;
  const updateLabel =
    app.update.status === "current"
      ? "Up to date"
      : app.update.status === "available"
        ? `v${app.update.latestVersion} ${app.update.skipped ? "skipped" : "available"}`
        : app.update.status === "checking"
          ? "Checking…"
          : app.update.status === "unpublished"
            ? "No published release"
            : app.update.status === "failed"
              ? "Check failed"
              : "Check for updates";
  return (
    <>
      <SettingGroup title="App">
        <SettingRow
          label="Version"
          description={`${app.update.currentVersion} · ${app.localOrigin ?? (window.location.protocol === "versionstead:" ? "Local coordinator" : window.location.origin)}`}
        >
          <Button
            variant="ghost"
            disabled={unavailable(actionKeys.update) || app.update.status === "checking"}
            onClick={() => {
              void change("update", {}, "Versionstead release check finished.", "POST", {
                key: actionKeys.update,
              });
            }}
          >
            {updateLabel}
          </Button>
        </SettingRow>
        <SettingRow
          label="Check for Versionstead releases"
          description="Check GitHub for a stable application release once a day. Release checking does not install software."
        >
          <Switch
            aria-label="Check for Versionstead releases"
            checked={app.preferences.automaticAppUpdateChecks}
            disabled={unavailable(actionKeys.preference("automaticAppUpdateChecks"))}
            onCheckedChange={(value) =>
              preference("automaticAppUpdateChecks", value, "Release check preference saved.")
            }
          />
        </SettingRow>
        <SettingRow
          label="Setup checklist"
          description="The first steps again: check monitoring, choose what to watch, and run a scan."
        >
          <Button variant="ghost" render={<Link to="/welcome" />}>
            Open checklist
          </Button>
        </SettingRow>
        <SettingRow
          label="Open source notices"
          description="Licenses for the code and icons Versionstead adapted from other projects."
        >
          <Button variant="ghost" onClick={() => setShowNotices(true)}>
            View notices
          </Button>
        </SettingRow>
      </SettingGroup>
      {showNotices && (
        <Dialog title="Open source notices" onClose={() => setShowNotices(false)} drawer>
          <div className="text-sm break-words whitespace-pre-wrap">{notices}</div>
        </Dialog>
      )}
      <DesktopAppSettings />
      <DiagnosticsSettings snapshot={snapshot} app={app} />
      <p className="muted">
        Host: {hostLabel(snapshot.runtime.host, snapshot.runtime.platform)}.{" "}
        <Link to="/service" className="text-link">
          View background setup, scan history, and service health
        </Link>
        .
      </p>
    </>
  );
}
function KeybindingsSettings() {
  const { bindings, setBindings } = useAppearance();
  const [capture, setCapture] = useState<Command | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const mac = isMac();
  return (
    <>
      <SettingGroup title="Workspace shortcuts">
        {commands.map((command) => {
          const shown = bindings[command.id]
            ? formatShortcut(bindings[command.id], mac)
            : "Disabled";
          return (
            <SettingRow
              key={command.id}
              label={command.label}
              description={`Default: ${formatShortcut(command.binding, mac)}`}
            >
              <div className="row-actions">
                <Button
                  // The name holds the text the button shows, so it is also said by speech control.
                  aria-label={`Change shortcut for ${command.label}, currently ${shown}`}
                  onClick={() => {
                    setError(null);
                    setCapture(command.id);
                  }}
                >
                  <kbd>{shown}</kbd>
                </Button>
                <Button
                  variant="ghost"
                  aria-label={`Disable shortcut for ${command.label}`}
                  disabled={!bindings[command.id]}
                  onClick={() => setBindings({ ...bindings, [command.id]: "" })}
                >
                  Disable
                </Button>
              </div>
            </SettingRow>
          );
        })}
      </SettingGroup>
      <Button onClick={() => setResetting(true)}>Reset all shortcuts</Button>
      <p className="muted">
        Shortcuts are saved on this device and ignored while typing in a field or using a dialog.
        The command palette shortcut also works in a field when it uses {commandModifiers(mac)}.
      </p>
      {resetting && (
        <ConfirmDialog
          title="Reset all shortcuts?"
          description="Every workspace shortcut returns to its default on this device, including any you disabled. Shortcuts saved on project commands are not changed."
          confirmLabel="Reset shortcuts"
          onConfirm={() => {
            setBindings({ ...defaultBindings });
            setResetting(false);
          }}
          onClose={() => setResetting(false)}
        />
      )}
      {capture && (
        <Dialog
          title={`Shortcut: ${commands.find((c) => c.id === capture)!.label}`}
          onClose={() => setCapture(null)}
        >
          <p>Focus the field and press the new shortcut. Escape cancels; Tab leaves the field.</p>
          <Input
            autoFocus
            readOnly
            aria-label="Press a shortcut"
            value="Press keys…"
            onKeyDown={(event) => {
              // Tab and Escape keep their usual job, so the field never traps keyboard focus.
              if (event.key === "Tab" || event.key === "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              const chord = keyChord(event, mac);
              if (!chord) return;
              const conflict = bindingConflict(bindings, capture, chord);
              if (conflict) {
                setError(`Already used by ${conflict}. Disable or change that shortcut first.`);
                return;
              }
              if (
                !/^(?:(?:(?:mod|ctrl|meta|alt|shift)\+)*(?:[a-z0-9,/.-]|f(?:[1-9]|1[0-2]))|(?:(?:mod|ctrl|meta|alt)\+)+(?:shift\+)?arrow(?:up|down|left|right))$/.test(
                  chord,
                )
              ) {
                setError(
                  "This key is not supported. Use a letter, number, punctuation key, or function key, or hold a modifier with an arrow key.",
                );
                return;
              }
              setBindings({ ...bindings, [capture]: chord });
              setCapture(null);
            }}
          />
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}
        </Dialog>
      )}
    </>
  );
}

function ConnectProviderDialog({ kind, slot, onClose }: Account & { onClose: () => void }) {
  const { snapshot, change } = useApplication();
  const { snapshot: monitoring, pending } = useMonitoring();
  const [token, setToken] = useState("");
  // Why the last attempt failed. It belongs to this dialog, so it never outlives it or leaks elsewhere.
  const [error, fail, clearError] = useFailure();
  const name = kind === "github" ? "GitHub" : "GitLab";
  const key = accountKey({ kind, slot });
  const connecting = pending.has(key);
  const storageNote = snapshot ? credentialStorageMessage(snapshot) : null;
  return (
    // Closing mid-request would lose the message, so the dialog stays until the request settles.
    <Dialog
      title={slot ? `Connect a second ${name} account` : `Connect ${name}`}
      onClose={onClose}
      dismissible={!connecting}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          clearError();
          void change(
            "providers/connect",
            { kind, slot, token },
            `${providerName(kind, slot)} connected. Select repositories to start monitoring.`,
            "POST",
            { key, onError: fail },
          ).then((result) => {
            if (result) {
              setToken("");
              onClose();
            }
          });
        }}
      >
        <p>
          {kind === "github"
            ? "Use a fine-grained token with read access to Contents and Metadata for the repositories you want to scan. For private repository listing, use a token with access to those repositories."
            : "Use a GitLab token with read_api access for your selected projects. Versionstead reads repository files and never pushes changes."}
        </p>
        <label className="field-label">
          Read-only access token
          <Input
            autoFocus
            type="password"
            required
            autoComplete="off"
            spellCheck={false}
            maxLength={4096}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </label>
        <p className="muted small">
          {credentialStorageLocation(monitoring?.runtime.platform ?? "")} Tokens never appear in
          saved browser preferences.
        </p>
        <div className="dialog-actions">
          <Button
            variant="primary"
            type="submit"
            disabled={connecting || !snapshot?.credentialStorageAvailable || !token.trim()}
          >
            Connect
          </Button>
          {/* The CLI holds one sign-in, and that is the first account's. */}
          {!slot && (
            <Button
              type="button"
              disabled={
                connecting ||
                !snapshot?.credentialStorageAvailable ||
                !snapshot.tools[kind].available
              }
              onClick={() => {
                clearError();
                void change(
                  "providers/connect",
                  { kind, useCli: true },
                  `${name} connected from your signed-in CLI.`,
                  "POST",
                  { key, onError: fail },
                ).then((result) => {
                  if (result) onClose();
                });
              }}
            >
              Use signed-in {kind === "github" ? "gh" : "glab"} CLI
            </Button>
          )}
        </div>
        {storageNote && <p role="alert">{storageNote}</p>}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
function SourceControlSettings() {
  const { snapshot: app, change, discover, discovering } = useApplication();
  const { snapshot, pending, connection } = useMonitoring();
  const [connect, setConnect] = useState<Account | null>(null);
  const [picker, setPicker] = useState<Account | null>(null);
  const [disconnecting, setDisconnecting] = useState<Account | null>(null);
  const [disconnectError, failDisconnect, clearDisconnectError] = useFailure(
    disconnecting !== null,
  );
  if (!app || !snapshot) return null;
  const storageNote = credentialStorageMessage(app);
  const disabled = connection !== "connected";
  // Each control waits only for its own save, so changing one never holds back another.
  const unavailable = (key: string) => disabled || pending.has(key);
  return (
    <div className="source-control-settings">
      {snapshot.settings.paused && (
        <p className="source-control-note" role="status">
          Scheduled scans are paused in Scanning. Manual scans remain available.
        </p>
      )}
      <SettingGroup title="Accounts">
        {/* A provider's second account sits under its first. */}
        {app.providers
          .toSorted((a, b) => a.kind.localeCompare(b.kind) || (a.slot ?? 1) - (b.slot ?? 1))
          .map((provider) => {
            const account: Account = { kind: provider.kind, slot: provider.slot };
            const key = accountKey(account);
            const name = providerName(provider.kind, provider.slot);
            const Icon = provider.kind === "github" ? GitHubIcon : GitLabIcon;
            const tool = app.tools[provider.kind];
            const presentation = providerPresentation(provider, tool);
            const selected = snapshot.projects.filter(
              (p) =>
                p.repository?.provider === provider.kind && p.repository.slot === provider.slot,
            );
            return (
              <SourceControlRow
                key={key}
                name={name}
                icon={<Icon />}
                version={provider.slot ? null : tool.version}
                status={presentation.status}
                badge={presentation.badge}
                description={
                  presentation.account ? (
                    <>
                      Authenticated as{" "}
                      <RedactedSensitiveText
                        key={`${key}:${presentation.account}`}
                        value={presentation.account}
                        ariaLabel={`Toggle ${name} account visibility`}
                        revealTooltip="Click to reveal account"
                        hideTooltip="Click to hide account"
                      />
                      {presentation.description}
                    </>
                  ) : (
                    <span role={provider.error ? "alert" : undefined}>
                      {presentation.description}
                    </span>
                  )
                }
                control={
                  <Switch
                    aria-label={`Enable ${name} repository scans`}
                    checked={!!provider.account && provider.enabled}
                    disabled={
                      unavailable(key) || (!provider.account && !app.credentialStorageAvailable)
                    }
                    onCheckedChange={(enabled) => {
                      if (!provider.account) {
                        // The CLI's sign-in is all that is needed; Connect in the details takes a token instead.
                        if (tool.available && tool.signedIn === true)
                          void change(
                            "providers/connect",
                            { kind: provider.kind, useCli: true },
                            `${name} connected from your signed-in CLI.`,
                            "POST",
                            { key },
                          );
                        else setConnect(account);
                        return;
                      }
                      void change(
                        "providers",
                        { ...account, enabled },
                        `${name} scans ${enabled ? "enabled" : "paused"}.`,
                        "PATCH",
                        { key },
                      );
                    }}
                  />
                }
              >
                <div className="provider-detail-heading">
                  <h4>Selected repositories</h4>
                  <span className="muted small">{selected.length} selected</span>
                </div>
                <p>
                  {provider.account
                    ? "Choose the repositories and branches to monitor. Automatic scans follow your Scanning settings."
                    : "Connect your account, then choose the repositories to monitor. Account access alone never starts a scan."}
                </p>
                {selected.length > 0 && (
                  <ul className="provider-selected-repositories">
                    {selected.map((project) => (
                      <li key={project.id}>
                        <Link to="/projects" className="text-link">
                          {project.name}
                        </Link>
                        <code>{project.repository?.ref}</code>
                        <EvidenceBadge status={project.evidence.status} />
                      </li>
                    ))}
                  </ul>
                )}
                {storageNote && <p role="status">{storageNote}</p>}
                <div className="provider-actions">
                  <Button
                    size="sm"
                    disabled={unavailable(key) || !app.credentialStorageAvailable}
                    onClick={() => setConnect(account)}
                  >
                    {provider.account ? "Reconnect" : `Connect ${name}`}
                  </Button>
                  {provider.account && (
                    <>
                      <Button
                        size="sm"
                        disabled={disabled || !provider.enabled}
                        onClick={() => setPicker(account)}
                      >
                        Select repositories
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={unavailable(key)}
                        onClick={() => {
                          clearDisconnectError();
                          setDisconnecting(account);
                        }}
                      >
                        Disconnect
                      </Button>
                      {!provider.slot &&
                        !app.providers.some((p) => p.kind === provider.kind && p.slot) && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={disabled || !app.credentialStorageAvailable}
                            onClick={() => setConnect({ kind: provider.kind, slot: 2 })}
                          >
                            Add a second {name} account
                          </Button>
                        )}
                    </>
                  )}
                </div>
              </SourceControlRow>
            );
          })}
      </SettingGroup>
      <SettingGroup
        title="On this PC"
        action={
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Refresh source control tools"
                  aria-busy={discovering}
                  disabled={connection !== "connected" || discovering}
                  onClick={() => {
                    void discover();
                  }}
                >
                  <RefreshIcon refreshing={discovering} size="sm" />
                </Button>
              }
            />
            <TooltipPopup side="top">Rescan Git and hosting integrations</TooltipPopup>
          </Tooltip>
        }
      >
        <SourceControlRow
          name="Git"
          icon={<GitIcon />}
          status={app.tools.git.available ? "available" : "attention"}
          version={app.tools.git.version}
          badge={
            app.tools.git.available
              ? app.preferences.gitEnabled
                ? null
                : "Disabled"
              : "Not installed"
          }
          description={
            app.tools.git.available
              ? "Available"
              : "Not available on this PC. Install Git to include local repository context."
          }
          control={
            <Switch
              aria-label="Enable Git context"
              checked={app.tools.git.available && app.preferences.gitEnabled}
              disabled={
                unavailable(actionKeys.preference("gitEnabled")) || !app.tools.git.available
              }
              onCheckedChange={(value) => {
                void change(
                  "preferences",
                  { gitEnabled: value },
                  "Git context preference saved.",
                  "PATCH",
                  { key: actionKeys.preference("gitEnabled") },
                );
              }}
            />
          }
        >
          <h4>Local repository context</h4>
          <p>
            Include the branch, commit, and tracked working-tree status when scanning selected
            folders. Versionstead reads Git metadata without pulling, merging, or changing your
            files.
          </p>
          <Link to="/projects" className="text-link">
            View selected projects
          </Link>
        </SourceControlRow>
      </SettingGroup>
      <p className="source-control-note">
        Supports github.com and gitlab.com. Selected repositories appear in{" "}
        <Link to="/projects" className="text-link">
          Projects
        </Link>{" "}
        with dependency evidence, the scanned ref, and commit. How often they are scanned is set in{" "}
        <Link to="/settings/scanning" className="text-link">
          Scanning
        </Link>
        .
      </p>
      <p className="source-control-note">
        Not supported yet: Jujutsu, Azure DevOps, Bitbucket, Forgejo and Gitea.
      </p>
      {connect && <ConnectProviderDialog {...connect} onClose={() => setConnect(null)} />}
      {picker && (
        <AddProjectDialog
          initialSource={picker.kind}
          initialSlot={picker.slot}
          close={() => setPicker(null)}
          added={() => {}}
        />
      )}
      {disconnecting && (
        <ConfirmDialog
          danger
          title={`Disconnect ${providerName(disconnecting.kind, disconnecting.slot)}?`}
          description="Versionstead forgets the saved credential. Selected repositories keep their evidence but are not scanned until you reconnect. Revoke the token with the provider to fully end access."
          confirmLabel="Disconnect"
          pending={pending.has(accountKey(disconnecting))}
          error={disconnectError}
          onClose={() => setDisconnecting(null)}
          onConfirm={() => {
            clearDisconnectError();
            void change(
              "providers",
              { ...disconnecting, enabled: false, disconnect: true },
              `${providerName(disconnecting.kind, disconnecting.slot)} disconnected. Previous repository evidence is retained.`,
              "PATCH",
              { key: accountKey(disconnecting), onError: failDisconnect },
            ).then((result) => {
              if (result) setDisconnecting(null);
            });
          }}
        />
      )}
    </div>
  );
}

export function SettingsPage() {
  // This page's own route: the address changes first, and a section's route hooks would then throw.
  const path = useMatch({ strict: false, select: (match) => match.pathname });
  const { snapshot, error, refresh } = useApplication();
  // Every coordinator page reads monitoring's settings too, and shows nothing without them.
  const monitoring = useMonitoring();
  const section = settingsSections.find((s) => s.path === path) ?? settingsSections[0];
  // Appearance and Keybindings live in this device's storage, so they need no coordinator.
  const deviceOnly = path.endsWith("appearance") || path.endsWith("keybindings");
  return (
    <SettingsSearchTargets>
      <div className="settings-page">
        <div className="settings-title">
          <h1>{section.label}</h1>
          <p className="muted">{section.description}</p>
        </div>
        {error && !deviceOnly && (
          <div className="connection-banner warning" role="alert">
            {error}
            <Button
              onClick={() => {
                void refresh();
              }}
            >
              Retry
            </Button>
          </div>
        )}
        {path.endsWith("appearance") ? (
          <AppearanceSettings />
        ) : path.endsWith("keybindings") ? (
          <KeybindingsSettings />
        ) : !snapshot || !monitoring.snapshot ? (
          // The application's settings are read only once monitoring answers, so either can be missing.
          monitoring.connection === "disconnected" ? (
            <EmptyState
              title="These settings are not available right now"
              action={<Button onClick={() => void monitoring.refresh()}>Try again</Button>}
            >
              Versionstead's monitoring could not be reached, so these settings cannot be read or
              changed. Appearance and Keybindings are kept on this device and still work.
            </EmptyState>
          ) : (
            <EmptyState title="Loading settings">
              Connect to your local coordinator to read its preferences.
            </EmptyState>
          )
        ) : path.endsWith("source-control") ? (
          <SourceControlSettings />
        ) : path.endsWith("connections") ? (
          <ConnectionsSettings />
        ) : path.endsWith("project") ? (
          <ProjectSettings />
        ) : path.endsWith("scanning") ? (
          <ScanningSettings />
        ) : path.endsWith("notifications") ? (
          <NotificationSettings />
        ) : (
          <GeneralSettings />
        )}
      </div>
    </SettingsSearchTargets>
  );
}
