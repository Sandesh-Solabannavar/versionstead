import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Worker } from "node:worker_threads";
import semver from "semver";
import { parseTree, getNodeValue, type ParseError } from "jsonc-parser";
import { decodeBunConfiguration } from "./bun-config.ts";
import type { DeclaredRuntime } from "./lifecycle.ts";
import type { ProviderAlerts } from "./repositories.ts";
import { declaredRuntimes } from "./runtimes.ts";
import type { Dependency, Project } from "@versionstead/contracts/monitoring";

export const identity = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid structured input.");
  }
  return value as Record<string, unknown>;
}
export const string = (value: unknown): string | null =>
  typeof value === "string" && value.length <= 4096 ? value : null;
export const packageName = (name: string) =>
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) && name.length <= 214;

/** Publisher text as one plain line: escape sequences, control, zero-width and bidirectional characters removed, whitespace collapsed, at most `limit` characters. Never HTML. */
export function plainMessage(value: string, limit = 300): string {
  // Only the first 4,096 characters are cleaned, which bounds the work on a hostile message.
  const text = stripVTControlCharacters(value.slice(0, 4096))
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim();
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : text;
}

export class InputError extends Error {
  readonly status: "failed" | "unsupported";
  constructor(message: string, status: "failed" | "unsupported" = "failed") {
    super(message);
    this.status = status;
  }
}

export const isNetworkShare = (path: string) => path.startsWith("\\\\") || path.startsWith("//");
const networkSharesUnsupported = "Network shares are not supported yet.";

