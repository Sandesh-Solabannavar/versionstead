import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { join } from "node:path";
import semver from "semver";
import type { SystemPackages, SystemUpdater } from "@versionstead/contracts/monitoring";
import { InputError } from "./projects.ts";

const pacman = "/usr/bin/pacman";
// ponytail: pacman's default database location; ask pacman-conf if a custom DBPath matters.
const syncDirectory = "/var/lib/pacman/sync";

export type SystemPackage = {
  package: string;
  updater: SystemUpdater;
  /** The repositories' newer version; null when there is none or it could not be compared. */
  availableVersion: string | null;
  updateStatus: "unknown" | "current" | "available";
  /** When this PC last refreshed its package lists: the versions are only as recent as that. */
  checkedAt: string | null;
};
type Output = { stdout: string; stderr: string };
export type PacmanRunner = (args: string[], signal?: AbortSignal) => Promise<Output>;

/**
 * Runs a pacman query, which needs no root and changes nothing. pacman exits with the number of names it
 * could not answer, so its messages, not the exit code, say what failed; no exit code at all rejects.
 */
const runPacman: PacmanRunner = (args, signal) =>
  new Promise((resolve, reject) => {
    execFile(
      pacman,
      args,
      {
        cwd: "/",
        env: { ...process.env, LC_ALL: "C" },
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) =>
        error && typeof error.code !== "number" ? reject(error) : resolve({ stdout, stderr }),
    );
  });

const checkupdates = "/usr/bin/checkupdates";
let lastRefresh: { until: number; copy: Promise<string> } | undefined;
/**
 * Downloads the package lists into a private copy with pacman-contrib's checkupdates, and resolves to
 * that copy's location. The system's own lists and packages are not touched, and nothing is installed.
 */
function refreshLists(signal?: AbortSignal): Promise<string> {
  // A PC scan asks three times (npm tools, AI CLIs, the package list): one attempt answers all,
  // a failed one too, so an unreachable mirror is waited for once.
  if (lastRefresh && Date.now() < lastRefresh.until) return lastRefresh.copy;
  // checkupdates' own default, so its download is shared with the owner's update notifier.
  const copy = join(process.env.TMPDIR || "/tmp", `checkup-db-${process.getuid!()}`);
  const attempt: NonNullable<typeof lastRefresh> = { until: Infinity, copy: Promise.resolve(copy) };
  attempt.copy = new Promise<string>((resolve, reject) => {
    execFile(
      checkupdates,
      ["--nocolor"],
      {
        cwd: "/",
        env: { ...process.env, LC_ALL: "C", CHECKUPDATES_DB: copy },
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
        ...(signal ? { signal } : {}),
      },
      // It exits 2 when nothing is pending; its list is not used, pacman is asked about the copy.
      (error) => {
        attempt.until = Date.now() + 60_000;
        if (error && error.code !== 2) reject(error);
        else resolve(copy);
      },
    );
  });
  lastRefresh = attempt;
  return attempt.copy;
}

export type SystemHost = {
  run: PacmanRunner;
  omarchy: boolean;
  /** When this PC last refreshed its own package lists. */
  checkedAt: string | null;
  /** Refreshes a private copy of the lists and gives its location; absent without checkupdates. */
  refresh?: (signal?: AbortSignal) => Promise<string>;
};
/** This PC's pacman, or null where there is none. */
export async function systemHost(): Promise<SystemHost | null> {
  if (process.platform !== "linux") return null;
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );
  if (!(await exists(pacman))) return null;
  return {
    run: runPacman,
    ...((await exists(checkupdates)) && { refresh: refreshLists }),
    omarchy: await exists("/usr/bin/omarchy"),
    // Every refresh changes the directory itself, even when no list in it is newer.
    checkedAt: await stat(syncDirectory).then(
      (directory) => directory.mtime.toISOString(),
      () => null,
    ),
  };
}

const lines = (text: string) => text.split("\n").filter(Boolean);
/** pacman's [epoch:]version-release as the version alone. */
const upstream = (version: string) => version.replace(/^\d+:/, "").replace(/-[^-]+$/, "");

/**
 * The updates pacman's package lists hold for these packages, or for all of them: from a copy of the
 * lists refreshed now where that works, else from this PC's own, which are as old as its last refresh.
 */
async function pendingUpdates(pc: SystemHost, names: readonly string[], signal?: AbortSignal) {
  let copy: string | null = null;
  if (pc.refresh)
    try {
      copy = await pc.refresh(signal);
    } catch {
      if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
    }
  const outdated = await pc.run(
    ["-Qu", ...(copy === null ? [] : ["--dbpath", copy]), "--", ...names],
    signal,
  );
  return {
    lines: lines(outdated.stdout),
    failed: !!outdated.stderr.trim(),
    refreshed: copy !== null,
    checkedAt: copy === null ? pc.checkedAt : new Date().toISOString(),
  };
}

