import { randomBytes } from "node:crypto";
import { chmod, open, rename, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const WINDOWS_RETRYABLE = new Set(["EBUSY", "EPERM", "EACCES"]);

export interface AtomicWriteOptions {
  /** POSIX file permissions (default 0o600: owner read/write only). */
  mode?: number;
  /** Number of rename retries on Windows transient lock errors (default 10). */
  renameRetries?: number;
  /** Delay between rename retries in milliseconds (default 50). */
  retryDelayMs?: number;
  /** Platform override for deterministic tests. */
  platform?: NodeJS.Platform;
  /** Rename override for deterministic tests. */
  renameFile?: (from: string, to: string) => Promise<void>;
}

/**
 * Atomically writes `content` to `filePath` via a sibling temp file with fsync before rename,
 * retrying transient Windows file-lock errors (AV scanners or concurrent readers).
 */
export async function writeFileAtomically(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const mode = options.mode ?? 0o600;
  const retries = options.renameRetries ?? 10;
  const retryDelayMs = options.retryDelayMs ?? 50;
  const platform = options.platform ?? process.platform;
  const doRename = options.renameFile ?? rename;
  // Prefer a deterministic per-process temp path so a crash does not accumulate random temp files;
  // fall back to a unique suffix only if a concurrent write in the same process already holds it.
  let tempPath = `${filePath}.${process.pid}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  const openExclusive = async () => {
    try {
      return await open(tempPath, "wx", mode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      return await open(tempPath, "wx", mode);
    }
  };
  try {
    handle = await openExclusive();
    await handle.writeFile(content, typeof content === "string" ? "utf8" : undefined);
    await handle.sync();
    await handle.close();
    handle = null;
    if (platform !== "win32") await chmod(tempPath, mode).catch(() => undefined);
    for (let attempt = 0; ; attempt++) {
      try {
        await doRename(tempPath, filePath);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (platform === "win32" && code && WINDOWS_RETRYABLE.has(code) && attempt < retries) {
          await delay(retryDelayMs);
          continue;
        }
        throw error;
      }
    }
    if (platform !== "win32") await chmod(filePath, mode).catch(() => undefined);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}
