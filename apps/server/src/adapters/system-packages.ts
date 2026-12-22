import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import semver from "semver";
import type { SystemUpdater } from "@versionstead/contracts/monitoring";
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

export type SystemHost = { run: PacmanRunner; omarchy: boolean; checkedAt: string | null };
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
  const outdated = await pc.run(["-Qu", "--", ...names], signal);
  const newer = new Map<string, string | null>();
  for (const line of lines(outdated.stdout)) {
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
    const checked = native.has(name) && !outdated.stderr.trim() && pc.checkedAt !== null;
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
      checkedAt: checked ? pc.checkedAt : null,
    });
  }
  return found;
}
