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

/** The folders in a folder, by name. Links, names that start with a dot and node_modules are left out. */
async function folders(path: string) {
  return (await readdir(path, { withFileTypes: true }))
    .filter(
      (entry) =>
        entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules",
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "en"));
}

/**
 * The projects inside a folder the owner chose, for them to pick from: the folders directly in it,
 * and for one that is no project itself (a repository whose projects sit in its folders) the
 * folders in that one too. It looks at file names only: no file is read and nothing is selected.
 * Linked folders, those whose name starts with a dot, and node_modules are left out; a folder with
 * a package.json it cannot offer, or one it cannot read, is named instead.
 */
export async function findProjects(parent: string, limit = 1000): Promise<FoundProjects> {
  const path = await selectDirectory(parent);
  let names: string[];
  try {
    names = await folders(path);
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
  /** Lists the folder when it is a project, and says whether it is one. */
  const offer = async (folder: string, name: string) => {
    const packageManager = await inspect(folder);
    if (packageManager === "unsupported") found.unsupported.push(name);
    else if (packageManager) found.projects.push({ path: folder, name, packageManager });
    return packageManager !== null;
  };
  // The second level has the same bound as the first, counted over all folders.
  let deeper = limit;
  for (const name of names.slice(0, limit)) {
    const folder = join(path, name);
    try {
      if (await offer(folder, name)) continue;
      for (const child of await folders(folder)) {
        if (deeper-- <= 0) {
          found.truncated = true;
          break;
        }
        // Named with a slash on every platform: it is a label, the path is beside it.
        const label = `${name}/${child}`;
        await offer(join(folder, child), label).catch(() => found.unreadable.push(label));
      }
    } catch {
      found.unreadable.push(name);
    }
  }
  return found;
}
