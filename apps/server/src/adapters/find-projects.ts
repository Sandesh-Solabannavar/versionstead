import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { FoundProjects } from "@versionstead/contracts/monitoring";
import { InputError, selectDirectory } from "./projects.ts";

const lockfiles = [
  ["package-lock.json", "npm"],
  ["pnpm-lock.yaml", "pnpm"],
  ["bun.lock", "bun"],
] as const;

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** What one folder is, by the names of the files in it; null when it is no project. */
async function inspect(folder: string) {
  if (!(await isFile(join(folder, "package.json")))) return null;
  const managers: (typeof lockfiles)[number][1][] = [];
  for (const [file, manager] of lockfiles)
    if (await isFile(join(folder, file))) managers.push(manager);
  // A scan reads one lockfile, so none or several cannot be checked.
  return managers.length === 1 ? managers[0]! : ("unsupported" as const);
}

/**
 * The projects directly inside a folder the owner chose, for them to pick from. It looks at file
 * names only: no file is read and nothing is selected. Links, hidden folders and node_modules are
 * left out; a folder with a package.json it cannot offer, or one it cannot read, is named instead.
 */
export async function findProjects(parent: string, limit = 1000): Promise<FoundProjects> {
  const path = await selectDirectory(parent);
  let names: string[];
  try {
    names = (await readdir(path, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules",
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, "en"));
  } catch {
    throw new InputError("The selected directory cannot be read.");
  }
  const found = {
    path,
    projects: [] as { path: string; name: string; packageManager: "npm" | "pnpm" | "bun" }[],
    unsupported: [] as string[],
    unreadable: [] as string[],
    truncated: names.length > limit,
  };
  for (const name of names.slice(0, limit)) {
    const folder = join(path, name);
    try {
      const packageManager = await inspect(folder);
      if (packageManager === "unsupported") found.unsupported.push(name);
      else if (packageManager) found.projects.push({ path: folder, name, packageManager });
    } catch {
      found.unreadable.push(name);
    }
  }
  return found;
}
