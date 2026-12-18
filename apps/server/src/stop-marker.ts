import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { uptime } from "node:os";
import { join } from "node:path";

export const STOP_MARKER = "stopped.json";
// Clock and uptime reads differ by a second or two between calls; a reboot moves the boot time by far more.
const BOOT_TOLERANCE_SECONDS = 120;

export const bootTime = (now = Date.now(), uptimeSeconds = uptime()): number =>
  Math.round(now / 1000 - uptimeSeconds);

export const recordStop = async (dataDir: string, boot: number): Promise<void> => {
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, STOP_MARKER), JSON.stringify({ boot }));
};

export const clearStop = (dataDir: string): Promise<void> =>
  rm(join(dataDir, STOP_MARKER), { force: true });

export const stoppedThisBoot = async (dataDir: string, boot: number): Promise<boolean> => {
  let recorded: unknown;
  try {
    recorded = (
      JSON.parse(await readFile(join(dataDir, STOP_MARKER), "utf8")) as { boot?: unknown }
    ).boot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
  }
  if (typeof recorded === "number" && Math.abs(recorded - boot) <= BOOT_TOLERANCE_SECONDS)
    return true;
  await clearStop(dataDir).catch(() => undefined);
  return false;
};

export const stickyStop = (options: {
  platform: NodeJS.Platform;
  mode: string;
  host: string;
}): boolean =>
  options.platform === "win32" && options.mode === "background" && options.host === "boot-task";
