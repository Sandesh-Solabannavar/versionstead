import { spawn } from "node:child_process";
import { access, constants, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, delimiter } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import semver from "semver";
import {
  vendorTools,
  vendorUpdatable,
  type GlobalToolSource,
  type Installation,
  type VendorTool,
} from "@versionstead/contracts/monitoring";
import {
  discoverGlobalToolSources,
  npmGlobalCommand,
  readGlobalInstallation,
} from "./inventory.ts";
import { stopProcessTree } from "./process-tree.ts";
import { object, readSelectedFile, string, InputError, packageName } from "./projects.ts";
import { noAutoInstall, toolDirectories, toolExecutable } from "./tool-paths.ts";
import {
  readVendorInstallation,
  vendorHost,
  vendorLocation,
  type VendorHost,
} from "./vendor-tools.ts";

export type GlobalToolUpdatePlan = {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  command: string;
  /** The package manager's location; null when a vendor's own updater runs. */
  source: GlobalToolSource | null;
};

const noStableUpdate = "This package has no supported stable update. Scan this PC again.";
const changedSinceScan = "This installation or its source changed. Scan this PC before updating.";

async function readTarget(source: GlobalToolSource, name: string) {
  let requested: string | null = null;
  if (source.manager === "bun" && source.root) {
    const text = await readSelectedFile(dirname(source.root), "package.json", 1024 * 1024);
    if (text === null)
      throw new InputError("The Bun global dependency manifest is missing. Scan this PC again.");
    const manifest = object(JSON.parse(text));
    requested = string(object(manifest.dependencies ?? {})[name]);
    if (requested === null)
      throw new InputError("This package is no longer declared in the Bun global manifest.");
  }
  return readGlobalInstallation(source, name, requested);
}

const stableUpdate = (item: Installation) =>
  item.updateStatus === "available" &&
  item.availableVersion !== null &&
  semver.valid(item.availableVersion) !== null &&
  !semver.prerelease(item.availableVersion) &&
  semver.valid(item.version) !== null &&
  !semver.prerelease(item.version) &&
  semver.gt(item.availableVersion, item.version);

/** The way back after an update: an earlier stable version, named by the caller from its own record. */
const earlierStable = (item: Installation) =>
  item.availableVersion !== null &&
  semver.valid(item.availableVersion) !== null &&
  !semver.prerelease(item.availableVersion) &&
  semver.valid(item.version) !== null &&
  semver.lt(item.availableVersion, item.version);

function updateSpec(item: Installation, back = false) {
  if (
    !packageName(item.name) ||
    !item.packageId ||
    !packageName(item.packageId) ||
    item.origin !== "registry" ||
    !(back ? earlierStable(item) : stableUpdate(item))
  )
    throw new InputError(noStableUpdate);
  return item.name === item.packageId
    ? `${item.packageId}@${item.availableVersion}`
    : `${item.name}@npm:${item.packageId}@${item.availableVersion}`;
}

/** The owner's environment without runtime overrides, with the same tool search path as discovery. */
function updaterEnvironment(source: NodeJS.ProcessEnv, ...removed: string[]): NodeJS.ProcessEnv {
  const dropped = ["PATH", "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE", ...removed];
  return {
    ...Object.fromEntries(
      Object.entries(source).filter(([key]) => !dropped.includes(key.toUpperCase())),
    ),
    PATH: toolDirectories(source).join(delimiter),
    // The environment discovery ran the manager with: no mise auto-install, no injected Bun options.
    ...noAutoInstall,
    BUN_OPTIONS: "",
  };
}

/** Proves the install again, as the CLI may have updated itself since the scan. */
async function resolveVendorUpdate(
  tool: VendorTool,
  item: Installation,
  host: VendorHost,
): Promise<GlobalToolUpdatePlan> {
  if (!vendorUpdatable(item) || !stableUpdate(item)) throw new InputError(noStableUpdate);
  const { name, command } = vendorTools[tool];
  const location = vendorLocation(tool, host);
  // An unreadable version proves nothing either.
  const fresh = await readVendorInstallation(tool, host).catch(() => null);
  // The id covers the tool, its location and its version.
  if (!location || !fresh || fresh.id !== item.id || fresh.rootId !== item.rootId)
    throw new InputError(changedSinceScan);
  const { executable, codexHome } = location;
  // Codex's updater adds a release folder and relinks `current`; the others replace their launcher.
  const folder = codexHome ? join(codexHome, "packages", "standalone") : dirname(executable);
  for (const path of [folder, executable])
    await access(path, constants.W_OK).catch((error: NodeJS.ErrnoException) => {
      // Anything else is no refusal: a running program can report ETXTBSY.
      if (["EACCES", "EPERM", "EROFS"].includes(error.code ?? ""))
        throw new InputError(
          `${name}'s folder is not writable. Run "${command}" in an authorized terminal, then scan this PC.`,
        );
    });
  // The scan's own switch for Antigravity would make its updater do nothing.
  const env = updaterEnvironment(host.env, "AGY_CLI_DISABLE_AUTO_UPDATE", "CODEX_HOME");
  if (codexHome) env.CODEX_HOME = codexHome;
  // The owner's home, as in a new terminal: a shared temporary folder could hold another user's CLI settings.
  return { executable, args: ["update"], cwd: host.home, env, command, source: null };
}

