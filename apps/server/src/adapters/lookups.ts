import { setTimeout as delay } from "node:timers/promises";
import semver from "semver";
import type { Dependency, Project } from "@versionstead/contracts/monitoring";
import type { NativeVersions } from "./outdated.ts";
import {
  InputError,
  object,
  packageName,
  plainMessage,
  requestedRange,
  string,
} from "./projects.ts";

export { plainMessage };

export type Advisory = {
  id: string;
  summary: string;
  severity: "info" | "low" | "moderate" | "high" | "critical" | "unknown";
  url: string;
  fixed: string | null;
  detailsUnavailable?: boolean;
  /** The record's other IDs, such as its CVE number. */
  aliases?: string[];
  published?: string;
  modified?: string;
  /** The CVSS vector, with the base score where it is version 3. */
  cvss?: { vector: string; score?: number };
};

// CVSS 3.1 base metrics (https://www.first.org/cvss/v3.1/specification-document, section 7.4).
const cvssWeights: Record<string, Record<string, number>> = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  C: { H: 0.56, L: 0.22, N: 0 },
  I: { H: 0.56, L: 0.22, N: 0 },
  A: { H: 0.56, L: 0.22, N: 0 },
};
const privileges = {
  U: { N: 0.85, L: 0.62, H: 0.27 },
  C: { N: 0.85, L: 0.68, H: 0.5 },
} as const;

/** The base score of a CVSS 3.0 or 3.1 vector, or undefined when a base metric is missing or unknown. */
function cvssBaseScore(vector: string): number | undefined {
  const metrics = new Map(vector.split("/").map((part) => part.split(":") as [string, string]));
  const weight = (name: string) => cvssWeights[name]?.[metrics.get(name) ?? ""];
  const [av, ac, ui, c, i, a] = ["AV", "AC", "UI", "C", "I", "A"].map(weight);
  const changed = metrics.get("S") === "C";
  const pr = (privileges[changed ? "C" : "U"] as Record<string, number>)[metrics.get("PR") ?? ""];
  if (!changed && metrics.get("S") !== "U") return undefined;
  if ([av, ac, ui, c, i, a, pr].some((value) => value === undefined)) return undefined;
  const loss = 1 - (1 - c!) * (1 - i!) * (1 - a!);
  const impact = changed ? 7.52 * (loss - 0.029) - 3.25 * (loss - 0.02) ** 15 : 6.42 * loss;
  if (impact <= 0) return 0;
  const raw = Math.min((changed ? 1.08 : 1) * (impact + 8.22 * av! * ac! * pr! * ui!), 10);
  // The specification's Roundup: up to one decimal, without floating-point overshoot.
  const scaled = Math.round(raw * 100000);
  return scaled % 10000 === 0 ? scaled / 100000 : (Math.floor(scaled / 10000) + 1) / 10;
}

/**
 * What an OSV record says besides its summary and fix: its other IDs, when it was published and
 * last changed, and its CVSS rating for the npm package `affectedName`. The record is outside input, so a value in
 * another shape is left out.
 */
export function advisoryFacts(
  data: Record<string, unknown>,
  affectedName: string,
): Pick<Advisory, "aliases" | "published" | "modified" | "cvss"> {
  const aliases = Array.isArray(data.aliases)
    ? [
        ...new Set(
          data.aliases.filter(
            (alias): alias is string =>
              typeof alias === "string" && /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,99}$/.test(alias),
          ),
        ),
      ].slice(0, 20)
    : [];
  const time = (value: unknown) => {
    const parsed = typeof value === "string" && value.length <= 40 ? Date.parse(value) : NaN;
    return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
  };
  // A rating for the package replaces the record's own, which OSV then leaves unset.
  const own = (Array.isArray(data.affected) ? data.affected : [])
    .filter((raw) => typeof raw === "object" && raw !== null)
    .find(({ package: pkg, severity }) => {
      const named = typeof pkg === "object" && pkg !== null ? pkg : {};
      return named.ecosystem === "npm" && named.name === affectedName && Array.isArray(severity);
    })?.severity;
  const ratings = (Array.isArray(own) ? own : Array.isArray(data.severity) ? data.severity : [])
    .filter((raw) => typeof raw === "object" && raw !== null)
    .map(({ type, score }) => ({ type, vector: typeof score === "string" ? score : "" }))
    .filter(({ vector }) => /^CVSS:(3\.[01]|4\.0)\/[A-Za-z0-9:/]{1,180}$/.test(vector));
  // Version 3 first: its base score can be computed, version 4's cannot here.
  const rating =
    ratings.find(({ type }) => type === "CVSS_V3") ??
    ratings.find(({ type }) => type === "CVSS_V4");
  const score = rating?.type === "CVSS_V3" ? cvssBaseScore(rating.vector) : undefined;
  const published = time(data.published);
  const modified = time(data.modified);
  return {
    ...(aliases.length ? { aliases } : {}),
    ...(published ? { published } : {}),
    ...(modified ? { modified } : {}),
    ...(rating
      ? { cvss: { vector: rating.vector, ...(score === undefined ? {} : { score }) } }
      : {}),
  };
}

