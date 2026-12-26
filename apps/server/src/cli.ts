import { existsSync, statSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  decodeApplicationSnapshot,
  decodeInvitation,
  parsePairingInvitation,
} from "@versionstead/contracts/application";
import { openAddress, openAddressPath } from "@versionstead/contracts/desktop";
import { healthChecks, healthLines, type HealthCheck } from "@versionstead/contracts/health";
import {
  copyableText,
  exportFindings,
  type ExportFormat,
  type ExportScope,
} from "@versionstead/contracts/exports";
import {
  decodeMonitoringProgress,
  decodeMonitoringSnapshot,
  type Finding,
  type MonitoringSnapshot,
  type ScanEvidence,
} from "@versionstead/contracts/monitoring";
import {
  HostError,
  ServiceUnavailable,
  hostActions,
  type HostAction,
  type HostStatus,
} from "./adapters/background-host.ts";
import { plainMessage } from "./adapters/lookups.ts";
import { coordinatorLogPath, coordinatorLogSize } from "./logger.ts";
import {
  acquireCoordinatorLock,
  DATABASE_FILE,
  discardSecret,
  readRuntime,
  StartupFailure,
} from "./runtime.ts";
import type { CredentialOptions } from "./adapters/keychain.ts";
import {
  backupDatabase,
  damagedFix,
  compactDatabase,
  inspectDatabase,
  isDamaged,
  MonitoringStorage,
  restoreDatabase,
  type DatabaseHealth,
} from "./storage.ts";
import { compare, select, THIS_PC } from "./targets.ts";

const findingKinds = ["advisory", "update", "lifecycle", "coverage"] as const;
const exportFormats = ["markdown", "csv", "json"] as const satisfies readonly ExportFormat[];

export const USAGE = `Usage: versionstead <command>

  install                         Put the versionstead command on your PATH
  uninstall [--credentials]       Remove the command (and the background service, if installed);
                                  with --credentials, also this PC's saved sign-ins and keys
  pair                            Print a pairing link for another PC (needs Network access on)
  status [--json]                 Show network access, paired clients and the background service
  doctor [--compact] [--json]     Check database integrity, lock ownership, and log files
  backup FILE                     Copy projects, rules, settings and findings to a new FILE; works
                                  while Versionstead runs
  restore FILE                    Replace this PC's data with a backup, keeping what was here beside
                                  it; stop Versionstead first
  findings [TARGET] [--kind ${findingKinds.join("|")}] [--json]
                                  Print open findings. TARGET is ${THIS_PC}, a project folder or a
                                  project id; all of them when left out. Exits 0 when nothing is
                                  open and every check finished, 1 when a finding is open, 3 when
                                  that could not be confirmed
  scan [TARGET] [--wait [--kind ...] [--json]]
                                  Scan again; with --wait, print the findings and exit like findings
  export [TARGET] [--format ${exportFormats.join("|")}] [--output FILE]
                                  Print the report the window's Export saves: findings with each
                                  target's scan times and coverage. With --output, write it to a
                                  new FILE
  open [TARGET|ADDRESS]           Open the app, at TARGET or at the page a versionstead://open/
                                  address names; findings --json prints one for each finding
  mcp                             Serve findings and rescans to a coding agent over MCP (stdio)
  access                          Print the browser access code (development)
  service <${hostActions.join("|")}> [--linger] [--data-dir ABSOLUTE]
                                  Manage the background service
  help                            Show this text`;

export type Command =
  | { kind: "install" | "uninstall" | "pair" | "mcp" | "access" | "help" }
  | { kind: "uninstall"; credentials: true }
  | { kind: "status"; json: boolean }
  | { kind: "doctor"; compact: boolean; json: boolean }
  | { kind: "backup" | "restore"; file: string }
  | {
      kind: "findings" | "scan";
      target?: string;
      only?: (typeof findingKinds)[number];
      json: boolean;
      wait: boolean;
    }
  | { kind: "export"; target?: string; format: ExportFormat; output?: string }
  | { kind: "open"; target?: string }
  | { kind: "service"; action: HostAction; linger: boolean; dataDir?: string }
  | { kind: "installer"; action: "before" | "after" | "uninstall"; stateFile?: string }
  | { kind: "usage"; message: string };

const usage = (message: string): Command => ({ kind: "usage", message });
const simple = ["install", "uninstall", "pair", "mcp", "access", "help"] as const;