/** These functions are imported only by the owner-session desktop runner, never by scans/HTTP. */
export async function resolveGlobalToolUpdate(
  item: Installation,
  signal?: AbortSignal,
  options: {
    discover?: typeof discoverGlobalToolSources;
    npm?: typeof npmGlobalCommand;
    executable?: typeof toolExecutable;
    vendor?: VendorHost;
    /** `availableVersion` is an earlier version to install back. A vendor's updater has no such way. */
    back?: boolean;
  } = {},
): Promise<GlobalToolUpdatePlan> {
  if (item.vendor) return resolveVendorUpdate(item.vendor, item, options.vendor ?? vendorHost());
  const spec = updateSpec(item, options.back);
  const sources = await (options.discover ?? discoverGlobalToolSources)(signal);
  const source = sources.find((s) => s.manager === item.manager);
  if (!source || source.status !== "detected" || !source.root || source.registry !== "public")
    throw new InputError("The owning package manager is unavailable. Scan this PC again.");
  const fresh = await readTarget(source, item.name);
  if (
    fresh.id !== item.id ||
    fresh.rootId !== item.rootId ||
    fresh.version !== item.version ||
    fresh.packageId !== item.packageId ||
    fresh.origin !== "registry"
  )
    throw new InputError(changedSinceScan);
  const cwd = await realpath(source.manager === "bun" ? dirname(source.root) : tmpdir());
  const env = updaterEnvironment(process.env);
  let executable: string;
  let args: string[];
  if (source.manager === "npm") {
    const npm = await (options.npm ?? npmGlobalCommand)();
    if (!npm || npm.version !== source.version)
      throw new InputError("npm changed during update preparation. Retry after scanning.");
    const prefix =
      process.platform === "win32" ? dirname(source.root) : dirname(dirname(source.root));
    if (process.platform !== "win32" && dirname(source.root) !== join(prefix, "lib"))
      throw new InputError("This npm global prefix cannot be verified.");
    args = [
      npm.cli,
      "install",
      "--global",
      "--prefix",
      prefix,
      "--registry=https://registry.npmjs.org/",
      "--no-audit",
      "--no-fund",
      "--fetch-retries=0",
      "--fetch-timeout=20000",
    ];
    // Preserve package-manager lifecycle behavior, including npm 12's per-package approval.
    if (semver.major(npm.version) >= 12) args.push(`--allow-scripts=${item.packageId}`);
    args.push(spec);
    executable = npm.executable;
  } else {
    const bun = await (options.executable ?? toolExecutable)(
      process.platform === "win32" ? "bun.exe" : "bun",
    );
    if (!bun) throw new InputError("Bun is no longer available. Scan this PC again.");
    executable = bun;
    args = ["add", "--global", "--exact", "--no-progress", spec];
    env.BUN_INSTALL_GLOBAL_DIR = dirname(source.root);
  }
  const quote = (word: string) =>
    process.platform === "win32"
      ? `'${word.replace(/['\u2018\u2019]/g, "$&$&")}'`
      : `'${word.replaceAll("'", "'\\''")}'`;
  const environment =
    source.manager === "bun"
      ? process.platform === "win32"
        ? `$env:BUN_INSTALL_GLOBAL_DIR=${quote(dirname(source.root))}; `
        : `BUN_INSTALL_GLOBAL_DIR=${quote(dirname(source.root))} `
      : "";
  const command = `${environment}${process.platform === "win32" ? "& " : ""}${[executable, ...args].map(quote).join(" ")}`;
  return { executable, args, cwd, env, command, source };
}

/** Exit code 0 proves nothing: an administrator's pin can make a vendor's updater do nothing. */
async function verifyVendorUpdate(tool: VendorTool, item: Installation, host: VendorHost) {
  const { name, command } = vendorTools[tool];
  const fresh = await readVendorInstallation(tool, host).catch(() => null);
  if (!fresh)
    throw new InputError(
      "The updater finished, but the installed version could not be read. Scan this PC.",
    );
  if (!item.availableVersion || semver.lt(fresh.version, item.availableVersion))
    throw new InputError(
      `The updater finished, but ${name} is still ${fresh.version}. Run "${command}" in a terminal to see why, then scan this PC.`,
    );
}

export async function verifyGlobalToolUpdate(
  plan: GlobalToolUpdatePlan,
  item: Installation,
  host?: VendorHost,
) {
  if (item.vendor) return verifyVendorUpdate(item.vendor, item, host ?? vendorHost());
  const fresh = await readTarget(plan.source!, item.name);
  if (
    fresh.packageId !== item.packageId ||
    fresh.rootId !== item.rootId ||
    fresh.origin !== "registry" ||
    fresh.version !== item.availableVersion
  )
    throw new InputError(
      "The command finished, but the requested installed version could not be verified. Scan this PC and retry.",
    );
}

