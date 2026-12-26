import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeGlobalToolUpdateHistory,
  type GlobalToolUpdateRecord,
} from "@versionstead/contracts/global-tool-updates";
import { writeFileAtomically } from "@versionstead/server/atomic-write";

const file = (directory: string) => join(directory, "tool-update-history.json");

/** The updates this PC's desktop app ran, oldest first. A missing or unreadable file is no record. */
export async function readUpdateHistory(directory: string): Promise<GlobalToolUpdateRecord[]> {
  try {
    if ((await stat(file(directory))).size > 256 * 1024) return [];
    return [...decodeGlobalToolUpdateHistory(JSON.parse(await readFile(file(directory), "utf8")))];
  } catch {
    return [];
  }
}

let writing: Promise<void> = Promise.resolve();
/** Adds one record and keeps the newest 200. Writes follow each other, so none overwrites another. */
export function recordUpdate(directory: string, record: GlobalToolUpdateRecord): Promise<void> {
  writing = writing
    .catch(() => {})
    .then(async () => {
      const next = [...(await readUpdateHistory(directory)), record].slice(-200);
      await mkdir(directory, { recursive: true });
      await writeFileAtomically(
        file(directory),
        JSON.stringify(decodeGlobalToolUpdateHistory(next)),
        { mode: 0o600 },
      );
    });
  return writing;
}