export type LookupResult = {
  dependencies: Dependency[];
  advisories: Map<string, Advisory[]>;
  coverage: string[];
  errors: string[];
  versionChecked?: Set<string>;
  // Dependency id to what npm's metadata says; an id is present only if it was read in this scan.
  signals?: Map<string, PackageSignals>;
};
export type DependencyLookup = (
  dependencies: readonly Dependency[],
  signal?: AbortSignal,
  onProgress?: (progress: LookupProgress) => void,
  localProject?: { root: string; packageManager: Project["packageManager"] },
) => Promise<LookupResult>;
export type LookupProgress = {
  stage: "advisories" | "advisory-details" | "native-versions" | "versions";
  completed: number;
  total: number;
};
/** What npm's metadata says about a resolved version and its update candidate. */
export type PackageSignals = {
  // The resolved version's message, or null when the metadata lists it without a deprecation.
  // undefined: the metadata does not list the resolved version, so it was not checked.
  deprecated: string | null | undefined;
  // The candidate adds an install script the resolved version lacks. null: no candidate, or the
  // candidate or the resolved version is missing from the metadata read, so it was not checked.
  installScript: boolean | null;
  // The candidate's own message, or null when it is not deprecated or there is no candidate.
  // undefined: the candidate is newer than the metadata read, so it was not checked.
  candidateDeprecated: string | null | undefined;
  // The candidate's engines.node range, or null when it declares none that can be read. Absent: no
  // candidate, or one the metadata read does not list, so it was not checked.
  candidateNode?: string | null;
  // OSV ids of known advisories that affect the candidate version itself; empty when there are
  // none. Absent: no candidate, or the lookup did not answer, so it was not checked.
  candidateAdvisories?: string[];
  // The same for a latest release newer than the candidate, which a major update installs instead.
  latestAdvisories?: string[];
};
type CheckedDependency = {
  -readonly [K in keyof Dependency]: K extends "advisoryIds" ? string[] : Dependency[K];
};
type Sleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;
// What a later check reads from each published version. Whole abbreviated manifests (about 1 KiB
// each) would put several hundred MiB behind 2,000 cached names. `deprecated` is plain text (see
// `plainMessage`), never the publisher's raw string.
type VersionDetails = Readonly<{ deprecated?: string; hasInstallScript?: true; node?: string }>;
// One copy of each engines.node range: a package's versions mostly repeat a handful of them.
const nodeRanges = new Map<string, string>();
type PackageEntry = {
  latest: string;
  versions: Readonly<Record<string, VersionDetails>>;
  etag: string | null;
  // When the registry last confirmed this metadata: a 200, or a 304 to our If-None-Match.
  checkedAt: number;
};
// The request settings that one lookup stage shares: its fetcher, budget, cancellation and pacing.
export type Stage = {
  fetcher: typeof fetch;
  deadline: number;
  signal: AbortSignal | undefined;
  sleep: Sleep;
};

// ponytail: bounded by entry count, not bytes. A package's record averaged about 16 KiB over 500
// real registry documents (at most 50,000 versions); weigh entries by version count if that matters.
const cacheLimit = 2000;
const freshFor = 30 * 60 * 1000;
const stopped = () => new InputError("The scan stopped before public package checks finished.");
const unavailable = () => new InputError("A public package source is unavailable.");
// RFC 9110 entity-tag characters only, so a validator is safe to send back as a header.
const entityTag = /^(?:W\/)?"[\x21\x23-\x7e]{0,128}"$/;

export async function inParallel<T>(
  items: readonly T[],
  run: (item: T) => Promise<void>,
  signal?: AbortSignal,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) {
        if (signal?.aborted) return;
        await run(items[next++]!);
      }
    }),
  );
}