/**
 * No time limit, and closing Versionstead only stops waiting: an updater that ends halfway can leave
 * the CLI broken. `detached` on every platform, because Windows otherwise ends the child with Node.
 */
function executeVendorUpdate(plan: GlobalToolUpdatePlan, signal: AbortSignal) {
  const seeWhy = `Run "${plan.command}" in a terminal to see why, then scan this PC.`;
  return new Promise<void>((resolve, reject) => {
    const child = spawn(plan.executable, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      shell: false,
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    const abort = () => {
      child.unref();
      reject(
        new InputError(
          "Versionstead closed while the updater was running. Scan this PC to see the result.",
        ),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () => {
      signal.removeEventListener("abort", abort);
      reject(new InputError(`The updater could not start. ${seeWhy}`));
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (code === 0) resolve();
      else reject(new InputError(`The updater exited with code ${code ?? "unknown"}. ${seeWhy}`));
    });
  });
}

/** A failed installer run. `output` is the end of what it printed, for the owner to read on request. */
export class UpdateFailure extends InputError {
  readonly output: string;
  constructor(message: string, output: string) {
    super(message);
    this.output = output;
  }
}

const outputKept = 8192;
const networkFailure =
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|ConnectionRefused|ConnectionClosed|FailedToOpenSocket|socket hang up)\b/;
const stoppedMessage = "The update was stopped. Scan this PC before retrying.";
// Terminal colour and cursor sequences: Escape, "[", then parameters and a final letter.
const colourCodes = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

/**
 * Runs a resolved plan. A package manager is a bounded, cancellable process tree; its raw output is
 * never logged or persisted, and only the end of a failed run's is handed back, in memory. One
 * network failure is tried once more: installing an exact version again is safe. A vendor's updater
 * is neither bounded nor stopped.
 */
export async function executeGlobalToolUpdate(
  plan: GlobalToolUpdatePlan,
  signal: AbortSignal,
  timeoutMs = 5 * 60_000,
  retryDelayMs = 2000,
) {
  if (signal.aborted) throw new InputError(stoppedMessage);
  if (plan.source === null) return executeVendorUpdate(plan, signal);
  if (!isAbsolute(plan.executable) || !(await stat(plan.executable)).isFile())
    throw new InputError("The package manager is unavailable.");
  const first = await runInstaller(plan, signal, timeoutMs);
  if (!first) return;
  if (!first.network) throw new UpdateFailure(first.message, first.output);
  await pause(retryDelayMs, undefined, { signal }).catch(() => {});
  if (signal.aborted) throw new InputError(stoppedMessage);
  const second = await runInstaller(plan, signal, timeoutMs);
  if (second)
    throw new UpdateFailure(
      second.network
        ? "The package manager failed twice with a network error. Check network access and scan this PC before retrying."
        : second.message,
      second.output,
    );
}

/** One installer run: null once it exits with code 0, else why it failed. */
function runInstaller(plan: GlobalToolUpdatePlan, signal: AbortSignal, timeoutMs: number) {
  return new Promise<{ message: string; output: string; network: boolean } | null>((resolve) => {
    const child = spawn(plan.executable, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let failure: string | null = null;
    let bytes = 0;
    let permission = false;
    let tail = "";
    let stopped: Promise<void> | undefined;
    const exited = new Promise((settle) => child.once("close", settle));
    const stop = (message: string) => {
      if (stopped) return;
      failure = message;
      stopped = stopProcessTree(child, exited, 5000);
    };
    const abort = () => stop(stoppedMessage);
    const timer = setTimeout(
      () => stop("The update exceeded five minutes. Scan this PC before retrying."),
      timeoutMs,
    );
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const output = (chunk: Buffer) => {
      bytes += chunk.length;
      const text = chunk.toString();
      // Room for the colour codes that are dropped at the end.
      tail = (tail + text).slice(-4 * outputKept);
      if (/\b(?:EACCES|EPERM|permission denied|access is denied)\b/i.test(text)) permission = true;
      if (bytes > 1024 * 1024)
        stop("The update exceeded its output limit. Scan this PC before retrying.");
    };
    child.stdout!.on("data", output);
    child.stderr!.on("data", output);
    child.once("error", () => {
      failure = "The package manager could not start.";
    });
    child.once("close", async (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      // Settle only once the group is gone: Quit exits right after, which would drop a pending SIGKILL.
      await stopped;
      if (!failure && code === 0) return resolve(null);
      resolve({
        message:
          failure ??
          (permission
            ? "The global location is not writable. Update this package in an authorized terminal, then scan this PC."
            : `The package manager exited with code ${code ?? "unknown"}. Check network access and scan this PC before retrying.`),
        // Plain text for a window: no colour codes, no control characters but line ends and tabs,
        // and no invisible or direction-changing ones.
        output: tail
          .replace(colourCodes, "")
          .replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "")
          .slice(-outputKept),
        network: !failure && !permission && networkFailure.test(tail),
      });
    });
  });
}