export function parseCommand(argv: string[]): Command {
  const [name, ...rest] = argv;
  const kind = simple.find((value) => value === name);
  if (kind === "uninstall" && rest.length === 1 && rest[0] === "--credentials")
    return { kind, credentials: true };
  if (kind === "uninstall" && rest.length) return usage("uninstall accepts only --credentials.");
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
  if (name === "backup" || name === "restore")
    return rest.length === 1 && !rest[0]!.startsWith("-")
      ? { kind: name, file: rest[0]! }
      : usage(`${name} takes one file.`);
  if (name === "findings" || name === "scan") {
    let target: string | undefined;
    let only: (typeof findingKinds)[number] | undefined;
    let json = false;
    let wait = false;
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i]!;
      if (word === "--json") json = true;
      else if (word === "--wait" && name === "scan") wait = true;
      else if (word === "--kind") {
        const value = rest[++i];
        only = findingKinds.find((item) => item === value);
        if (!only) return usage(`--kind needs one of: ${findingKinds.join(", ")}.`);
      } else if (word.startsWith("-")) return usage(`Unknown option: ${word}`);
      else if (target === undefined) target = word;
      else return usage(`${name} takes one target.`);
    }
    if (name === "scan" && !wait && (json || only))
      return usage("scan prints findings only with --wait.");
    return {
      kind: name,
      ...(target === undefined ? {} : { target }),
      ...(only && { only }),
      json,
      wait,
    };
  }
  if (name === "open") {
    if (rest.length > 1) return usage("open takes one target or address.");
    const [target] = rest;
    if (target?.startsWith("-")) return usage(`Unknown option: ${target}`);
    return { kind: "open", ...(target === undefined ? {} : { target }) };
  }
  if (name === "export") {
    let target: string | undefined;
    let output: string | undefined;
    let format: ExportFormat = "markdown";
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i]!;
      if (word === "--format") {
        const value = rest[++i];
        const known = exportFormats.find((item) => item === value);
        if (!known) return usage(`--format needs one of: ${exportFormats.join(", ")}.`);
        format = known;
      } else if (word === "--output") {
        output = rest[++i];
        if (!output || output.startsWith("-")) return usage("--output needs a file.");
      } else if (word.startsWith("-")) return usage(`Unknown option: ${word}`);
      else if (target === undefined) target = word;
      else return usage("export takes one target.");
    }
    return {
      kind: "export",
      ...(target === undefined ? {} : { target }),
      format,
      ...(output === undefined ? {} : { output }),
    };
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
  /** Prints the background service's state to `sink`, and gives `report` the same state as values. */
  service?: (sink?: (line: string) => void, report?: (status: HostStatus) => void) => Promise<void>;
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
  /** The entity tag of a copy the caller holds: an unchanged resource then answers 304 without a body. */
  held?: string,
) {
  const runtime = await readRuntime(context.dataDir);
  if (!runtime) return null;
  try {
    const response = await (context.fetch ?? fetch)(`${runtime.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        ...(held ? { "If-None-Match": held } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    return {
      status: response.status,
      etag: response.headers.get("etag"),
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
    // The coordinator sends a code; the window shows the link made from it, and so does this.
    const { url } = parsePairingInvitation(invitation.invitation);
    const expires = new Date(invitation.expiresAt);
    if (Number.isNaN(expires.getTime())) throw new Error();
    const time = `${String(expires.getHours()).padStart(2, "0")}:${String(expires.getMinutes()).padStart(2, "0")}`;
    context.out(`Pairing link, valid until ${time} (5 minutes):`);
    context.out(url);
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
    let serviceState: HostStatus | null = null;
    if (context.service) {
      try {
        await context.service(
          (line) => serviceLines.push(line),
          (status) => (serviceState = status),
        );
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
          // The values are absent when the state could not be read; `lines` is what a person reads.
          service: context.service
            ? { lines: serviceLines, error: serviceError, ...(serviceState ?? {}) }
            : null,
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

export type FindingsOptions = {
  target?: string;
  only?: (typeof findingKinds)[number];
  json?: boolean;
};
/** Not 2, which the command already uses for a mistyped command line. */
const UNCONFIRMED = 3;
// Each poll reads the runtime descriptor again, which on Windows starts PowerShell to decrypt it.
const POLL_MS = 1_500;
// shortcut: a fixed ten-minute wait, add a --timeout option when a scheduled job needs another.
const WAIT_MS = 600_000;

/** The snapshot and the targets a command names, or the line that says why not. */
async function monitored(context: CliContext, target: string | undefined) {
  const reply = await call(context, "/api/monitoring", "GET");
  if (!reply) return NOT_RUNNING;
  let snapshot: MonitoringSnapshot;
  try {
    if (reply.status !== 200) throw new Error();
    snapshot = decodeMonitoringSnapshot(reply.body);
  } catch {
    return UNREADABLE;
  }
  if (target === undefined)
    return { snapshot, ids: [THIS_PC, ...snapshot.projects.map((project) => project.id)] };
  if (target === THIS_PC) return { snapshot, ids: [THIS_PC] };
  // A project is also named by its folder, so a Git hook needs no id. A project's path is saved
  // with its links resolved, so the folder is read the same way.
  const folder = await realpath(resolve(target)).catch(() => resolve(target));
  const project = snapshot.projects.find(
    (item) => item.id === target || (!item.repository && item.path === folder),
  );
  return project
    ? { snapshot, ids: [project.id] }
    : `Unknown target. Use ${THIS_PC}, a selected project's folder, or an id that versionstead findings prints.`;
}

function unconfirmed(context: CliContext, json: boolean | undefined, error: string) {
  if (json) context.out(JSON.stringify({ exit: UNCONFIRMED, error, targets: [] }, null, 2));
  else context.err(error);
  return UNCONFIRMED;
}

const checkState = ({ status, lastAttempt }: ScanEvidence) =>
  `${status === "not-scanned" ? "not scanned yet" : status === "scanning" ? "scanning now" : status}${
    lastAttempt ? `, last attempt ${lastAttempt}` : ""
  }`;

/**
 * Prints open findings, most severe first. Exits 0 only when none is open and every check behind
 * them finished: a partial, failed, running or missing check is never a clean result.
 */
export async function findingsCommand(
  context: CliContext,
  options: FindingsOptions = {},
): Promise<number> {
  const found = await monitored(context, options.target);
  if (typeof found === "string") return unconfirmed(context, options.json, found);
  const { snapshot } = found;
  const ofKind = (finding: Finding) => options.only === undefined || finding.kind === options.only;
  const targets = found.ids.map((id) => {
    const { project, visible, hidden, outsidePublicChecks, nothingChecked } = select(snapshot, id)!;
    const evidence = project?.evidence ?? snapshot.inventory.evidence;
    // This PC only: its update checks, separate from reading what is installed.
    const updateEvidence = project ? undefined : snapshot.inventory.updateEvidence;
    return {
      target: id,
      // Opens the app at this target: versionstead open ADDRESS.
      address: openAddress(project ? { page: "project", id: project.id } : { page: "pc" }),
      name: project?.name ?? snapshot.device.label,
      // A provider repository's path is not a folder on this computer.
      ...(project && !project.repository && { path: project.path }),
      evidence,
      ...(updateEvidence && { updateEvidence }),
      hiddenByOwner: hidden.filter(ofKind).length,
      ...(outsidePublicChecks > 0 && { outsidePublicChecks, nothingChecked }),
      findings: visible
        .filter(ofKind)
        .sort(compare)
        .map((finding) => ({
          ...finding,
          address: openAddress({ page: "finding", id: finding.id }),
        })),
    };
  });
  // A project in which no package could be checked finished its scan and confirmed nothing.
  const finished = (target: (typeof targets)[number]) =>
    target.evidence.status === "complete" &&
    (target.updateEvidence?.status ?? "complete") === "complete" &&
    target.nothingChecked !== true;
  // An incomplete check is itself recorded as a coverage finding: it is doubt, not a finding to fix.
  const exit = targets.some((target) => target.findings.some((f) => f.kind !== "coverage"))
    ? 1
    : targets.every((target) => finished(target) && target.findings.length === 0)
      ? 0
      : UNCONFIRMED;
  if (options.json) {
    context.out(JSON.stringify({ exit, targets }, null, 2));
    return exit;
  }
  // Names, versions and descriptions come from manifests and public registries: one plain line each.
  const plain = (value: string) => plainMessage(value, 300);
  for (const target of targets) {
    context.out(
      `${plain(target.name)}${target.path ? ` (${plain(target.path)})` : ""} [${target.target}]: ${
        target.updateEvidence
          ? `installed software ${checkState(target.evidence)}; update checks ${checkState(target.updateEvidence)}`
          : checkState(target.evidence)
      }${target.nothingChecked ? ", but none of its packages could be checked" : ""}`,
    );
    for (const f of target.findings)
      context.out(
        `  ${f.severity.padEnd(9)}${f.kind.padEnd(10)}${plain(f.name)}${
          f.installedVersion ? ` ${plain(f.installedVersion)}` : ""
        }${
          f.availableVersion === null
            ? ""
            : f.kind === "advisory"
              ? `, fixed in ${plain(f.availableVersion)}`
              : ` → ${plain(f.availableVersion)}`
        }: ${plain(f.description)}${f.advisoryUrl ? ` ${plain(f.advisoryUrl)}` : ""}`,
      );
    if (target.findings.length === 0)
      context.out(
        finished(target)
          ? "  No open findings."
          : target.nothingChecked
            ? "  No open findings recorded, which is not a clean result."
            : "  No open findings recorded, which is not a clean result until the checks finish.",
      );
    if (target.outsidePublicChecks)
      context.out(
        `  ${target.outsidePublicChecks} ${target.outsidePublicChecks === 1 ? "package is" : "packages are"} outside public checks (Git or a private registry)${target.nothingChecked ? ", so nothing here was checked" : ""}`,
      );
    if (target.hiddenByOwner) context.out(`  ${target.hiddenByOwner} hidden by you`);
  }
  return exit;
}

/** Asks for a scan of one target or all; with `wait`, prints the findings once it has run. */
export async function scanCommand(
  context: CliContext,
  options: FindingsOptions & { wait?: boolean } = {},
): Promise<number> {
  const found = await monitored(context, options.target);
  if (typeof found === "string") return unconfirmed(context, options.json, found);
  const id = found.ids[0]!;
  const asked = await call(
    context,
    "/api/scans",
    "POST",
    options.target === undefined
      ? { target: "all" }
      : id === THIS_PC
        ? { target: "pc" }
        : { target: "projects", projectId: id },
  );
  if (asked?.status !== 202)
    return unconfirmed(context, options.json, asked ? UNREADABLE : NOT_RUNNING);
  if (!options.wait) {
    context.out("Scan requested. Run versionstead findings to read the result.");
    return 0;
  }
  const subject = options.target === undefined ? null : select(found.snapshot, id)!.subjectId;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    await delay(POLL_MS);
    const reply = await call(context, "/api/monitoring/progress", "GET");
    if (!reply) return unconfirmed(context, options.json, NOT_RUNNING);
    let scanning: boolean;
    try {
      if (reply.status !== 200) throw new Error();
      const { active, queued } = decodeMonitoringProgress(reply.body).scanProgress;
      scanning = [...(active ? [active] : []), ...queued].some(
        (scan) => subject === null || scan.targetId === subject,
      );
    } catch {
      return unconfirmed(context, options.json, UNREADABLE);
    }
    if (!scanning) return findingsCommand(context, options);
    if (Date.now() > deadline)
      return unconfirmed(
        context,
        options.json,
        "The scan is still running. Run versionstead findings later.",
      );
  }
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
  /** What a running Versionstead last recorded about the parts that fail quietly; null when it was not read. */
  checks: HealthCheck[] | null;
}

/**
 * Opens the desktop app at a target or at the page an address names. An address only chooses one of
 * a short list of pages, so one copied from elsewhere cannot make the app do anything.
 */
export async function openCommand(
  context: CliContext & { launch?: (address: string) => void },
  options: { target?: string } = {},
): Promise<number> {
  const { target } = options;
  let address: string;
  if (target === undefined) address = openAddress({ page: "attention" });
  else if (target.startsWith("versionstead:")) {
    if (openAddressPath(target) === null) {
      context.err(
        "That address names no page the app opens. versionstead findings --json prints valid ones.",
      );
      return 1;
    }
    address = target;
  } else if (target === THIS_PC) address = openAddress({ page: "pc" });
  else {
    const found = await monitored(context, target);
    if (typeof found === "string") {
      context.err(found);
      return 1;
    }
    address = openAddress({ page: "project", id: found.ids[0]! });
  }
  if (!context.launch) {
    context.err(
      `This command does not run from an installed desktop app, so it cannot start one. Address: ${address}`,
    );
    return 1;
  }
  try {
    context.launch(address);
  } catch {
    context.err("The desktop app could not be started.");
    return 1;
  }
  context.out(`Opening ${address}`);
  return 0;
}

const fileProblem = "Check disk space and file permissions.";

/**
 * The report the window's Export saves, for one target or all: printed, or written to a new file.
 * It is built by the same code, so local folder paths and this PC's name stay out of it.
 */
export async function exportCommand(
  context: CliContext,
  options: { target?: string; format?: ExportFormat; output?: string } = {},
): Promise<number> {
  const file = options.output === undefined ? null : resolve(options.output);
  if (file && existsSync(file)) {
    context.err("A file with that name already exists. Choose a new name.");
    return 1;
  }
  const found = await monitored(context, options.target);
  if (typeof found === "string") {
    context.err(found);
    return 1;
  }
  const only = found.ids[0]!;
  const scope: ExportScope =
    options.target === undefined
      ? { kind: "all" }
      : only === THIS_PC
        ? { kind: "pc" }
        : { kind: "project", projectId: only };
  const report = exportFindings(
    found.snapshot,
    scope,
    options.format ?? "markdown",
    new Date().toISOString(),
  );
  if (!file) {
    context.out(copyableText(report).trimEnd());
    return 0;
  }
  try {
    // "wx": a file that appeared since the check above is not overwritten either.
    writeFileSync(file, report.text, { flag: "wx" });
  } catch {
    context.err(`The export could not be written. ${fileProblem}`);
    return 1;
  }
  context.out(`Export written to ${file}`);
  return 0;
}

/** Copies the database to a new file. Sign-ins stay in the keychain, so they are not in it. */
export async function backupCommand(
  context: CliContext,
  options: { file: string },
): Promise<number> {
  const file = resolve(options.file);
  if (existsSync(file)) {
    context.err("A file with that name already exists. Choose a new name.");
    return 1;
  }
  if (!inspectDatabase(context.dataDir).exists) {
    context.err("There is no monitoring data to back up yet.");
    return 1;
  }
  try {
    backupDatabase(context.dataDir, file);
  } catch (error) {
    context.err(
      isDamaged(error)
        ? "The monitoring database is damaged and could not be copied. Run versionstead doctor."
        : `The backup could not be written. ${fileProblem}`,
    );
    return 1;
  }
  context.out(`Backup written to ${file}`);
  context.out(
    "It holds your projects with their folder paths, findings, rules and settings. Keep it private.",
  );
  context.out(
    "A restore does not take sign-ins or paired clients from it; put it back with versionstead restore FILE.",
  );
  return 0;
}

/** Puts a backup in place of the database, which is kept beside it. Needs Versionstead stopped. */
export async function restoreCommand(
  context: CliContext,
  options: { file: string },
): Promise<number> {
  const file = resolve(options.file);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    context.err("No backup file at that path.");
    return 1;
  }
  let release: () => void;
  try {
    release = acquireCoordinatorLock(context.dataDir);
  } catch (error) {
    context.err(
      error instanceof StartupFailure && error.message.startsWith("A coordinator already")
        ? "Stop Versionstead before restoring: quit the app and run versionstead service stop."
        : error instanceof StartupFailure
          ? error.message
          : "The coordinator lock file could not be locked.",
    );
    return 1;
  }
  const here = hostname();
  try {
    const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
    // Loaded here so the other commands start without the application service.
    const { restoredApplication } = await import("./application.ts");
    const { from, previous } = restoreDatabase(
      context.dataDir,
      file,
      here,
      stamp,
      restoredApplication,
    );
    context.out(
      `Restored.${previous ? ` What was here before is kept as ${previous} in the data folder.` : ""} Start Versionstead to use it.`,
    );
    context.out(
      "Sign-ins, paired clients and Network access are never taken from a backup: they stay as this PC had them, and are off where it had none. Reconnect any account or paired PC that no longer works, under Settings.",
    );
    if (from !== here)
      context.out(
        `This backup came from ${plainMessage(from, 100)}. This PC now carries that PC's identity under its own name, so stop using Versionstead there. Projects are looked for at the same folder paths as before.`,
      );
    return 0;
  } catch (error) {
    context.err(
      error instanceof StartupFailure && error.message.includes("newer Versionstead")
        ? "This backup was made by a newer Versionstead. Update Versionstead, then restore it. Nothing was changed."
        : typeof (error as NodeJS.ErrnoException).code === "string" && !isDamaged(error)
          ? `The backup could not be put in place. ${fileProblem}`
          : "This file is not a readable Versionstead backup. Nothing was changed.",
    );
    return 1;
  } finally {
    release();
  }
}