// A bounded least-recently-used map. Concurrent loads of one key share a single request, and a
// value that is no longer fresh goes to the loader so it can revalidate instead of refetching.
// A failed load stores nothing: the stale value is kept only to revalidate, never to be served.
// Each waiter keeps its own cancellation: aborting one rejects only that waiter, and the shared
// load itself aborts only when every waiter has cancelled.
function sharedLoads<V>(fresh: (value: V) => boolean) {
  const values = new Map<string, V>();
  const loads = new Map<
    string,
    { controller: AbortController; waiters: number; promise: Promise<V> }
  >();
  return (
    key: string,
    load: (stale: V | undefined, signal: AbortSignal) => Promise<V>,
    signal?: AbortSignal,
  ): Promise<V> => {
    if (signal?.aborted) return Promise.reject(stopped());
    const known = values.get(key);
    if (known !== undefined && fresh(known)) {
      values.delete(key);
      values.set(key, known);
      return Promise.resolve(known);
    }
    let entry = loads.get(key);
    let startLoad = false;
    if (!entry) {
      entry = {
        controller: new AbortController(),
        waiters: 0,
        promise: undefined as unknown as Promise<V>,
      };
      loads.set(key, entry);
      startLoad = true;
    }
    const current = entry;
    current.waiters++;
    let waiterReject: ((reason?: unknown) => void) | null = null;
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      current.waiters--;
      if (current.waiters === 0) {
        // Last waiter cancelled: abort the shared request and let its rejection settle this waiter
        // so synchronous abort errors (e.g. AbortError) and retry suppression match single-caller behavior.
        current.controller.abort();
      } else {
        settled = true;
        waiterReject?.(stopped());
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (startLoad) {
      current.promise = load(known, current.controller.signal)
        .then((value) => {
          values.delete(key);
          values.set(key, value);
          if (values.size > cacheLimit) values.delete(values.keys().next().value!);
          return value;
        })
        .finally(() => loads.delete(key));
      // Prevent an unhandled rejection if every waiter aborts before the shared load rejects.
      current.promise.catch(() => {});
    }
    if (!signal) {
      return current.promise.finally(() => {
        current.waiters--;
      });
    }
    return new Promise<V>((resolve, reject) => {
      waiterReject = reject;
      if (settled) {
        reject(stopped());
        return;
      }
      current.promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          if (settled) return;
          settled = true;
          if (!signal.aborted) current.waiters--;
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          if (settled) return;
          settled = true;
          if (!signal.aborted) current.waiters--;
          reject(error);
        },
      );
    });
  };
}

export const pause: Sleep = async (milliseconds, signal) => {
  try {
    await delay(milliseconds, undefined, signal ? { signal } : {});
  } catch {
    throw stopped();
  }
};

// What public lookups remember between scans. One instance belongs to one coordinator, so its
// projects and This PC share requests; `sleep` is replaceable so that tests need not wait.
export function createSourceCache(sleep: Sleep = pause) {
  return {
    packages: sharedLoads<PackageEntry>((entry) => {
      const age = Date.now() - entry.checkedAt;
      return age >= 0 && age < freshFor;
    }),
    // Keyed by advisory id and the `modified` time that querybatch reported, so it never goes stale.
    advisories: sharedLoads<Record<string, unknown>>(() => true),
    sleep,
  };
}
export type SourceCache = ReturnType<typeof createSourceCache>;

// How long to pause before the one retry: the Retry-After the source asked for (seconds or an HTTP
// date) or 500 ms, plus up to 500 ms of jitter so requests that failed together do not retry together.
function retryDelay(header: string | null | undefined) {
  const value = header?.trim() ?? "";
  const asked = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return (Number.isNaN(asked) ? 500 : Math.max(0, asked)) + Math.random() * 500;
}

// Sends a request, retrying it once after a pause when the source answers 429 or 503 or the
// connection fails, unless the scan was cancelled, the request timed out (it already used its
// 12 seconds), or the pause would end past the stage deadline. Any other response, including a
// failing status the caller turns into an error, is returned as it is.
async function exchange(url: string, options: RequestInit, stage: Stage): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    if (stage.signal?.aborted) throw stopped();
    const remaining = stage.deadline - Date.now();
    if (remaining <= 0)
      throw new InputError("Public package checks exceeded their scan time budget.");
    let response: Response | undefined;
    let failure: unknown;
    try {
      response = await stage.fetcher(url, {
        ...options,
        redirect: "error",
        signal: AbortSignal.any([
          AbortSignal.timeout(Math.min(12000, remaining)),
          ...(stage.signal ? [stage.signal] : []),
        ]),
      });
    } catch (error) {
      failure = error;
    }
    const transient = response
      ? response.status === 429 || response.status === 503
      : !stage.signal?.aborted &&
        (failure as { name?: unknown } | null | undefined)?.name !== "TimeoutError";
    const wait =
      transient && attempt === 0 ? retryDelay(response?.headers.get("retry-after")) : Infinity;
    if (wait >= stage.deadline - Date.now()) {
      if (response) return response;
      throw failure;
    }
    await response?.body?.cancel();
    await stage.sleep(wait, stage.signal);
  }
}

