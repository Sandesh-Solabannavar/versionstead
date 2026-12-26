import { spawn } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { access, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  APP_UPDATE_STALLED,
  DOWNLOAD_FIRST,
  type AppUpdateInstallResult,
  type AppUpdateState,
} from "@versionstead/contracts/desktop";
import { ownAppImage } from "@versionstead/server/appimage";
import { writeFileAtomically } from "@versionstead/server/atomic-write";
import {
  installRefusal,
  nextAppUpdateState,
  notAppliedMessage,
  type UpdaterEvent,
} from "./app-update-state.js";

type UpdaterEventName =
  | "checking-for-update"
  | "update-available"
  | "update-not-available"
  | "download-progress"
  | "update-downloaded"
  | "error";

/** The part of the library's own cancellation token the app uses; a check hands one out. */
interface Cancel {
  cancel(): void;
}

/** The part of electron-updater's `autoUpdater` the app uses. */
export interface Updater {
  on(event: UpdaterEventName, listener: (info?: unknown) => void): unknown;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; cancellationToken?: Cancel } | null>;
  downloadUpdate(cancellationToken?: Cancel): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
}

export const INSTALL_RECORD_FILE = "desktop-update-install.json";
// Windows Defender can scan the NSIS payload for over a minute before replacing the app, so an
// old-version launch inside this window is still treated as pending rather than failed.
export const INSTALL_APPLY_GRACE_MS = 5 * 60_000;
// A check or a download with no event for this long is given up. Signature checks after the last byte
// are quiet too, and Defender can slow those, so the wait is generous.
export const STALL_MS = 5 * 60_000;

interface InstallRecord {
  fromVersion: string;
  targetVersion: string;
  startedAt: number;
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

function parseInstallRecord(raw: string): InstallRecord | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.fromVersion !== "string" ||
      !record.fromVersion ||
      typeof record.targetVersion !== "string" ||
      !record.targetVersion ||
      typeof record.startedAt !== "number" ||
      !Number.isFinite(record.startedAt)
    ) {
      return null;
    }
    return {
      fromVersion: record.fromVersion,
      targetVersion: record.targetVersion,
      startedAt: record.startedAt,
    };
  } catch {
    return null;
  }
}

const SAFE_ERRNO = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "EEXIST",
  "EBUSY",
  "EAGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ENOSPC",
  "EROFS",
  "EISDIR",
  "ENOTDIR",
  "EMFILE",
  "ENFILE",
  "EIO",
  "EINVAL",
]);
const UPDATER_LOG_TOKEN = new RegExp(
  `\\b(ERR_[A-Z0-9_]+|${[...SAFE_ERRNO].join("|")})\\b|\\b(?:HttpError:\\s*|HTTP\\s+)(\\d{3})\\b`,
);

/** Extracts only a safe error code or HTTP status from electron-updater diagnostics, never paths or usernames. */
export function summarizeUpdaterLog(input: unknown): string | null {
  if (typeof input === "object" && input !== null) {
    const code = field(input, "code");
    if (typeof code === "string" && (code.startsWith("ERR_") || SAFE_ERRNO.has(code))) return code;
    const statusCode = field(input, "statusCode");
    if (typeof statusCode === "number" && Number.isInteger(statusCode)) return `HTTP_${statusCode}`;
    const message = field(input, "message");
    if (typeof message === "string") {
      const fromMessage = summarizeUpdaterLog(message);
      if (fromMessage) return fromMessage;
    }
    const name = field(input, "name");
    if (typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name)) return name;
  }
  if (typeof input === "string") {
    const match = UPDATER_LOG_TOKEN.exec(input);
    if (match) {
      if (match[1]) return match[1];
      if (match[2]) return `HTTP_${match[2]}`;
    }
  }
  return null;
}

export interface AppUpdateDeps {
  updater: Updater | null;
  toolUpdateActive: () => boolean;
  /** Whether a project command the owner started is running; the restart would stop it. */
  commandActive?: () => boolean;
  closeActions: () => Promise<void>;
  publish: (state: AppUpdateState) => void;
  /** Starts the app afresh after an install that closed its work but did not take. */
  restart: () => void;
  /** Checks whether a downloaded installer path still exists before tearing down active work. */
  fileExists?: (path: string) => boolean;
  /** Directory for persisting `desktop-update-install.json` across restarts. */
  userDataDir?: string;
  /** Current app version used to detect when a previous install did not apply. */
  currentVersion?: string;
  /** Clock override for tests. */
  now?: () => number;
  /** Grace window override for tests (defaults to INSTALL_APPLY_GRACE_MS). */
  installGraceMs?: number;
  /** Silence that ends a check or a download, for tests (defaults to STALL_MS). */
  stallMs?: number;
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
  #downloadedFile: string | null = null;
  #restarted = false;
  #graceTimer: ReturnType<typeof setTimeout> | null = null;
  #stallTimer: ReturnType<typeof setTimeout> | null = null;
  /** Counts download attempts, so one that was cancelled or gave up changes nothing when it settles. */
  #attempt = 0;
  #token: Cancel | null = null;

