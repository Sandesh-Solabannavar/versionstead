import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

export type LogLevel = "info" | "warn" | "error";

export interface CoordinatorLogger {
  readonly logPath: string;
  /** Registers an exact runtime secret (e.g., the live coordinator capability) to scrub from any logged text. */
  addSecret(secret: string): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, error?: unknown, fields?: Record<string, unknown>): void;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_BACKUPS = 3;
const MAX_FIELD_CHARS = 500;
const MAX_STACK_FRAMES = 5;

const TOKEN_PATTERNS: readonly [RegExp, string][] = [
  [/\bAuthorization:\s*\S+(?:\s+\S+)?/gi, "Authorization: [redacted]"],
  [/\bPRIVATE-TOKEN:\s*\S+/gi, "PRIVATE-TOKEN: [redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\bversionstead_session=[^;\s]+/gi, "versionstead_session=[redacted]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi, "$1[redacted]@"],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})/g, "[redacted-token]"],
  [/\bglpat-[A-Za-z0-9._-]{10,}/g, "[redacted-token]"],
  [/\bnpm_[A-Za-z0-9]{10,}/g, "[redacted-token]"],
  [/\btskey-[A-Za-z0-9._-]{10,}/g, "[redacted-token]"],
];

// Applied BEFORE root replacement so a matched home/temp/data prefix never leaves trailing path segments visible.
// Inner classes exclude `\` to avoid exponential regex backtracking on repeated backslash+space inputs.
const FILE_URL_PATTERN = /\bfile:\/\/\/[^\s"'`,;)}\]>]+/gi;
const QUOTED_PATH_PATTERN =
  /(["'`])(?:[A-Za-z]:\\|\\\\[^\\\r\n]+\\|\/[^\s/'`"\\]+\/)[^'"`\r\n]*\1/g;
const WINDOWS_DRIVE_PATH_PATTERN = /[A-Za-z]:\\(?:[^\\\r\n"'`:;,)}\]]+\\)*[^\s\\"'`,;)}\]]+/g;
const WINDOWS_UNC_PATH_PATTERN = /\\\\[^\\\s"'`]+\\(?:[^\\\r\n"'`:;,)}\]]+\\)*[^\s\\"'`,;)}\]]+/g;
const POSIX_PATH_PATTERN = /(^|[\s"'`(=:,[<])\/(?:[^/\s"'`,;)}\]>]+\/)+[^/\s"'`,;)}\]>]*/g;

/**
 * Removes credentials, URL userinfo, session cookies, local filesystem paths, and control
 * characters so routine coordinator logs never leak secrets or owner paths.
 */
export function redactLogText(
  text: string,
  extraRoots: readonly string[] = [],
  extraSecrets: readonly string[] = [],
): string {
  let clean = text;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 8) clean = clean.replaceAll(secret, "[redacted]");
  }
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  // Redact full paths (including file:// URLs and spaces inside quoted or multi-segment Windows paths) before root prefixes.
  clean = clean.replace(FILE_URL_PATTERN, "<path>");
  clean = clean.replace(QUOTED_PATH_PATTERN, "$1<path>$1");
  clean = clean.replace(WINDOWS_UNC_PATH_PATTERN, "<path>");
  clean = clean.replace(WINDOWS_DRIVE_PATH_PATTERN, "<path>");
  clean = clean.replace(POSIX_PATH_PATTERN, "$1<path>");
  for (const root of [...extraRoots, homedir(), tmpdir()]) {
    if (root && root.length > 1) clean = clean.replaceAll(root, "<path>");
  }
  // Collapse control characters into spaces and cap length.
  let collapsed = "";
  let inControl = false;
  for (const ch of clean) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      if (!inControl) {
        collapsed += " ";
        inControl = true;
      }
    } else {
      collapsed += ch;
      inControl = false;
    }
  }
  clean = collapsed.trim();
  return clean.length > MAX_FIELD_CHARS ? `${clean.slice(0, MAX_FIELD_CHARS)}…` : clean;
}

/**
 * Extracts up to `MAX_STACK_FRAMES` V8 stack frames reduced strictly to `basename:line:col` (no paths).
 * Strips the `name: message` header and accepts only `at ...` frame lines so multi-line error
 * messages ending in `:line:col` can never leak through `frames`.
 */
export function extractSanitizedFrames(stack: string | undefined, message?: string): string[] {
  if (!stack) return [];
  let body = stack;
  if (message) {
    const idx = body.indexOf(message);
    if (idx !== -1 && idx <= 80) body = body.slice(idx + message.length);
  }
  const frames: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("at ")) continue;
    const match = /\(?((?:file:\/\/\/?|node:)?[^\s()]+):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;
    const rawTarget = match[1]!;
    const file = rawTarget.startsWith("node:")
      ? rawTarget
      : basename(rawTarget.replace(/^file:\/\//, "").replaceAll("\\", "/"));
    if (!file) continue;
    frames.push(`${file}:${match[2]}:${match[3]}`);
    if (frames.length >= MAX_STACK_FRAMES) break;
  }
  return frames;
}

/**
 * Extracts a safe, path- and token-free summary of an Error or unknown thrown value.
 * Deliberately omits free-form `error.message` because Node/library errors routinely embed full
 * local paths or request details in their message text.
 */
export function summarizeLogError(error: unknown): Record<string, string | number | string[]> {
  if (error instanceof Error) {
    const rawName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : "Error";
    const code = (error as { code?: unknown }).code;
    const errcode = (error as { errcode?: unknown }).errcode;
    const frames = extractSanitizedFrames(error.stack, error.message);
    return {
      errorName: rawName,
      ...(typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)
        ? { errorCode: code }
        : {}),
      ...(typeof code === "number" ? { errorCode: code } : {}),
      ...(typeof errcode === "number" ? { sqliteCode: errcode } : {}),
      ...(frames.length > 0 ? { frames } : {}),
    };
  }
  return { errorName: "NonErrorThrown" };
}

function sanitizeFields(
  fields: Record<string, unknown> | undefined,
  extraRoots: readonly string[],
  extraSecrets: readonly string[],
): Record<string, unknown> {
  if (!fields) return {};
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (typeof value === "string") result[key] = redactLogText(value, extraRoots, extraSecrets);
    else if (typeof value === "number" || typeof value === "boolean" || value === null)
      result[key] = value;
    else if (Array.isArray(value))
      result[key] = value.map((item) =>
        typeof item === "string" ? redactLogText(item, extraRoots, extraSecrets) : String(item),
      );
    else result[key] = redactLogText(String(value), extraRoots, extraSecrets);
  }
  return result;
}

export function coordinatorLogPath(dataDir: string): string {
  return join(dataDir, "logs", "coordinator.log");
}

/** The current log file's size; null when there is none or it cannot be read. */
export function coordinatorLogSize(dataDir: string): number | null {
  try {
    const info = statSync(coordinatorLogPath(dataDir));
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

function rotateIfNeeded(logPath: string, nextBytes: number, maxBytes: number, maxBackups: number) {
  if (!existsSync(logPath)) return;
  const size = statSync(logPath).size;
  if (size + nextBytes <= maxBytes) return;
  for (let i = maxBackups; i >= 1; i--) {
    const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
    const dst = `${logPath}.${i}`;
    if (!existsSync(src)) continue;
    rmSync(dst, { force: true });
    renameSync(src, dst);
  }
}

/**
 * Creates a bounded, owner-only (0o600) rotating JSONL logger at `<dataDir>/logs/coordinator.log`,
 * or at `<name>.log` beside it for another process: two processes never share a file.
 * Never throws on disk failures so logging cannot disrupt monitoring or shutdown.
 */
export function createCoordinatorLogger(
  dataDir: string,
  options: { maxBytes?: number; maxBackups?: number; now?: () => Date; name?: "desktop" } = {},
): CoordinatorLogger {
  const logDir = join(dataDir, "logs");
  const logPath = options.name ? join(logDir, `${options.name}.log`) : coordinatorLogPath(dataDir);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxBackups = options.maxBackups ?? DEFAULT_MAX_BACKUPS;
  const now = options.now ?? (() => new Date());
  const roots = [dataDir];
  const secrets: string[] = [];

  const write = (level: LogLevel, event: string, fields?: Record<string, unknown>) => {
    try {
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
      const line = `${JSON.stringify({
        ts: now().toISOString(),
        level,
        event: redactLogText(event, roots, secrets),
        ...sanitizeFields(fields, roots, secrets),
      })}\n`;
      rotateIfNeeded(logPath, Buffer.byteLength(line, "utf8"), maxBytes, maxBackups);
      appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") chmodSync(logPath, 0o600);
    } catch {
      // Best-effort diagnostics: never fail coordinator work because a log write failed.
    }
  };

  return {
    logPath,
    addSecret: (secret) => {
      if (secret && secret.length >= 8 && !secrets.includes(secret)) secrets.push(secret);
    },
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, error, fields) =>
      write("error", event, {
        ...fields,
        ...(error === undefined ? {} : summarizeLogError(error)),
      }),
  };
}
