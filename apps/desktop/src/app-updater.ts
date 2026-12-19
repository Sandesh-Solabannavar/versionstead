import {
  DOWNLOAD_FIRST,
  type AppUpdateInstallResult,
  type AppUpdateState,
} from "@versionstead/contracts/desktop";
import { installRefusal, nextAppUpdateState, type UpdaterEvent } from "./app-update-state.js";

type UpdaterEventName =
  | "checking-for-update"
  | "update-available"
  | "update-not-available"
  | "download-progress"
  | "update-downloaded"
  | "error";

/** The part of electron-updater's `autoUpdater` the app uses. */
export interface Updater {
  on(event: UpdaterEventName, listener: (info?: unknown) => void): unknown;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
}

const field = (info: unknown, key: string): unknown =>
  typeof info === "object" && info !== null ? (info as Record<string, unknown>)[key] : undefined;
const released = (type: "available" | "downloaded", info: unknown): UpdaterEvent => {
  const version = field(info, "version");
  return typeof version === "string" && version ? { type, version } : { type: "error" };
};
const numberOrZero = (value: unknown) => (typeof value === "number" ? value : 0);
const events: [UpdaterEventName, (info: unknown) => UpdaterEvent][] = [
  ["checking-for-update", () => ({ type: "checking" })],
  ["update-not-available", () => ({ type: "not-available" })],
  ["update-available", (info) => released("available", info)],
  [
    "download-progress",
    (info) => ({
      type: "progress",
      transferred: numberOrZero(field(info, "transferred")),
      total: numberOrZero(field(info, "total")),
    }),
  ],
  ["update-downloaded", (info) => released("downloaded", info)],
  // The library's error argument carries messages and paths, so it is dropped.
  ["error", () => ({ type: "error" })],
];
export interface AppUpdateDeps {
  updater: Updater | null;
  toolUpdateActive: () => boolean;
  closeActions: () => Promise<void>;
  publish: (state: AppUpdateState) => void;
  /** Starts the app afresh after an install that closed its work but did not take. */
  restart: () => void;
}
const busy = new Set<AppUpdateState["status"]>([
  "checking",
  "downloading",
  "downloaded",
  "installing",
]);

/** Owns the in-app update state in main, so a download outlives the window. */
export class AppUpdateController {
  readonly #deps: AppUpdateDeps;
  #state: AppUpdateState;
  #restarted = false;

  constructor(deps: AppUpdateDeps) {
    this.#deps = deps;
    this.#state = deps.updater ? { status: "idle" } : { status: "unsupported" };
    for (const [name, toEvent] of events)
      deps.updater?.on(name, (info) => this.#apply(toEvent(info)));
  }

  read(): AppUpdateState {
    return this.#state;
  }

  async download(): Promise<AppUpdateState> {
    const { updater } = this.#deps;
    if (!updater || busy.has(this.#state.status)) return this.#state;
    this.#apply({ type: "checking" });
    try {
      const result = await updater.checkForUpdates();
      if (result?.isUpdateAvailable) await updater.downloadUpdate();
      else this.#apply({ type: "not-available" });
    } catch {
      this.#apply({ type: "error" });
    }
    return this.#state;
  }

  async install(): Promise<AppUpdateInstallResult> {
    const { updater } = this.#deps;
    if (!updater) return { state: this.#state, refusal: DOWNLOAD_FIRST };
    if (this.#state.status === "installing") return { state: this.#state, refusal: null };
    const refusal = installRefusal(this.#state, this.#deps.toolUpdateActive());
    if (refusal !== null) return { state: this.#state, refusal };
    this.#apply({ type: "installing" });
    try {
      // The closing work runs first so the quit the installer triggers is near-instant.
      await this.#deps.closeActions();
      updater.quitAndInstall(true, true);
    } catch {
      this.#apply({ type: "error" });
    }
    return { state: this.#state, refusal: null };
  }

  #apply(event: UpdaterEvent) {
    // `installing` means the closing work has started, so the app's runners are gone for good.
    const installFailed = this.#state.status === "installing" && event.type === "error";
    const next = nextAppUpdateState(this.#state, event);
    if (next === this.#state) return;
    this.#state = next;
    this.#deps.publish(next);
    if (installFailed && !this.#restarted) {
      this.#restarted = true;
      this.#deps.restart();
    }
  }
}

/** electron-updater for the installed Windows app, or null anywhere else. Imported here, not at
 * the top, because it loads Electron. */
export async function createUpdater(): Promise<Updater | null> {
  if (process.platform !== "win32") return null;
  const { app } = await import("electron");
  if (!app.isPackaged) return null;
  // Its `autoUpdater` export is a getter Node's CommonJS detection misses, so read it off default.
  const { autoUpdater } = (await import("electron-updater")).default;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = null;
  return autoUpdater;
}