/**
 * Removes the saved credentials of this data folder: provider tokens, paired PCs' tokens, this PC's
 * certificate key and the notification address. On macOS and Linux those are keychain items, which
 * removing the app or the data folder leaves behind; on Windows they are protected values in the
 * database. Evidence, settings and rules stay. One that cannot be removed now stays on record.
 */
export async function forgetCredentialsCommand(
  context: Pick<CliContext, "dataDir" | "out" | "err"> & { credentials?: CredentialOptions },
): Promise<number> {
  // Opening the database would create it; with none there is nothing saved to remove.
  if (!existsSync(join(context.dataDir, DATABASE_FILE))) {
    context.out("No saved credentials: this data folder has no database.");
    return 0;
  }
  let release: () => void;
  try {
    release = acquireCoordinatorLock(context.dataDir);
  } catch (error) {
    context.err(
      error instanceof StartupFailure && error.message.startsWith("A coordinator already")
        ? "Stop Versionstead before removing its credentials: quit the app and run versionstead service stop. Nothing was removed."
        : error instanceof StartupFailure
          ? error.message
          : "The coordinator lock file could not be locked.",
    );
    return 1;
  }
  try {
    const storage = new MonitoringStorage(context.dataDir);
    try {
      const saved = storage.readApplication();
      if (saved === null) {
        context.out("No saved credentials.");
        return 0;
      }
      // Loaded here so the other commands start without the application service.
      const { storedCredentials } = await import("./application.ts");
      const { references, without } = storedCredentials(saved);
      const kept = new Set<string>();
      for (const reference of references)
        await discardSecret(reference, context.credentials).catch(() => kept.add(reference));
      storage.writeApplication(without(kept));
      const count = (n: number) => `${n} saved credential${n === 1 ? "" : "s"}`;
      if (references.length > kept.size)
        context.out(
          `Removed ${count(references.length - kept.size)} from this PC. A token stays valid at GitHub or GitLab until you revoke it there, and a PC paired with this one keeps its own record of it until you remove this PC there.`,
        );
      else if (!kept.size) context.out("No saved credentials.");
      if (kept.size) {
        context.err(
          `${count(kept.size)} could not be removed: the keychain is locked or its tool is missing. Unlock it (log in to the desktop session) and run this again.`,
        );
        return 1;
      }
      return 0;
    } finally {
      storage.close();
    }
  } catch (error) {
    context.err(
      error instanceof StartupFailure && error.message.includes("newer Versionstead")
        ? "This data was written by a newer Versionstead. Update Versionstead, then run this again. Nothing was removed."
        : "The saved credentials could not be read. Nothing was removed.",
    );
    return 1;
  } finally {
    release();
  }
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
        error = `The monitoring database is damaged and cannot be compacted. To fix it, ${damagedFix}`;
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
  const logSizeBytes = coordinatorLogSize(context.dataDir);
  const running = lockStatus === "held" && runtime !== null;
  // Only a running Versionstead knows its keyring, listener, connected PCs and last scans.
  let checks: HealthCheck[] | null = null;
  if (running) {
    const [application, monitoring] = await Promise.all([
      call(context, "/api/application", "GET"),
      call(context, "/api/monitoring", "GET"),
    ]);
    try {
      if (application?.status !== 200 || monitoring?.status !== 200) throw new Error();
      checks = healthChecks(
        decodeApplicationSnapshot(application.body),
        decodeMonitoringSnapshot(monitoring.body),
        Date.now(),
      );
    } catch {
      // Left null: what could not be read is said to be unchecked, never passed.
    }
  }
  const report: DoctorReport = {
    dataDirExists,
    running,
    runtime: runtime ? { pid: runtime.pid, mode: runtime.mode, host: runtime.host } : null,
    lockStatus,
    lockHeld: lockStatus === "held",
    lockError,
    database,
    compacted,
    error,
    logFile: { exists: logSizeBytes !== null, sizeBytes: logSizeBytes ?? 0 },
    checks,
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
        logSizeBytes !== null
          ? `Coordinator log: ${Math.round(logSizeBytes / 1024)} KiB (${logPath})`
          : "Coordinator log: none yet",
      );
    }
    if (checks)
      for (const [index, line] of healthLines(checks).entries()) {
        if (checks[index]!.state === "problem") context.err(line);
        else context.out(line);
      }
    else if (running) context.err("Other checks: the running Versionstead could not be read.");
    else if (!options.compact)
      context.out(
        "Other checks: not made. They read a running Versionstead: start it, then run doctor again.",
      );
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