export async function selectDirectory(path: string): Promise<string> {
  if (!isAbsolute(path) || path.length > 4096 || path.includes("\0")) {
    throw new InputError("Select an absolute local directory.");
  }
  // Network shares require an explicit access/credential design before they are selected.
  if (isNetworkShare(path)) throw new InputError(networkSharesUnsupported);
  try {
    const canonical = await realpath(path);
    // A mapped drive looks local until it is resolved to its UNC target.
    if (isNetworkShare(canonical)) throw new InputError(networkSharesUnsupported);
    if (!(await stat(canonical)).isDirectory()) throw new Error();
    return canonical;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("The selected directory is missing or cannot be accessed.");
  }
}

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export async function readSelectedFile(root: string, name: string, limit = 10 * 1024 * 1024) {
  if (
    isAbsolute(name) ||
    name.includes("\\") ||
    name.split("/").includes("..") ||
    name.includes("\0")
  ) {
    throw new InputError("An input path escapes the selected project.");
  }
  let file;
  try {
    const selected = await realpath(resolve(root, name));
    if (!inside(root, selected))
      throw new InputError("An input symlink escapes the selected project.");
    const initial = await stat(selected);
    if (!initial.isFile()) throw new InputError("An input is not a regular file.");
    file = await open(
      selected,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const info = await file.stat();
    if (!info.isFile() || info.size > limit)
      throw new InputError("An input file exceeds its supported size or is not a regular file.");
    const verifiedRoot = await realpath(root);
    const verified = await realpath(resolve(root, name));
    const current = await stat(verified);
    if (
      verifiedRoot !== root ||
      !inside(root, verified) ||
      verified !== selected ||
      initial.dev !== info.dev ||
      initial.ino !== info.ino ||
      current.dev !== info.dev ||
      current.ino !== info.ino
    ) {
      throw new InputError("A project input changed identity while opening; retry the scan.");
    }
    const size = Math.min(info.size, limit);
    const buffer = Buffer.allocUnsafe(size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, null);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    // The spare byte exposes a file that outgrew its measured size or the limit.
    if (used > size)
      throw new InputError(
        "An input file exceeds its supported size or changed while it was read.",
      );
    return buffer
      .subarray(0, used)
      .toString("utf8")
      .replace(/^\uFEFF/, "");
  } catch (error) {
    if (error instanceof InputError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new InputError("A project input cannot be read.");
  } finally {
    await file?.close();
  }
}

type Declaration = { name: string; requested: string; role: Dependency["role"]; importer: string };
const sections = [
  ["dependencies", "production"],
  ["devDependencies", "development"],
  ["optionalDependencies", "optional"],
] as const;

function declarations(manifest: Record<string, unknown>, importer: string): Declaration[] {
  const found = new Map<string, Declaration>();
  for (const [section, role] of sections) {
    if (manifest[section] === undefined) continue;
    for (const [name, requested] of Object.entries(object(manifest[section]))) {
      if (!packageName(name) || !string(requested))
        throw new InputError("A manifest dependency is malformed.");
      found.set(name, { name, requested: requested as string, role, importer });
    }
  }
  return [...found.values()];
}

function alias(requested: string | null, name: string) {
  const match = requested?.match(/^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/);
  return { packageName: match?.[1] ?? name, range: match?.[2] ?? requested };
}

function origin(
  version: string | null,
  resolved: string | null,
  requested: string | null,
  link = false,
): Dependency["origin"] {
  if (link || requested?.startsWith("workspace:") || version?.startsWith("link:"))
    return "workspace";
  if (
    [resolved, requested, version].some(
      (v) => v && /^(git\+|git:|github:|gitlab:|bitbucket:)/.test(v),
    )
  )
    return "git";
  if ([resolved, requested, version].some((v) => v && /^(file:|link:|\.\.?\/)/.test(v)))
    return "local";
  if (resolved) {
    try {
      if (new URL(resolved).origin !== "https://registry.npmjs.org") return "unknown";
    } catch {
      return "unknown";
    }
  }
  return version && semver.valid(version) ? "registry" : "unknown";
}

function dependency(
  location: string,
  name: string,
  version: string | null,
  resolved: string | null,
  declaration?: Declaration,
  actualName = name,
  link = false,
): Dependency {
  const requested = declaration?.requested ?? null;
  const parsed = alias(requested, actualName);
  const resolvedName = actualName === name ? parsed.packageName : actualName;
  if (!packageName(resolvedName)) throw new InputError("A resolved package identity is malformed.");
  const source = origin(version, resolved, parsed.range, link);
  return {
    id: identity(location, name, actualName, version ?? "unresolved"),
    name,
    packageName: resolvedName,
    requested,
    resolved: version,
    origin: source,
    role: declaration?.role ?? "transitive",
    importer: declaration?.importer ?? location,
    availableVersion: null,
    latestVersion: null,
    versionStatus:
      source === "registry" && declaration && version && semver.valid(version)
        ? "not-checked"
        : "unsupported",
    advisoryStatus: source === "registry" ? "not-checked" : "unsupported",
    advisoryIds: [],
  };
}

/**
 * What an npm or pnpm lockfile entry records about its package. A value in another shape is left
 * out: absent is unknown, never "not deprecated" or "no script".
 */
function lockFacts(
  entry: Record<string, unknown> | null,
): Pick<Dependency, "deprecated" | "installScript" | "license"> {
  // Not `string()`, which drops a long deprecation message and so reads as none.
  const text = (value: unknown, limit: number) =>
    typeof value === "string" ? plainMessage(value, limit) : "";
  const deprecated = text(entry?.deprecated, 300);
  const license = text(entry?.license, 100);
  return {
    ...(deprecated ? { deprecated } : {}),
    ...(entry?.hasInstallScript === true ? { installScript: true as const } : {}),
    ...(license ? { license } : {}),
  };
}

const distinct = (records: readonly Dependency[]) =>
  new Set(records.map((record) => `${record.packageName}@${record.resolved}`)).size;
const deprecatedCount = (dependencies: readonly Dependency[]) =>
  distinct(dependencies.filter((record) => record.deprecated !== undefined));

/**
 * A note naming the hosts, other than the public npm registry, that the lockfile downloads packages
 * from: a private registry reads here as well as a tampered address. Only the host is named, never
 * the rest of the address, which can carry a credential.
 */
function outsideRegistry(addresses: readonly (string | null)[]): string[] {
  const hosts = new Set<string>();
  let count = 0;
  for (const address of addresses) {
    if (!address || !/^https?:/i.test(address)) continue;
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      continue;
    }
    if (url.origin === "https://registry.npmjs.org") continue;
    count++;
    hosts.add((url.protocol === "https:" ? url.host : url.origin).slice(0, 100));
  }
  if (!count) return [];
  const named = [...hosts].slice(0, 3).join(", ");
  const more = hosts.size > 3 ? `, and ${hosts.size - 3} more` : "";
  return [
    count === 1
      ? `1 package is downloaded from outside the public npm registry (${named}). It is not checked; make sure the address is one you expect.`
      : `${count} packages are downloaded from outside the public npm registry (${named}${more}). They are not checked; make sure each address is one you expect.`,
  ];
}

/**
 * For a dependency record's id: the records that depend on it, each with the range it asks for
 * (null where the lockfile records none). `sibling` links records that share one lockfile node
 * (multiple workspaces declaring the same resolved package) without repeating all-pairs edges.
 * Kept for the scan that read the lockfile, never stored.
 */
export type Dependents = Map<string, { id: string; range: string | null; sibling?: true }[]>;
const linkSections = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

/** The records at each lockfile node: more than one when several workspaces declare the package. */
type Nodes = Map<string, Dependency[]>;
function place(at: Nodes, key: string, record: Dependency) {
  const records = at.get(key);
  if (!records) at.set(key, [record]);
  else if (!records.some(({ id }) => id === record.id)) records.push(record);
}

/** Records what the package at `parents` depends on; `find` resolves a name as the lockfile's layout does. */
function noteDependents(
  dependents: Dependents,
  parents: readonly Dependency[],
  metadata: unknown,
  find: (name: string, value: unknown) => readonly Dependency[] | undefined,
  ranges = true,
) {
  if (typeof metadata !== "object" || metadata === null || !parents.length) return;
  // All records in a bucket share one lockfile node and are joined via star edges in joinSiblings,
  // so one edge between representative hubs avoids O(workspaces^2) duplicate edges.
  const parentHub = parents[0]!;
  for (const section of linkSections) {
    const listed = (metadata as Record<string, unknown>)[section];
    // Read only to explain a fix; a section in another shape says nothing and fails nothing.
    if (typeof listed !== "object" || listed === null || Array.isArray(listed)) continue;
    for (const [name, value] of Object.entries(listed)) {
      const children = find(name, value);
      const childHub = children?.[0];
      if (!childHub || childHub.id === parentHub.id) continue;
      const entry = { id: parentHub.id, range: ranges ? string(value) : null };
      const known = dependents.get(childHub.id);
      if (known) known.push(entry);
      else dependents.set(childHub.id, [entry]);
    }
  }
}

/**
 * One package declared by several workspaces is one node: what reaches one record reaches the
 * others. Star edges through each bucket's hub keep the graph linear in workspace count.
 */
function joinSiblings(dependents: Dependents, at: Nodes): Dependents {
  for (const records of at.values()) {
    if (records.length <= 1) continue;
    const hub = records[0]!;
    let hubEdges = dependents.get(hub.id);
    if (!hubEdges) {
      hubEdges = [];
      dependents.set(hub.id, hubEdges);
    }
    for (let i = 1; i < records.length; i++) {
      const sibling = records[i]!;
      hubEdges.push({ id: sibling.id, range: null, sibling: true });
      const siblingEdges = dependents.get(sibling.id);
      const toHub = { id: hub.id, range: null, sibling: true as const };
      if (siblingEdges) siblingEdges.push(toHub);
      else dependents.set(sibling.id, [toHub]);
    }
  }
  return dependents;
}

export type FixPath = {
  broughtInBy?: { names: string[]; total: number };
  refreshReachesFix?: boolean;
  developmentOnly?: boolean;
};

/**
 * What the lockfile says about how a package reaches the project. `developmentOnly`: whether every
 * declaration that leads to this copy, its own included, is a development dependency. For an
 * indirect package also the declared packages that bring it in (five named, all counted), and
 * whether every package that depends on this copy accepts `fix`, so refreshing the lockfile reaches
 * it. A fact the lockfile does not give is left out, never guessed.
 */
export function fixPaths(inputs: Pick<ProjectInputs, "dependencies" | "dependents">) {
  const { dependents } = inputs;
  const names = new Map<string, string>();
  // One id can be declared with several roles: npm keeps one record location for all workspaces.
  const declared = new Map<string, Set<Dependency["role"]>>();
  for (const record of inputs.dependencies) {
    names.set(record.id, record.name);
    if (record.role !== "transitive")
      declared.set(record.id, (declared.get(record.id) ?? new Set()).add(record.role));
  }
  type Traversed = {
    development: Pick<FixPath, "developmentOnly">;
    via: string[];
    parentRanges: (string | null)[];
  };
  const memo = new Map<string, Traversed>();
  const traverse = (copyId: string): Traversed => {
    const cached = memo.get(copyId);
    if (cached) return cached;
    const roles = new Set(declared.get(copyId));
    const via = new Set<string>();
    // `passed`: a declared lockfile node already lies strictly between the copy and this node, so
    // declarations above it are not what brings the copy in, though their roles still count.
    // Sibling edges stay within the same lockfile node and therefore preserve `passed`.
    const seen = new Set<string>();
    const startPassed = roles.size > 0;
    const queue: [id: string, passed: boolean][] = [[copyId, startPassed]];
    seen.add(`${startPassed} ${copyId}`);
    for (let next = queue.pop(); next; next = queue.pop()) {
      const [currentId, arrivedPassed] = next;
      const afterNode = arrivedPassed || declared.has(currentId);
      for (const parent of dependents!.get(currentId) ?? []) {
        const nextPassed = parent.sibling ? arrivedPassed : afterNode;
        const parentRoles = declared.get(parent.id);
        if (parentRoles && !nextPassed) via.add(names.get(parent.id) ?? "");
        const visitKey = `${nextPassed} ${parent.id}`;
        if (seen.has(visitKey)) continue;
        seen.add(visitKey);
        for (const role of parentRoles ?? []) roles.add(role);
        queue.push([parent.id, nextPassed]);
      }
    }
    const parents = (dependents!.get(copyId) ?? []).filter((edge) => !edge.sibling);
    const computed: Traversed = {
      development: roles.size
        ? { developmentOnly: [...roles].every((role) => role === "development") }
        : {},
      via: [...via].sort(),
      parentRanges: parents.map(({ range }) => alias(range, "").range),
    };
    memo.set(copyId, computed);
    return computed;
  };
  return (copy: Dependency, fix: string | null): FixPath => {
    if (!dependents) return {};
    const { development, via, parentRanges } = traverse(copy.id);
    if (copy.role !== "transitive" || !parentRanges.length) return development;
    const usable = (range: string | null): range is string =>
      range !== null && semver.validRange(range) !== null;
    const reaches =
      !fix || !semver.valid(fix)
        ? undefined
        : parentRanges.some((range) => usable(range) && semver.gtr(fix, range))
          ? false
          : parentRanges.every((range) => usable(range) && semver.satisfies(fix, range)) ||
            undefined;
    return {
      ...development,
      ...(via.length ? { broughtInBy: { names: via.slice(0, 5), total: via.length } } : {}),
      ...(reaches === undefined ? {} : { refreshReachesFix: reaches }),
    };
  };
}

export type ProjectInputs = {
  /** The name package.json gives, as written there. */
  name?: string;
  repositoryCommit?: string;
  git?: Project["git"];
  packageManager: Project["packageManager"];
  pnpmWorkspace?: boolean;
  manifestPath: string;
  lockfilePath: string;
  dependencies: Dependency[];
  /** Which records depend on which, for the fix path of an indirect package. */
  dependents?: Dependents;
  coverage: string[];
  errors: string[];
  inputFingerprint: string;
  /** Runtime lines the project declares, for lifecycle checks. */
  runtimes?: DeclaredRuntime[];
  /** A .nvmrc, .node-version or .tool-versions could not be read, so `runtimes` may lack a line it declares. */
  runtimeFileUnreadable?: boolean;
  /** The engines.node range, when no version file names the Node.js in use. */
  nodeRange?: string;
  /** A selected repository: the open alerts its provider reports, or why they were not read. */
  providerAlerts?: ProviderAlerts;
};

function parseJson(text: string) {
  try {
    return object(JSON.parse(text));
  } catch {
    throw new InputError("A project JSON input is malformed.");
  }
}

export type ProjectReader = (name: string, limit?: number) => Promise<string | null>;

// A scan checks a bounded amount. Past a bound the project is partial, not unsupported: what fits is
// checked, declared packages first, and an error says the rest was not.
const maxRecords = 10000;
const maxImporters = 100;
const tooManyPackages =
  "The project has more than 10,000 packages; only the first 10,000 were checked.";
const tooManyWorkspaces =
  "The project has more than 100 workspaces; only the first 100 were read, and the others' own dependencies are checked as indirect packages.";
function room(dependencies: readonly Dependency[], errors: string[]) {
  if (dependencies.length < maxRecords) return true;
  errors.push(tooManyPackages);
  return false;
}

/** A version 1 lockfile's nested tree (npm 5 and 6), as the flat `packages` map of versions 2 and 3. */
function npmV1Packages(lock: Record<string, unknown>, errors: string[]) {
  const packages: Record<string, unknown> = {};
  const malformed = () => new InputError("The npm lockfile is malformed.");
  // A list of trees still to read, not recursion, and a depth limit: each level lengthens every
  // location below it, so a lockfile nested thousands deep would cost memory by the square.
  const trees: [string, unknown, number][] = [["", lock.dependencies ?? {}, 0]];
  for (let count = 0; trees.length;) {
    const [base, tree, depth] = trees.pop()!;
    if (depth > 100)
      throw new InputError("The npm lockfile nests packages more than 100 deep.", "unsupported");
    if (!tree || typeof tree !== "object" || Array.isArray(tree)) throw malformed();
    for (const [name, value] of Object.entries(tree)) {
      if (!packageName(name) || !value || typeof value !== "object" || Array.isArray(value))
        throw malformed();
      // Each location can be long, so the map itself stops at the bound.
      if (++count > maxRecords) {
        errors.push(tooManyPackages);
        return packages;
      }
      const { dependencies, requires, version, ...facts } = value as Record<string, unknown>;
      // An alias is recorded as "npm:real@1.2.3".
      const target = alias(string(version), name);
      const location = `${base}node_modules/${name}`;
      packages[location] = {
        ...facts,
        ...(target.packageName === name ? {} : { name: target.packageName }),
        version: target.range,
        dependencies: requires,
      };
      if (dependencies !== undefined) trees.push([`${location}/`, dependencies, depth + 1]);
    }
  }
  return packages;
}

async function npmInputs(
  read: ProjectReader,
  manifest: Record<string, unknown>,
  text: string,
): Promise<ProjectInputs> {
  const lock = parseJson(text);
  const format = lock.lockfileVersion;
  if (format !== 1 && format !== 2 && format !== 3) {
    throw new InputError("Only npm package-lock versions 1, 2 and 3 are supported.", "unsupported");
  }
  const errors: string[] = [];
  const packages = format === 1 ? npmV1Packages(lock, errors) : object(lock.packages);
  const entries = Object.entries(packages);
  const importers = new Map<string, Declaration[]>([[".", declarations(manifest, ".")]]);
  let linkedOutside = false;
  for (const [path, value] of entries) {
    if (!path || path.includes("node_modules")) continue;
    object(value);
    // `npm install ../x` records the link target outside the project; it is not a workspace to read.
    if (isAbsolute(path) || path.split("/").includes("..")) {
      linkedOutside = true;
      continue;
    }
    if (importers.size >= maxImporters) {
      errors.push(tooManyWorkspaces);
      continue;
    }
    const input = await read(`${path}/package.json`, 1024 * 1024);
    if (input === null) errors.push("A workspace importer has no readable package.json.");
    else importers.set(path, declarations(parseJson(input), path));
  }
  const dependencies: Dependency[] = [];
  // The record at each lockfile location, to tell which package depends on which.
  const at: Nodes = new Map();
  const directlyResolved = new Set<string>();
  for (const [importer, declared] of importers) {
    const importerMetadata = packages[importer === "." ? "" : importer];
    const lockedDeclarations = importerMetadata
      ? declarations(object(importerMetadata), importer)
      : [];
    for (const declaration of declared) {
      if (!room(dependencies, errors)) continue;
      const local = `${importer === "." ? "" : `${importer}/`}node_modules/${declaration.name}`;
      const location = packages[local] ? local : `node_modules/${declaration.name}`;
      const entry = packages[location] ? object(packages[location]) : null;
      if (!entry) errors.push("A requested dependency is missing from the lockfile.");
      const version = string(entry?.version);
      const expected = alias(declaration.requested, declaration.name);
      const actualName = string(entry?.name) ?? declaration.name;
      // Version 1 records what was resolved, not what package.json asked for.
      if (
        format !== 1 &&
        lockedDeclarations.find((d) => d.name === declaration.name)?.requested !==
          declaration.requested
      )
        errors.push("A manifest dependency differs from the npm importer declaration.");
      if (
        entry?.link !== true &&
        expected.range &&
        semver.validRange(expected.range) &&
        version &&
        semver.valid(version) &&
        !semver.satisfies(version, expected.range)
      )
        errors.push("A resolved npm version does not satisfy the current manifest range.");
      if (entry?.name && expected.packageName !== actualName)
        errors.push("An npm alias target differs between manifest and lockfile.");
      const record = {
        ...dependency(
          location,
          declaration.name,
          version,
          string(entry?.resolved),
          declaration,
          actualName,
          entry?.link === true,
        ),
        ...lockFacts(entry),
      };
      dependencies.push(record);
      if (entry) place(at, location, record);
      directlyResolved.add(location);
    }
  }
  for (const [location, value] of entries) {
    if (!location.includes("node_modules/") || directlyResolved.has(location)) continue;
    if (location.includes("\\") || location.split("/").includes("..") || isAbsolute(location))
      throw new InputError("An npm package location escapes the selected project.");
    const entry = object(value);
    if (!room(dependencies, errors)) break;
    const name = location.split("node_modules/").at(-1) ?? "";
    if (!packageName(name)) throw new InputError("An npm package identity is malformed.");
    const record = {
      ...dependency(
        location,
        name,
        string(entry.version),
        string(entry.resolved),
        undefined,
        string(entry.name) ?? name,
        entry.link === true,
      ),
      ...lockFacts(entry),
    };
    dependencies.push(record);
    place(at, location, record);
  }
  const dependents: Dependents = new Map();
  // Node resolves a name in the package's own node_modules, then in each folder above it.
  const above = (base: string) => {
    const cut = base.lastIndexOf("node_modules/");
    return cut > 0 ? base.slice(0, cut - 1) : "";
  };
  for (const [location, value] of entries) {
    const parent = at.get(location);
    if (parent)
      noteDependents(dependents, parent, value, (name) => {
        for (let base: string | null = location; base !== null; base = base ? above(base) : null) {
          const child = at.get(`${base ? `${base}/` : ""}node_modules/${name}`);
          if (child) return child;
        }
        return undefined;
      });
  }
  return {
    packageManager: "npm",
    dependents: joinSiblings(dependents, at),
    manifestPath: "package.json",
    lockfilePath: "package-lock.json",
    dependencies,
    errors,
    inputFingerprint: "",
    coverage: [
      `npm lockfile v${format}: requested and resolved dependencies`,
      `${importers.size} selected workspace importer(s)`,
      "Lockfile evidence only; node_modules is not inspected",
      format === 1
        ? "An npm version 1 lockfile records no deprecations, install scripts or licenses."
        : `Lockfile facts for every package: deprecation, install scripts and license (${deprecatedCount(dependencies)} deprecated, ${distinct(dependencies.filter((record) => record.installScript))} with an install script).`,
      ...(format === 1
        ? [
            "npm 6 and older, which write this lockfile format, do not read overrides: the override advice for indirect packages applies from npm 8.3.",
          ]
        : []),
      ...(format === 1 && manifest.workspaces !== undefined
        ? [
            "An npm version 1 lockfile lists no workspaces: only the root package.json's dependencies are checked for updates, and the workspaces' own are read as indirect packages.",
          ]
        : []),
      ...outsideRegistry(
        entries.map(([location, value]) =>
          location.includes("node_modules/") ? string(object(value).resolved) : null,
        ),
      ),
      ...(linkedOutside
        ? ["A linked dependency outside the selected project was not inspected."]
        : []),
    ],
  };
}

const malformedLockfile = "The pnpm lockfile is malformed.";
const pnpmWorkerUrl = new URL(
  import.meta.url.endsWith(".ts") ? "./pnpm-yaml-worker.ts" : "./pnpm-yaml-worker.js",
  import.meta.url,
);
// Bounded LRU cache of validated pnpm YAML parses keyed by exact lockfile content digest.
// Scoped per coordinator (like SourceCache) so independent callers and tests stay isolated.
// Only successful parses are cached; malformed, unsupported, or aborted files are never stored.
const maxYamlCacheEntries = 64;
const maxYamlCacheEntryBytes = 4 * 1024 * 1024;
const maxYamlCacheTotalBytes = 16 * 1024 * 1024;

export type YamlParseCache = {
  get(digest: string): readonly Record<string, unknown>[] | undefined;
  set(digest: string, documents: readonly Record<string, unknown>[], bytes: number): void;
};

export function createYamlParseCache(): YamlParseCache {
  const entries = new Map<
    string,
    { documents: readonly Record<string, unknown>[]; bytes: number }
  >();
  let totalBytes = 0;
  return {
    get(digest) {
      const cached = entries.get(digest);
      if (!cached) return undefined;
      entries.delete(digest);
      entries.set(digest, cached);
      return cached.documents;
    },
    set(digest, documents, bytes) {
      if (bytes > maxYamlCacheEntryBytes) return;
      const existing = entries.get(digest);
      if (existing) {
        totalBytes -= existing.bytes;
        entries.delete(digest);
      }
      entries.set(digest, { documents, bytes });
      totalBytes += bytes;
      while (entries.size > maxYamlCacheEntries || totalBytes > maxYamlCacheTotalBytes) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey)!;
        totalBytes -= oldest.bytes;
        entries.delete(oldestKey);
      }
    },
  };
}

