import type { AppUpdate } from "@versionstead/contracts/application";
import {
  decodeAppUpdateInstallResult,
  decodeAppUpdateState,
  NO_INSTALLER,
  type AppUpdateState,
} from "@versionstead/contracts/desktop";
import { Check, Download, ExternalLink, RefreshCw, RotateCcw } from "lucide-react";
import { Fragment, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { AppLogo } from "./components/app-logo";
import {
  appUpdateProgress,
  appUpdateReadyNote,
  showsAppUpdater,
  updateHeadline,
  updateInstructions,
} from "./monitoring-view";
import { releaseSummary, type NoteBlock, type NoteText } from "./release-notes";
import { Button, Dialog, timestamp } from "./ui";

export const UPDATE_START_FAILED =
  "Versionstead could not start the update. Try again, or download it from the release page.";

/**
 * The desktop updater's state: `undefined` until the desktop first answers, so the steps for updating
 * by hand do not flash, and null when there is no updater (`unsupported`, or no bridge).
 */
export function useAppUpdateState(enabled = true) {
  const [state, setState] = useState<AppUpdateState | null | undefined>(() =>
    window.versionstead?.appUpdate ? undefined : null,
  );
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    const api = window.versionstead;
    if (!enabled || !api?.appUpdate) return;
    let active = true;
    let pushed = false;
    const accept = (value: unknown) => {
      if (!active) return;
      setRefusal(null);
      try {
        const next = decodeAppUpdateState(value);
        setState(next.status === "unsupported" ? null : next);
      } catch {
        setState(null);
      }
    };
    // A pushed state is newer than the opening snapshot, so the snapshot never overwrites it.
    void api.appUpdate().then(
      (value) => !pushed && accept(value),
      () => !pushed && accept(null),
    );
    const stop = api.onAppUpdate?.((value) => {
      pushed = true;
      accept(value);
    });
    return () => {
      active = false;
      stop?.();
    };
  }, [enabled]);
  return { state, refusal, setRefusal };
}

/**
 * Calls `open` when the address asks for the update drawer (`#updates`): the tray's release line and
 * its notification open the window there, at load or while the window is already showing.
 */
export function useUpdatesRequested(open: () => void) {
  const show = useEffectEvent(() => {
    if (window.location.hash !== "#updates") return;
    open();
    // Taken off the address, so asking again after the drawer was closed is a change again.
    history.replaceState(history.state, "", window.location.pathname + window.location.search);
  });
  useEffect(() => {
    show();
    window.addEventListener("hashchange", show);
    return () => window.removeEventListener("hashchange", show);
  }, []);
}

/** Versionstead's own release: what is running, the one next step, and what the release changed. */
export function UpdateDrawer({
  update,
  packaged,
  platform,
  checkDisabled,
  onCheck,
  onClose,
  bridge: externalBridge,
  locked = false,
  onSkip,
  children,
}: {
  update: AppUpdate | undefined;
  packaged: boolean;
  /** The coordinator's platform, which decides the package to download. */
  platform: string;
  checkDisabled: boolean;
  onCheck: () => void;
  onClose: () => void;
  bridge?: ReturnType<typeof useAppUpdateState>;
  /** Update everything is running and has this PC's update in hand. */
  locked?: boolean;
  /** Skips the named release, or with null offers the skipped one again. */
  onSkip?: (version: string | null) => void;
  /** Update everything, for an owner with paired PCs. */
  children?: ReactNode;
}) {
  const ownBridge = useAppUpdateState(!externalBridge);
  const bridge = externalBridge ?? ownBridge;
  const available = update?.status === "available";
  // The coordinator's own release check still drives idle; a supported updater replaces the manual steps.
  const app = bridge.state && showsAppUpdater(bridge.state.status, available) ? bridge.state : null;
  const manual = available && bridge.state === null;
  const checking = update?.status === "checking";
  const headline = updateHeadline(update, app, packaged);
  return (
    <Dialog
      drawer
      title="Versionstead updates"
      onClose={onClose}
      footer={
        <>
          <span className="muted small">
            {update?.checkedAt ? <>Checked {timestamp(update.checkedAt)}</> : "Not checked yet"}
          </span>
          <Button variant="ghost" disabled={checkDisabled || checking} onClick={onCheck}>
            <RefreshCw className={checking ? "update-checking" : undefined} aria-hidden />
            Check for updates
          </Button>
        </>
      }
    >
      <div className="update-headline">
        <AppLogo />
        <div role="status">
          <h3>{headline.title}</h3>
          <p>
            {headline.verified && <Check size={15} aria-hidden />}
            {headline.detail}
          </p>
        </div>
      </div>
      {update?.error && (
        <div className="update-action">
          <p className="error-text" role="alert">
            {update.error}
          </p>
        </div>
      )}
      {app && (
        <AppUpdateAction
          state={app}
          locked={locked}
          refusal={bridge.refusal}
          onRefusal={bridge.setRefusal}
        />
      )}
      {available && update.latestVersion && onSkip && (!app || app.status === "idle") && (
        <div className="update-action">
          {update.skipped ? (
            <>
              <p className="muted">{`You skipped ${update.latestVersion}. A newer release is offered again.`}</p>
              <Button variant="ghost" onClick={() => onSkip(null)}>
                Offer it again
              </Button>
            </>
          ) : (
            <Button variant="ghost" onClick={() => onSkip(update.latestVersion)}>
              Skip this version
            </Button>
          )}
        </div>
      )}
      {manual && update.latestVersion && (
        <div className="update-action">
          {packaged && update.releaseUrl && (
            <Button
              variant="primary"
              render={<a href={update.releaseUrl} target="_blank" rel="noreferrer" />}
            >
              Open release page <ExternalLink aria-hidden />
            </Button>
          )}
          <p className="muted">{updateInstructions(packaged, update.latestVersion, platform)}</p>
        </div>
      )}
      {children}
      {update?.notes && update.latestVersion && (
        <ReleaseNotes
          title={
            update.latestVersion === update.currentVersion
              ? "In this version"
              : `What’s new in ${update.latestVersion}`
          }
          markdown={update.notes}
          url={update.releaseUrl}
          showInstall={manual && packaged}
        />
      )}
    </Dialog>
  );
}

