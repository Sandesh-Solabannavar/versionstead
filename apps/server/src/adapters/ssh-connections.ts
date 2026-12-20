import { spawn } from "node:child_process";
import { open, readdir, realpath } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SshTarget } from "@versionstead/contracts/application";
import { toolExecutable } from "./development-tools.ts";
import { peerOrigin } from "./paired-computers.ts";
import { InputError } from "./projects.ts";
import { noAutoInstall } from "./tool-paths.ts";

const hostPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/;
const userPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/;
const patternToken = /^!?[a-zA-Z0-9*?][a-zA-Z0-9.*?_-]{0,252}$/;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_INCLUDE_DEPTH = 4;
const MAX_INCLUDE_FILES = 32;
const MAX_HOSTS = 200;
const UNSUPPORTED_HOST_DIRECTIVES = new Set([
  "proxycommand",
  "proxyjump",
  "localcommand",
  "knownhostscommand",
  "pkcs11provider",
  "securitykeyprovider",
]);
const ALLOWED_VALUE_DIRECTIVES = new Set([
  "hostname",
  "user",
  "port",
  "identityfile",
  "userknownhostsfile",
  "hostkeyalias",
]);

/** Classified SSH tunnel connection failure whose message is safe to surface to the owner. */
export class SshConnectionError extends InputError {}

export function validateSshTarget(target: SshTarget): SshTarget {
  if (
    !hostPattern.test(target.host) ||
    (target.username !== undefined && !userPattern.test(target.username)) ||
    (target.port !== undefined &&
      (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535))
  )
    throw new InputError(
      "Enter an SSH host or alias, a valid username, and a port from 1 to 65535.",
    );
  return target;
}

export type HostEntry = {
  /** Innermost Host patterns (used for alias discovery). */
  patterns: string[];
  /** Every Host condition that must match (enclosing Include Host scopes + this stanza's patterns). */
  conditions: string[][];
  values: Record<string, string>;
  unsupportedDirectives: string[];
  ignored?: boolean;
};

