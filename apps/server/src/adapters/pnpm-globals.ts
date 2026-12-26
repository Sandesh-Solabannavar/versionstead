import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import semver from "semver";
import type { Installation } from "@versionstead/contracts/monitoring";
import {
  identity,
  InputError,
  inspectProject,
  object,
  readSelectedFile,
  type YamlParseCache,
} from "./projects.ts";

type Writable<T> = { -readonly [K in keyof T]: T[K] };
export type PnpmGlobals = {
  installations: Writable<Installation>[];
  coverage: string[];
  errors: string[];
  rootId: string;
  /** Every install folder was read, so a tool that is no longer listed is gone. */
  complete: boolean;
};
/** One identity for all of pnpm's global installs, wherever its folder is. */
export const pnpmRootId = identity("global-root", "pnpm", "global");
/** The owner's own registry settings: a default registry that is not the public one, and private scopes. */
export type PnpmRegistry = { private: boolean; scopes: readonly string[] };

/** pnpm's documented global folder: its setting, then PNPM_HOME, XDG_DATA_HOME, and the system's default. */
export function pnpmGlobalDirectory(
  configured: string | null,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
) {
  if (configured) return configured;
  if (env.PNPM_HOME) return join(env.PNPM_HOME, "global");
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "pnpm", "global");
  if (platform === "win32")
    return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "pnpm", "global");
  return platform === "darwin"
    ? join(home, "Library", "pnpm", "global")
    : join(home, ".local", "share", "pnpm", "global");
}

async function entries(path: string) {
  try {
    return (await readdir(path)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The tools pnpm installed globally, from the manifest and lockfile of each install folder, as a
 * project scan reads a project. pnpm is not run and node_modules is not opened. pnpm 10 and older
 * keep one install in a numbered folder (global/5); pnpm 11 and newer keep one per install under
 * global/v11, each reached through a link named by its hash.
 */
export async function readPnpmGlobals(
  directory: string,
  registry: PnpmRegistry = { private: false, scopes: [] },
  signal?: AbortSignal,
  yamlCache?: YamlParseCache,
): Promise<PnpmGlobals> {
  const result: PnpmGlobals = {
    installations: [],
    coverage: [],
    errors: [],
    rootId: pnpmRootId,
    complete: true,
  };
  const unread = (message = "pnpm: a global install folder could not be read.") => {
    if (signal?.aborted) throw new InputError("The global tool scan was interrupted.");
    result.complete = false;
    if (!result.errors.includes(message)) result.errors.push(message);
  };
  const folders = new Set<string>();
  try {
    const layouts = await entries(directory);
    if (layouts === null) {
      result.coverage.push(
        "pnpm: no global install folder was found, so no pnpm global tools are listed",
      );
      return result;
    }
    for (const layout of layouts) {
      const nested = /^v\d+$/.test(layout);
      if (!nested && !/^\d+$/.test(layout)) continue;
      const path = join(directory, layout);
      for (const folder of nested
        ? ((await entries(path)) ?? []).map((name) => join(path, name))
        : [path])
        // A link and the folder it names are one install.
        folders.add(await realpath(folder));
    }
    if (folders.size > 500) throw new Error();
  } catch {
    unread("pnpm: its global install folders could not be listed.");
    return result;
  }
  let read = 0;
  for (const folder of [...folders].sort()) {
    try {
      const manifest = await readSelectedFile(folder, "package.json", 1024 * 1024);
      const asked = Object.keys(
        object(object(JSON.parse(manifest ?? "{}")).dependencies ?? {}),
      ).sort();
      // An install folder with nothing asked for has no lockfile to read.
      if (!asked.length) continue;
      const inputs = await inspectProject(folder, signal, registry.scopes, yamlCache);
      const found = asked.map((name): Writable<Installation> => {
        const tool = inputs.dependencies.find(
          (dependency) =>
            dependency.importer === "." &&
            dependency.role !== "transitive" &&
            dependency.name === name,
        );
        if (inputs.packageManager !== "pnpm" || !tool?.resolved || !semver.valid(tool.resolved))
          throw new Error();
        return {
          id: identity("global-tool", "pnpm", folder, name, tool.packageName, tool.resolved),
          name,
          packageId: tool.packageName,
          manager: "pnpm",
          rootId: result.rootId,
          origin:
            tool.origin === "registry"
              ? registry.private
                ? "unknown"
                : "registry"
              : tool.origin === "unknown"
                ? "unknown"
                : "local",
          version: tool.resolved,
          source: "pnpm global",
          scope: "user",
          channel: semver.prerelease(tool.resolved) ? "Prerelease" : "Stable",
          availableVersion: null,
          updateStatus: "unknown",
          updateCheckedAt: null,
        };
      });
      result.installations.push(...found);
      read++;
    } catch {
      unread();
    }
  }
  result.coverage.push(
    `pnpm: global tools read from its lockfiles: ${result.installations.length} (install folders: ${read}); pnpm is not run and node_modules is not inspected`,
  );
  return result;
}