async function read(response: Response, limit: number): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw unavailable();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new InputError("A package source exceeded its response limit.");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel();
  }
}

export const json = async (
  url: string,
  options: RequestInit,
  stage: Stage,
  limit = 4 * 1024 * 1024,
) => read(await exchange(url, options, stage), limit);

function eligible(dependency: Dependency) {
  return (
    dependency.origin === "registry" &&
    packageName(dependency.packageName) &&
    dependency.resolved &&
    semver.valid(dependency.resolved)
  );
}

function versionDetails(manifest: unknown): VersionDetails {
  const fields =
    manifest !== null && typeof manifest === "object" ? (manifest as Record<string, unknown>) : {};
  // Not `string()`, which drops a message over 4,096 characters and so reads the version as not
  // deprecated: any non-blank message is a deprecation, kept as bounded plain text.
  const deprecated =
    typeof fields.deprecated === "string" && fields.deprecated.trim()
      ? plainMessage(fields.deprecated) || "Deprecated by its publisher."
      : null;
  const engines = fields.engines;
  const range =
    engines !== null && typeof engines === "object"
      ? (engines as Record<string, unknown>).node
      : undefined;
  let node: string | undefined;
  if (typeof range === "string" && range.length <= 100 && semver.validRange(range) !== null) {
    node = nodeRanges.get(range.trim()) ?? range.trim();
    if (nodeRanges.size > 5000) nodeRanges.clear();
    nodeRanges.set(node, node);
  }
  return {
    ...(deprecated ? { deprecated } : {}),
    ...(fields.hasInstallScript === true ? { hasInstallScript: true as const } : {}),
    ...(node ? { node } : {}),
  };
}

/** The resolved version's deprecation, and what its update candidate changes, from one metadata read. */
export function readSignals(
  details: Readonly<Record<string, VersionDetails>>,
  resolved: string,
  candidate: string | null,
): PackageSignals {
  const current = details[resolved];
  // An installed version the metadata does not list (unpublished, or newer than the copy read) is
  // unchecked: neither "not deprecated" nor a basis for "the candidate adds an install script".
  const deprecated = current ? (current.deprecated ?? null) : undefined;
  if (!candidate) return { deprecated, installScript: null, candidateDeprecated: null };
  const next = details[candidate];
  // A package manager can report a release newer than this metadata: say it was not checked.
  if (!next) return { deprecated, installScript: null, candidateDeprecated: undefined };
  return {
    deprecated,
    installScript: current
      ? next.hasInstallScript === true && current.hasInstallScript !== true
      : null,
    candidateDeprecated: next.deprecated ?? null,
    candidateNode: next.node ?? null,
  };
}

// ponytail: whole-document read bounded at 64 MiB (next's abbreviated metadata is ~25 MiB and
// grows with each canary); stream-parse the versions object if the largest packages approach it.
export const packageMetadataLimit = 64 * 1024 * 1024;

export async function publicPackageVersions(
  name: string,
  fetcher: typeof fetch = fetch,
  deadline = Date.now() + 90000,
  signal?: AbortSignal,
  cache: SourceCache = createSourceCache(),
) {
  if (!packageName(name)) throw new InputError("A public package identity is invalid.");
  const entry = await cache.packages(
    name,
    async (stale, sharedSignal) => {
      const response = await exchange(
        `https://registry.npmjs.org/${encodeURIComponent(name)}`,
        {
          headers: {
            Accept: "application/vnd.npm.install-v1+json",
            ...(stale?.etag ? { "If-None-Match": stale.etag } : {}),
          },
        },
        { fetcher, deadline, signal: sharedSignal, sleep: cache.sleep },
      );
      if (response.status === 304 && stale?.etag) {
        // The registry confirmed the stored metadata, which was validated when it was fetched.
        await response.body?.cancel();
        return { ...stale, checkedAt: Date.now() };
      }
      const metadata = object(await read(response, packageMetadataLimit));
      if (metadata.name !== name)
        throw new InputError("The package source returned another identity.");
      const published = object(metadata.versions);
      const latest = string(object(metadata["dist-tags"]).latest);
      if (!latest || !semver.valid(latest) || Object.keys(published).length > 50000)
        throw new InputError("The package source returned invalid versions.");
      const etag = response.headers.get("etag");
      return {
        latest,
        versions: Object.fromEntries(
          Object.entries(published).map(([version, manifest]) => [
            version,
            versionDetails(manifest),
          ]),
        ),
        etag: etag && entityTag.test(etag) ? etag : null,
        checkedAt: Date.now(),
      };
    },
    signal,
  );
  return {
    versions: Object.keys(entry.versions),
    latest: entry.latest,
    checkedAt: entry.checkedAt,
    details: entry.versions,
  };
}

