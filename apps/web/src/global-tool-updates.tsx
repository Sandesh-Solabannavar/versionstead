import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowUpCircle, Copy, Download, LoaderCircle } from "lucide-react";
import type { ConnectedComputer } from "@versionstead/contracts/application";
import {
  appUpdatesManager,
  decodeAcceptedResponse,
  type Installation,
  type MonitoringSnapshot,
  vendorTools,
} from "@versionstead/contracts/monitoring";
import {
  decodeGlobalToolUpdateBatch,
  decodeGlobalToolUpdateBatchStatus,
  decodeGlobalToolUpdateCommand,
  decodeGlobalToolUpdateHistory,
  decodeGlobalToolUpdateOutput,
  decodeGlobalToolUpdateRun,
  decodeGlobalToolUpdateRuns,
  decodeRemoteUpdateStatus,
  globalToolUpdateActive,
  globalToolUpdateBatchActive,
  type GlobalToolUpdateBatch,
  type GlobalToolUpdateRecord,
  type GlobalToolUpdateRun,
  type RemoteUpdateStatus,
} from "@versionstead/contracts/global-tool-updates";
import { RequestError, request, useLiveMonitoringSnapshot, useMonitoring } from "./monitoring";
import { canUpdateInstallation, installationUpdate, pcUpdateHold, plural } from "./monitoring-view";
import { updateWarnings } from "./release-signals";
import { remoteUpdateHold } from "./remote-updates";
import {
  batchSummary,
  initialSelection,
  ipcMessage,
  previousVersion,
  toolUpdateRecords,
  updatableInstallations,
  updateAllEntries,
  updateRequest,
  updateAllGroups,
  type UpdateAllEntry,
} from "./update-all";
import { globalUpgradeCommand } from "./upgrade-commands";
import { updateBadge } from "./versions";
import {
  Button,
  CommandBlock,
  timestamp,
  ConfirmDialog,
  Dialog,
  UpdateKindBadge,
  copyText,
  useFailure,
} from "./ui";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./components/ui/tooltip";