/**
 * What pacman installed on this PC and which of it has an update, or null where there is no pacman.
 * Rejects when pacman does not answer: an unread list is not an empty one.
 */
export async function readSystemInventory(
  signal?: AbortSignal,
  host?: SystemHost | null,
): Promise<SystemPackages | null> {
  const pc = host === undefined ? await systemHost() : host;
  if (!pc) return null;
  const unread = () => new InputError("System packages could not be read.");
  const listed = async (query: string) => {
    const { stdout, stderr } = await pc.run([query], signal);
    if (stderr.trim()) throw unread();
    return lines(stdout).length;
  };
  const installed = await listed("-Q");
  if (!installed) throw unread();
  const foreign = await listed("-Qm");
  const pending = await pendingUpdates(pc, [], signal);
  if (pending.failed) throw unread();
  const updates = [];
  let held = 0;
  for (const line of pending.lines) {
    const match =
      /^([\w@.+-]{1,255}) ([\w.+:~-]{1,255}) -> ([\w.+:~-]{1,255})( \[ignored\])?$/.exec(line);
    if (!match) throw unread();
    if (match[4]) held++;
    else updates.push({ name: match[1]!, installed: match[2]!, available: match[3]! });
  }
  // shortcut: counts and pending updates only, the installed packages themselves are not kept and no
  // advisory source is asked; list them when Find everywhere or an Arch advisory check needs them.
  return {
    updater: pc.omarchy ? "omarchy" : "pacman",
    installed,
    foreign,
    held,
    updates: updates.slice(0, 5000),
    listsCheckedAt: pending.checkedAt,
    refreshed: pending.refreshed,
  };
}

/**
 * Which of these files pacman installed, and whether its repositories have a newer version of their
 * package. Rejects unless pacman answers for every file: no answer is not "not a system package".
 */
export async function readSystemPackages(
  files: ReadonlyMap<string, string>,
  signal?: AbortSignal,
  host?: SystemHost | null,
): Promise<Map<string, SystemPackage>> {
  const found = new Map<string, SystemPackage>();
  if (!files.size) return found;
  const pc = host === undefined ? await systemHost() : host;
  if (!pc) return found;
  const paths = [...files.keys()];
  const owned = await pc.run(["-Qo", "--", ...paths], signal);
  const owners = new Map<string, string>();
  for (const line of lines(owned.stdout)) {
    const match = /^(.+) is owned by ([a-z0-9@._+][a-z0-9@._+-]*) \S+$/i.exec(line);
    if (match && files.has(match[1]!)) owners.set(match[1]!, match[2]!);
  }
  const unowned = new Set(lines(owned.stderr));
  if (paths.some((path) => !owners.has(path) && !unowned.has(`error: No package owns ${path}`)))
    throw new InputError("System package ownership could not be checked.");
  if (!owners.size) return found;
  const names = [...new Set(owners.values())];
  // A package outside the synced repositories (the AUR, a local build) has no newer version to compare.
  const native = new Set(
    lines((await pc.run(["-Qn", "--", ...names], signal)).stdout).map(
      (line) => line.split(" ")[0]!,
    ),
  );
  const outdated = await pendingUpdates(pc, names, signal);
  const newer = new Map<string, string | null>();
  for (const line of outdated.lines) {
    // A held-back package ends in [ignored]: the system update skips it, so nothing is offered for it.
    const match = /^(\S+) \S+ -> (\S+)$/.exec(line);
    newer.set(line.split(" ")[0]!, match ? upstream(match[2]!) : null);
  }
  for (const [path, name] of owners) {
    const candidate = newer.get(name);
    const installed = files.get(path)!;
    // A rebuild of the same version is not a new release.
    const current = candidate === undefined || candidate === installed;
    const available =
      !!candidate && !!semver.valid(candidate) && semver.gt(candidate, installed)
        ? candidate
        : null;
    const checked = native.has(name) && !outdated.failed && outdated.checkedAt !== null;
    found.set(path, {
      package: name,
      updater: pc.omarchy ? "omarchy" : "pacman",
      availableVersion: checked ? available : null,
      updateStatus: !checked
        ? "unknown"
        : available
          ? "available"
          : current
            ? "current"
            : "unknown",
      checkedAt: checked ? outdated.checkedAt : null,
    });
  }
  return found;
}