/**
 * One batch of OSV querybatch questions: for each exact version asked about, the advisories OSV
 * lists for it with their `modified` times. A row cut short by a page marker is asked again with
 * that marker, alone with the other cut-short rows, until OSV sends none. Throws when an answer is
 * missing, malformed, or longer than the pages followed, so an incomplete answer is never read as
 * clean.
 */
async function advisoryBatch(
  batch: readonly { name: string; version: string }[],
  stage: Stage,
): Promise<{ id: string; modified: string | null }[][]> {
  const found = batch.map((): { id: string; modified: string | null }[] => []);
  let pending = batch.map((_, index): { index: number; token?: string } => ({ index }));
  // ponytail: ten pages a batch (OSV cuts at about 1,000 advisories a version or 3,000 a batch);
  // follow more if one batch ever needs them.
  for (let page = 0; pending.length; page++) {
    if (page === 10)
      throw new InputError("OSV returned more pages than are followed; coverage is incomplete.");
    const response = object(
      await json(
        "https://api.osv.dev/v1/querybatch",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            queries: pending.map(({ index, token }) => ({
              package: { name: batch[index]!.name, ecosystem: "npm" },
              version: batch[index]!.version,
              ...(token ? { page_token: token } : {}),
            })),
          }),
        },
        stage,
      ),
    );
    if (!Array.isArray(response.results) || response.results.length !== pending.length)
      throw new Error();
    const cut: typeof pending = [];
    response.results.forEach((raw: unknown, i: number) => {
      const row = object(raw);
      const { index } = pending[i]!;
      if (row.vulns !== undefined && !Array.isArray(row.vulns)) throw new Error();
      for (const v of (row.vulns ?? []) as unknown[]) {
        const vuln = object(v);
        const id = string(vuln.id);
        if (!id || !/^[A-Za-z0-9_-]{1,150}$/.test(id)) throw new Error();
        found[index]!.push({ id, modified: string(vuln.modified) });
      }
      if (row.next_page_token === undefined) return;
      const token = string(row.next_page_token);
      if (!token || token.length > 4096) throw new Error();
      cut.push({ index, token });
    });
    pending = cut;
  }
  return found;
}

/** A latest release above the compatible update: what "Include major updates" installs instead of it. */
export function newerLatest(
  dependency: Pick<Dependency, "availableVersion" | "latestVersion">,
): boolean {
  const { availableVersion, latestVersion } = dependency;
  return (
    !!availableVersion &&
    !!latestVersion &&
    semver.valid(availableVersion) !== null &&
    semver.valid(latestVersion) !== null &&
    semver.gt(latestVersion, availableVersion)
  );
}

/**
 * Asks OSV whether the version each update points to is itself affected by a known advisory, and
 * records the ids in that item's signals. Only public packages are passed in. A batch that fails
 * leaves its candidates without an answer: unchecked, never "none". An item marked `latest` is the
 * newer latest release of an item that has a candidate too. Returns the coverage note.
 */
export async function checkCandidateAdvisories(
  candidates: readonly { id: string; name: string; version: string; latest?: true }[],
  signals: Map<string, PackageSignals>,
  fetcher: typeof fetch,
  signal: AbortSignal | undefined,
  sleep: Sleep,
): Promise<string | null> {
  const key = (item: { name: string; version: string }) => `${item.name}@${item.version}`;
  const byKey = new Map<string, { id: string; name: string; version: string; latest?: true }[]>();
  for (const item of candidates) {
    const k = key(item);
    const group = byKey.get(k);
    if (group) group.push(item);
    else byKey.set(k, [item]);
  }
  const unique = [...byKey.values()].map((group) => group[0]!);
  if (!unique.length) return null;
  const batches: (typeof unique)[] = [];
  for (let offset = 0; offset < unique.length; offset += 100)
    batches.push(unique.slice(offset, offset + 100));
  const deadline = Date.now() + Math.max(90000, Math.ceil(batches.length / 4) * 12000 + 12000);
  let checked = 0;
  await inParallel(
    batches,
    async (batch) => {
      try {
        const answers = await advisoryBatch(batch, { fetcher, deadline, signal, sleep });
        for (let i = 0; i < batch.length; i++) {
          const ids = answers[i]!.map(({ id }) => id).slice(0, 200);
          for (const item of byKey.get(key(batch[i]!)) ?? [])
            signals.set(item.id, {
              // No metadata was read for this item: its other answers stay unchecked.
              ...(signals.get(item.id) ?? {
                deprecated: undefined,
                installScript: null,
                candidateDeprecated: undefined,
              }),
              [item.latest ? "latestAdvisories" : "candidateAdvisories"]: ids,
            });
        }
        checked += batch.length;
      } catch {
        // Unknown for this scan; the count below says how many were checked.
      }
    },
    signal,
  );
  return `Known advisories for update candidates (OSV): ${checked}/${unique.length} versions`;
}

