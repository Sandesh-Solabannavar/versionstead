import { existsSync, statSync } from "node:fs";
import { decodeApplicationSnapshot, decodeInvitation } from "@versionstead/contracts/application";
import {
  HostError,
  ServiceUnavailable,
  hostActions,
  type HostAction,
} from "./adapters/background-host.ts";
import { coordinatorLogPath } from "./logger.ts";
import { acquireCoordinatorLock, readRuntime, StartupFailure } from "./runtime.ts";
import { compactDatabase, inspectDatabase, type DatabaseHealth } from "./storage.ts";

export const USAGE = `Usage: versionstead <command>

  install                         Put the versionstead command on your PATH
  uninstall                       Remove the command (and the background service, if installed)
  pair                            Print a pairing link for another PC (needs Network access on)
  status [--json]                 Show network access, paired clients and the background service
  doctor [--compact] [--json]     Check database integrity, lock ownership, and log files
  mcp                             Serve findings and rescans to a coding agent over MCP (stdio)
  access                          Print the browser access code (development)
  service <${hostActions.join("|")}> [--linger] [--data-dir ABSOLUTE]
                                  Manage the background service
  help                            Show this text`;

export type Command =
  | { kind: "install" | "uninstall" | "pair" | "mcp" | "access" | "help" }
  | { kind: "status"; json: boolean }
  | { kind: "doctor"; compact: boolean; json: boolean }
  | { kind: "service"; action: HostAction; linger: boolean; dataDir?: string }
  | { kind: "installer"; action: "before" | "after" | "uninstall"; stateFile?: string }
  | { kind: "usage"; message: string };

const usage = (message: string): Command => ({ kind: "usage", message });
const simple = ["install", "uninstall", "pair", "mcp", "access", "help"] as const;

export function parseCommand(argv: string[]): Command {
  const [name, ...rest] = argv;
  const kind = simple.find((value) => value === name);
  if (kind) return rest.length === 0 ? { kind } : usage(`${kind} takes no arguments.`);
  if (name === "status") {
    if (rest.length === 0) return { kind: "status", json: false };
    if (rest.length === 1 && rest[0] === "--json") return { kind: "status", json: true };
    return usage("status accepts only --json.");
  }
  if (name === "doctor") {
    let compact = false;
    let json = false;
    for (const arg of rest) {
      if (arg === "--compact") compact = true;
      else if (arg === "--json") json = true;
      else return usage(`Unknown option: ${arg}`);
    }
    return { kind: "doctor", compact, json };
  }
  // Hidden: the Windows installer runs these with the installed exe; USAGE leaves them out.
  if (name === "__installer") {
    const [action, stateFile, ...extra] = rest;
    if ((action === "before" || action === "after") && stateFile && extra.length === 0)
      return { kind: "installer", action, stateFile };
    if (action === "uninstall" && rest.length === 1) return { kind: "installer", action };
    return usage(`Unknown command: ${name}`);
  }
  if (name !== "service") return usage(name ? `Unknown command: ${name}` : "Choose a command.");
  let linger = false;
  let dataDir: string | undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "--linger") linger = true;
    else if (word === "--data-dir") {
      dataDir = rest[++i];
      if (dataDir === undefined) return usage("--data-dir needs a path.");
    } else if (word.startsWith("-")) return usage(`Unknown option: ${word}`);
    else words.push(word);
  }
  const action = hostActions.find((value) => value === words[0]);
  if (words.length !== 1 || !action)
    return usage(`service needs one of: ${hostActions.join(", ")}.`);
  return {
    kind: "service",
    action,
    linger,
    ...(dataDir === undefined ? {} : { dataDir }),
  };
}

export type CliContext = {
  dataDir: string;
  out(line: string): void;
  err(line: string): void;
  fetch?: typeof fetch;
  service?: (sink?: (line: string) => void) => Promise<void>;
};

export const NOT_RUNNING =
  "Versionstead is not running. Open the app or run versionstead service start.";
export const UNREADABLE = "Versionstead answered in a way this command does not understand.";

