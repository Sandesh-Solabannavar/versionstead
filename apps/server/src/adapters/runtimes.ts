import semver from "semver";
import type { Dependency, GlobalToolSource } from "@versionstead/contracts/monitoring";
import {
  isFloor,
  lifecycleLabels,
  type DeclaredRuntime,
  type LifecycleProduct,
} from "./lifecycle.ts";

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

// The lines of a version file, without comments and blanks.
const lines = (text: string | null | undefined) =>
  (text ?? "")
    .split(/\r?\n/)
    .map((entry) => entry.replace(/#.*$/, "").trim())
    .filter((entry) => entry.length > 0);

/** Records the version a file or field names; true when it names anything, numeric or not. */
function named(
  name: string,
  product: "nodejs" | "bun" | "pnpm",
  value: string | undefined,
  found: Found,
  notes: string[],
): boolean {
  if (value === undefined) return false;
  const match = versionLine.exec(value);
  const label = lifecycleLabels[product];
  if (match) add(found, product, String(Number(match[1])), value.replace(/^v/, ""), name);
  else
    notes.push(
      safeAlias.test(value)
        ? `${name} names "${value}"; only numeric ${label} versions are checked for end of life.`
        : `${name} has an unsupported value; its ${label} end of life was not checked.`,
    );
  return true;
}

const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;

/**
 * The lowest major an `engines` range allows: checked, unless something names the version in use on
 * another major, which makes the floor a note (it says what is allowed, not what runs). Returns the
 * range when it is a valid one.
 */
function floor(
  product: "nodejs" | "bun",
  key: "engines.node" | "engines.bun",
  range: unknown,
  found: Found,
  notes: string[],
): string | null {
  if (typeof range !== "string" || !range.trim()) return null;
  const label = lifecycleLabels[product];
  const minimum =
    range.length <= 200 && semver.validRange(range) !== null ? semver.minVersion(range) : null;
  const inUse = [
    ...new Set(
      [...found.values()]
        .filter((runtime) => runtime.product === product)
        .flatMap((runtime) => runtime.sources),
    ),
  ];
  if (!minimum)
    notes.push(`${key} is not a valid SemVer range; its ${label} end of life was not checked.`);
  else if (minimum.major === 0)
    notes.push(
      `${key} does not set a minimum ${label} major version; its end of life was not checked.`,
    );
  else if (!inUse.length || found.has(`${product}@${minimum.major}`))
    add(found, product, String(minimum.major), range.trim(), key);
  else
    notes.push(
      `${key} allows ${label} ${minimum.major} and later; ${inUse.join(" and ")} name${inUse.length === 1 ? "s" : ""} the version in use, so only that is checked for end of life.`,
    );
  return minimum ? range.trim() : null;
}

// The tools of a `.tool-versions` file (asdf, mise) that have a support timeline here.
const tools = { nodejs: "nodejs", node: "nodejs", bun: "bun", pnpm: "pnpm" } as const;
// npm package to endoflife.date product. Electron counts wherever it is locked; a framework only as
// the project's own dependency, since another package's copy says nothing about the project's.
const packages: Record<string, LifecycleProduct> = {
  electron: "electron",
  next: "nextjs",
  nuxt: "nuxt",
  "@angular/core": "angular",
  react: "react",
  vue: "vue",
};

/**
 * The runtime and framework lines a project declares: numeric Node.js versions in `.nvmrc`,
 * `.node-version` and `volta.node`; Node.js, Bun and pnpm in `.tool-versions`; the lowest major
 * `engines.node` and `engines.bun` allow; a pnpm `packageManager`; each locked public `electron`;
 * and the project's own locked Next.js, Nuxt, Angular, React and Vue. One entry per product and
 * line lists every place that declared it; what cannot be read is a note. A version file names the
 * Node.js in use, so an `engines.node` floor on another major beside one is a note, and so is a
 * version file outside `engines.node`. `nodeRange` is the `engines.node` range when nothing names
 * the Node.js in use, for the caller to hold This PC's Node.js to.
 */
export function declaredRuntimes(
  manifest: Record<string, unknown>,
  files: { nvmrc: string | null; nodeVersion: string | null; toolVersions?: string | null },
  dependencies: readonly Dependency[],
): { runtimes: DeclaredRuntime[]; notes: string[]; nodeRange?: string } {
  const found: Found = new Map();
  const notes: string[] = [];
  const node = (name: string, value: string | undefined) =>
    named(name, "nodejs", value, found, notes);
  const volta = field(manifest.volta, "node");
  // Every source is read, so none of these short-circuits.
  let managed = [
    node(".nvmrc", lines(files.nvmrc)[0]),
    node(".node-version", lines(files.nodeVersion)[0]),
    node("volta.node", typeof volta === "string" && volta.trim() ? volta.trim() : undefined),
  ].includes(true);
  for (const line of lines(files.toolVersions)) {
    // The first version is the one in use; any others are fallbacks.
    const [tool, version] = line.split(/\s+/);
    const product = Object.hasOwn(tools, tool!) ? tools[tool as keyof typeof tools] : undefined;
    if (product && named(".tool-versions", product, version, found, notes))
      managed ||= product === "nodejs";
  }
  const range = floor("nodejs", "engines.node", field(manifest.engines, "node"), found, notes);
  const outside = range ? nodeConflict(range, [...found.values()]) : null;
  if (outside) notes.push(`engines.node (${range}) does not include Node.js ${outside}.`);
  const nodeRange = range && !managed ? range : undefined;
  floor("bun", "engines.bun", field(manifest.engines, "bun"), found, notes);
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
  for (const dependency of dependencies) {
    const product = Object.hasOwn(packages, dependency.packageName)
      ? packages[dependency.packageName]
      : undefined;
    const version =
      product && dependency.origin === "registry" && dependency.resolved
        ? semver.parse(dependency.resolved)
        : null;
    if (product && version && (product === "electron" || dependency.role !== "transitive"))
      add(
        found,
        product,
        // endoflife.date lists Vue by minor line.
        product === "vue" ? `${version.major}.${version.minor}` : String(version.major),
        dependency.resolved!,
        `${dependency.packageName} in the lockfile`,
      );
  }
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