// A large pnpm lockfile parses for seconds, which would stall every coordinator request, so the parse
// runs on a dedicated minimal worker thread that the scan's signal terminates; the caller validates
// the posted data and caches successful parses by exact content digest when a cache is supplied.
// ponytail: the YAML pnpm writes parses in linear time, and anything else is cut off by the 30 s
// deadline and the 1 GiB heap cap. Scans run one at a time, so a hostile lockfile can still delay the
// queue by 30 s at each rescan; lower the deadline if that matters.
function parseYaml(
  text: string,
  signal?: AbortSignal,
  cache?: YamlParseCache,
): Promise<readonly Record<string, unknown>[]> {
  if (signal?.aborted) {
    return Promise.reject(new InputError("The scan stopped before the pnpm lockfile was parsed."));
  }
  const digest = cache ? createHash("sha256").update(text).digest("hex") : null;
  if (cache && digest !== null) {
    const cached = cache.get(digest);
    if (cached) return Promise.resolve(cached);
  }
  const bytes = cache ? Buffer.byteLength(text, "utf8") : 0;
  return new Promise((resolveParsed, reject) => {
    const fail = (message: string, status?: InputError["status"]) =>
      reject(new InputError(message, status));
    const worker = new Worker(pnpmWorkerUrl, {
      workerData: { pnpmLockfile: text },
      // It needs none, and under `node --watch` an inherited one makes it post the files it loads first.
      env: {},
      // A legitimate 3.4 MiB lockfile peaks near 400 MB.
      resourceLimits: { maxOldGenerationSizeMb: 1024 },
    });
    const stop = (message: string) => {
      void worker.terminate();
      fail(message);
    };
    const abort = () => stop("The scan stopped before the pnpm lockfile was parsed.");
    const deadline = setTimeout(() => stop("The pnpm lockfile took too long to parse."), 30_000);
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", (message: unknown) => {
      try {
        const reply = object(message);
        if (reply.rejected === "unsupported")
          fail(
            "The pnpm lockfile uses YAML features pnpm does not write (anchors, aliases or collection keys).",
            "unsupported",
          );
        else if (Array.isArray(reply.documents)) {
          const parsed = reply.documents.map(object);
          if (cache && digest !== null) cache.set(digest, parsed, bytes);
          resolveParsed(parsed);
        } else fail(malformedLockfile);
      } catch {
        fail(malformedLockfile);
      }
    });
    // Data nested deeper than this thread's stack can be posted but not received.
    worker.once("messageerror", () => fail(malformedLockfile));
    worker.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ERR_WORKER_OUT_OF_MEMORY")
        fail("The pnpm lockfile needs more memory to parse than the scanner allows.");
      else reject(error);
    });
    worker.once("exit", () => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      // Messages are delivered before exit, so this only settles a worker that stopped without one.
      reject(new Error("The lockfile parser stopped without a result."));
    });
  });
}