/** One advisory of `name` at `version` from its OSV record; without the record only the ID is known. */
function advisoryOf(
  id: string,
  data: Record<string, unknown> | undefined,
  name: string,
  version: string,
): Advisory {
  let fixed: string | null = null;
  // OSV's malicious-package records (MAL-…) list no severity, and known malware is not "unknown".
  let severity: Advisory["severity"] = id.startsWith("MAL-") ? "critical" : "unknown";
  const severityValue = data
    ? string(object(data.database_specific ?? {}).severity)?.toLowerCase()
    : null;
  if (severityValue && ["low", "moderate", "high", "critical"].includes(severityValue))
    severity = severityValue as Advisory["severity"];
  if (data && Array.isArray(data.affected)) {
    const fixes: string[] = [];
    for (const raw of data.affected) {
      const affected = object(raw);
      const pkg = object(affected.package ?? {});
      if (pkg.ecosystem !== "npm" || pkg.name !== name || !Array.isArray(affected.ranges)) continue;
      for (const rawRange of affected.ranges) {
        const range = object(rawRange);
        if (range.type !== "SEMVER" || !Array.isArray(range.events)) continue;
        for (const rawEvent of range.events) {
          const candidate = string(object(rawEvent).fixed);
          if (candidate && semver.valid(candidate) && semver.gt(candidate, version))
            fixes.push(candidate);
        }
      }
    }
    // These are provider-listed fixed boundaries, not a claim that installing one resolves every advisory.
    fixed = fixes.sort(semver.compare)[0] ?? null;
  }
  return {
    id,
    summary: string(data?.summary) ?? `Known advisory ${id}`,
    severity,
    url: `https://osv.dev/vulnerability/${encodeURIComponent(id)}`,
    fixed,
    detailsUnavailable: !data,
    ...(data ? advisoryFacts(data, name) : {}),
  };
}

/**
 * What OSV lists for exact versions of public npm packages, asked once per name and version in
 * batches of 100. `found` holds every pair that was answered, keyed `name@version`, an empty list
 * when OSV lists nothing; `failed` holds the pairs whose batch could not be read. A pair in neither
 * was not asked (the scan stopped first). Unanswered is never clean.
 */
