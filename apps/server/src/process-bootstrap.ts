import { lstat, readdir, rm, utimes } from "node:fs/promises";
import module from "node:module";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";

const MAX_IDLE_MS = 14 * 24 * 60 * 60 * 1_000;
const ENGINE_DIRECTORY = /^v\d+\.\d+\.\d+-\w+-[a-f0-9]+(?:-\d+)?$/;
// libuv has no name for EDQUOT, so Node reports it as code "UNKNOWN" with the raw errno.
const EDQUOT_ERRNO = osConstants.errno.EDQUOT;

/** Ignores broken-pipe and full-disk errors on redirected stdout/stderr so logging cannot crash the process. */
export function handleStdioError(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    if ("code" in error && (error.code === "EPIPE" || error.code === "ENOSPC")) return;
    if (EDQUOT_ERRNO !== undefined && "errno" in error && error.errno === -EDQUOT_ERRNO) return;
  }
  throw error;
}

/** Installs stdio error guards on stdout and stderr. */
export function installStdioErrorGuards(
  stdout: Pick<NodeJS.WriteStream, "on"> = process.stdout,
  stderr: Pick<NodeJS.WriteStream, "on"> = process.stderr,
): void {
  stdout.on("error", handleStdioError);
  stderr.on("error", handleStdioError);
}

/** Per-user directory for Node's V8 compile cache (Linux /tmp is shared; macOS/Windows tmpdir is per-user). */
export function compileCacheDirectory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  temp: string = tmpdir(),
): string {
  const pathApi = platform === "win32" ? win32 : posix;
  const root = platform === "linux" ? env.XDG_CACHE_HOME || pathApi.join(home, ".cache") : temp;
  return pathApi.join(root, "versionstead", "compile-cache");
}

export async function pruneIdleEngines(
  directory: string,
  active: string,
  now: Date,
): Promise<void> {
  if (!(await lstat(directory)).isDirectory()) return;
  const cutoff = now.getTime() - MAX_IDLE_MS;
  const names = await readdir(directory).catch(() => []);
  for (const name of names) {
    if (!ENGINE_DIRECTORY.test(name)) continue;
    const candidate = join(directory, name);
    try {
      const info = await lstat(candidate);
      if (!info.isDirectory()) continue;
      if (candidate === active) {
        // Cache hits do not refresh directory mtime, so touch the active engine folder.
        await utimes(active, now, now);
      } else if (info.mtimeMs < cutoff) {
        await rm(candidate, { recursive: true, force: true });
      }
    } catch {
      // Another launch may have removed this cache directory concurrently.
    }
  }
}

/** Enables Node 24's built-in V8 bytecode compile cache and prunes stale engine directories in the background. */
export function enableVersionsteadCompileCache(
  directory: string = compileCacheDirectory(),
): string | undefined {
  // AppImage mounts change path every launch, so a path-keyed compile cache would miss and accumulate.
  if (process.env.APPIMAGE) return undefined;
  try {
    const result = module.enableCompileCache(directory);
    const active = module.getCompileCacheDir();
    // Only prune when our directory was actually selected (not an external NODE_COMPILE_CACHE).
    if (active && dirname(active) === resolve(directory)) {
      void pruneIdleEngines(resolve(directory), active, new Date()).catch(() => {});
    }
    return result.status === module.constants.compileCacheStatus.ENABLED ? active : undefined;
  } catch {
    return undefined;
  }
}
