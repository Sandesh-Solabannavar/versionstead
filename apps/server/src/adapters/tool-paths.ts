import { execFile } from "node:child_process";
import { access, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { constants, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * mise's switches for installing a missing tool, all off (https://mise.jdx.dev/configuration/settings.html):
 * not_found_auto_install "also runs in shims", and auto_install and exec_auto_install cover `mise x` and
 * the not-found handler. Every command that Versionstead runs by the name it found gets them, so a mise
 * shim whose configured version is missing falls back or fails instead of installing it.
 */
export const noAutoInstall = {
  MISE_AUTO_INSTALL: "false",
  MISE_EXEC_AUTO_INSTALL: "false",
  MISE_NOT_FOUND_AUTO_INSTALL: "false",
} as const;

/** Runs a file with arguments and resolves its stdout. Any failure, including a non-zero exit, rejects. */
export type ToolRunner = (
  file: string,
  args: string[],
  options?: { timeout?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<string>;
// Shell-free, bounded probes (`node -e`, `bun -e`, xcode-select, a CLI's `--version`). Each runs in a fresh
// empty directory: outside any selected project, and with no bunfig.toml or .env for Bun to load from a
// directory shared in tmpdir().
export const runBounded: ToolRunner = async (file, args, { timeout = 5000, env, signal } = {}) => {
  const cwd = await mkdtemp(join(tmpdir(), "versionstead-probe-"));
  try {
    const { stdout } = await exec(file, args, {
      cwd,
      env: { ...process.env, ...noAutoInstall, ...env, NODE_OPTIONS: "", BUN_OPTIONS: "" },
      timeout,
      ...(signal ? { signal } : {}),
      maxBuffer: 4096,
      windowsHide: true,
      encoding: "utf8",
    });
    return stdout;
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
  }
};

/** An absolute local path: a drive letter on Windows, never a network share or a rooted path without a drive. */
export const localPath = (path: string, platform: NodeJS.Platform = process.platform) =>
  (platform === "win32" ? win32 : posix).isAbsolute(path) &&
  !/^[\\/]{2}/.test(path) &&
  (platform !== "win32" || /^[a-z]:[\\/]/i.test(path));

/**
 * The bin directory of nvm's default Node, or null without nvm. nvm keeps each Node in
 * versions/node/<version> and each alias as a file under alias/ naming a version, a partial one,
 * "node" or "stable" (the newest installed), or another alias such as lts/*.
 * ponytail: a default that nvm would resolve with data not on disk falls back to the newest
 * installed Node; versions below 0.12 and io.js, which nvm keeps elsewhere, are not looked for.
 */
function nvmDefault(directory: string) {
  let versions: string[];
  try {
    versions = readdirSync(posix.join(directory, "versions", "node"))
      .filter((name) => /^v\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  } catch {
    return null;
  }
  if (!versions.length) return null;
  let version = versions[0]!;
  try {
    let alias = "default";
    for (const seen = new Set<string>(); !seen.has(alias) && seen.size < 8;) {
      seen.add(alias);
      // Flags such as --lts may precede the target. A name that climbs out of alias/ is not read.
      const target = readFileSync(posix.join(directory, "alias", alias), "utf8")
        .trim()
        .split(/\s+/)
        .at(-1)!;
      if (!/^[\w.*-]+(\/[\w.*-]+)*$/.test(target) || target.includes("..")) break;
      if (target === "node" || target === "stable") break;
      const wanted = target.replace(/^v/, "");
      const installed = versions.find((v) => v === `v${wanted}` || v.startsWith(`v${wanted}.`));
      if (installed) {
        version = installed;
        break;
      }
      alias = target;
    }
  } catch {
    // No default alias, or one that cannot be read: the newest installed Node stands.
  }
  return posix.join(directory, "versions", "node", version, "bin");
}

/**
 * Absolute directories to search for tools: the inherited PATH first, then the usual install and
 * version-manager locations. A Finder or Dock launch on macOS inherits only /usr/bin:/bin:/usr/sbin:/sbin,
 * and nvm and fnm put Node on PATH from a shell profile, which no app started from a launcher reads.
 */
export function toolDirectories(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
) {
  const paths = platform === "win32" ? win32 : posix;
  const inherited = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const directories = inherited.split(paths.delimiter);
  const add = (base: string | undefined, ...parts: string[]) => {
    if (base && paths.isAbsolute(base)) directories.push(paths.join(base, ...parts));
  };
  if (platform === "win32") {
    add(env.APPDATA, "npm");
    add(env.LOCALAPPDATA, "Programs", "nodejs");
    add(env.LOCALAPPDATA, "Volta", "bin");
    add(env.LOCALAPPDATA, "pnpm");
    add(env.USERPROFILE, ".local", "bin");
    add(env.USERPROFILE, ".bun", "bin");
    add(env.USERPROFILE, "scoop", "shims");
    add(env.BUN_INSTALL, "bin");
    add(env.VOLTA_HOME, "bin");
    add(env.PNPM_HOME);
    add(env.ProgramFiles, "nodejs");
    // fnm's default alias links to the installation, which holds node.exe itself on Windows.
    add(env.FNM_DIR || (env.APPDATA && paths.join(env.APPDATA, "fnm")), "aliases", "default");
  } else {
    const mac = platform === "darwin";
    if (mac) directories.push("/opt/homebrew/bin");
    directories.push("/usr/local/bin");
    add(env.BUN_INSTALL || paths.join(home, ".bun"), "bin");
    add(env.VOLTA_HOME || paths.join(home, ".volta"), "bin");
    add(
      env.PNPM_HOME ||
        paths.join(home, ...(mac ? ["Library", "pnpm"] : [".local", "share", "pnpm"])),
    );
    add(home, ".local", "bin");
    add(home, ".local", "share", "mise", "shims");
    add(home, ".asdf", "shims");
    const nvm =
      env.NVM_DIR ||
      (env.XDG_CONFIG_HOME ? paths.join(env.XDG_CONFIG_HOME, "nvm") : paths.join(home, ".nvm"));
    if (paths.isAbsolute(nvm)) add(nvmDefault(nvm) ?? undefined);
    // fnm: FNM_DIR, else its data folder, else the older locations it still honors.
    const fnm = ["aliases", "default", "bin"];
    if (env.FNM_DIR) add(env.FNM_DIR, ...fnm);
    else {
      add(env.XDG_DATA_HOME || paths.join(home, ".local", "share"), "fnm", ...fnm);
      add(home, ".fnm", ...fnm);
      if (mac) add(home, "Library", "Application Support", "fnm", ...fnm);
    }
    directories.push("/usr/bin", "/bin");
    if (!mac) directories.push("/snap/bin");
  }
  const seen = new Set<string>();
  return directories
    .map((p) => p.trim().replace(/^"(.*)"$/, "$1"))
    .filter((p) => {
      const key = platform === "win32" ? p.toLowerCase() : p;
      if (!localPath(p, platform) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/**
 * A mise shim: a link to the mise binary, or a file in mise's shims directory. mise installs a tool its
 * owner declared `lazy = true` the first time one of its shims runs, whatever noAutoInstall says
 * (https://mise.jdx.dev/dev-tools/), so Versionstead never runs one; see miseInstalls for the real binaries.
 */
export async function miseShim(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
) {
  const paths = platform === "win32" ? win32 : posix;
  const directory = paths.dirname(path);
  const custom = env.MISE_DATA_DIR && paths.join(env.MISE_DATA_DIR, "shims");
  if (
    /[\\/]mise[\\/]shims$/i.test(directory) ||
    (custom && paths.relative(custom, directory) === "")
  )
    return true;
  // ponytail: a shim outside these places that is not a link to mise (a copy, a wrapper script) is run.
  const real = await realpath(path).catch(() => path);
  return /^mise(\.exe)?$/i.test(paths.basename(real));
}

/** The binaries mise has installed for a tool, newest version first; they run without a shim. */
export async function miseInstalls(
  tool: string,
  file: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
) {
  const paths = platform === "win32" ? win32 : posix;
  const data =
    env.MISE_DATA_DIR ||
    (platform === "win32"
      ? env.LOCALAPPDATA && paths.join(env.LOCALAPPDATA, "mise")
      : paths.join(env.XDG_DATA_HOME || paths.join(home, ".local", "share"), "mise"));
  if (!data || !localPath(data, platform)) return [];
  const root = paths.join(data, "installs", tool);
  const versions = await readdir(root).catch(() => []);
  return versions
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map((version) =>
      platform === "win32"
        ? paths.join(root, version, file)
        : paths.join(root, version, "bin", file),
    );
}

/** The first executable file among absolute local candidates that `accept` allows. */
export async function firstExecutable(
  candidates: readonly string[],
  accept: (candidate: string) => Promise<boolean> = async () => true,
) {
  for (const candidate of candidates) {
    // Never the current directory or a network share, whoever built the list.
    if (!localPath(candidate)) continue;
    try {
      await access(candidate, constants.X_OK);
      if (!(await stat(candidate)).isFile() || !(await accept(candidate))) continue;
      // Volta, mise and snap shims are multi-call binaries that dispatch on the name they are run by, so
      // POSIX keeps the discovered name. Windows keeps its canonical file.
      return process.platform === "win32" ? await realpath(candidate) : candidate;
    } catch {
      // Only explicit local directories; never resolve through a shell or the current directory.
    }
  }
  return null;
}

export const toolExecutable = (name: string, directories: readonly string[] = toolDirectories()) =>
  firstExecutable(directories.map((directory) => join(directory, name)));

/** This process as a Node runtime, unless it is Electron, whose binary cannot run a package manager's script. */
export const ownNode = () => (process.versions.electron ? null : process.execPath);

/**
 * Runs a candidate runtime and returns what the running process reports about itself. Shims and symlinks
 * dispatch on their own name, so the real path comes from the process, never from resolving the candidate.
 */
async function inspect(
  candidate: string,
  runtime: "node" | "bun",
  before: string,
  run: ToolRunner,
) {
  if (!localPath(candidate) || (await miseShim(candidate))) return null;
  try {
    const script = `${before}process.stdout.write(JSON.stringify({version:process.versions.${runtime},execPath:process.execPath}))`;
    const report: { version?: unknown; execPath?: unknown } = JSON.parse(
      await run(candidate, ["-e", script]),
    );
    const { version, execPath } = report;
    return typeof version === "string" &&
      /^\d+\.\d+\.\d+/.test(version) &&
      typeof execPath === "string" &&
      localPath(execPath)
      ? { version, execPath }
      : null;
  } catch {
    return null;
  }
}

export const inspectNode = (
  candidate: string,
  { sqlite = false, run = runBounded }: { sqlite?: boolean; run?: ToolRunner } = {},
) => inspect(candidate, "node", sqlite ? "require('node:sqlite');" : "", run);

/**
 * The Node that `node` starts in the owner's terminal: the first in the directories. A mise shim is not run
 * (see miseShim); mise itself is asked which Node it has active, which installs nothing. When none is, the
 * shim would pass to the next Node on PATH, and so does this. mise reads the configuration of the directory
 * it is asked from: the owner's home, because another user could leave one in a shared temporary folder.
 */
export async function ownerNode(
  directories: readonly string[] = toolDirectories(),
  inspectCandidate: typeof inspectNode = inspectNode,
) {
  const windows = process.platform === "win32";
  for (const directory of directories) {
    const candidate = await toolExecutable(windows ? "node.exe" : "node", [directory]);
    if (!candidate) continue;
    if (!(await miseShim(candidate))) return inspectCandidate(candidate);
    const mise = await toolExecutable(windows ? "mise.exe" : "mise", directories);
    if (!mise) return null;
    const active = await runBounded(mise, ["-C", homedir(), "which", "node"], {
      env: { MISE_OFFLINE: "true" },
    }).catch(() => null);
    if (active !== null) return inspectCandidate(active.trim());
  }
  return null;
}

/**
 * Version-manager shims pick a Bun from the directory they run in, so it is asked once, from an empty one
 * where no project pins apply, with mise's auto-install switched off (runBounded passes noAutoInstall).
 * A mise shim is never run (see miseShim). inspectNode runs the same way.
 */
export const inspectBun = (candidate: string, { run = runBounded }: { run?: ToolRunner } = {}) =>
  inspect(candidate, "bun", "", run);