/** Calls the loopback admin API; null when no coordinator answers. */
export async function call(
  context: CliContext,
  path: string,
  method: "GET" | "POST",
  body: unknown = {},
) {
  const runtime = await readRuntime(context.dataDir);
  if (!runtime) return null;
  try {
    const response = await (context.fetch ?? fetch)(`${runtime.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => null)) as unknown,
    };
  } catch {
    return null;
  }
}

export async function pairCommand(context: CliContext): Promise<number> {
  const reply = await call(context, "/api/application/invitation", "POST");
  if (!reply) {
    context.err(NOT_RUNNING);
    return 1;
  }
  if (reply.status === 400) {
    const message = (reply.body as { error?: unknown } | null)?.error;
    if (typeof message === "string" && message.length <= 200) context.err(message);
    context.err("Turn on Network access in Settings › Connections first.");
    return 1;
  }
  try {
    if (reply.status !== 200) throw new Error();
    const invitation = decodeInvitation(reply.body);
    const expires = new Date(invitation.expiresAt);
    if (Number.isNaN(expires.getTime())) throw new Error();
    const time = `${String(expires.getHours()).padStart(2, "0")}:${String(expires.getMinutes()).padStart(2, "0")}`;
    context.out(`Pairing link, valid until ${time} (5 minutes):`);
    context.out(invitation.invitation);
    context.out("Paste it into Add environment → Remote link on the other PC.");
    return 0;
  } catch {
    context.err(UNREADABLE);
    return 1;
  }
}

export async function statusCommand(
  context: CliContext,
  options: { json?: boolean } = {},
): Promise<number> {
  const reply = await call(context, "/api/application", "GET");
  let code = 0;
  let state: "running" | "stopped" | "unreadable" = "stopped";
  let statusError: string | null = null;
  let parsed: ReturnType<typeof decodeApplicationSnapshot> | null = null;
  if (!reply) {
    state = "stopped";
    statusError = NOT_RUNNING;
    if (!options.json) context.err(NOT_RUNNING);
    code = 1;
  } else {
    try {
      if (reply.status !== 200) throw new Error();
      parsed = decodeApplicationSnapshot(reply.body);
      state = "running";
      if (!options.json) {
        const { sharing, computers } = parsed;
        context.out(
          sharing.enabled
            ? `Network access: on at ${sharing.address}:${sharing.port}`
            : "Network access: off",
        );
        const updaters = sharing.clients.filter((client) => client.canUpdate === true).length;
        context.out(`Paired clients: ${sharing.clients.length} (${updaters} may start updates)`);
        context.out(`PCs this one reads: ${computers.length}`);
      }
    } catch {
      state = "unreadable";
      statusError = UNREADABLE;
      if (!options.json) context.err(UNREADABLE);
      code = 1;
    }
  }
  if (options.json) {
    const serviceLines: string[] = [];
    let serviceError: string | null = null;
    if (context.service) {
      try {
        await context.service((line) => serviceLines.push(line));
      } catch (error) {
        serviceError =
          error instanceof HostError
            ? error.message
            : "Background service state could not be read.";
      }
    }
    context.out(
      JSON.stringify(
        {
          state,
          running: state === "running",
          error: statusError,
          networkAccess: parsed
            ? {
                enabled: parsed.sharing.enabled,
                address: parsed.sharing.address,
                port: parsed.sharing.port,
                clients: parsed.sharing.clients.length,
                updaters: parsed.sharing.clients.filter((client) => client.canUpdate === true)
                  .length,
              }
            : null,
          computers: parsed ? parsed.computers.length : 0,
          service: context.service ? { lines: serviceLines, error: serviceError } : null,
        },
        null,
        2,
      ),
    );
    return code;
  }
  // The service is one line of the report; reading it failing does not fail the command.
  try {
    await context.service?.();
  } catch (error) {
    context.out(
      `Background service: ${error instanceof HostError ? error.message : "its state could not be read."}`,
    );
  }
  return code;
}

export type LockStatus = "absent" | "free" | "held" | "unusable";

export interface DoctorReport {
  dataDirExists: boolean;
  running: boolean;
  runtime: { pid: number; mode: string; host: string } | null;
  lockStatus: LockStatus;
  lockHeld: boolean;
  lockError: string | null;
  database: DatabaseHealth;
  compacted: boolean;
  error: string | null;
  logFile: { exists: boolean; sizeBytes: number };
}

export async function doctorCommand(
  context: CliContext,
  options: { compact?: boolean; json?: boolean } = {},
): Promise<number> {
  const dataDirExists = existsSync(context.dataDir);
  const runtime = dataDirExists ? await readRuntime(context.dataDir) : null;
  let lockStatus: LockStatus = dataDirExists ? "free" : "absent";
  let lockError: string | null = null;
  let release: (() => void) | null = null;
  if (dataDirExists) {
    try {
      release = acquireCoordinatorLock(context.dataDir);
    } catch (error) {
      if (error instanceof StartupFailure && error.message.startsWith("A coordinator already")) {
        lockStatus = "held";
      } else {
        lockStatus = "unusable";
        lockError =
          error instanceof StartupFailure
            ? error.message
            : "The coordinator lock file could not be locked.";
      }
    }
  }

  // Release the lock immediately for read-only inspection so a starting background host never sees a conflict.
  if (!options.compact) {
    release?.();
    release = null;
  }

  let database: DatabaseHealth;
  let compacted = false;
  let error: string | null = lockError;
  try {
    database = dataDirExists
      ? inspectDatabase(context.dataDir)
      : {
          exists: false,
          readable: true,
          integrityOk: true,
          schemaVersion: 0,
          pageCount: 0,
          freelistCount: 0,
          pageSize: 0,
          sizeBytes: 0,
          reclaimableBytes: 0,
        };
    if (options.compact) {
      if (lockStatus === "held") {
        error = "Stop Versionstead before running doctor --compact.";
      } else if (lockStatus === "unusable") {
        error = lockError ?? "The coordinator lock file could not be locked.";
      } else if (database.exists && !database.readable) {
        error =
          "The monitoring database could not be opened. Check file permissions or the data directory.";
      } else if (database.exists && !database.integrityOk) {
        error =
          "The monitoring database is damaged and cannot be compacted. Restore it from a backup or move it aside to start fresh.";
      } else if (database.exists) {
        try {
          database = compactDatabase(context.dataDir);
          compacted = true;
        } catch {
          error =
            "The monitoring database could not be compacted. Check disk space and file permissions.";
        }
      }
    }
  } finally {
    release?.();
  }

  const logPath = coordinatorLogPath(context.dataDir);
  const logExists = dataDirExists && existsSync(logPath);
  const logSizeBytes = logExists ? statSync(logPath).size : 0;
  const report: DoctorReport = {
    dataDirExists,
    running: lockStatus === "held" && runtime !== null,
    runtime: runtime ? { pid: runtime.pid, mode: runtime.mode, host: runtime.host } : null,
    lockStatus,
    lockHeld: lockStatus === "held",
    lockError,
    database,
    compacted,
    error,
    logFile: { exists: logExists, sizeBytes: logSizeBytes },
  };
  const ok =
    lockStatus !== "unusable" && database.readable && database.integrityOk && error === null;
  if (options.json) {
    context.out(JSON.stringify(report, null, 2));
  } else {
    if (error && options.compact) {
      context.err(error);
    } else if (!dataDirExists) {
      context.out("Coordinator: stopped (data directory not created yet)");
    } else if (report.running) {
      context.out(
        `Coordinator: running (pid ${report.runtime!.pid}, ${report.runtime!.host}/${report.runtime!.mode})`,
      );
    } else if (lockStatus === "held") {
      context.out("Coordinator: lock held (descriptor missing or unreadable)");
    } else if (lockStatus === "unusable") {
      context.err(`Coordinator lock: ${lockError}`);
    } else {
      context.out("Coordinator: stopped");
    }
    if (!options.compact || !error) {
      if (!database.exists) {
        context.out("Database: not created yet");
      } else if (!database.readable) {
        context.err("Database: could not be opened (check file permissions or path)");
      } else {
        const kb = Math.round(database.sizeBytes / 1024);
        const reclaimKb = Math.round(database.reclaimableBytes / 1024);
        context.out(
          `Database: ${database.integrityOk ? "ok" : "damaged"} (schema v${database.schemaVersion}, ${kb} KiB, ${reclaimKb} KiB reclaimable${compacted ? ", compacted" : ""})`,
        );
      }
      context.out(
        logExists
          ? `Coordinator log: ${Math.round(logSizeBytes / 1024)} KiB (${logPath})`
          : "Coordinator log: none yet",
      );
    }
  }
  return ok ? 0 : 1;
}

/**
 * Removes the service, then the launcher even when the service step fails; 1 if either failed. With no
 * service manager to ask (WSL, containers) there is no service to remove, so that is not a failure.
 */
export async function uninstallEverything(steps: {
  service(): Promise<void>;
  launcher(): Promise<void>;
  err(line: string): void;
}): Promise<number> {
  let code = 0;
  try {
    await steps.service();
  } catch (error) {
    if (error instanceof ServiceUnavailable)
      steps.err(`No background service was removed: ${error.message}`);
    else {
      steps.err(
        error instanceof HostError ? error.message : "The background service could not be removed.",
      );
      code = 1;
    }
  }
  await steps.launcher();
  return code;
}