export function useGlobalToolUpdates() {
  const { connection, refresh } = useMonitoring();
  const snapshot = useLiveMonitoringSnapshot();
  const [runs, setRuns] = useState<GlobalToolUpdateRun[]>([]);
  const [batch, setBatch] = useState<GlobalToolUpdateBatch | null>(null);
  const [history, setHistory] = useState<readonly GlobalToolUpdateRecord[]>(noHistory);
  const [error, setError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [pendingItem, setPendingItem] = useState<Installation | null>(null);
  const pending = useRef(new Set<string>());
  const api = window.versionstead;
  // Quick while an update runs; the effect restarts when that changes, so a timer set while idle
  // does not keep the first progress of a run waiting.
  const polling = runs.some(globalToolUpdateActive) || globalToolUpdateBatchActive(batch);
  useEffect(() => {
    if (!api?.globalToolUpdateStatus) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const [next, nextBatch] = await Promise.all([
          api.globalToolUpdateStatus().then(decodeGlobalToolUpdateRuns),
          api.globalToolUpdateBatch().then(decodeGlobalToolUpdateBatchStatus),
        ]);
        if (mounted) {
          setRuns([...next]);
          setBatch(nextBatch);
          setStatusError(null);
          timer = setTimeout(() => void poll(), polling ? 500 : 3000);
        }
      } catch {
        if (mounted) {
          setStatusError("Update status is unavailable. Reopen Versionstead and scan this PC.");
          timer = setTimeout(() => void poll(), 3000);
        }
      }
    };
    void poll();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [api, polling]);
  // The record on disk changes only when an update ends, so it is read then and when the page opens.
  useEffect(() => {
    if (!api?.globalToolUpdateHistory || polling) return;
    let mounted = true;
    void api
      .globalToolUpdateHistory()
      .then(decodeGlobalToolUpdateHistory)
      .then(
        (next) => mounted && setHistory(next),
        () => {},
      );
    return () => {
      mounted = false;
    };
  }, [api, polling]);
  // `backTo`: install that earlier version again instead of the update.
  const start = useCallback(
    async (item: Installation, backTo?: string) => {
      const launch = backTo ? api?.restoreGlobalTool : api?.updateGlobalTool;
      if (!launch || !item.rootId || pending.current.has(item.rootId)) return;
      pending.current.add(item.rootId);
      setPendingItem(item);
      setError(null);
      try {
        const run = decodeGlobalToolUpdateRun(
          await launch(
            backTo
              ? { installationId: item.id, expectedVersion: item.version, targetVersion: backTo }
              : updateRequest(item),
          ),
        );
        setRuns((previous) => [
          ...previous.filter((r) => r.rootId !== run.rootId || r.name !== run.name),
          run,
        ]);
        await refresh();
      } catch (failure) {
        setError(
          ipcMessage(
            failure,
            backTo
              ? "The previous version could not be installed. Scan this PC and retry."
              : "The update could not start. Scan this PC and retry.",
          ),
        );
      } finally {
        pending.current.delete(item.rootId);
        setPendingItem(null);
      }
    },
    [api, refresh],
  );
  // The confirmation shows why Update all could not start, so the dialog passes its own onError.
  const startAll = useCallback(
    async (items: readonly Installation[], onError: (message: string) => void) => {
      if (!api?.updateAllGlobalTools) return false;
      try {
        setBatch(
          decodeGlobalToolUpdateBatch(
            await api.updateAllGlobalTools({ items: items.map(updateRequest) }),
          ),
        );
        // The batch has started: the confirmation need not wait for the page to refresh.
        void refresh();
        return true;
      } catch (failure) {
        onError(ipcMessage(failure, "Update all could not start. Scan this PC and retry."));
        return false;
      }
    },
    [api, refresh],
  );
  const stopAll = useCallback(async () => {
    if (!api?.stopGlobalToolUpdates) return;
    try {
      setBatch(decodeGlobalToolUpdateBatchStatus(await api.stopGlobalToolUpdates()));
    } catch {
      setError("Update all could not be stopped. Quit Versionstead UI from the tray to stop it.");
    }
  }, [api]);
  // Reasons to ask before an update runs; empty runs it at once. Only the finding for the release
  // that would be installed counts (rows and sheets mark the same one), so a warning never
  // describes another version.
  const warnings = useCallback(
    (item: Installation) =>
      snapshot
        ? updateWarnings(
            installationUpdate(snapshot.findings, snapshot.device.id, item),
            snapshot.settings.releaseCooldownDays ?? 3,
            Date.now(),
          )
        : [],
    [snapshot],
  );
  // Unverified or in-flux PC results, or a lost connection, hold back updates and the commands
  // built from those results alike; the reason says which.
  const blocked = pcUpdateHold(connection === "connected", snapshot);
  // The end of an installation's last failed installer run, while the desktop app still holds it.
  const output = useCallback(
    async (installationId: string) =>
      api?.globalToolUpdateOutput
        ? decodeGlobalToolUpdateOutput(await api.globalToolUpdateOutput(installationId))
        : null,
    [api],
  );
  return {
    snapshot,
    runs,
    batch,
    history,
    output: api?.globalToolUpdateOutput ? output : null,
    start,
    startAll,
    stopAll,
    warnings,
    blocked,
    pendingItem,
    error: error ?? statusError,
    desktop: Boolean(api?.updateGlobalTool),
    remote: false,
  };
}
export type Updater = ReturnType<typeof useGlobalToolUpdates>;

const noRuns: GlobalToolUpdateRun[] = [];
const noHistory: readonly GlobalToolUpdateRecord[] = [];
// The coordinator passes a paired PC's refusal on as a 400 with an owner-safe message.
const refusal = (failure: unknown, fallback: string) =>
  failure instanceof RequestError && failure.status === 400 ? failure.message : fallback;

/**
 * Update now and Update all for a paired PC: the same controls as This PC's, run by that PC's
 * desktop app through the coordinators. Nothing is read until the PC is known.
 */
