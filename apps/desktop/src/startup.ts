import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WindowTheme } from "@versionstead/contracts/desktop";

export const GPU_CACHE_DIRECTORIES = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
] as const;

export const GPU_CACHE_MARKER_FILE = "gpu-cache-electron-version";

/** Clears Chromium GPU shader caches before app.whenReady() whenever the Electron version changes,
 * preventing stale shader crashes after Electron upgrades. Never throws. */
export function clearStaleGpuCachesSync(
  userDataPath: string,
  electronVersion: string | undefined,
): boolean {
  if (!electronVersion) return false;
  const markerPath = join(userDataPath, GPU_CACHE_MARKER_FILE);
  try {
    let cachedVersion: string | undefined;
    try {
      cachedVersion = readFileSync(markerPath, "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    if (cachedVersion === electronVersion) return false;
    for (const name of GPU_CACHE_DIRECTORIES) {
      rmSync(join(userDataPath, name), { recursive: true, force: true });
    }
    mkdirSync(userDataPath, { recursive: true });
    writeFileSync(markerPath, `${electronVersion}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Longer than runner teardown and rescan timeouts (~20 s) so a double Quit during a healthy
 * shutdown waits, while a truly hung shutdown after 30 s gives the owner a clean escape hatch. */
export const SHUTDOWN_STALL_THRESHOLD_MS = 30_000;

export class ShutdownStallGuard {
  readonly #thresholdMs: number;
  readonly #now: () => number;
  #waitingSince: number | null = null;

  constructor(
    thresholdMs: number = SHUTDOWN_STALL_THRESHOLD_MS,
    now: () => number = () => performance.now(),
  ) {
    this.#thresholdMs = thresholdMs;
    this.#now = now;
  }

  /** Starts tracking a shutdown if not already started. Returns true when a repeated quit arrives
   * after the stall threshold has elapsed. */
  shouldForceExit(): boolean {
    const current = this.#now();
    if (this.#waitingSince === null) {
      this.#waitingSince = current;
      return false;
    }
    return current - this.#waitingSince >= this.#thresholdMs;
  }
}

export type LinuxColorScheme = "dark" | "light" | null;

const PORTAL_DEST = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const PORTAL_SETTINGS = "org.freedesktop.portal.Settings";
const APPEARANCE_NS = "org.freedesktop.appearance";
const COLOR_SCHEME_KEY = "color-scheme";

/** Decodes XDG Settings Portal color-scheme value (1 = prefer-dark, 0 = default/light, 2 = prefer-light). */
export function decodePortalColorScheme(value: number): LinuxColorScheme {
  return value === 1 ? "dark" : value === 0 || value === 2 ? "light" : null;
}

/** Parses gdbus `ReadOne` / `Read` output such as `(<<uint32 1>>,)` or `(<uint32 0>,)`. */
export function parseGdbusColorScheme(output: string): LinuxColorScheme {
  const match = /\buint32\s+(\d+)\b/.exec(output);
  return match ? decodePortalColorScheme(Number(match[1])) : null;
}

/** Parses a single `SettingChanged` signal block from `dbus-monitor --session`. */
export function parseDbusMonitorSignal(block: string): LinuxColorScheme | undefined {
  if (!block.includes(`"${APPEARANCE_NS}"`) || !block.includes(`"${COLOR_SCHEME_KEY}"`)) {
    return undefined;
  }
  const match = /\buint32\s+(\d+)\b/.exec(block);
  return match ? decodePortalColorScheme(Number(match[1])) : undefined;
}

/** Resolves Electron's `nativeTheme.themeSource` on Linux where Electron reads the XDG portal once
 * and ignores subsequent live changes (electron/electron#48736). */
export class ThemeSourceController {
  #source: WindowTheme;
  #systemScheme: LinuxColorScheme = null;
  readonly #applySource: (effective: WindowTheme) => void;

  constructor(initial: WindowTheme, applySource: (effective: WindowTheme) => void) {
    this.#source = initial;
    this.#applySource = applySource;
  }

  effective(): WindowTheme {
    return this.#source === "system" ? (this.#systemScheme ?? "system") : this.#source;
  }

  setSource(theme: WindowTheme): void {
    this.#source = theme;
    this.#applySource(this.effective());
  }

  setSystemScheme(scheme: LinuxColorScheme): void {
    this.#systemScheme = scheme;
    if (this.#source === "system") {
      this.#applySource(this.effective());
    }
  }
}

const MAX_DBUS_BUFFER_BYTES = 16 * 1024;

/** Watches XDG Settings Portal color-scheme changes on Linux without extra npm dependencies.
 * Gracefully no-ops when `gdbus` or `dbus-monitor` is unavailable. */
export function watchLinuxColorScheme(onChange: (scheme: LinuxColorScheme) => void): {
  stop: () => void;
} {
  let closed = false;
  let signaled = false;
  let monitorActive = true;
  let monitor: ChildProcess | null = null;

  const report = (scheme: LinuxColorScheme) => {
    if (!closed) onChange(scheme);
  };

  const handleMonitorUnavailable = () => {
    monitor = null;
    if (!monitorActive) return;
    monitorActive = false;
    // Revert to null so Electron's own resolution takes over instead of pinning a stale portal value.
    report(null);
  };

  const readInitial = (method: "ReadOne" | "Read") =>
    new Promise<LinuxColorScheme | null>((resolve) => {
      execFile(
        "gdbus",
        [
          "call",
          "--session",
          "--dest",
          PORTAL_DEST,
          "--object-path",
          PORTAL_PATH,
          "--method",
          `${PORTAL_SETTINGS}.${method}`,
          APPEARANCE_NS,
          COLOR_SCHEME_KEY,
        ],
        { timeout: 3_000, maxBuffer: 4096 },
        (error, stdout) => {
          if (error) resolve(null);
          else resolve(parseGdbusColorScheme(stdout));
        },
      );
    });

  void readInitial("ReadOne")
    .then((scheme) => (scheme === null ? readInitial("Read") : scheme))
    .then((scheme) => {
      if (scheme !== null && monitorActive && !signaled) report(scheme);
    })
    .catch(() => {});

  try {
    monitor = spawn(
      "dbus-monitor",
      [
        "--session",
        `type='signal',interface='${PORTAL_SETTINGS}',member='SettingChanged',path='${PORTAL_PATH}'`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    monitor.on("error", handleMonitorUnavailable);
    monitor.on("exit", handleMonitorUnavailable);
    let buffer = "";
    const flushSignal = (block: string) => {
      const parsed = parseDbusMonitorSignal(block);
      if (parsed !== undefined) {
        signaled = true;
        report(parsed);
      }
    };
    monitor.stdout?.setEncoding("utf8");
    monitor.stdout?.on("data", (chunk: string) => {
      if (closed) return;
      buffer += chunk;
      if (buffer.length > MAX_DBUS_BUFFER_BYTES) {
        buffer = buffer.slice(-MAX_DBUS_BUFFER_BYTES);
      }
      // Split whenever a new signal header begins; also parse immediately once a uint32 line completes.
      const parts = buffer.split(/(?=^signal\s)/m);
      for (let i = 0; i < parts.length - 1; i++) {
        flushSignal(parts[i]!);
      }
      const tail = parts.at(-1) ?? "";
      if (/\buint32\s+\d+\b[^\n]*\n/.test(tail)) {
        flushSignal(tail);
        buffer = "";
      } else {
        buffer = tail;
      }
    });
  } catch {
    monitor = null;
  }

  return {
    stop: () => {
      closed = true;
      if (monitor && !monitor.killed) {
        try {
          monitor.kill("SIGTERM");
        } catch {
          // Process may have already exited.
        }
      }
      monitor = null;
    },
  };
}

/**
 * The Windows identity behind the taskbar icon, notifications and the open-at-login entry. Electron
 * writes an Electron.lnk with this ID for a source run, so sharing the installed app's ID makes Windows
 * show that shortcut's icon, blank once the checkout is gone, for the installed app too.
 */
export function appUserModelId(packaged: boolean): string {
  return packaged ? "Versionstead.Desktop" : "Versionstead.Desktop.Source";
}