export async function lookupAdvisories(
  packages: readonly { name: string; version: string }[],
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  cache: SourceCache = createSourceCache(),
  onProgress?: (progress: LookupProgress) => void,
): Promise<{ found: Map<string, Advisory[]>; failed: Set<string>; errors: string[] }> {
  const stage = (deadline: number): Stage => ({ fetcher, deadline, signal, sleep: cache.sleep });
  const key = (item: { name: string; version: string }) => `${item.name}@${item.version}`;
  const unique = [...new Map(packages.map((item) => [key(item), item])).values()];
  const ids = new Map<string, string[]>();
  const failed = new Set<string>();
  const errors: string[] = [];
  // Each advisory id with the `modified` time that querybatch reported for it.
  const advisoryIds = new Map<string, string | null>();
  const advisoryBatches: (typeof unique)[] = [];
  for (let offset = 0; offset < unique.length; offset += 100)
    advisoryBatches.push(unique.slice(offset, offset + 100));
  const advisoryDeadline =
    Date.now() + Math.max(90000, Math.ceil(advisoryBatches.length / 4) * 12000 + 12000);
  let advisoryCompleted = 0;
  onProgress?.({ stage: "advisories", completed: 0, total: unique.length });
  await inParallel(
    advisoryBatches,
    async (batch) => {
      try {
        const answers = await advisoryBatch(batch, stage(advisoryDeadline));
        for (let i = 0; i < batch.length; i++)
          ids.set(
            key(batch[i]!),
            answers[i]!.map(({ id, modified }) => {
              if (!advisoryIds.has(id)) advisoryIds.set(id, modified);
              return id;
            }),
          );
      } catch {
        errors.push(
          "Known-advisory lookup failed or returned incomplete data; this is not a clean result.",
        );
        for (const item of batch) failed.add(key(item));
      } finally {
        advisoryCompleted += batch.length;
        onProgress?.({
          stage: "advisories",
          completed: advisoryCompleted,
          total: unique.length,
        });
      }
    },
    signal,
  );
  const details = new Map<string, Record<string, unknown>>();
  const detailIds = [...advisoryIds];
  const detailDeadline =
    Date.now() + Math.max(90000, Math.ceil(detailIds.length / 4) * 12000 + 12000);
  let detailCount = 0;
  onProgress?.({ stage: "advisory-details", completed: 0, total: detailIds.length });
  await inParallel(
    detailIds,
    async ([id, modified]) => {
      try {
        const load = async (sharedSignal: AbortSignal | undefined) =>
          object(
            await json(
              `https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`,
              {},
              { fetcher, deadline: detailDeadline, signal: sharedSignal, sleep: cache.sleep },
            ),
          );
        // OSV changes `modified` whenever it changes a record, so an id and its modified time
        // name one immutable version. Without a modified time the record is fetched every time.
        details.set(
          id,
          await (modified
            ? cache.advisories(
                `${id} ${modified}`,
                (_stale, sharedSignal) => load(sharedSignal),
                signal,
              )
            : load(signal)),
        );
      } catch {
        errors.push(
          "Some advisory details are unavailable; affected IDs are retained with unknown severity.",
        );
      } finally {
        onProgress?.({
          stage: "advisory-details",
          completed: ++detailCount,
          total: detailIds.length,
        });
      }
    },
    signal,
  );
  const found = new Map<string, Advisory[]>();
  for (const item of unique) {
    const listed = ids.get(key(item));
    if (listed)
      found.set(
        key(item),
        listed.map((id) => advisoryOf(id, details.get(id), item.name, item.version)),
      );
  }
  return { found, failed, errors };
}