export function useRemoteGlobalToolUpdates(
  computer: ConnectedComputer | undefined,
  snapshot: MonitoringSnapshot | null,
): Updater {
  const ownLabel = useMonitoring().snapshot?.device.label ?? null;
  // A disabled environment refuses every read, so it is not polled; its hold says to turn it on.
  const path =
    computer?.enabled === false
      ? undefined
      : computer && `/api/application/computers/${encodeURIComponent(computer.id)}/updates`;
  // Each is kept with the PC it came from, so another PC's page, or a late answer, never shows it.
  const [read, setRead] = useState<{ path: string; status: RemoteUpdateStatus } | null>(null);
  // `polled`: a status read's refusal, which the next successful read clears.
  const [failure, setFailure] = useState<{
    path: string | undefined;
    message: string;
    polled?: boolean;
  } | null>(null);
  const status = read && read.path === path ? read.status : null;
  const error = failure && failure.path === path ? failure.message : null;
  const [pendingItem, setPendingItem] = useState<Installation | null>(null);
  const starting = useRef(false);
  const batch = status?.batch ?? null;
  const polling = globalToolUpdateBatchActive(batch);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let prior: RemoteUpdateStatus | null = null;
    const poll = async () => {
      try {
        const next = await request(path, decodeRemoteUpdateStatus, { signal: controller.signal });
        setRead({ path, status: next });
        // A start or stop refusal stays until its cause may have cleared: the permission or the app changed.
        const changed =
          prior !== null &&
          (prior.allowed !== next.allowed || prior.appRunning !== next.appRunning);
        prior = next;
        setFailure((held) => (held?.path === path && (held.polled || changed) ? null : held));
      } catch (cause) {
        // The last status stays. A refusal (such as an older paired PC) is shown, or the page
        // would only ever say to wait for the status.
        if (cause instanceof RequestError && cause.status === 400)
          setFailure({ path, message: cause.message, polled: true });
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), polling ? 2000 : 30000);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, polling]);
  const post = useCallback(
    async (suffix: string, body: unknown) => {
      if (!path) throw new Error("No paired PC.");
      await request(`${path}${suffix}`, decodeAcceptedResponse, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      // Accepted: read the status before returning, so the started run shows before the pending
      // button is released and a second press cannot meet the cooldown.
      await request(path, decodeRemoteUpdateStatus).then(
        (next) => setRead({ path, status: next }),
        () => {},
      );
    },
    [path],
  );
  const startAll = useCallback(
    async (items: readonly Installation[], onError: (message: string) => void) => {
      setFailure(null);
      try {
        await post("", { items: items.map(updateRequest) });
        return true;
      } catch (cause) {
        onError(refusal(cause, "Update all could not start. Refresh this PC and retry."));
        return false;
      }
    },
    [post],
  );
  const start = useCallback(
    // A paired PC is never asked for a previous version back, so the second argument has no use here.
    async (item: Installation, _backTo?: string) => {
      if (starting.current) return;
      starting.current = true;
      setPendingItem(item);
      await startAll([item], (message) => setFailure({ path, message }));
      starting.current = false;
      setPendingItem(null);
    },
    [startAll, path],
  );
  const stopAll = useCallback(async () => {
    try {
      await post("/stop", {});
    } catch (cause) {
      setFailure({ path, message: refusal(cause, "Update all could not be stopped.") });
    }
  }, [post, path]);
  // The same question This PC asks, about that PC's own findings.
  const warnings = useCallback(
    (item: Installation) =>
      snapshot
        ? updateWarnings(
            installationUpdate(snapshot.findings, snapshot.device.id, item),
            snapshot.settings.releaseCooldownDays ?? 3,
            Date.now(),
          )
        : [],
    [snapshot],
  );
  return {
    snapshot,
    runs: noRuns,
    batch,
    history: noHistory,
    output: null,
    start,
    startAll,
    stopAll,
    warnings,
    blocked: computer
      ? remoteUpdateHold(computer, status, snapshot, ownLabel)
      : "Reconnect to this PC",
    pendingItem,
    error,
    desktop: true,
    remote: true,
  };
}