function AppUpdateAction({
  state,
  locked,
  refusal,
  onRefusal,
}: {
  state: AppUpdateState;
  locked: boolean;
  refusal: string | null;
  onRefusal: (message: string | null) => void;
}) {
  const api = window.versionstead;
  const [busy, setBusy] = useState(false);
  const start = (call: (() => Promise<unknown>) | undefined, isInstall: boolean) => {
    setBusy(true);
    onRefusal(null);
    void (call?.() ?? Promise.reject(new Error("unavailable")))
      .then((value) => {
        if (isInstall) onRefusal(decodeAppUpdateInstallResult(value).refusal);
        else decodeAppUpdateState(value);
      })
      // The failure's own message is never shown, only fixed copy.
      .catch(() => onRefusal(UPDATE_START_FAILED))
      .finally(() => setBusy(false));
  };
  return (
    <div className="update-action">
      <AppUpdateStep
        state={state}
        busy={busy || locked}
        download={() => start(api?.downloadAppUpdate, false)}
        // A cancel that fails leaves the download in view, which says so by itself.
        cancel={() => void api?.cancelAppUpdate?.().catch(() => {})}
        install={() => start(api?.installAppUpdate, true)}
      />
      {refusal && (
        <p className="error-text" role="alert">
          {refusal}
        </p>
      )}
    </div>
  );
}

function AppUpdateStep({
  state,
  busy,
  download,
  cancel,
  install,
}: {
  state: AppUpdateState;
  busy: boolean;
  download: () => void;
  cancel: () => void;
  install: () => void;
}) {
  switch (state.status) {
    case "downloading": {
      const progress = appUpdateProgress(state);
      return (
        <>
          <div className="update-download">
            <strong>Downloading</strong>
            <span className="muted">{progress}</span>
          </div>
          <progress
            className="update-progress"
            max={100}
            value={state.percent}
            aria-label={`Downloading ${state.version}`}
            aria-valuetext={progress}
          />
          <p className="muted">You can keep working or close this panel.</p>
          <Button onClick={cancel}>Cancel download</Button>
        </>
      );
    }
    case "downloaded":
      return (
        <>
          <Button variant="primary" disabled={busy} onClick={install}>
            <RotateCcw aria-hidden />
            Restart to install
          </Button>
          <p className="muted">{appUpdateReadyNote(state.version)}</p>
        </>
      );
    case "installing":
      return <p className="muted">Versionstead closes and opens again when it is done.</p>;
    case "current":
    case "error":
      return (
        <>
          <p className="error-text" role="alert">
            {state.status === "error" ? state.message : NO_INSTALLER}
          </p>
          <Button variant="primary" disabled={busy} onClick={download}>
            <RotateCcw aria-hidden />
            Try again
          </Button>
        </>
      );
    default:
      return (
        <>
          <Button
            variant="primary"
            disabled={busy || state.status === "checking"}
            onClick={download}
          >
            <Download aria-hidden />
            Download update
          </Button>
          <p className="muted">Versionstead keeps running until you choose to restart.</p>
        </>
      );
  }
}

const noteLine = (parts: NoteText[]) =>
  parts.map((part, index) =>
    part.kind === "strong" ? (
      <strong key={index}>{part.text}</strong>
    ) : part.kind === "code" ? (
      <code key={index}>{part.text}</code>
    ) : (
      <Fragment key={index}>{part.text}</Fragment>
    ),
  );

function NoteList({ items }: { items: NoteText[][] }) {
  return (
    <ul>
      {items.map((item, index) => (
        <li key={index}>{noteLine(item)}</li>
      ))}
    </ul>
  );
}

const noteBlock = (block: NoteBlock, index: number) =>
  block.kind === "heading" ? (
    <h4 key={index}>{noteLine(block.text)}</h4>
  ) : block.kind === "list" ? (
    <NoteList key={index} items={block.items} />
  ) : (
    <p key={index}>{noteLine(block.text)}</p>
  );

function ReleaseNotes({
  title,
  markdown,
  url,
  showInstall,
}: {
  title: string;
  markdown: string;
  url: string | null;
  showInstall: boolean;
}) {
  const { groups, written, install } = releaseSummary(markdown);
  return (
    <section className="release-notes">
      <h3>{title}</h3>
      {written.map(noteBlock)}
      {groups.map((group) => (
        <Fragment key={group.title}>
          <h4>{group.title}</h4>
          <NoteList items={group.items} />
        </Fragment>
      ))}
      {!groups.length && !written.length && (
        <p className="muted">This release lists no changes to how the app works.</p>
      )}
      {showInstall && install.map(noteBlock)}
      {url && (
        <a className="text-link" href={url} target="_blank" rel="noreferrer">
          Full release notes <ExternalLink size={13} aria-hidden />
        </a>
      )}
    </section>
  );
}