function pnpmIdentity(key: string) {
  const base = key.replace(/\(.*/, "");
  const match = base.match(/^((?:@[^/]+\/)?[^@]+)@(.+)$/);
  if (!match?.[1] || !match[2] || !packageName(match[1])) return null;
  return { name: match[1], version: match[2], reference: key.slice(match[1].length + 1) };
}

/** Whether a lockfile document holds only what pnpm itself needs, not a project's dependencies. */
function pnpmOwnDocument(document: Record<string, unknown>): boolean {
  const importers = object(document.importers);
  const root = Object.keys(importers).length === 1 && importers["."];
  const entries = root ? Object.keys(object(root)) : [];
  return (
    entries.length > 0 &&
    entries.every((key) => key === "configDependencies" || key === "packageManagerDependencies")
  );
}

/**
 * A lockfile of pnpm 6 to 8 (formats 5.3, 5.4 and 6.0) in the shape of format 9: importers that give
 * each dependency's specifier and version, and one entry per package under "name@version(peers)".
 */
function pnpmLegacy(lock: Record<string, unknown>, format: string) {
  const five = format.startsWith("5");
  const held = object(lock.packages ?? {});
  // 5.x writes a version's peers as "1.0.0_peers", later formats as "1.0.0(peers)".
  const peers = (version: string) =>
    five && /^\d/.test(version) ? version.replace(/^([^_]*)_(.*)$/, "$1($2)") : version;
  // What an importer or a package points to, or a key of `packages` itself.
  const reference = (ref: string) => {
    // "/name/1.0.0_peers" in 5.x, "/name@1.0.0(peers)" in 6.0.
    if (ref.startsWith("/")) {
      const cut = five ? ref.lastIndexOf("/") : 0;
      return cut > 0 ? `${ref.slice(1, cut)}@${peers(ref.slice(cut + 1))}` : ref.slice(1);
    }
    // A Git, file or other-registry package has a key of its own and says its name in its entry.
    const entry = held[ref];
    const name =
      entry && typeof entry === "object" ? string((entry as { name?: unknown }).name) : null;
    return name ? `${name}@${ref}` : peers(ref);
  };
  const references = (listed: unknown) =>
    listed === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(object(listed)).map(([name, ref]) => [
            name,
            typeof ref === "string" ? reference(ref) : ref,
          ]),
        );
  const packages: [string, unknown][] = [];
  const snapshots: [string, unknown][] = [];
  for (const [key, value] of Object.entries(held)) {
    const entry = object(value);
    const id = reference(key);
    packages.push([id.replace(/\(.*/, ""), entry]);
    snapshots.push([
      id,
      {
        dependencies: references(entry.dependencies),
        optionalDependencies: references(entry.optionalDependencies),
      },
    ]);
  }
  // Without workspaces the root's dependencies sit at the top level.
  const importers = lock.importers === undefined ? { ".": lock } : object(lock.importers);
  return {
    importers: Object.fromEntries(
      Object.entries(importers).map(([path, value]) => {
        const importer = object(value);
        const specifiers = five ? object(importer.specifiers ?? {}) : {};
        return [
          path,
          Object.fromEntries(
            sections.flatMap(([section]) =>
              importer[section] === undefined
                ? []
                : [
                    [
                      section,
                      Object.fromEntries(
                        Object.entries(object(importer[section])).map(([name, raw]) => {
                          // 5.x keeps the ranges in a list of their own, beside the versions.
                          const entry = five
                            ? { specifier: specifiers[name], version: raw }
                            : object(raw);
                          const version = string(entry.version);
                          return [name, { ...entry, version: version && reference(version) }];
                        }),
                      ),
                    ],
                  ],
            ),
          ),
        ];
      }),
    ),
    packages: Object.fromEntries(packages),
    snapshots: Object.fromEntries(snapshots),
  };
}

async function pnpmInputs(
  read: ProjectReader,
  rootManifest: Record<string, unknown>,
  text: string,
  signal?: AbortSignal,
  yamlCache?: YamlParseCache,
): Promise<ProjectInputs> {
  // pnpm 11 and later write two documents when they record their own version or config dependencies:
  // those first, the project last (https://pnpm.io/lockfile). Alone, they say nothing of the project.
  const documents = await parseYaml(text, signal, yamlCache);
  const format = String(documents.at(-1)!.lockfileVersion);
  const legacy = ["5.3", "5.4", "6.0"].includes(format);
  if (!legacy && format !== "9.0" && format !== "9")
    throw new InputError(
      "Only pnpm lockfile versions 5.3, 5.4, 6.0 and 9.0 are supported.",
      "unsupported",
    );
  if (documents.length === 2 && (legacy || !pnpmOwnDocument(documents[0]!)))
    throw new InputError(malformedLockfile);
  if (!legacy && pnpmOwnDocument(documents.at(-1)!))
    throw new InputError(
      "The pnpm lockfile does not record this project's dependencies yet. Run pnpm install, then scan again.",
    );
  const lock: Record<string, unknown> = legacy
    ? pnpmLegacy(documents.at(-1)!, format)
    : documents.at(-1)!;
  const importers = object(lock.importers);
  const packages = object(lock.packages ?? {});
  const snapshots = object(lock.snapshots ?? {});
  // The range each catalog entry had at the last install (https://pnpm.io/catalogs).
  // shortcut: pnpm-workspace.yaml is not read, so a catalog edited since then goes unnoticed; compare the two when scans read that file.
  const catalogs = object(lock.catalogs ?? {});
  const dependencies: Dependency[] = [];
  const errors: string[] = [];
  const selected = Object.entries(importers).slice(0, maxImporters);
  if (Object.keys(importers).length > maxImporters) errors.push(tooManyWorkspaces);
  if (Object.keys(packages).length && !Object.keys(snapshots).length)
    errors.push("The pnpm lockfile has no resolved snapshots.");
  const direct = new Set<string>();
  // The record for each snapshot, to tell which package depends on which.
  const at: Nodes = new Map();
  for (const [importer, value] of selected) {
    let declared: Declaration[];
    if (importer === ".") {
      declared = declarations(rootManifest, importer);
    } else {
      const manifest = await read(`${importer}/package.json`, 1024 * 1024);
      if (manifest === null) errors.push("A workspace importer has no readable package.json.");
      declared = manifest === null ? [] : declarations(parseJson(manifest), importer);
    }
    const importerEntry = object(value);
    for (const [section, role] of sections) {
      if (importerEntry[section] === undefined) continue;
      for (const [name, raw] of Object.entries(object(importerEntry[section]))) {
        if (!room(dependencies, errors)) continue;
        if (!packageName(name)) throw new InputError("A pnpm dependency identity is malformed.");
        const entry = object(raw);
        const specifier = string(entry.specifier);
        const ref = string(entry.version);
        if (!specifier || !ref) throw new InputError("A pnpm importer dependency is malformed.");
        const catalog = specifier.startsWith("catalog:");
        const effective = catalog
          ? string(
              object(
                object(catalogs[specifier.slice("catalog:".length).trim() || "default"] ?? {})[
                  name
                ] ?? {},
              ).specifier,
            )
          : specifier;
        if (!effective)
          errors.push("A pnpm catalog dependency is missing from the lockfile's catalogs.");
        const actual = alias(effective, name);
        const refIdentity = pnpmIdentity(ref);
        const actualName = refIdentity?.name ?? actual.packageName;
        const version = (refIdentity?.version ?? ref).replace(/\(.*/, "");
        const key = `${actualName}@${version}`;
        const snapshotKey = `${actualName}@${refIdentity?.reference ?? ref}`;
        const locked = packages[key] ? object(packages[key]) : null;
        const resolution = locked?.resolution === undefined ? null : object(locked.resolution);
        const declaration = declared.find((d) => d.name === name) ?? {
          name,
          requested: specifier,
          role,
          importer,
        };
        if (declaration.requested !== specifier)
          errors.push("A manifest dependency differs from the pnpm importer specifier.");
        if (!locked && !/^(workspace:|link:|file:)/.test(ref))
          errors.push("A pnpm importer resolution is missing from packages.");
        if (locked && !snapshots[snapshotKey])
          errors.push("A pnpm importer resolution is missing from snapshots.");
        const record = {
          ...dependency(
            `${importer}/${name}/${ref}`,
            name,
            version,
            string(resolution?.tarball),
            { ...declaration, requested: effective ?? specifier },
            actualName,
            ref.startsWith("link:"),
          ),
          requested: specifier,
          ...(catalog
            ? {
                requestedRange:
                  actual.range && semver.validRange(actual.range) ? actual.range : null,
              }
            : {}),
          ...lockFacts(locked),
        };
        dependencies.push(record);
        place(at, snapshotKey, record);
        direct.add(snapshotKey);
      }
    }
    for (const declaration of declared) {
      if (!dependencies.some((d) => d.importer === importer && d.name === declaration.name)) {
        if (!room(dependencies, errors)) continue;
        errors.push("A requested dependency is missing from the pnpm lockfile.");
        dependencies.push(
          dependency(`${importer}/${declaration.name}`, declaration.name, null, null, declaration),
        );
      }
    }
  }
  // Snapshot keys retain peer-context identity; package metadata alone does not describe the installed resolution.
  for (const [key, value] of Object.entries(snapshots)) {
    object(value);
    const parsed = pnpmIdentity(key);
    if (!parsed) {
      errors.push("A pnpm snapshot identity is unsupported.");
      continue;
    }
    if (direct.has(key)) continue;
    if (!room(dependencies, errors)) break;
    const entry = packages[`${parsed.name}@${parsed.version}`]
      ? object(packages[`${parsed.name}@${parsed.version}`])
      : null;
    if (!entry) errors.push("A pnpm snapshot has no package resolution metadata.");
    const resolution = entry?.resolution === undefined ? null : object(entry.resolution);
    const record = {
      ...dependency(key, parsed.name, parsed.version, string(resolution?.tarball)),
      ...lockFacts(entry),
    };
    dependencies.push(record);
    place(at, key, record);
  }
  const dependents: Dependents = new Map();
  for (const [key, value] of Object.entries(snapshots)) {
    const parent = at.get(key);
    // A snapshot lists the versions it resolved to, not the ranges asked for.
    if (parent)
      noteDependents(
        dependents,
        parent,
        value,
        (name, resolvedTo) => {
          const ref = string(resolvedTo);
          const target = ref ? pnpmIdentity(ref) : null;
          return ref ? at.get(`${target?.name ?? name}@${target?.reference ?? ref}`) : undefined;
        },
        false,
      );
  }
  return {
    packageManager: "pnpm",
    dependents: joinSiblings(dependents, at),
    // Every workspace package is an importer, even one that declares no dependencies.
    // ponytail: a pnpm-workspace.yaml whose patterns match no package yet still reads as no workspace.
    pnpmWorkspace: Object.keys(importers).length > 1,
    manifestPath: "package.json",
    lockfilePath: "pnpm-lock.yaml",
    dependencies,
    errors,
    inputFingerprint: "",
    coverage: [
      legacy
        ? `pnpm lockfile v${format}: workspace importers and resolved packages`
        : "pnpm lockfile v9: workspace importers and resolved snapshots",
      `${selected.length} selected workspace importer(s)`,
      "Lockfile evidence only; node_modules is not inspected",
      `Lockfile facts for every package: deprecation (${deprecatedCount(dependencies)} deprecated). ${legacy ? "Install scripts and licenses are not read from this format." : "pnpm's lockfile records no install scripts or licenses."}`,
      ...outsideRegistry(
        Object.values(packages).map((value) => {
          const entry = object(value);
          return entry.resolution === undefined ? null : string(object(entry.resolution).tarball);
        }),
      ),
      ...(documents.length === 2
        ? ["pnpm's own version and config dependencies in this lockfile are not inspected."]
        : []),
      ...(legacy
        ? [
            "pnpm 9 and older, which write this lockfile format, read overrides from pnpm.overrides in package.json, not from pnpm-workspace.yaml as the override advice for indirect packages says.",
          ]
        : []),
    ],
  };
}

async function bunInputs(
  read: ProjectReader,
  manifest: Record<string, unknown>,
  text: string,
): Promise<ProjectInputs> {
  let lock: Record<string, unknown>;
  try {
    const errors: ParseError[] = [];
    const tree = parseTree(text, errors, { allowTrailingComma: true });
    if (!tree || errors.length) throw new Error();
    // getNodeValue uses null-prototype objects; repository keys cannot set prototypes.
    lock = object(getNodeValue(tree));
  } catch {
    throw new InputError("The Bun text lockfile is malformed.");
  }
  // Bun 1.4 writes v2 (stricter checks when Bun loads it) and v3 (scoped `overrides` rules);
  // workspaces, catalogs and package entries keep the v1 layout.
  if (![0, 1, 2, 3].includes(lock.lockfileVersion as number))
    throw new InputError("Only Bun text lockfile versions 0 to 3 are supported.", "unsupported");
  const workspaces = object(lock.workspaces);
  const packages = object(lock.packages);
  const workspaceEntries = Object.entries(workspaces);
  if (!Object.hasOwn(workspaces, ""))
    throw new InputError("The Bun lockfile has no root workspace.");
  // Check all workspace paths before asking either the filesystem or provider to read them.
  for (const [path] of workspaceEntries)
    if (
      path &&
      (isAbsolute(path) ||
        path.includes("\\") ||
        path.split("/").some((p) => !p || p === "." || p === ".."))
    )
      throw new InputError("A Bun workspace path escapes the selected project.");

  const resolved = new Map<
    string,
    {
      name: string;
      version: string;
      registry: string | null;
      alias: string;
      path: string[];
      metadata: unknown;
    }
  >();
  for (const [location, raw] of Object.entries(packages)) {
    const parts = location.split("/");
    const names: string[] = [];
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      const name = part.startsWith("@") ? `${part}/${parts[++index] ?? ""}` : part;
      if (!packageName(name) || name === "." || name === "..")
        throw new InputError("A Bun package location is malformed.");
      names.push(name);
    }
    if (!Array.isArray(raw) || !raw.length || raw.length > 4)
      throw new InputError("A Bun package resolution is malformed.");
    const resolution = string(raw[0])?.match(/^((?:@[^/]+\/)?[^@]+)@(.+)$/);
    if (!resolution || !packageName(resolution[1]!))
      throw new InputError("A Bun resolved package identity is malformed.");
    const version = resolution[2]!;
    const registry = semver.valid(version) ? string(raw[1]) : null;
    if (semver.valid(version)) {
      if (raw.length !== 4 || registry === null || string(raw[3]) === null)
        throw new InputError("A Bun registry resolution is malformed.");
      object(raw[2]);
    } else if (raw.length > 1) object(raw[1]);
    resolved.set(location, {
      name: resolution[1]!,
      version,
      registry: registry || null,
      alias: names.at(-1)!,
      path: names,
      metadata: semver.valid(version) ? raw[2] : null,
    });
  }
  const workspaceConfig =
    manifest.workspaces && !Array.isArray(manifest.workspaces) ? object(manifest.workspaces) : {};
  const currentCatalogs = {
    catalog: manifest.catalog ?? workspaceConfig.catalog,
    catalogs: manifest.catalogs ?? workspaceConfig.catalogs,
  };
  const catalogRange = (source: Record<string, unknown>, requested: string, name: string) => {
    const group = requested.slice("catalog:".length).trim();
    const catalogs = object(source.catalogs ?? {});
    const selected =
      !group || group === "default" ? (source.catalog ?? catalogs.default) : catalogs[group];
    return selected === undefined ? null : string(object(selected)[name]);
  };
  const dependencies: Dependency[] = [];
  const errors: string[] = [];
  const direct = new Set<string>();
  // The record at each lockfile location, to tell which package depends on which.
  const at: Nodes = new Map();
  const add = (record: Dependency, location?: string) => {
    if (!room(dependencies, errors)) return;
    dependencies.push(record);
    if (location !== undefined) place(at, location, record);
  };
  if (workspaceEntries.length > maxImporters) errors.push(tooManyWorkspaces);
  for (const [path, value] of workspaceEntries.slice(0, maxImporters)) {
    const importer = path || ".";
    const metadata = object(value);
    const workspaceName = string(metadata.name);
    if (path && (!workspaceName || !packageName(workspaceName)))
      throw new InputError("A Bun workspace identity is malformed.");
    const input = path ? await read(`${path}/package.json`, 1024 * 1024) : null;
    if (path && input === null) errors.push("A workspace importer has no readable package.json.");
    const actual = path ? (input === null ? null : parseJson(input)) : manifest;
    const locked = declarations(metadata, importer);
    const declared = actual ? declarations(actual, importer) : locked;
    if (
      actual &&
      (declared.length !== locked.length ||
        declared.some((d) => locked.find((l) => l.name === d.name)?.requested !== d.requested))
    )
      errors.push("A manifest dependency differs from the Bun workspace declaration.");
    for (const declaration of declared) {
      const location =
        path && resolved.has(`${workspaceName}/${declaration.name}`)
          ? `${workspaceName}/${declaration.name}`
          : declaration.name;
      const entry = resolved.get(location);
      if (!entry) errors.push("A requested dependency is missing from the Bun lockfile.");
      const catalog = declaration.requested.startsWith("catalog:");
      const effective = catalog
        ? catalogRange(currentCatalogs, declaration.requested, declaration.name)
        : declaration.requested;
      if (
        catalog &&
        (!effective || effective !== catalogRange(lock, declaration.requested, declaration.name))
      )
        errors.push(
          "A Bun catalog dependency is missing or differs from the root manifest catalog.",
        );
      const expected = alias(effective, declaration.name);
      if (entry && expected.packageName !== entry.name)
        errors.push("A Bun alias target differs between manifest and lockfile.");
      if (
        entry &&
        expected.range &&
        semver.validRange(expected.range) &&
        semver.valid(entry.version) &&
        !semver.satisfies(entry.version, expected.range)
      )
        errors.push("A resolved Bun version does not satisfy the current manifest range.");
      const record = dependency(
        `bun:${importer}/${location}`,
        declaration.name,
        entry?.version ?? null,
        entry?.registry ?? null,
        { ...declaration, requested: effective ?? declaration.requested },
        entry?.name ?? expected.packageName,
        entry?.version.startsWith("workspace:") ?? false,
      );
      add(
        {
          ...record,
          requested: declaration.requested,
          ...(catalog
            ? {
                requestedRange:
                  expected.range && semver.validRange(expected.range) ? expected.range : null,
              }
            : {}),
        },
        entry ? location : undefined,
      );
      if (entry) direct.add(location);
    }
  }
  for (const [location, entry] of resolved)
    if (!direct.has(location))
      add(
        dependency(
          `bun:${location}`,
          entry.alias,
          entry.version,
          entry.registry,
          undefined,
          entry.name,
          entry.version.startsWith("workspace:"),
        ),
        location,
      );
  const dependents: Dependents = new Map();
  // A nested copy sits under the package that needs it; a name resolves there, then above.
  for (const [location, { path, metadata }] of resolved) {
    const parent = at.get(location);
    if (parent)
      noteDependents(dependents, parent, metadata, (name) => {
        for (let depth = path.length; depth >= 0; depth--) {
          const child = at.get([...path.slice(0, depth), name].join("/"));
          if (child) return child;
        }
        return undefined;
      });
  }

  const bunfig = await read("bunfig.toml", 100 * 1024);
  if (bunfig !== null) {
    let configuration;
    try {
      configuration = decodeBunConfiguration(bunfig);
    } catch {
      throw new InputError("Bun project registry configuration cannot be read safely.");
    }
    const privateRegistry = configuration.registry !== null && configuration.registry !== "public";
    // A registry the owner named is theirs to check. One that could not be read is a check that
    // did not happen, and must not read as a clean result.
    if (configuration.registry === "unknown")
      errors.push(
        "bunfig.toml has an install setting Versionstead cannot read, so this project's packages were not checked against public sources.",
      );
    const blocked = new Set(configuration.blockedScopes);
    for (let index = 0; index < dependencies.length; index++) {
      const dep = dependencies[index]!;
      if (
        dep.origin === "registry" &&
        (privateRegistry || blocked.has(dep.packageName.split("/")[0]!))
      )
        dependencies[index] = {
          ...dep,
          origin: "unknown",
          advisoryStatus: "unsupported",
          versionStatus: "unsupported",
        };
    }
  }
  return {
    packageManager: "bun",
    dependents: joinSiblings(dependents, at),
    manifestPath: "package.json",
    lockfilePath: "bun.lock",
    dependencies,
    errors,
    // Configuration content stays out of persisted evidence; its digest affects freshness.
    inputFingerprint: createHash("sha256")
      .update(bunfig ?? "")
      .digest("hex"),
    coverage: [
      `Bun text lockfile v${lock.lockfileVersion}: workspace, catalog, and resolved package evidence`,
      `${Math.min(workspaceEntries.length, maxImporters)} selected workspace importer(s)`,
      "Lockfile evidence only; node_modules is not inspected",
      "Bun registry classification uses lockfile resolutions and selected-root bunfig.toml; a default registry set outside the project is not inspected",
      "Bun's lockfile records no deprecation, install script or license for its packages; those are unknown here.",
      ...outsideRegistry([...resolved.values()].map((entry) => entry.registry)),
    ],
  };
}

// registry.yarnpkg.com is npm's own host under Yarn's name (it resolves to yarn.npmjs.org) and the
// default of Yarn 1 and Yarn 4, so a package from it is a public npm package.
const yarnRegistry = "https://registry.yarnpkg.com";
const publicRegistry = (address: string) =>
  ["https://registry.npmjs.org", yarnRegistry].includes(address.replace(/\/$/, ""));

type YarnEntry = {
  keys: string[];
  fields: Map<string, string>;
  blocks: Map<string, Map<string, string>>;
};

/**
 * The entries of a yarn.lock, in Yarn 1's own format or the YAML that later versions write: both
 * are a descriptor line, then `name value` or `name: value` fields, some opening a block of the
 * same. Read line by line, in linear time; anything nested deeper than a block is not needed.
 */
function parseYarnLock(text: string): YarnEntry[] {
  const malformed = () => new InputError("The Yarn lockfile is malformed.");
  const bare = (value: string) =>
    value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  const pair = (content: string): [string, string] => {
    let end = content.startsWith('"') ? content.indexOf('"', 1) : content.indexOf(" ");
    if (content.startsWith('"') && end < 0) throw malformed();
    if (end < 0) end = content.length;
    const key = content.startsWith('"')
      ? content.slice(1, end++)
      : content.slice(0, end).replace(/:$/, "");
    return [key, bare(content.slice(end).replace(/^:/, "").trim())];
  };
  const entries: YarnEntry[] = [];
  let entry: YarnEntry | undefined;
  let block: Map<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const content = raw.trim();
    if (!content || content.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (raw.slice(0, indent).includes("\t")) throw malformed();
    if (indent === 0) {
      const keys = content
        .slice(0, -1)
        .replaceAll('"', "")
        .split(",")
        .map((key) => key.trim())
        .filter(Boolean);
      if (!content.endsWith(":") || !keys.length) throw malformed();
      entry = { keys, fields: new Map(), blocks: new Map() };
      entries.push(entry);
      block = undefined;
    } else if (!entry) throw malformed();
    else if (indent === 2) {
      const [key, value] = pair(content);
      block = value ? undefined : new Map();
      if (block) entry.blocks.set(key, block);
      else entry.fields.set(key, value);
    } else if (indent === 4 && block) {
      const [key, value] = pair(content);
      if (value) block.set(key, value);
    }
  }
  return entries;
}

/** The registries a project's own Yarn settings name: everything private, or the private scopes. */
function yarnRegistries(text: string | null, modern: boolean) {
  const blocked = new Set<string>();
  let everything = false;
  let scopes = false;
  for (const line of (text ?? "").split(/\r?\n/)) {
    if (!modern) {
      // Yarn 1: `registry "https://…"` and `"@scope:registry" "https://…"`.
      const match = /^\s*"?(@[^:"\s]+:)?registry"?\s+"?([^"\s]+)/.exec(line);
      if (match?.[1] && !publicRegistry(match[2]!))
        blocked.add(match[1].slice(0, -1).toLowerCase());
      else if (match && !match[1]) everything ||= !publicRegistry(match[2]!);
    } else if (/^\S/.test(line)) {
      const server = /^npmRegistryServer:\s*["']?([^"'\s#]+)/.exec(line);
      if (server) everything ||= !publicRegistry(server[1]!);
      const inline = /^npmScopes:(.*)$/.exec(line)?.[1]?.trim();
      scopes = inline === "" || inline?.startsWith("#") === true;
      // Scopes written on one line are not read here, so no package is taken for a public one.
      if (inline !== undefined && !scopes) everything = true;
    } else if (scopes) {
      // A scope is named without its @; any scope with settings of its own is left alone.
      const scope = /^\s+["']?@?([^"':\s]+)["']?:\s*(?:#.*)?$/.exec(line)?.[1];
      if (scope) blocked.add(`@${scope.toLowerCase()}`);
    }
  }
  return { everything, blocked };
}

async function yarnInputs(
  read: ProjectReader,
  manifest: Record<string, unknown>,
  text: string,
): Promise<ProjectInputs> {
  const entries = parseYarnLock(text);
  const metadata = entries.find((entry) => entry.keys[0] === "__metadata");
  const modern = metadata !== undefined;
  if (!modern && !/^# yarn lockfile v1\s*$/m.test(text))
    throw new InputError("The Yarn lockfile is malformed.");
  const split = (descriptor: string) => {
    const at = descriptor.indexOf("@", 1);
    const name = descriptor.slice(0, at);
    if (at < 0 || !packageName(name)) throw new InputError("A Yarn package identity is malformed.");
    return { name, rest: descriptor.slice(at + 1) };
  };
  type Locked = {
    key: string;
    alias: string;
    name: string;
    version: string | null;
    resolved: string | null;
    // Not a public-registry package, whatever its version looks like.
    outside: Dependency["origin"] | null;
    workspace: string | null;
    entry: YarnEntry;
  };
  const locked = new Map<string, Locked>();
  const byAlias = new Map<string, Locked[]>();
  for (const entry of entries) {
    if (entry === metadata) continue;
    const key = entry.keys[0]!;
    const { name: aliasName, rest: range } = split(key);
    const resolution = modern ? split(entry.fields.get("resolution") ?? "") : null;
    const address = entry.fields.get("resolved") ?? null;
    const item: Locked = {
      key,
      alias: aliasName,
      name: resolution?.name ?? alias(range, aliasName).packageName,
      version: entry.fields.get("version") ?? null,
      resolved:
        address?.startsWith(`${yarnRegistry}/`) === true
          ? `https://registry.npmjs.org/${address.slice(yarnRegistry.length + 1)}`
          : address,
      outside: resolution
        ? resolution.rest.startsWith("npm:")
          ? null
          : resolution.rest.startsWith("workspace:")
            ? "workspace"
            : origin(null, null, resolution.rest)
        : address
          ? null
          : origin(null, null, range),
      workspace: resolution?.rest.startsWith("workspace:")
        ? resolution.rest.slice("workspace:".length)
        : null,
      entry,
    };
    if (!packageName(item.name)) throw new InputError("A Yarn package identity is malformed.");
    for (const descriptor of entry.keys) locked.set(descriptor, item);
    byAlias.set(aliasName, [...(byAlias.get(aliasName) ?? []), item]);
  }
  // A range as the lockfile keys it: Yarn 2 and later write the npm protocol out.
  const find = (name: string, range: string | null | undefined) =>
    locked.get(`${name}@${range}`) ?? locked.get(`${name}@npm:${range}`);
  const dependencies: Dependency[] = [];
  const errors: string[] = [];
  const direct = new Set<Locked>();
  const at: Nodes = new Map();
  const add = (
    location: string,
    name: string,
    item: Locked | undefined,
    declaration?: Declaration,
  ) => {
    if (!room(dependencies, errors)) return;
    const record = dependency(
      location,
      name,
      item?.version ?? null,
      item?.resolved ?? null,
      declaration,
      item?.name ?? alias(declaration?.requested ?? null, name).packageName,
      item?.outside === "workspace",
    );
    const placed: Dependency = item?.outside
      ? {
          ...record,
          origin: item.outside,
          versionStatus: "unsupported",
          advisoryStatus: "unsupported",
        }
      : record;
    dependencies.push(placed);
    if (item) place(at, item.key, placed);
  };
  // Yarn 2 and later lock each workspace; Yarn 1 locks none, so only the root's manifest is known.
  // shortcut: a Yarn 1 workspace's own dependencies read as indirect, read the workspace manifests
  // when the project reader can list the folders its `workspaces` globs name.
  const workspaces = modern
    ? [...new Set(locked.values())].filter((item) => item.workspace !== null)
    : [null];
  const isRoot = (item: Locked | null) => item?.workspace === ".";
  if (modern && !workspaces.some(isRoot))
    throw new InputError("The Yarn lockfile has no root workspace.");
  if (workspaces.length > maxImporters) errors.push(tooManyWorkspaces);
  // The root first: Yarn sorts its lockfile by name, and the root must be among those read.
  const importers = [
    ...workspaces.filter(isRoot),
    ...workspaces.filter((item) => !isRoot(item)),
  ].slice(0, maxImporters);
  for (const workspace of importers) {
    const path = workspace?.workspace ?? ".";
    if (
      path !== "." &&
      (isAbsolute(path) ||
        path.includes("\\") ||
        path.split("/").some((part) => !part || part === "." || part === ".."))
    )
      throw new InputError("A Yarn workspace path escapes the selected project.");
    const input = path === "." ? null : await read(`${path}/package.json`, 1024 * 1024);
    if (path !== "." && input === null) {
      errors.push("A workspace importer has no readable package.json.");
      continue;
    }
    const ranges = workspace?.entry.blocks.get("dependencies");
    for (const declaration of declarations(input === null ? manifest : parseJson(input), path)) {
      const written = ranges?.get(declaration.name);
      if (ranges && written !== declaration.requested && written !== `npm:${declaration.requested}`)
        errors.push("A manifest dependency differs from the Yarn lockfile.");
      const named = byAlias.get(declaration.name) ?? [];
      // A `resolutions` entry rekeys what it replaces, so the only locked copy of a name is the one.
      const item =
        find(declaration.name, written) ??
        find(declaration.name, declaration.requested) ??
        (named.length === 1 ? named[0] : undefined);
      if (!item) errors.push("A requested dependency is missing from the Yarn lockfile.");
      else direct.add(item);
      add(`yarn:${path}/${item?.key ?? declaration.name}`, declaration.name, item, declaration);
    }
  }
  for (const item of new Set(locked.values()))
    if (!direct.has(item) && item.workspace === null) add(`yarn:${item.key}`, item.alias, item);
  const dependents: Dependents = new Map();
  for (const item of new Set(locked.values())) {
    const parents = item.workspace === null ? at.get(item.key) : undefined;
    if (!parents) continue;
    // Without the npm protocol a range reads as the range it is.
    const section = (name: string) =>
      Object.fromEntries(
        [...(item.entry.blocks.get(name) ?? [])].map(([dependencyName, range]) => [
          dependencyName,
          range.replace(/^npm:(?=[^@]*$)/, ""),
        ]),
      );
    noteDependents(
      dependents,
      parents,
      {
        dependencies: section("dependencies"),
        optionalDependencies: section("optionalDependencies"),
      },
      (name, range) => {
        const child = find(name, string(range));
        return child && at.get(child.key);
      },
    );
  }
  const settings = await read(modern ? ".yarnrc.yml" : ".yarnrc", 100 * 1024);
  const registries = yarnRegistries(settings, modern);
  for (let index = 0; index < dependencies.length; index++) {
    const dep = dependencies[index]!;
    if (
      dep.origin === "registry" &&
      (registries.everything ||
        registries.blocked.has(dep.packageName.split("/")[0]!.toLowerCase()))
    )
      dependencies[index] = {
        ...dep,
        origin: "unknown",
        advisoryStatus: "unsupported",
        versionStatus: "unsupported",
      };
  }
  return {
    packageManager: "yarn",
    dependents: joinSiblings(dependents, at),
    manifestPath: "package.json",
    lockfilePath: "yarn.lock",
    dependencies,
    errors,
    // Configuration content stays out of persisted evidence; its digest affects freshness.
    inputFingerprint: createHash("sha256")
      .update(settings ?? "")
      .digest("hex"),
    coverage: [
      modern
        ? `Yarn lockfile (format ${(metadata.fields.get("version") ?? "unknown").slice(0, 10)}): workspace and resolved package evidence`
        : "Yarn 1 lockfile: resolved package evidence",
      `${importers.length} selected workspace importer(s)`,
      ...(!modern && manifest.workspaces !== undefined
        ? [
            "A Yarn 1 lockfile lists no workspaces: only the root package.json's dependencies are checked for updates, and the workspaces' own are read as indirect packages.",
          ]
        : []),
      "Lockfile evidence only; node_modules is not inspected, and Yarn is not run",
      `Yarn registry classification uses lockfile resolutions and the selected root's ${modern ? ".yarnrc.yml" : ".yarnrc"}; a default registry set outside the project is not inspected`,
      "Yarn's lockfile records no deprecation, install script or license for its packages; those are unknown here.",
      ...outsideRegistry([...new Set(locked.values())].map((item) => item.resolved)),
    ],
  };
}

/** `ownerScopes`: scopes the owner's own npm and Bun settings route away from the public registry. */
export async function inspectProject(
  root: string,
  signal?: AbortSignal,
  ownerScopes: readonly string[] = [],
  yamlCache?: YamlParseCache,
): Promise<ProjectInputs> {
  const canonical = await selectDirectory(root);
  if (canonical !== root)
    throw new InputError("The selected directory identity changed; select it again.");
  return inspectProjectFiles(
    (name, limit) => readSelectedFile(root, name, limit),
    signal,
    ownerScopes,
    yamlCache,
  );
}

export async function inspectProjectFiles(
  read: ProjectReader,
  signal?: AbortSignal,
  ownerScopes: readonly string[] = [],
  yamlCache?: YamlParseCache,
): Promise<ProjectInputs> {
  const manifestText = await read("package.json", 1024 * 1024);
  if (manifestText === null)
    throw new InputError(
      "No package.json was found. Other ecosystems are not supported yet.",
      "unsupported",
    );
  const manifest = parseJson(manifestText);
  const lockCandidates = [
    ["npm", "package-lock.json"],
    ["pnpm", "pnpm-lock.yaml"],
    ["bun", "bun.lock"],
    ["yarn", "yarn.lock"],
  ] as const;
  const lockTexts = await Promise.all(lockCandidates.map(([, file]) => read(file)));
  const found: { manager: "npm" | "pnpm" | "yarn" | "bun"; file: string; text: string }[] = [];
  for (let i = 0; i < lockCandidates.length; i++) {
    const text = lockTexts[i];
    if (text !== null && text !== undefined) {
      const [manager, file] = lockCandidates[i]!;
      found.push({ manager, file, text });
    }
  }
  if (!found.length)
    throw new InputError(
      "No supported lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock, or bun.lock) was found. Binary bun.lockb is not supported. A manifest alone cannot establish resolved dependencies.",
      "unsupported",
    );
  // Several lockfiles: the manager package.json names decides. Corepack's field first, which the
  // package managers act on, then devEngines.
  const devEngines = manifest.devEngines;
  const named = (
    string(manifest.packageManager) ??
    (devEngines && typeof devEngines === "object"
      ? string((devEngines as { packageManager?: { name?: unknown } }).packageManager?.name)
      : null)
  )?.match(/^(npm|pnpm|yarn|bun)(?:@|$)/)?.[1];
  const chosen = found.length === 1 ? found[0] : found.find((lock) => lock.manager === named);
  if (!chosen)
    throw new InputError(
      "Multiple package-manager lockfiles exist and package.json's packageManager field does not name one of them; remove the unused lockfile or set that field.",
      "unsupported",
    );
  const inputs =
    chosen.manager === "npm"
      ? await npmInputs(read, manifest, chosen.text)
      : chosen.manager === "pnpm"
        ? await pnpmInputs(read, manifest, chosen.text, signal, yamlCache)
        : chosen.manager === "yarn"
          ? await yarnInputs(read, manifest, chosen.text)
          : await bunInputs(read, manifest, chosen.text);
  if (found.length > 1) {
    const unread = found.filter((lock) => lock !== chosen).map((lock) => lock.file);
    inputs.coverage.push(
      `package.json names ${chosen.manager} as the package manager, so ${chosen.file} was read and ${unread.join(", ")} ${unread.length > 1 ? "were" : "was"} not.`,
    );
  }
  // Runtime declarations are optional inputs: an unreadable one is a note, never a failed scan.
  const runtimeFile = async (name: ".nvmrc" | ".node-version" | ".tool-versions") => {
    try {
      return { text: await read(name, 4 * 1024), unreadable: false };
    } catch {
      return { text: null, unreadable: true };
    }
  };
  const [npmrc, nvmrcRead, nodeVersionRead, toolVersionsRead] = await Promise.all([
    read(".npmrc", 100 * 1024),
    runtimeFile(".nvmrc"),
    runtimeFile(".node-version"),
    runtimeFile(".tool-versions"),
  ]);
  // A lockfile need not record a registry address (pnpm omits it for the standard layout), so a scope
  // the owner routes elsewhere is private here too, unless the project's own .npmrc names it, which
  // npm reads first.
  const owner = new Set(ownerScopes.map((scope) => scope.toLowerCase()));
  const blockedScopes = new Set(owner);
  let privateRegistry = false;
  if (npmrc) {
    for (const line of npmrc.split(/\r?\n/)) {
      const match = line.match(/^\s*(@[^:]+:)?registry\s*=\s*(\S+)/);
      if (!match) continue;
      const scope = match[1]?.slice(0, -1).toLowerCase();
      const isPublic = match[2]?.replace(/\/$/, "") === "https://registry.npmjs.org";
      if (!scope) privateRegistry ||= !isPublic;
      else if (isPublic) blockedScopes.delete(scope);
      else blockedScopes.add(scope);
    }
  }
  inputs.dependencies = inputs.dependencies.map((dep) => {
    if (
      dep.origin === "registry" &&
      (privateRegistry || blockedScopes.has(dep.packageName.split("/")[0]?.toLowerCase() ?? ""))
    ) {
      return {
        ...dep,
        origin: "unknown",
        advisoryStatus: "unsupported",
        versionStatus: "unsupported",
      };
    }
    return dep;
  });
  for (const [name, result] of [
    [".nvmrc", nvmrcRead],
    [".node-version", nodeVersionRead],
    [".tool-versions", toolVersionsRead],
  ] as const) {
    if (result.unreadable) {
      inputs.runtimeFileUnreadable = true;
      inputs.coverage.push(
        `${name} could not be read safely; the versions it names were not checked for end of life.`,
      );
    }
  }
  const nvmrc = nvmrcRead.text;
  const nodeVersion = nodeVersionRead.text;
  const toolVersions = toolVersionsRead.text;
  const declared = declaredRuntimes(
    manifest,
    { nvmrc, nodeVersion, toolVersions },
    inputs.dependencies,
  );
  inputs.runtimes = declared.runtimes;
  // An unread version file may name the Node.js in use, so This PC's is not held to the range.
  if (declared.nodeRange && !inputs.runtimeFileUnreadable) inputs.nodeRange = declared.nodeRange;
  inputs.coverage.push(...declared.notes);
  const internal = inputs.dependencies.filter(
    (d) => d.origin === "workspace" || d.origin === "local",
  );
  if (internal.length)
    inputs.coverage.push(
      `${internal.length} internal workspace/local dependency records: public-registry updates and OSV npm queries are not applicable`,
    );
  const excluded = inputs.dependencies.filter(
    (d) =>
      d.origin !== "workspace" &&
      d.origin !== "local" &&
      (d.origin !== "registry" || !d.resolved || !semver.valid(d.resolved)),
  );
  // No public source can know a Git or private package: a limit of these checks, as for internal
  // records above. A lockfile that gives no usable version left a check undone, which is an error.
  const unresolved = excluded.filter(
    (d) => d.origin !== "git" && (!d.resolved || !semver.valid(d.resolved)),
  ).length;
  if (unresolved)
    inputs.errors.push(
      `${unresolved} ${unresolved === 1 ? "dependency has" : "dependencies have"} no usable resolved version in the lockfile and could not be checked.`,
    );
  if (excluded.length > unresolved)
    inputs.coverage.push(
      `${excluded.length - unresolved} Git, private or unknown-source dependency records: public-registry updates and OSV npm queries are not applicable`,
    );
  inputs.errors = [...new Set(inputs.errors)];
  const name = string(manifest.name);
  if (name) inputs.name = name;
  inputs.coverage.push(
    `Registry-origin classification uses the selected root .npmrc, lockfile URLs, and the private scopes a This PC scan captured from the owner's npm and Bun settings (${[...owner].filter((scope) => blockedScopes.has(scope)).length} applied); a default registry set outside the project and ancestor-folder configuration are not inspected`,
  );
  inputs.inputFingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        manifestText,
        chosen.text,
        npmrc,
        nvmrc,
        nodeVersion,
        toolVersions,
        inputs.inputFingerprint,
        inputs.dependencies.map((dep) => [
          dep.id,
          dep.name,
          dep.packageName,
          dep.requested,
          dep.resolved,
          dep.origin,
          dep.role,
          dep.importer,
        ]),
      ]),
    )
    .digest("hex");
  return inputs;
}

export const projectLabel = (path: string) => basename(path) || "Selected project";
export const requestedRange = (dep: Dependency) =>
  dep.requestedRange !== undefined
    ? dep.requestedRange
    : alias(dep.requested, dep.packageName).range;