export function GlobalToolUpdateButton({
  item,
  updater,
}: {
  item: Installation;
  updater: Updater;
}) {
  const run = updater.runs.find((r) => r.rootId === item.rootId && r.name === item.name);
  const batched = updater.batch?.items.find((entry) => entry.installationId === item.id);
  const active =
    Boolean(run && globalToolUpdateActive(run)) ||
    (batched !== undefined && ["preparing", "updating", "verifying"].includes(batched.status));
  const reasonId = useId();
  // The question put to the owner before an update with a warning, and the update it was about.
  const [asked, setAsked] = useState<{ update: string; warnings: string } | null>(null);
  const update = `${item.version} to ${item.availableVersion}`;
  // A system package is never updated from here: every client gets the system's own command to copy.
  // So does a tool of a manager the app does not run (pnpm).
  const copyOnly =
    !updater.desktop ||
    item.system !== undefined ||
    (item.manager !== undefined && !appUpdatesManager(item.manager));
  const available = canUpdateInstallation(item, updater.remote);
  // The question is about one update. If a scan changes the pair or takes the update away, the
  // question is dropped for good (it must not return if the pair does), and nothing is started.
  if (asked && (asked.update !== update || !available)) setAsked(null);
  if (!available && !active) return null;
  // Only the desktop app can run npm, Bun or a vendor's updater; a browser is handed the command to run itself,
  // unless the PC's results are unverified. Then the button stays, inactive, and says why.
  if (copyOnly) {
    const command = globalUpgradeCommand(item, item.availableVersion);
    if (!command) return null;
    const copyReason = updater.blocked ? `${updater.blocked} before copying a command.` : null;
    const copyButton = (
      <Button
        size="compact"
        variant="outline"
        aria-label={`Copy command for ${item.name}`}
        aria-disabled={copyReason ? true : undefined}
        aria-describedby={copyReason ? reasonId : undefined}
        onClick={() => {
          if (!copyReason) void copyText(command, "Command copied.");
        }}
      >
        <Copy className="size-3.5" />
        Copy command
      </Button>
    );
    return copyReason ? (
      <>
        <Tooltip>
          <TooltipTrigger render={copyButton} />
          <TooltipPopup>{copyReason}</TooltipPopup>
        </Tooltip>
        <span id={reasonId} className="sr-only">
          {copyReason}
        </span>
      </>
    ) : (
      copyButton
    );
  }
  const updatingAll = globalToolUpdateBatchActive(updater.batch);
  const locked =
    updater.pendingItem?.rootId === item.rootId ||
    updater.runs.some((r) => r.rootId === item.rootId && globalToolUpdateActive(r)) ||
    updatingAll;
  const busy = active || updater.pendingItem?.id === item.id;
  const label = busy ? "Updating…" : run?.status === "failed" ? "Retry update" : "Update now";
  const inactive = updater.blocked !== null || locked;
  // A disabled button never shows its tooltip, so an inactive one stays focusable and says why.
  const reason = updater.blocked
    ? `${updater.blocked} before updating.`
    : locked && !busy
      ? updatingAll
        ? "Update all is running."
        : "Another update in this global location is running."
      : null;
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="compact"
              variant="outline"
              aria-label={`${label} ${item.name}`}
              aria-busy={Boolean(busy)}
              aria-disabled={inactive || undefined}
              aria-describedby={reason ? reasonId : undefined}
              onClick={() => {
                if (inactive) return;
                const warnings = updater.warnings(item);
                if (warnings.length)
                  setAsked({ update, warnings: warnings.map((warning) => warning.text).join(" ") });
                else void updater.start(item);
              }}
            >
              {busy ? (
                <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
              ) : (
                <Download className="size-3.5" />
              )}
              {label}
            </Button>
          }
        />
        <TooltipPopup>
          {reason ??
            (item.vendor
              ? `Runs "${vendorTools[item.vendor].command}", which installs the newest release.`
              : `Update ${item.name} to ${item.availableVersion} using ${item.manager === "bun" ? "Bun" : "npm"} in its observed global location.`)}
        </TooltipPopup>
      </Tooltip>
      {reason && (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
      {asked && (
        // Escape declines the question only; it must not also close the evidence sheet this button sits in.
        // ponytail: inside that sheet, focus lands on the sheet afterwards (Base UI restores its popup a
        // frame after this dialog closes), not on this button; return it here if that proves disorienting.
        <div
          className="contents"
          onKeyDown={(event) => {
            if (event.key === "Escape") event.stopPropagation();
          }}
        >
          <ConfirmDialog
            title={`Update ${item.name} to ${item.availableVersion}?`}
            description={asked.warnings}
            confirmLabel="Update anyway"
            onConfirm={() => {
              setAsked(null);
              void updater.start(item);
            }}
            onClose={() => setAsked(null)}
          />
        </div>
      )}
    </>
  );
}