/** OpenSSH readconf-compatible line tokenizer: handles `=` or whitespace, quotes, escapes, and token-start `#` comments. */
export function tokenizeSshConfigLine(line: string): { key: string; args: string[] } | null {
  const trimmed = line.replace(/[ \t\r\f]+$/, "");
  if (!trimmed || /^[ \t]*#/.test(trimmed)) return null;
  const match = /^[ \t]*([A-Za-z0-9][A-Za-z0-9_-]*)(?:[ \t]*=[ \t]*|[ \t]+)(.*)$/.exec(trimmed);
  if (!match) {
    const bare = /^[ \t]*([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(trimmed);
    if (bare) return { key: bare[1]!.toLowerCase(), args: [] };
    throw new InputError("This SSH configuration syntax is unsupported.");
  }
  const key = match[1]!.toLowerCase();
  const rest = match[2]!;
  const args: string[] = [];
  let token: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const char = rest[i]!;
    const next = rest[i + 1];
    if (
      char === "\\" &&
      (next === '"' || next === "'" || next === "\\" || (quote === null && next === " "))
    ) {
      token = (token ?? "") + next;
      i++;
    } else if (quote !== null) {
      if (char === quote) quote = null;
      else token = (token ?? "") + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      token ??= "";
    } else if (char === " " || char === "\t") {
      if (token !== null) {
        args.push(token);
        token = null;
      }
    } else if (char === "#" && token === null) {
      break;
    } else {
      token = (token ?? "") + char;
    }
  }
  if (quote !== null) throw new InputError("SSH configuration has an unterminated quote.");
  if (token !== null) args.push(token);
  return { key, args };
}

function globToRegex(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")
      .replaceAll("?", ".")}$`,
    "i",
  );
}

function matchesHostPatterns(host: string, patterns: readonly string[]): boolean {
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = negated ? raw.slice(1) : raw;
    if (!pattern) continue;
    const hit = pattern === "*" || globToRegex(pattern).test(host);
    if (!hit) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

function matchesAllConditions(host: string, conditions: readonly (readonly string[])[]): boolean {
  return conditions.every((group) => matchesHostPatterns(host, group));
}

function makeEntry(
  patterns: string[],
  enclosingConditions: readonly string[][],
  ignored = false,
): HostEntry {
  return {
    patterns,
    conditions: [...enclosingConditions, patterns],
    values: Object.create(null),
    unsupportedDirectives: [],
    ...(ignored ? { ignored: true } : {}),
  };
}

/**
 * Pure read-only parser for OpenSSH config text. Never evaluates `Match exec` or executable directives.
 * Tolerates `Match`, `Include`, `IdentityAgent`, and unusual Host patterns so unrelated `Host` stanzas
 * remain usable, while recording unsupported proxy/executable directives per stanza.
 */
export function parseSshConfig(
  text: string,
  enclosingConditions: readonly string[][] = [],
): HostEntry[] {
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES)
    throw new InputError("SSH configuration exceeds 64 KiB.");
  const entries: HostEntry[] = [makeEntry(["*"], enclosingConditions)];
  for (const raw of text.split(/\r?\n/)) {
    const parsed = tokenizeSshConfigLine(raw);
    if (!parsed) continue;
    applyDirective(entries, parsed.key, parsed.args, enclosingConditions);
  }
  return entries;
}

function applyDirective(
  entries: HostEntry[],
  key: string,
  args: string[],
  enclosingConditions: readonly string[][],
): void {
  if (key === "match") {
    // Never evaluate Match conditions or `Match exec`; isolate subsequent directives from earlier Hosts.
    entries.push(makeEntry([], enclosingConditions, true));
    return;
  }
  if (key === "include") return;
  if (key === "host") {
    if (entries.length >= MAX_HOSTS)
      throw new InputError("Unsupported SSH host pattern or too many hosts.");
    const valid = args.filter((p) => patternToken.test(p));
    // Unusual patterns such as IPv6 literals (`fe80::1`) or leading underscores skip only that stanza.
    if (valid.length === 0 || valid.length !== args.length) {
      entries.push(makeEntry([], enclosingConditions, true));
      return;
    }
    entries.push(makeEntry(valid, enclosingConditions));
    return;
  }
  const current = entries.at(-1)!;
  if (current.ignored) return;
  // IdentityAgent is safely ignored because tunnels run with `-F none` and inherit SSH_AUTH_SOCK.
  if (key === "identityagent") return;
  if (UNSUPPORTED_HOST_DIRECTIVES.has(key)) {
    // Record explicit `ProxyCommand none` / `ProxyJump none` so earlier stanzas override a later `Host *`.
    if ((key === "proxycommand" || key === "proxyjump") && args[0]?.toLowerCase() === "none") {
      current.values[key] ??= "none";
      return;
    }
    if (!current.unsupportedDirectives.includes(key)) current.unsupportedDirectives.push(key);
    return;
  }
  if (ALLOWED_VALUE_DIRECTIVES.has(key)) {
    const value = args[0] ?? "";
    if (value) current.values[key] ??= value;
  }
}

function insideDirectory(rootRealPath: string, candidateRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function readBoundedFile(filePath: string): Promise<string | null> {
  let file;
  try {
    file = await open(filePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new InputError("The monitoring host cannot read its SSH configuration.");
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES)
      throw new InputError("Invalid or oversized SSH configuration.");
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    return bytes.subarray(0, bytesRead).toString("utf8");
  } finally {
    await file.close();
  }
}

async function expandIncludeFiles(
  pattern: string,
  sshDir: string,
  sshDirReal: string,
  home: string,
): Promise<string[]> {
  if (!pattern || pattern.startsWith("\\\\") || pattern.startsWith("//")) return [];
  const expanded =
    pattern.startsWith("~/") || pattern.startsWith("~\\")
      ? join(home, pattern.slice(2))
      : isAbsolute(pattern)
        ? pattern
        : resolve(sshDir, pattern);
  const hasWildcard = expanded.includes("*") || expanded.includes("?");
  if (!hasWildcard) return [expanded];
  const dir = dirname(expanded);
  const base = basename(expanded);
  // Keep globbing bounded: wildcard only in the final path component.
  if (dir.includes("*") || dir.includes("?")) return [];
  // Verify the parent directory lies inside ~/.ssh BEFORE calling readdir so outside dirs are never listed.
  let dirReal: string;
  try {
    dirReal = await realpath(dir);
  } catch {
    return [];
  }
  if (dirReal !== sshDirReal && !insideDirectory(sshDirReal, dirReal)) return [];
  let names: string[];
  try {
    names = await readdir(dirReal);
  } catch {
    return [];
  }
  const match = globToRegex(base);
  return names
    .filter((name) => !(name.startsWith(".") && !base.startsWith(".")) && match.test(name))
    .sort()
    .map((name) => join(dirReal, name));
}

/** Reads `~/.ssh/config` expanding safe read-only `Include` files IN PLACE and carrying enclosing Host/Match scope. */
export async function readSshConfig(home: string = homedir()): Promise<HostEntry[]> {
  const sshDir = join(home, ".ssh");
  const mainPath = join(sshDir, "config");
  const mainText = await readBoundedFile(mainPath);
  if (mainText === null) return parseSshConfig("");
  let sshDirReal: string;
  try {
    sshDirReal = await realpath(sshDir);
  } catch {
    return parseSshConfig(mainText);
  }
  const initialChain = new Set<string>();
  try {
    initialChain.add(await realpath(mainPath));
  } catch {
    // Continue even if realpath fails on a virtual path.
  }

  let includedFiles = 0;
  const entries: HostEntry[] = [makeEntry(["*"], [])];

  const collect = async (
    text: string,
    depth: number,
    enclosingConditions: readonly string[][],
    activeChain: ReadonlySet<string>,
  ): Promise<void> => {
    if (Buffer.byteLength(text) > MAX_CONFIG_BYTES)
      throw new InputError("SSH configuration exceeds 64 KiB.");
    if (depth > 0) {
      if (entries.length >= MAX_HOSTS)
        throw new InputError("Unsupported SSH host pattern or too many hosts.");
      entries.push(makeEntry(["*"], enclosingConditions));
    }
    for (const raw of text.split(/\r?\n/)) {
      const parsed = tokenizeSshConfigLine(raw);
      if (!parsed) continue;
      if (parsed.key === "include") {
        const current = entries.at(-1)!;
        // An Include inside an ignored Match/Host block never applies to unrelated hosts.
        if (current.ignored) continue;
        // Carry the active stanza's conditions into included entries, omitting redundant top-level "*".
        const activeConditions = current.conditions.filter(
          (group) => !(group.length === 1 && group[0] === "*"),
        );
        const beforeInclude = entries.length;
        for (const pattern of parsed.args) {
          const candidates = await expandIncludeFiles(pattern, sshDir, sshDirReal, home);
          for (const candidate of candidates) {
            let canonical: string;
            try {
              canonical = await realpath(candidate);
            } catch {
              continue;
            }
            if (!insideDirectory(sshDirReal, canonical) || activeChain.has(canonical)) continue;
            if (depth >= MAX_INCLUDE_DEPTH)
              throw new InputError(
                "SSH configuration Include nesting exceeds the supported limit.",
              );
            if (includedFiles >= MAX_INCLUDE_FILES)
              throw new InputError("SSH configuration includes too many files.");
            let childText: string | null;
            try {
              childText = await readBoundedFile(canonical);
            } catch {
              continue;
            }
            if (childText === null) continue;
            includedFiles++;
            const nextChain = new Set(activeChain);
            nextChain.add(canonical);
            await collect(childText, depth + 1, activeConditions, nextChain);
          }
        }
        // Resume the enclosing parent stanza after included entries so subsequent parent lines keep
        // their original Host scope and lower precedence than the included block.
        if (entries.length > beforeInclude) {
          if (entries.length >= MAX_HOSTS)
            throw new InputError("Unsupported SSH host pattern or too many hosts.");
          entries.push({
            patterns: [...current.patterns],
            conditions: current.conditions.map((group) => [...group]),
            values: Object.create(null),
            unsupportedDirectives: [],
          });
        }
        continue;
      }
      applyDirective(entries, parsed.key, parsed.args, enclosingConditions);
    }
  };

  await collect(mainText, 0, [], initialChain);
  return entries;
}

/** Resolves effective safe directives for `host`, throwing if a matching stanza uses an unsupported directive. */
export function configuredHost(entries: readonly HostEntry[], host: string) {
  const values: Record<string, string> = Object.create(null);
  let unsupported: string | undefined;
  for (const entry of entries) {
    if (entry.ignored || !matchesAllConditions(host, entry.conditions)) continue;
    for (const [key, value] of Object.entries(entry.values)) {
      values[key] ??= value;
    }
    for (const directive of entry.unsupportedDirectives) {
      // An earlier matching stanza that explicitly set `ProxyJump none` / `ProxyCommand none` wins.
      if (values[directive] === "none") continue;
      unsupported ??= directive;
    }
  }
  if (unsupported) {
    throw new InputError(
      `SSH ${unsupported} directives are not supported for this host. Use a simple Host entry or Remote link.`,
    );
  }
  delete values.proxyjump;
  delete values.proxycommand;
  return values;
}

export async function discoverSshHosts(home: string = homedir()) {
  if (!(await toolExecutable("ssh")))
    return {
      available: false,
      hosts: [],
      error: "OpenSSH is not installed on this monitoring host.",
    };
  try {
    const entries = await readSshConfig(home);
    const aliases = [
      ...new Set(
        entries
          .filter((e) => !e.ignored)
          .flatMap((e) =>
            e.patterns.filter((p) => !/[?*!]/.test(p) && matchesAllConditions(p, e.conditions)),
          ),
      ),
    ];
    const hosts: SshTarget[] = [];
    for (const host of aliases) {
      try {
        const values = configuredHost(entries, host);
        hosts.push(
          validateSshTarget({
            host,
            ...(values.user ? { username: values.user } : {}),
            ...(values.port ? { port: Number(values.port) } : {}),
          }),
        );
      } catch {
        // Skip individual hosts with unsupported proxy/exec directives or invalid ports.
      }
    }
    return { available: true, hosts, error: null };
  } catch (error) {
    return {
      available: true,
      hosts: [],
      error: error instanceof InputError ? error.message : "SSH configuration could not be read.",
    };
  }
}

/** Classifies bounded SSH stderr output into fixed, path-free, owner-actionable messages. */
export function classifySshError(stderr: string): string {
  if (
    /REMOTE HOST IDENTIFICATION HAS CHANGED|POSSIBLE DNS SPOOFING|Offending .* key in/i.test(stderr)
  ) {
    return "SSH stopped because the remote host key changed. Verify the server's fingerprint in your terminal before reconnecting.";
  }
  if (/Host key verification failed|No [A-Z0-9-]+ host key is known/i.test(stderr)) {
    return "SSH host key is not trusted yet. Connect once in your terminal to verify and add it to known_hosts, then retry.";
  }
  if (/agent refused operation|sign_and_send_pubkey/i.test(stderr)) {
    return "Your SSH agent refused signing. Unlock your SSH key or agent and retry.";
  }
  if (/Permission denied|Authentication failed|Too many authentication failures/i.test(stderr)) {
    return "SSH authentication failed. Verify your SSH key or agent in your terminal before retrying.";
  }
  if (
    /Connection refused|No route to host|Could not resolve hostname|Operation timed out|Connection timed out/i.test(
      stderr,
    )
  ) {
    return "Could not reach the SSH host. Check the hostname, port, and network connection.";
  }
  return "SSH could not connect. Verify the host in known_hosts and configure key or agent authentication in your terminal first.";
}

function sshFile(value: string) {
  const path =
    value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
  if (
    !isAbsolute(path) ||
    /[%"$]/.test(path) ||
    [...path].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    path.startsWith("\\\\") ||
    path.startsWith("//") ||
    path.length > 1024
  )
    throw new InputError("SSH key and known-host files must use absolute local paths or ~/ paths.");
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

export function sshTunnelArguments(
  target: SshTarget,
  origin: string,
  localPort: number,
  values: Record<string, string> = {},
) {
  validateSshTarget(target);
  const remote = new URL(peerOrigin(origin));
  const hostname = values.hostname ?? target.host;
  const username = target.username ?? values.user;
  const port = target.port ?? (values.port ? Number(values.port) : 22);
  validateSshTarget({ host: hostname, ...(username ? { username } : {}), port });
  if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535)
    throw new InputError("Invalid local tunnel port.");
  const args = [
    "-F",
    "none",
    "-N",
    "-T",
    "-n",
    "-a",
    "-x",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ProxyCommand=none",
    "-o",
    "ProxyJump=none",
    "-p",
    String(port),
  ];
  if (username) args.push("-l", username);
  if (values.identityfile) args.push("-i", sshFile(values.identityfile));
  if (values.userknownhostsfile)
    args.push("-o", `UserKnownHostsFile="${sshFile(values.userknownhostsfile)}"`);
  if (values.hostkeyalias) {
    if (!hostPattern.test(values.hostkeyalias)) throw new InputError("Invalid SSH host key alias.");
    args.push("-o", `HostKeyAlias=${values.hostkeyalias}`);
  }
  args.push("-L", `127.0.0.1:${localPort}:${remote.hostname}:${remote.port || "443"}`, hostname);
  return args;
}

export async function startSshTunnel(target: SshTarget, origin: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const executable = await toolExecutable("ssh");
  if (!executable)
    throw new InputError("Install OpenSSH on this monitoring host before using SSH.");
  const values = configuredHost(await readSshConfig(), target.host);
  const reservation = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    reservation.once("error", rejectListen);
    reservation.listen(0, "127.0.0.1", resolveListen);
  });
  const address = reservation.address();
  if (!address || typeof address === "string")
    throw new InputError("No local SSH port is available.");
  const port = address.port;
  await new Promise<void>((resolveClose) => reservation.close(() => resolveClose()));
  const child = spawn(executable, sshTunnelArguments(target, origin, port, values), {
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    // Evidence polling restarts a dead tunnel, so ssh found as a shim must not install either.
    env: {
      ...process.env,
      ...noAutoInstall,
      NODE_OPTIONS: "",
      SSH_ASKPASS: undefined,
      SSH_ASKPASS_REQUIRE: "never",
      DISPLAY: undefined,
    },
  });
  let exited = false;
  let bytes = 0;
  let stderrTail = "";
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (exited) return;
    child.kill();
    killTimer ??= setTimeout(() => {
      if (!exited) child.kill("SIGKILL");
    }, 1000);
    killTimer.unref();
  };
  const done = new Promise<void>((resolveDone) => {
    child.once("close", () => {
      exited = true;
      if (killTimer) clearTimeout(killTimer);
      signal.removeEventListener("abort", close);
      resolveDone();
    });
  });
  const finishClose = async () => {
    close();
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      done,
      new Promise<void>((resolveTimer) => {
        releaseTimer = setTimeout(() => {
          child.stderr.destroy();
          resolveTimer();
        }, 3000);
        releaseTimer.unref();
      }),
    ]).finally(() => {
      if (releaseTimer) clearTimeout(releaseTimer);
    });
  };
  child.once("error", () => {
    exited = true;
    if (killTimer) clearTimeout(killTimer);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    // Keep the trailing 8 KiB so a verbose login banner never pushes the actual SSH error out.
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-8192);
    if (bytes > 64 * 1024) close();
  });
  signal.addEventListener("abort", close, { once: true });
  const deadline = Date.now() + 15000;
  try {
    while (Date.now() < deadline) {
      if (exited) break;
      signal.throwIfAborted();
      const ready = await new Promise<boolean>((resolveReady) => {
        const socket = connect({ host: "127.0.0.1", port });
        const finish = (ok: boolean) => {
          socket.destroy();
          resolveReady(ok);
        };
        socket.setTimeout(250, () => finish(false));
        socket.once("connect", () => finish(true));
        socket.once("error", () => finish(false));
      });
      if (ready && !exited)
        return {
          port,
          alive: () => !exited,
          close: finishClose,
        };
      await delay(100, undefined, { signal });
    }
    throw new SshConnectionError(classifySshError(stderrTail));
  } catch (error) {
    await finishClose();
    throw error;
  }
}