export async function lookupDependencies(
  dependencies: readonly Dependency[],
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  onProgress?: (progress: LookupProgress) => void,
  nativeCheck?: (targets: readonly Dependency[]) => Promise<NativeVersions>,
  cache: SourceCache = createSourceCache(),
): Promise<LookupResult> {
  const result: Omit<LookupResult, "dependencies"> & { dependencies: CheckedDependency[] } = {
    dependencies: dependencies.map((d) => ({
      ...d,
      advisoryIds: [...d.advisoryIds],
      versionStatus: eligible(d) && d.role !== "transitive" ? "not-checked" : "unsupported",
    })),
    advisories: new Map(),
    coverage: [],
    errors: [],
    versionChecked: new Set(),
    signals: new Map(),
  };
  const candidates = result.dependencies.filter(eligible);
  const direct = candidates.filter((dep) => dep.role !== "transitive");
  const versionKey = (dep: CheckedDependency) => `${dep.packageName}@${dep.resolved}`;
  // Every direct name is read from npm metadata for deprecation and install-script flags, and to
  // compute versions and narrow any native package-manager check. Run it alongside OSV lookups.
  const directNames = [...new Set(direct.map((dep) => dep.packageName))];
  const versionDeadline =
    Date.now() + Math.max(90000, Math.ceil(directNames.length / 4) * 12000 + 12000);
  const metadataByName = new Map<string, Awaited<ReturnType<typeof publicPackageVersions>>>();
  const failedRegistryNames = new Set<string>();
  let versionCount = 0;
  onProgress?.({ stage: "versions", completed: 0, total: directNames.length });
  const [looked] = await Promise.all([
    lookupAdvisories(
      candidates.map((dep) => ({ name: dep.packageName, version: dep.resolved! })),
      fetcher,
      signal,
      cache,
      onProgress,
    ),
    inParallel(
      directNames,
      async (name) => {
        try {
          metadataByName.set(
            name,
            await publicPackageVersions(name, fetcher, versionDeadline, signal, cache),
          );
        } catch {
          failedRegistryNames.add(name);
        } finally {
          onProgress?.({ stage: "versions", completed: ++versionCount, total: directNames.length });
        }
      },
      signal,
    ),
  ]);
  result.errors.push(...looked.errors);
  for (const dep of candidates) {
    const advisories = looked.found.get(versionKey(dep));
    if (advisories) {
      dep.advisoryStatus = "checked";
      dep.advisoryIds = advisories.map((advisory) => advisory.id);
    } else if (looked.failed.has(versionKey(dep))) dep.advisoryStatus = "failed";
    // Unanswered: the IDs known before stay, without details.
    result.advisories.set(
      dep.id,
      advisories ??
        dep.advisoryIds.map((id) => advisoryOf(id, undefined, dep.packageName, dep.resolved!)),
    );
  }
  if (candidates.length)
    result.coverage.push(
      `OSV npm version queries: ${candidates.filter((d) => d.advisoryStatus === "checked").length}/${candidates.length} resolved dependency records`,
    );
  const registryVersions = new Map<
    string,
    { compatible: string | null; latest: string | null; validRange: boolean }
  >();
  for (const dep of direct) {
    const metadata = metadataByName.get(dep.packageName);
    if (!metadata) continue;
    const range = requestedRange(dep);
    const validRange = Boolean(range && semver.validRange(range));
    const compatible = validRange ? semver.maxSatisfying(metadata.versions, range!) : null;
    registryVersions.set(dep.id, {
      compatible: compatible && semver.gt(compatible, dep.resolved!) ? compatible : null,
      latest: semver.gt(metadata.latest, dep.resolved!) ? metadata.latest : null,
      validRange,
    });
  }
  // Narrow native package-manager outdated checks to records where the package manager can differ
  // from plain SemVer registry evaluation: in-range candidates, un-evaluable ranges (e.g. tags or
  // unresolved catalogs), or names whose registry read failed.
  const nativeTargets = direct.filter((dep) => {
    const preview = registryVersions.get(dep.id);
    return !preview || !preview.validRange || preview.compatible !== null;
  });
  const nativeCheckedIds = new Set<string>();
  if (nativeCheck && nativeTargets.length > 0 && !signal?.aborted) {
    const native = await nativeCheck(nativeTargets);
    result.coverage.push(...native.coverage);
    for (const dep of direct) {
      const versions = native.checked.get(dep.id);
      if (!versions) continue;
      dep.availableVersion =
        versions.compatible && semver.gt(versions.compatible, dep.resolved!)
          ? versions.compatible
          : null;
      dep.latestVersion = semver.gt(versions.latest, dep.resolved!) ? versions.latest : null;
      dep.versionSource = versions.source;
      dep.versionStatus = "checked";
      nativeCheckedIds.add(dep.id);
      result.versionChecked!.add(dep.id);
    }
  }
  const versionCandidates = direct.filter((dep) => !nativeCheckedIds.has(dep.id));
  const versionNames = new Set(versionCandidates.map((dep) => dep.packageName));
  for (const dep of versionCandidates) {
    const preview = registryVersions.get(dep.id);
    if (preview) {
      dep.availableVersion = preview.compatible;
      dep.latestVersion = preview.latest;
      dep.versionStatus = "checked";
      dep.versionSource = "npm registry";
      result.versionChecked!.add(dep.id);
    } else {
      dep.versionStatus = "failed";
    }
  }
  for (const dep of direct) {
    const metadata = metadataByName.get(dep.packageName);
    if (metadata)
      result.signals!.set(
        dep.id,
        readSignals(metadata.details, dep.resolved!, dep.availableVersion ?? dep.latestVersion),
      );
  }
  if ([...versionNames].some((name) => failedRegistryNames.has(name)))
    result.errors.push(
      "Public-registry version lookup failed; unavailable update evidence remains unknown.",
    );
  if (failedRegistryNames.size > 0)
    result.errors.push(
      "Deprecation and install-script checks failed for some packages; their previous results are kept and new ones are unknown.",
    );
  const checkedVersions = [...versionNames].filter((name) => metadataByName.has(name)).length;
  const checkedSignals = metadataByName.size;
  const candidateNote = await checkCandidateAdvisories(
    direct.flatMap((dep) => {
      const version = dep.availableVersion ?? dep.latestVersion;
      const about = { id: dep.id, name: dep.packageName };
      return version
        ? [
            { ...about, version },
            ...(newerLatest(dep)
              ? [{ ...about, version: dep.latestVersion!, latest: true as const }]
              : []),
          ]
        : [];
    }),
    result.signals!,
    fetcher,
    signal,
    cache.sleep,
  );
  if (candidateNote) result.coverage.push(candidateNote);
  if (versionNames.size)
    result.coverage.push(
      `Public npm registry version checks: ${checkedVersions}/${versionNames.size} unique direct package names, SemVer requested ranges and latest dist-tag`,
    );
  if (directNames.length)
    result.coverage.push(
      `Deprecation and install-script checks: ${checkedSignals}/${directNames.length} unique direct package names (npm registry metadata)`,
    );
  result.errors = [...new Set(result.errors)];
  if (signal?.aborted)
    throw new InputError("The scan stopped before public package checks finished.");
  return result;
}