export function GlobalToolUpdateDetails({
  item,
  updater,
}: {
  item: Installation;
  updater: Updater;
}) {
  const [prepared, setPrepared] = useState<{ key: string; value: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { id, version, availableVersion, updateStatus, origin } = item;
  const commandKey = `${id}:${version}:${availableVersion}`;
  // Whether the desktop app runs this update itself: a vendor's updater, npm or Bun, never pnpm.
  const appRuns = updater.desktop && (item.vendor !== undefined || appUpdatesManager(item.manager));
  // The desktop prepares the exact command for the observed location; a browser shows the generic
  // one. Neither is shown while the PC's results are unverified.
  const command = updater.blocked
    ? null
    : appRuns && !item.vendor && !item.system
      ? prepared?.key === commandKey
        ? prepared.value
        : null
      : globalUpgradeCommand(item, availableVersion);
  useEffect(() => {
    const api = window.versionstead;
    if (
      !api?.globalToolUpdateCommand ||
      !availableVersion ||
      updateStatus !== "available" ||
      origin !== "registry" ||
      !appRuns ||
      updater.remote ||
      updater.blocked
    )
      return;
    let mounted = true;
    void api
      .globalToolUpdateCommand({
        installationId: id,
        expectedVersion: version,
        targetVersion: availableVersion,
      })
      .then((value) => {
        if (mounted) {
          setPrepared({ key: commandKey, value: decodeGlobalToolUpdateCommand(value) });
          setError(null);
        }
      })
      .catch((failure: unknown) => {
        if (mounted)
          setError(
            failure instanceof Error
              ? failure.message
              : "The update command could not be prepared.",
          );
      });
    return () => {
      mounted = false;
    };
  }, [
    id,
    version,
    availableVersion,
    updateStatus,
    origin,
    appRuns,
    updater.remote,
    updater.blocked,
    commandKey,
  ]);
  if (item.vendor && item.origin !== undefined && !item.system)
    return (
      <p className="muted small my-4">
        This copy was not installed by the vendor&apos;s installer. Update it the way you installed
        it.
      </p>
    );
  if (item.system)
    return (
      <section className="my-4 grid gap-3" aria-label="System package">
        {item.updateStatus === "available" && (
          <p className="flex items-center gap-2 small">
            <ArrowUpCircle className="size-4" />
            Version {item.availableVersion} is available.
          </p>
        )}
        <p className="muted small">
          Installed by your system as the Arch package {item.system.package}, so{" "}
          {item.vendor ? "its own updater" : "npm"} must not update it.{" "}
          {item.updateStatus !== "unknown" && item.updateCheckedAt ? (
            <>Compared with pacman&apos;s package lists as of {timestamp(item.updateCheckedAt)}.</>
          ) : (
            "Its version was not checked. Packages from the AUR, local builds and held-back packages are updated the way you installed them."
          )}
          {item.updateStatus === "available" &&
            " The command updates the whole system, because Arch does not support updating one package alone."}
        </p>
        {command && <CommandBlock key={command} command={command} label="Copy update command" />}
      </section>
    );
  if (item.updateStatus !== "available" || (!item.vendor && item.origin !== "registry"))
    return null;
  return (
    <section className="my-4 grid gap-3" aria-label={item.vendor ? "Update" : "Package update"}>
      <p className="flex items-center gap-2 small">
        <ArrowUpCircle className="size-4" />
        Version {item.availableVersion} is available.
      </p>
      {/* A browser has the command block below to copy from, so it gets no second button. */}
      {appRuns && <GlobalToolUpdateButton item={item} updater={updater} />}
      <p className="muted small">
        {item.manager === "pnpm"
          ? "Versionstead does not run pnpm. Copy the command and run it yourself."
          : item.vendor
            ? updater.remote
              ? "Versionstead cannot start this update from another PC. Update it on that PC."
              : updater.desktop
                ? `Updates run only when you launch them. ${item.name}'s own updater installs the newest release, which may be newer than the one shown. Quitting Versionstead does not stop it.`
                : "Updates run in the Versionstead desktop app."
            : updater.desktop
              ? "Updates run only when you launch them. The package manager uses its normal installation and lifecycle-script settings."
              : "Updates run in the Versionstead desktop app."}
      </p>
      {!updater.desktop && updater.blocked && (
        <p className="muted small">{updater.blocked} before copying a command.</p>
      )}
      {/* Keyed by the command, so a different one starts uncopied. */}
      {command && <CommandBlock key={command} command={command} label="Copy update command" />}
      {error && (
        <p className="error-text small" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** Offers what the installer printed before it failed: the desktop app holds only the end of it, in memory. */
export function UpdateOutputButton({
  installationId,
  name,
  updater,
}: {
  installationId: string;
  name: string;
  updater: Updater;
}) {
  const [shown, setShown] = useState<{ text: string | null } | null>(null);
  const read = updater.output;
  if (!read) return null;
  return (
    <>
      <Button
        size="compact"
        variant="ghost"
        aria-label={`Show output of the failed update of ${name}`}
        onClick={() =>
          void read(installationId).then(
            (text) => setShown({ text }),
            () => setShown({ text: null }),
          )
        }
      >
        Show output
      </Button>
      {shown && (
        <Dialog
          title={`Failed update of ${name}`}
          description="The end of what the package manager printed. Versionstead holds it in memory only and never writes it to a log."
          onClose={() => setShown(null)}
        >
          {shown.text ? (
            // Focusable, so the keyboard can scroll it.
            <pre className="project-command-output" aria-label="Installer output" tabIndex={0}>
              {shown.text}
            </pre>
          ) : (
            <p className="muted small">
              No output is held for this update: it printed nothing, or Versionstead restarted or
              ran this tool again since.
            </p>
          )}
          <div className="form-actions">
            {shown.text && (
              <Button onClick={() => void copyText(shown.text!, "Output copied.")}>
                Copy output
              </Button>
            )}
            <Button variant="primary" onClick={() => setShown(null)}>
              Close
            </Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

/**
 * What the desktop app updated for this tool and when, and the way back from the newest update:
 * the version it replaced, installed again by the same checked steps.
 */
export function GlobalToolUpdateHistory({
  item,
  updater,
}: {
  item: Installation;
  updater: Updater;
}) {
  const [asking, setAsking] = useState(false);
  const records = toolUpdateRecords(updater.history, item);
  if (!records.length) return null;
  const earlier = previousVersion(updater.history, item);
  const run = updater.runs.find((r) => r.rootId === item.rootId && r.name === item.name);
  const busy =
    Boolean(run && globalToolUpdateActive(run)) ||
    updater.pendingItem?.rootId === item.rootId ||
    globalToolUpdateBatchActive(updater.batch);
  const hold = updater.blocked ? `${updater.blocked} before installing a previous version.` : null;
  return (
    <section className="my-4 grid gap-3" aria-label="Updates made here">
      <h4>Updates made here</h4>
      <ul className="coverage-list flex-col">
        {records.slice(0, 5).map((entry) => (
          <li key={entry.at} className={entry.ok ? undefined : "error-text"}>
            {timestamp(entry.at)}: {entry.from} → {entry.to}
            {entry.ok ? "" : " (failed)"}
          </li>
        ))}
      </ul>
      {records.length > 5 && <p className="muted small">{records.length - 5} older not shown.</p>}
      {earlier && updater.desktop && !updater.remote && (
        <>
          <Button
            size="compact"
            variant="outline"
            className="justify-self-start"
            aria-disabled={busy || hold ? true : undefined}
            onClick={() => {
              if (!busy && !hold) setAsking(true);
            }}
          >
            Install {earlier} back
          </Button>
          {hold && <p className="muted small">{hold}</p>}
        </>
      )}
      {asking && earlier && (
        // Escape declines the question only; it must not also close the evidence sheet around it.
        <div
          className="contents"
          onKeyDown={(event) => {
            if (event.key === "Escape") event.stopPropagation();
          }}
        >
          <ConfirmDialog
            title={`Install ${item.name} ${earlier} back?`}
            description={`This replaces ${item.version} with the version it had before the last update here. An earlier version can have advisories the newer one fixed, and the next scan lists ${item.version} as an update again.`}
            confirmLabel={`Install ${earlier}`}
            onConfirm={() => {
              setAsking(false);
              void updater.start(item, earlier);
            }}
            onClose={() => setAsking(false)}
          />
        </div>
      )}
    </section>
  );
}

const itemStatus: Record<GlobalToolUpdateBatch["items"][number]["status"], string> = {
  waiting: "Waiting",
  preparing: "Checking",
  updating: "Installing",
  verifying: "Verifying",
  succeeded: "Updated",
  failed: "Failed",
  skipped: "Not started",
};

/** "Update all (N)": opens the confirmation for every verified update the desktop can run. */
export function UpdateAllButton({ updater }: { updater: Updater }) {
  const { snapshot } = updater;
  const [entries, setEntries] = useState<UpdateAllEntry[] | null>(null);
  const reasonId = useId();
  if (!updater.desktop || !snapshot) return null;
  // The label only counts the tools; the clock is read when the owner opens the confirmation.
  const count = updatableInstallations(snapshot.inventory.installations).length;
  if (count === 0) return null;
  const running =
    globalToolUpdateBatchActive(updater.batch) ||
    updater.pendingItem !== null ||
    updater.runs.some(globalToolUpdateActive);
  // A disabled button never shows its tooltip, so an inactive one stays focusable and says why.
  const reason = updater.blocked
    ? `${updater.blocked} before updating.`
    : running
      ? "Wait for the running update to finish."
      : null;
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="sm"
              aria-disabled={reason ? true : undefined}
              aria-describedby={reason ? reasonId : undefined}
              onClick={() => {
                if (!reason) setEntries(updateAllEntries(snapshot, Date.now()));
              }}
            >
              <Download className="size-3.5" />
              Update all ({count})
            </Button>
          }
        />
        <TooltipPopup>
          {reason ?? "Review every verified npm and Bun update, then install them one at a time."}
        </TooltipPopup>
      </Tooltip>
      {reason && (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
      {entries && (
        <UpdateAllDialog entries={entries} updater={updater} close={() => setEntries(null)} />
      )}
    </>
  );
}

/** Lists every package before anything runs. Releases younger than the cooldown and updates the owner snoozed or ignored start unticked. */
function UpdateAllDialog({
  entries,
  updater,
  close,
}: {
  entries: UpdateAllEntry[];
  updater: Updater;
  close: () => void;
}) {
  const [selected, setSelected] = useState(() => initialSelection(entries));
  const [error, fail, clearError] = useFailure();
  const [starting, setStarting] = useState(false);
  const notesId = useId();
  const chosen = entries.filter((entry) => selected.has(entry.item.id));
  const majors = chosen.filter((entry) => entry.kind === "major").length;
  // On a paired PC's page the updates run, and the rescan happens, on that PC.
  const ownId = useMonitoring().snapshot?.device.id;
  const target = updater.snapshot?.device;
  const rescanned = target && target.id !== ownId ? target.label : "this PC";
  return (
    <Dialog
      title={`Review ${plural(entries.length, "global tool update")}`}
      description={`Updates run one at a time in each tool's observed global location. Each is verified, and ${rescanned} is rescanned at the end.`}
      onClose={close}
      dismissible={!starting}
    >
      {updateAllGroups(entries).map((group) => (
        <section key={group.title} className="repository-selection">
          <h3>
            {group.title} ({group.items.length})
          </h3>
          {group.hint && <p className="muted small">{group.hint}</p>}
          <div className="repository-list">
            {group.items.map((entry) => {
              const { item } = entry;
              const manager = item.manager === "bun" ? "Bun" : "npm";
              const notes = `${notesId}-${item.id}`;
              const kind = updateBadge(item.version, item.availableVersion)?.label;
              const unknownAge = entry.ageUnknown && entry.held === null && !entry.tooNew;
              const noted = entry.held !== null || entry.warnings.length > 0 || kind || unknownAge;
              return (
                <label className="repository-choice" key={item.id}>
                  <input
                    type="checkbox"
                    // The name starts with the visible one; the rule and the warnings read as its description.
                    aria-label={`${item.name} ${item.version} to ${item.availableVersion} (${manager})`}
                    aria-describedby={noted ? notes : undefined}
                    checked={selected.has(item.id)}
                    disabled={starting}
                    onChange={(event) =>
                      setSelected((previous) => {
                        const next = new Set(previous);
                        if (event.target.checked) next.add(item.id);
                        else next.delete(item.id);
                        return next;
                      })
                    }
                  />
                  <span className="repository-choice-name">
                    <strong>{item.name}</strong>{" "}
                    <span className="mono">
                      {item.version} → {item.availableVersion}
                    </span>
                    <span className="table-subtext">{manager} global</span>
                    {noted && (
                      <span id={notes}>
                        {kind && <span className="sr-only">{kind} update. </span>}
                        {unknownAge && <span className="sr-only">Release age unknown. </span>}
                        {entry.held && <span className="table-subtext">{entry.held}</span>}
                        {entry.warnings.map((warning) => (
                          <span key={warning.kind} className="table-subtext">
                            {warning.text}
                          </span>
                        ))}
                      </span>
                    )}
                  </span>
                  <UpdateKindBadge installed={item.version} candidate={item.availableVersion} />
                </label>
              );
            })}
          </div>
        </section>
      ))}
      {majors > 0 && (
        <p className="muted small">
          {plural(majors, "major update")} can include breaking changes.
        </p>
      )}
      <p className="muted small">
        A failed update skips the rest of its global location. Stop takes effect after the current
        package finishes and starts nothing after it; it does not cancel an install already running.
        The package managers use their normal installation and lifecycle-script settings.
      </p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        <Button disabled={starting} onClick={close}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={starting || chosen.length === 0}
          onClick={() => {
            clearError();
            setStarting(true);
            void updater
              .startAll(
                chosen.map((entry) => entry.item),
                fail,
              )
              .then((started) => {
                setStarting(false);
                if (started) close();
              });
          }}
        >
          {`Update ${plural(chosen.length, "package")}`}
        </Button>
      </div>
    </Dialog>
  );
}

/** Each package's state while Update all runs, Stop, and the final summary. */
export function UpdateAllProgress({ updater }: { updater: Updater }) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const batch = updater.batch?.id === dismissed ? null : updater.batch;
  const running = batch !== null && batch.status !== "finished";
  const stopping = batch?.status === "stopping";
  const settledCount =
    batch?.items.filter(
      (item) =>
        item.status === "succeeded" || item.status === "failed" || item.status === "skipped",
    ).length ?? 0;
  const current = batch?.items.find(
    (item) =>
      item.status === "preparing" || item.status === "updating" || item.status === "verifying",
  );
  const summary = batch
    ? `${batchSummary(batch)}${current ? ` · ${current.name} ${current.previousVersion} → ${current.targetVersion}` : ""}`
    : "";
  return (
    <>
      {/* Always in the page, so the first message is announced as a change to a live region instead of arriving with it. */}
      <p role="status" className="sr-only" data-testid="update-all-status">
        {summary}
      </p>
      {batch && (
        <section className="panel panel-body mb-4" aria-label="Update all">
          <div className="coverage-row">
            <h2>Update all</h2>
            {running ? (
              <Button
                size="compact"
                variant="outline"
                // Once pressed, the name is the visible "Stopping…"; before, it says what Stop does. It
                // stays focusable, so keyboard focus is not dropped when it is pressed.
                aria-label={stopping ? undefined : "Stop Update all after the current package"}
                aria-disabled={stopping || undefined}
                onClick={() => {
                  if (!stopping) void updater.stopAll();
                }}
              >
                {stopping ? "Stopping…" : "Stop"}
              </Button>
            ) : (
              <Button
                size="compact"
                variant="ghost"
                onClick={() => {
                  setDismissed(batch.id);
                  // The button goes with the panel, so keyboard focus moves into the page.
                  document.getElementById("content")?.focus({ preventScroll: true });
                }}
              >
                Dismiss
              </Button>
            )}
          </div>
          {/* The live copy is the sr-only line above. */}
          <p className="small" aria-hidden="true">
            {summary}
          </p>
          {running && !stopping && (
            <p className="muted small">
              Stop takes effect after the current package finishes; it does not cancel an install
              already running.
            </p>
          )}
          {running && (
            <progress
              className="scan-meter"
              aria-label="Update all progress"
              value={settledCount}
              max={batch.items.length}
            />
          )}
          <ul className="coverage-list flex-col">
            {batch.items.map((item) => (
              <li
                key={item.installationId}
                className={item.status === "failed" ? "error-text" : undefined}
              >
                <strong>{item.name}</strong> {item.previousVersion} → {item.targetVersion} (
                {item.manager === "bun" ? "Bun" : "npm"}): {itemStatus[item.status]}
                {/* The runner words a skip "Not started: why"; the status already says so. */}
                {item.status === "failed" || item.status === "skipped"
                  ? ` — ${item.message.replace(/^Not started: /, "")}`
                  : ""}
                {item.status === "failed" && (
                  <>
                    {" "}
                    <UpdateOutputButton
                      installationId={item.installationId}
                      name={item.name}
                      updater={updater}
                    />
                  </>
                )}
              </li>
            ))}
          </ul>
          {batch.note && <p className="small error-text">{batch.note}</p>}
        </section>
      )}
    </>
  );
}
