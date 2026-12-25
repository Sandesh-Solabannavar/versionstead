import semver from "semver";
import type { Dependency, GlobalToolSource } from "@versionstead/contracts/monitoring";
import { isFloor, type DeclaredRuntime, type LifecycleProduct } from "./lifecycle.ts";

const versionLine = /^v?(\d{1,4})(?:\.\d{1,6}){0,2}$/;
// A version-manager alias that is safe to repeat in a note; anything else is not echoed.
const safeAlias = /^[A-Za-z0-9/*._-]{1,40}$/;
const pnpmManager = /^pnpm@(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

type Found = Map<string, DeclaredRuntime>;

function add(
  found: Found,
  product: LifecycleProduct,
  cycle: string,
  version: string,
  source: string,
) {
  const key = `${product}@${cycle}`;
  const existing = found.get(key);
  if (!existing) found.set(key, { product, cycle, version, sources: [source] });
  else if (!existing.sources.includes(source)) existing.sources.push(source);
}

/**
 * The first declared or installed Node.js that a Node.js range leaves out, as text, or null. A floor
 * (engines.node alone) is held to the range by the lowest version it allows; a version, which may be
 * a bare major, by whether any release it names is in the range. Null is not a claim that it fits:
 * nothing may be declared.
 */
export function nodeConflict(range: string, runtimes: readonly DeclaredRuntime[]): string | null {
  if (semver.validRange(range) === null) return null;
  for (const runtime of runtimes) {
    if (runtime.product !== "nodejs" || semver.validRange(runtime.version) === null) continue;
    if (isFloor(runtime)) {
      const lowest = semver.minVersion(runtime.version);
      if (lowest && !semver.satisfies(lowest, range))
        return `${lowest.version}, the lowest version engines.node allows`;
    } else if (!semver.intersects(runtime.version, range))
      return `${runtime.version} (${runtime.sources.filter((source) => source !== "engines.node").join(", ")})`;
  }
  return null;
}

/** Reads one version file; true when it has a line, numeric or not: a version manager picks the Node.js. */
function versionFile(
  name: ".nvmrc" | ".node-version",
  text: string | null,
  found: Found,
  notes: string[],
): boolean {
  const line = text
    ?.split(/\r?\n/)
    .map((entry) => entry.replace(/#.*$/, "").trim())
    .find((entry) => entry.length > 0);
  if (line === undefined) return false;
  const match = versionLine.exec(line);
  if (match) add(found, "nodejs", String(Number(match[1])), line.replace(/^v/, ""), name);
  else
    notes.push(
      safeAlias.test(line)
        ? `${name} names "${line}"; only numeric Node.js versions are checked for end of life.`
        : `${name} has an unsupported value; its Node.js end of life was not checked.`,
    );
  return true;
}

/**
 * The runtime lines a project declares: numeric `.nvmrc` and `.node-version` versions, the lowest
 * major `engines.node` allows, a pnpm `packageManager`, and each locked public `electron` version.
 * One entry per product and major lists every place that declared it; what cannot be read is a note.
 * A version file names the Node.js in use, so an `engines.node` floor on another major beside one is
 * a note: the floor says what is allowed, not what runs. A version file outside `engines.node` is a
 * note too. `nodeRange` is the `engines.node` range when no version file has a line, for the caller
 * to hold This PC's Node.js to.
 */
export function declaredRuntimes(
  manifest: Record<string, unknown>,
  files: { nvmrc: string | null; nodeVersion: string | null },
  dependencies: readonly Dependency[],
): { runtimes: DeclaredRuntime[]; notes: string[]; nodeRange?: string } {
  const found: Found = new Map();
  const notes: string[] = [];
  const nvmrc = versionFile(".nvmrc", files.nvmrc, found, notes);
  const managed = versionFile(".node-version", files.nodeVersion, found, notes) || nvmrc;
  let nodeRange: string | undefined;
  const inUse = [...new Set([...found.values()].flatMap((runtime) => runtime.sources))];
  const engines = manifest.engines;
  const range =
    engines && typeof engines === "object" && !Array.isArray(engines)
      ? (engines as Record<string, unknown>).node
      : undefined;
  if (typeof range === "string" && range.trim()) {
    const minimum =
      range.length <= 200 && semver.validRange(range) !== null ? semver.minVersion(range) : null;
    if (minimum) {
      const outside = nodeConflict(range.trim(), [...found.values()]);
      if (outside)
        notes.push(`engines.node (${range.trim()}) does not include Node.js ${outside}.`);
      if (!managed) nodeRange = range.trim();
    }
    if (!minimum)
      notes.push(
        "engines.node is not a valid SemVer range; its Node.js end of life was not checked.",
      );
    else if (minimum.major === 0)
      notes.push(
        "engines.node does not set a minimum Node.js major version; its end of life was not checked.",
      );
    else if (!inUse.length || found.has(`nodejs@${minimum.major}`))
      add(found, "nodejs", String(minimum.major), range.trim(), "engines.node");
    else
      notes.push(
        `engines.node allows Node.js ${minimum.major} and later; ${inUse.join(" and ")} name${inUse.length === 1 ? "s" : ""} the version in use, so only that is checked for end of life.`,
      );
  }
  const manager = manifest.packageManager;
  if (typeof manager === "string" && manager.length <= 300) {
    const pnpm = pnpmManager.exec(manager);
    if (pnpm)
      add(
        found,
        "pnpm",
        String(Number(pnpm[1])),
        manager.split("+")[0]!.slice(5),
        "packageManager",
      );
    else {
      const other = /^(npm|yarn|bun)@/.exec(manager)?.[1];
      if (other) notes.push(`packageManager names ${other}; only pnpm's end of life is checked.`);
    }
  }
  for (const dependency of dependencies)
    if (
      dependency.packageName === "electron" &&
      dependency.origin === "registry" &&
      dependency.resolved &&
      semver.valid(dependency.resolved)
    )
      add(
        found,
        "electron",
        String(semver.major(dependency.resolved)),
        dependency.resolved,
        "electron in the lockfile",
      );
  return { runtimes: [...found.values()], notes, ...(nodeRange ? { nodeRange } : {}) };
}

/**
 * This PC's runtime lines: the Node.js on the owner's PATH and Bun, as captured with the global tool
 * sources. A runtime that is there but could not be read adds a note and makes the check incomplete,
 * so its previous findings are kept; one that is not installed is simply absent.
 */
export function pcRuntimes(managers: readonly GlobalToolSource[]): {
  runtimes: DeclaredRuntime[];
  notes: string[];
  complete: boolean;
} {
  const found: Found = new Map();
  const notes: string[] = [];
  const node = managers.find((source) => source.manager === "npm")?.nodeVersion;
  if (node && semver.valid(node))
    add(found, "nodejs", String(semver.major(node)), node, "Node.js on the owner's PATH");
  else
    notes.push(
      "The Node.js version on the owner's PATH was not captured; its end of life was not checked.",
    );
  const bun = managers.find((source) => source.manager === "bun");
  if (bun && bun.status !== "not-installed") {
    if (bun.version && semver.valid(bun.version))
      add(found, "bun", String(semver.major(bun.version)), bun.version, "Bun on this PC");
    else notes.push("Bun's version could not be read; its end of life was not checked.");
  }
  return { runtimes: [...found.values()], notes, complete: notes.length === 0 };
}