  constructor(deps: AppUpdateDeps) {
    this.#deps = deps;
    this.#state = deps.updater ? { status: "idle" } : { status: "unsupported" };
    for (const [name, toEvent] of events)
      deps.updater?.on(name, (info) => {
        if (name === "update-downloaded") {
          const downloadedFile = field(info, "downloadedFile");
          this.#downloadedFile =
            typeof downloadedFile === "string" && downloadedFile ? downloadedFile : null;
        }
        this.#apply(toEvent(info));
      });
  }

  read(): AppUpdateState {
    return this.#state;
  }

  dispose(): void {
    this.#clearGraceTimer();
    clearTimeout(this.#stallTimer ?? undefined);
  }

  /** Stops a download and puts Download update back on offer; anything else is left as it is. */
  cancel(): AppUpdateState {
    if (this.#state.status === "downloading" && this.#token) this.#end({ type: "cancelled" });
    return this.#state;
  }

  /** Ends the running attempt: its transfer is cancelled and its late result is ignored. */
  #end(event: UpdaterEvent) {
    this.#attempt++;
    this.#token?.cancel();
    this.#token = null;
    this.#apply(event);
  }

  /** Checks whether a prior install failed to replace the running app version; true on the first start of
   * the version it installed. */
  async checkInstallRecord(): Promise<boolean> {
    if (!this.#deps.updater || !this.#deps.userDataDir || !this.#deps.currentVersion) return false;
    const recordPath = join(this.#deps.userDataDir, INSTALL_RECORD_FILE);
    let raw: string;
    try {
      raw = await readFile(recordPath, "utf8");
    } catch {
      return false;
    }
    const record = parseInstallRecord(raw);
    if (!record || record.fromVersion !== this.#deps.currentVersion) {
      await rm(recordPath, { force: true }).catch(() => {});
      return record?.targetVersion === this.#deps.currentVersion;
    }
    const now = this.#deps.now ?? Date.now;
    const graceMs = this.#deps.installGraceMs ?? INSTALL_APPLY_GRACE_MS;
    const elapsed = now() - record.startedAt;
    const remaining = Math.min(graceMs, Math.max(0, graceMs - elapsed));
    const reportNotApplied = async () => {
      await rm(recordPath, { force: true }).catch(() => {});
      if (this.#state.status === "idle") {
        this.#apply({ type: "error", message: notAppliedMessage(record.targetVersion) });
      }
    };
    if (remaining <= 0) {
      await reportNotApplied();
      return false;
    }
    this.#clearGraceTimer();
    this.#graceTimer = setTimeout(() => {
      this.#graceTimer = null;
      void reportNotApplied();
    }, remaining);
    this.#graceTimer.unref?.();
    return false;
  }

  async download(): Promise<AppUpdateState> {
    const { updater } = this.#deps;
    if (!updater || busy.has(this.#state.status)) return this.#state;
    // Switch to `checking` synchronously before any await so concurrent clicks cannot race.
    this.#clearGraceTimer();
    this.#downloadedFile = null;
    const attempt = ++this.#attempt;
    this.#apply({ type: "checking" });
    await this.#removeInstallRecord();
    try {
      const result = await updater.checkForUpdates();
      // electron-updater can emit "error" and still resolve null; never overwrite that with "current".
      if (attempt !== this.#attempt || this.#state.status === "error") return this.#state;
      if (result?.isUpdateAvailable) {
        this.#token = result.cancellationToken ?? null;
        await updater.downloadUpdate(result.cancellationToken);
      } else this.#apply({ type: "not-available" });
    } catch {
      // A cancelled transfer rejects too, and that is no error.
      if (attempt === this.#attempt) this.#apply({ type: "error" });
    }
    if (attempt === this.#attempt) this.#token = null;
    return this.#state;
  }

  async install(): Promise<AppUpdateInstallResult> {
    const { updater } = this.#deps;
    if (!updater) return { state: this.#state, refusal: DOWNLOAD_FIRST };
    if (this.#state.status === "installing") return { state: this.#state, refusal: null };
    const refusal = installRefusal(
      this.#state,
      this.#deps.toolUpdateActive(),
      this.#deps.commandActive?.(),
    );
    if (refusal !== null) return { state: this.#state, refusal };
    const fileExists = this.#deps.fileExists ?? existsSync;
    if (this.#downloadedFile !== null && !fileExists(this.#downloadedFile)) {
      this.#downloadedFile = null;
      this.#apply({ type: "error" });
      return { state: this.#state, refusal: null };
    }
    const targetVersion = this.#state.status === "downloaded" ? this.#state.version : "";
    this.#clearGraceTimer();
    this.#apply({ type: "installing" });
    try {
      // The closing work runs first so the quit the installer triggers is near-instant.
      await this.#deps.closeActions();
      await this.#writeInstallRecord(targetVersion);
      updater.quitAndInstall(true, true);
    } catch {
      await this.#removeInstallRecord();
      this.#apply({ type: "error" });
    }
    return { state: this.#state, refusal: null };
  }

  #clearGraceTimer(): void {
    if (this.#graceTimer !== null) {
      clearTimeout(this.#graceTimer);
      this.#graceTimer = null;
    }
  }

  async #writeInstallRecord(targetVersion: string): Promise<void> {
    if (!this.#deps.userDataDir || !this.#deps.currentVersion || !targetVersion) return;
    const record: InstallRecord = {
      fromVersion: this.#deps.currentVersion,
      targetVersion,
      startedAt: (this.#deps.now ?? Date.now)(),
    };
    try {
      await mkdir(this.#deps.userDataDir, { recursive: true });
      await writeFileAtomically(
        join(this.#deps.userDataDir, INSTALL_RECORD_FILE),
        JSON.stringify(record),
        { mode: 0o600 },
      );
    } catch {
      // Never block an update install if the diagnostic record cannot be written.
    }
  }

  async #removeInstallRecord(): Promise<void> {
    if (!this.#deps.userDataDir) return;
    await rm(join(this.#deps.userDataDir, INSTALL_RECORD_FILE), { force: true }).catch(() => {});
  }

  #apply(event: UpdaterEvent) {
    // `installing` means the closing work has started, so the app's runners are gone for good.
    const installFailed = this.#state.status === "installing" && event.type === "error";
    const next = nextAppUpdateState(this.#state, event);
    if (next === this.#state) return;
    if (next.status !== "downloaded" && next.status !== "installing") this.#downloadedFile = null;
    this.#state = next;
    clearTimeout(this.#stallTimer ?? undefined);
    this.#stallTimer = null;
    if (next.status === "checking" || next.status === "downloading") {
      this.#stallTimer = setTimeout(
        () => this.#end({ type: "error", message: APP_UPDATE_STALLED }),
        this.#deps.stallMs ?? STALL_MS,
      );
      this.#stallTimer.unref?.();
    }
    this.#deps.publish(next);
    if (installFailed && !this.#restarted) {
      void this.#removeInstallRecord();
      this.#restarted = true;
      this.#deps.restart();
    }
  }
}

/** Puts a downloaded AppImage in place of the old one. The rename is atomic and a failed copy leaves the
 * old file alone, so a working app is there throughout. Running copies keep the file they started from. */
export function replaceAppImage(downloaded: string, appImage: string): void {
  const next = `${appImage}.new`;
  try {
    copyFileSync(downloaded, next, constants.COPYFILE_FICLONE);
    chmodSync(next, 0o755);
    renameSync(next, appImage);
  } catch (error) {
    rmSync(next, { force: true });
    throw error;
  }
  rmSync(downloaded, { force: true });
}

/** Starts the AppImage once this process is gone: before that the new app would meet the single-instance
 * lock and quit. The wait is the system's sh, because nothing from this app's mount outlives it. It closes
 * the descriptors it inherits: one is the pipe that would keep the old file mounted under the new app. */
export function relaunchAppImage(appImage: string, pid = process.pid): void {
  spawn(
    "/bin/sh",
    [
      "-c",
      `exec 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-
n=0; while [ $n -lt 300 ] && kill -0 "$1" 2>/dev/null; do n=$((n+1)); sleep 0.2; done; exec "$2"`,
      "sh",
      String(pid),
      appImage,
    ],
    { detached: true, stdio: "ignore" },
  ).unref();
}

/** electron-updater for the installed Windows app and the Linux AppImage, or null anywhere else.
 * Imported here, not at the top, because it loads Electron. */
export async function createUpdater(): Promise<Updater | null> {
  const appImage = ownAppImage();
  if (process.platform !== "win32" && appImage === null) return null;
  const { app } = await import("electron");
  if (!app.isPackaged) return null;
  // Where the AppImage's folder is not the owner's to write, the drawer says how to update by hand.
  if (appImage !== null)
    try {
      await access(dirname(appImage), constants.W_OK);
    } catch {
      return null;
    }
  // Its `autoUpdater` export is a getter Node's CommonJS detection misses, so read it off default.
  const library = (await import("electron-updater")).default;
  const autoUpdater =
    appImage === null
      ? library.autoUpdater
      : new (class extends library.AppImageUpdater {
          // The library's own step deletes the old file before it moves the new one in.
          protected override doInstall() {
            replaceAppImage(this.installerPath!, appImage);
            relaunchAppImage(appImage);
            return true;
          }
        })();
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  // Differential blockmap updates can fail under ARM64 x64-emulation; fall back to full installer.
  autoUpdater.disableDifferentialDownload = app.runningUnderARM64Translation === true;
  // Keep only redacted error/status codes so local paths and feed URLs never reach stderr.
  const log = (level: "warn" | "error") => (message?: unknown) => {
    const code = summarizeUpdaterLog(message);
    if (code) console.error(`App updater ${level}: ${code}`);
  };
  autoUpdater.logger = {
    info: () => {},
    warn: log("warn"),
    error: log("error"),
    debug: () => {},
  };
  return autoUpdater;
}
