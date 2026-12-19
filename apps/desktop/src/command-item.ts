import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LauncherStatus } from "@versionstead/server/adapters/command-launcher";

/** What a launch does about the `versionstead` command. Removal sticks (wanted=false), and another
 * copy's launcher or a foreign file is never replaced at launch. */
export function commandOnLaunch(input: {
  wanted: boolean | null;
  firstLaunch: boolean;
  status: LauncherStatus;
}): { install: boolean; wanted: boolean | null } {
  const install =
    input.status === "absent" &&
    (input.wanted === true || (input.wanted === null && input.firstLaunch));
  return { install, wanted: install && input.wanted === null ? true : input.wanted };
}

const file = (directory: string) => join(directory, "command.json");

/** The saved choice; a missing, unreadable or malformed file is undecided. */
export async function readCommandWanted(directory: string): Promise<boolean | null> {
  try {
    const value: unknown = JSON.parse(await readFile(file(directory), "utf8"));
    const wanted = (value as { wanted?: unknown } | null)?.wanted;
    return typeof wanted === "boolean" ? wanted : null;
  } catch {
    return null;
  }
}

export async function saveCommandWanted(directory: string, wanted: boolean): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(file(directory), JSON.stringify({ wanted }), { mode: 0o600 });
}
