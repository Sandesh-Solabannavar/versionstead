import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { FoundProjects } from "@versionstead/contracts/monitoring";
import { InputError, selectDirectory } from "./projects.ts";

const lockfiles = [
  ["package-lock.json", "npm"],
  ["pnpm-lock.yaml", "pnpm"],
  ["bun.lock", "bun"],
  ["yarn.lock", "yarn"],
] as const;

/** Whether a file is here. A link is reported, never followed: it can lead to another folder or a share. */
async function look(path: string): Promise<"file" | "link" | null> {
  try {
    const info = await lstat(path);
    return info.isFile() ? "file" : info.isSymbolicLink() ? "link" : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** What one folder is, by the names of the files in it; null when it is no project. */
async function inspect(folder: string) {
  const manifest = await look(join(folder, "package.json"));
  if (!manifest) return null;
  let linked = manifest === "link";
  const managers: (typeof lockfiles)[number][1][] = [];
  for (const [file, manager] of lockfiles) {
    const lockfile = await look(join(folder, file));
    if (lockfile) managers.push(manager);
    if (lockfile === "link") linked = true;
  }
  // A scan reads one lockfile, so none or several cannot be checked.
  return managers.length === 1 && !linked ? managers[0]! : ("unsupported" as const);
}

/**
 * The projects directly inside a folder the owner chose, for them to pick from. It looks at file
 * names only: no file is read and nothing is selected. Linked folders, those whose name
 * starts with a dot, and node_modules are left out; a folder with a package.json it cannot offer, or one it cannot read, is named instead.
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
    projects: [] as { path: string; name: string; packageManager: (typeof lockfiles)[number][1] }[],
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
