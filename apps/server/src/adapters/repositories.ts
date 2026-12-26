import { createHash } from "node:crypto";
import type { ProviderKind, Repository } from "@versionstead/contracts/application";
import { decodeRepositoryList } from "@versionstead/contracts/application";
import type { Finding, Project } from "@versionstead/contracts/monitoring";
import { isCve } from "./exploited.ts";
import {
  InputError,
  inspectProjectFiles,
  object,
  plainMessage,
  string,
  type ProjectInputs,
  type YamlParseCache,
} from "./projects.ts";
import { readSource, readSourceResponse, SourceHttpError } from "./source-http.ts";

const hosts = { github: "https://api.github.com", gitlab: "https://gitlab.com/api/v4" } as const;
const MAX_CACHED_COMMIT_INPUTS = 64;
const MAX_CACHED_COMMIT_ETAGS = 256;

// Scoped per fetcher so tests using custom fetchers remain completely isolated.
const commitEtagCaches = new WeakMap<typeof fetch, Map<string, { etag: string; commit: string }>>();
const commitInputsCaches = new WeakMap<typeof fetch, Map<string, ProjectInputs>>();

function getCache<V>(store: WeakMap<typeof fetch, Map<string, V>>, fetcher: typeof fetch) {
  let cache = store.get(fetcher);
  if (!cache) {
    cache = new Map();
    store.set(fetcher, cache);
  }
  return cache;
}

function putBounded<V>(map: Map<string, V>, key: string, value: V, maxEntries: number) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const tokenScope = (token: string) =>
  token ? createHash("sha256").update(token).digest("hex").slice(0, 16) : "anon";

const repositoryName = (name: string, kind: ProviderKind) =>
  /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/.test(name) &&
  name.split("/").every((part) => part !== "." && part !== "..") &&
  (kind !== "github" || name.split("/").length === 2);

/**
 * The folder inside a repository the owner typed, without the slashes around it; undefined for the
 * repository root. Anything that is not a plain folder path inside the repository throws.
 */
export function repositoryDirectory(input: string | undefined) {
  const directory = (input ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!directory) return undefined;
  if (
    directory.length > 300 ||
    /[\\\p{Cc}]/u.test(directory) ||
    directory.split("/").some((part) => part === "" || part === "." || part === "..")
  )
    throw new InputError("Invalid folder: give its path inside the repository, such as apps/web.");
  return directory;
}

export function providerHeaders(kind: ProviderKind, token: string): Record<string, string> {
  if (kind === "github") {
    return {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "X-GitHub-Api-Version": "2026-03-10",
    };
  }
  // GitLab REST v4 accepts both personal access tokens and glab OAuth2 access tokens on Bearer.
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export type NextLinkResult =
  | { kind: "none" }
  | { kind: "next"; path: string }
  | { kind: "invalid" };

/** Parses RFC 8288 `Link: <url>; rel="next"` (or unquoted `rel=next`), tolerating commas inside URLs,
 * and flags cross-origin or unparseable next links as `invalid` so pagination never truncates silently. */
export function parseNextLink(linkHeader: string | null, apiBase: string): NextLinkResult {
  if (!linkHeader) return { kind: "none" };
  const base = new URL(apiBase);
  const basePrefix = base.pathname.replace(/\/$/, "");
  for (const match of linkHeader.matchAll(/<([^>]+)>([^<]*)/g)) {
    const rawUrl = match[1]!;
    const params = match[2] ?? "";
    const relMatch = /;\s*rel\s*=\s*(?:"([^"]+)"|([^;\s,]+))/i.exec(params);
    if (!relMatch) continue;
    const relTokens = (relMatch[1] ?? relMatch[2] ?? "").toLowerCase().split(/\s+/);
    if (!relTokens.includes("next")) continue;
    try {
      const next = new URL(rawUrl);
      if (next.origin !== base.origin) return { kind: "invalid" };
      if (basePrefix && !next.pathname.startsWith(`${basePrefix}/`)) return { kind: "invalid" };
      return { kind: "next", path: `${next.pathname.slice(basePrefix.length)}${next.search}` };
    } catch {
      return { kind: "invalid" };
    }
  }
  return { kind: "none" };
}

async function json(
  kind: ProviderKind,
  token: string,
  path: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
  missing = false,
) {
  const text = await readSource(hosts[kind] + path, {
    headers: providerHeaders(kind, token),
    fetcher,
    ...(signal ? { signal } : {}),
    missing,
  });
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InputError("The provider returned malformed metadata.");
  }
}

export async function providerAccount(
  kind: ProviderKind,
  token: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  const value = object(await json(kind, token, "/user", fetcher, signal));
  const account = string(kind === "github" ? value.login : value.username);
  if (
    !account ||
    account.length > 200 ||
    Array.from(account).some((char) => char.charCodeAt(0) < 32)
  )
    throw new InputError("The provider returned an invalid account identity.");
  return account;
}

/** One repository as either provider describes it; null for an empty one, which has no commit to scan. */
function repositoryRow(kind: ProviderKind, raw: unknown): Repository | null {
  const row = object(raw);
  const id = String(row.id ?? "");
  const name = string(kind === "github" ? row.full_name : row.path_with_namespace);
  const branch = string(row.default_branch);
  if (!/^\d+$/.test(id) || !name || !repositoryName(name, kind)) {
    throw new InputError("The provider returned an invalid repository identity.");
  }
  if (!branch) return null;
  return {
    id,
    name,
    defaultBranch: branch,
    url: `https://${kind === "github" ? "github.com" : "gitlab.com"}/${name}`,
    private: kind === "github" ? row.private === true : row.visibility !== "public",
  };
}

/**
 * One repository by its owner/name, for a public repository the account is not a member of and so
 * never sees in its own list. Null when the provider shows no such repository to this account.
 */
export async function findRepository(
  kind: ProviderKind,
  token: string,
  name: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  if (name.length > 255 || !repositoryName(name, kind))
    throw new InputError("Enter the repository as owner/name.");
  // The name is letters, digits, dots, dashes and underscores between slashes, so it is safe in a path.
  const raw = await json(
    kind,
    token,
    kind === "github" ? `/repos/${name}` : `/projects/${encodeURIComponent(name)}`,
    fetcher,
    signal ? AbortSignal.any([AbortSignal.timeout(25000), signal]) : AbortSignal.timeout(25000),
    true,
  );
  if (raw === null) return null;
  const repository = repositoryRow(kind, raw);
  if (!repository)
    throw new InputError("This repository has no commits yet, so there is nothing to scan.");
  return repository;
}

export async function listRepositories(
  kind: ProviderKind,
  token: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  // shortcut: one listing reads for at most two minutes, add server-side search when accounts outgrow that.
  limit = 120_000,
) {
  const repositories: Repository[] = [];
  const deadline = Date.now() + limit;
  const tooLong = () =>
    new InputError(
      `Listing this account's repositories took too long (${repositories.length} read before the limit). Add a repository by its address with Git URL instead, or narrow what the token can read.`,
    );
  let page = 1;
  let nextPath: string | null =
    kind === "github"
      ? "/user/repos?per_page=100&page=1&sort=updated&affiliation=owner,collaborator,organization_member"
      : "/projects?membership=true&per_page=100&page=1&order_by=last_activity_at";

  while (nextPath !== null) {
    signal?.throwIfAborted();
    const left = deadline - Date.now();
    if (left <= 0) throw tooLong();
    // Each page has its own 25 seconds, so a large account is not cut off by the sum of its pages.
    const pageLimit = AbortSignal.timeout(Math.min(25000, left));
    const res = await readSourceResponse(hosts[kind] + nextPath, {
      headers: providerHeaders(kind, token),
      fetcher,
      signal: signal ? AbortSignal.any([pageLimit, signal]) : pageLimit,
    }).catch((cause: unknown) => {
      // A page cut short by the whole listing's limit is reported as that, not as a failed read.
      throw pageLimit.aborted && Date.now() >= deadline ? tooLong() : cause;
    });
    let value: unknown;
    try {
      value = JSON.parse(res.body ?? "");
    } catch {
      throw new InputError("The provider returned malformed metadata.");
    }
    if (!Array.isArray(value))
      throw new InputError("The provider returned an invalid repository list.");
    for (const raw of value) {
      const repository = repositoryRow(kind, raw);
      if (repository) repositories.push(repository);
    }
    const linkNext = parseNextLink(res.link, hosts[kind]);
    if (linkNext.kind === "invalid") {
      throw new InputError("The provider returned an invalid pagination link.");
    }
    if (linkNext.kind === "next") {
      page++;
      nextPath = linkNext.path;
    } else if (res.link !== null) {
      // A Link header was present with no rel="next", so this is the last page.
      return decodeRepositoryList(repositories);
    } else if (value.length < 100) {
      return decodeRepositoryList(repositories);
    } else {
      page++;
      nextPath =
        kind === "github"
          ? `/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`
          : `/projects?membership=true&per_page=100&page=${page}&order_by=last_activity_at`;
    }
    // ponytail: repository discovery is bounded at 10,000 entries; add paged server-side search if an owner exceeds it.
    if (page > 100 || repositories.length >= 10_000)
      throw new InputError(
        "Repository discovery exceeds 10,000 entries; narrow provider access before connecting.",
      );
  }
  return decodeRepositoryList(repositories);
}

/** One open alert the repository's provider reports: its advisory, the package and the manifest it names. */
export type ProviderAlert = {
  /** The ID the advisory is filed under (GHSA), then its CVE number when it has one. */
  id: string;
  aliases: string[];
  /** The provider's name for the package manager, such as npm, pip or maven. */
  ecosystem: string;
  packageName: string;
  manifestPath: string;
  severity: Finding["severity"];
  summary: string;
  fixed: string | null;
  /** The affected versions as the provider writes them; it does not say which one is installed. */
  range: string | null;
  published?: string;
  modified?: string;
  cvss?: { vector: string; score?: number };
  developmentOnly?: boolean;
};
/** `alerts` is null when they were not read, and `note` then says why: unread is never none. */
export type ProviderAlerts = {
  source: string;
  note: string | null;
  alerts: ProviderAlert[] | null;
};

const dependabot = "GitHub Dependabot alerts";
const severities: Record<string, Finding["severity"]> = {
  low: "low",
  medium: "moderate",
  high: "high",
  critical: "critical",
};
/** One line of provider text within a length, or null. */
const line = (value: unknown, limit: number) => {
  const text = string(value);
  return text && text.length <= limit && !/\p{Cc}/u.test(text) ? text : null;
};
const moment = (value: unknown) => {
  const text = line(value, 40);
  return text && Number.isFinite(Date.parse(text)) ? text : undefined;
};

/** One row of GitHub's alert list; null when it is no longer open. A row in another shape throws. */
function dependabotAlert(raw: unknown): ProviderAlert | null {
  const row = object(raw);
  if (row.state !== "open") return null;
  const dependency = object(row.dependency);
  const pkg = object(dependency.package);
  const advisory = object(row.security_advisory);
  const vulnerability = object(row.security_vulnerability);
  const ecosystem = line(pkg.ecosystem, 30);
  const packageName = line(pkg.name, 214);
  const manifestPath = line(dependency.manifest_path, 300);
  const id = line(advisory.ghsa_id, 30);
  if (
    !ecosystem ||
    !/^[a-z0-9_-]+$/i.test(ecosystem) ||
    !packageName ||
    !manifestPath ||
    !id ||
    !/^GHSA(-[a-z0-9]{4}){3}$/i.test(id)
  )
    throw new InputError("The provider returned a malformed alert.");
  const cve = string(advisory.cve_id);
  const scores = advisory.cvss_severities ? object(advisory.cvss_severities) : {};
  const v3 = scores.cvss_v3 ? object(scores.cvss_v3) : {};
  const v4 = scores.cvss_v4 ? object(scores.cvss_v4) : {};
  const vector = line(v3.vector_string, 200) ?? line(v4.vector_string, 200);
  const published = moment(advisory.published_at);
  const modified = moment(advisory.updated_at);
  return {
    id,
    aliases: cve && isCve(cve) ? [cve] : [],
    ecosystem: ecosystem.toLowerCase(),
    packageName,
    manifestPath,
    severity:
      severities[String(vulnerability.severity)] ??
      severities[String(advisory.severity)] ??
      "unknown",
    summary: plainMessage(string(advisory.summary) ?? "") || "No summary given.",
    fixed: vulnerability.first_patched_version
      ? line(object(vulnerability.first_patched_version).identifier, 100)
      : null,
    range: line(vulnerability.vulnerable_version_range, 200),
    ...(published ? { published } : {}),
    ...(modified ? { modified } : {}),
    ...(vector
      ? {
          cvss: {
            vector,
            // The base score where it is version 3, as an OSV record gives it.
            ...(line(v3.vector_string, 200) && typeof v3.score === "number" && v3.score > 0
              ? { score: v3.score }
              : {}),
          },
        }
      : {}),
    ...(dependency.scope === "development"
      ? { developmentOnly: true }
      : dependency.scope === "runtime"
        ? { developmentOnly: false }
        : {}),
  };
}

/**
 * The open alerts a repository's provider holds for it, as a second source beside OSV: GitHub's
 * Dependabot alerts, which also cover package managers this app does not parse. Read with the
 * connection's token and never written to. Anything but a full answer is "not checked" with the
 * reason: a token that may not read them, alerts turned off, an outage, an answer in another shape.
 * GitLab's vulnerability findings are not read: its REST API for them is Ultimate-only and marked
 * deprecated and unstable.
 */
export async function repositoryAlerts(
  source: Pick<NonNullable<Project["repository"]>, "provider" | "name">,
  token: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ProviderAlerts> {
  if (source.provider !== "github")
    return {
      source: "GitLab vulnerability findings",
      note: "GitLab vulnerability findings are not checked: Versionstead does not read them yet.",
      alerts: null,
    };
  signal?.throwIfAborted();
  try {
    if (!repositoryName(source.name, "github"))
      throw new InputError("Invalid selected repository identity.");
    const alerts: ProviderAlert[] = [];
    let path: string | null = `/repos/${source.name}/dependabot/alerts?state=open&per_page=100`;
    for (let page = 0; path !== null; page++) {
      // shortcut: 1,000 open alerts (10 pages) at most, more reads as not checked; raise the bound
      // if a repository ever has more.
      if (page === 10) throw new InputError("The repository has more than 1,000 open alerts.");
      const response = await readSourceResponse(hosts.github + path, {
        headers: providerHeaders("github", token),
        fetcher,
        ...(signal ? { signal } : {}),
        limit: 8 * 1024 * 1024,
      });
      const rows: unknown = JSON.parse(response.body ?? "");
      if (!Array.isArray(rows))
        throw new InputError("The provider returned an invalid alert list.");
      for (const raw of rows) {
        const alert = dependabotAlert(raw);
        if (alert) alerts.push(alert);
      }
      const next = parseNextLink(response.link, hosts.github);
      if (next.kind === "invalid")
        throw new InputError("The provider returned an invalid pagination link.");
      path = next.kind === "next" ? next.path : null;
    }
    return { source: dependabot, note: null, alerts };
  } catch (error) {
    // A stopped scan stops here too.
    signal?.throwIfAborted();
    const status = error instanceof SourceHttpError ? error.httpStatus : null;
    const reason =
      error instanceof SourceHttpError && error.rateLimited
        ? "GitHub's rate limit was reached"
        : status === 401 || status === 403 || status === 404
          ? "the connection may not read them, or Dependabot alerts are off for this repository"
          : "GitHub could not be reached, or its answer could not be read";
    return { source: dependabot, note: `${dependabot} were not checked: ${reason}.`, alerts: null };
  }
}

/** Whether a saved folder is one `repositoryDirectory` would have written. */
function storedDirectory(directory: string) {
  try {
    return repositoryDirectory(directory) === directory;
  } catch {
    return false;
  }
}

export async function inspectRepository(
  project: Project,
  token: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  ownerScopes: readonly string[] = [],
  yamlCache?: YamlParseCache,
) {
  const inputs = await repositoryInputs(project, token, fetcher, signal, ownerScopes, yamlCache);
  // Alerts change without a commit, so every scan reads them, outside the commit cache.
  const alerts = await repositoryAlerts(project.repository!, token, fetcher, signal);
  const directory = project.repository!.directory;
  inputs.providerAlerts = alerts;
  // The provider reports the whole repository; another folder's alerts belong to another project.
  if (directory && alerts.alerts) {
    inputs.providerAlerts = {
      ...alerts,
      alerts: alerts.alerts.filter((alert) => alert.manifestPath.startsWith(`${directory}/`)),
    };
    inputs.coverage.push(`${alerts.source} are listed only for files in the folder ${directory}.`);
  }
  return inputs;
}

async function repositoryInputs(
  project: Project,
  token: string,
  fetcher: typeof fetch,
  signal: AbortSignal | undefined,
  ownerScopes: readonly string[],
  yamlCache?: YamlParseCache,
) {
  const source = project.repository;
  if (
    !source ||
    !repositoryName(source.name, source.provider) ||
    !/^\d+$/.test(source.repositoryId) ||
    !source.ref ||
    source.ref.length > 200 ||
    Array.from(source.ref).some((char) => char.charCodeAt(0) < 32) ||
    (source.directory !== undefined && !storedDirectory(source.directory))
  )
    throw new InputError("Invalid selected repository identity.");
  const folder = source.directory ? `${source.directory}/` : "";
  const base =
    source.provider === "github"
      ? `/repos/${source.name}`
      : `/projects/${encodeURIComponent(source.repositoryId)}`;
  const commitPath = `${base}/${source.provider === "github" ? "commits" : "repository/commits"}/${encodeURIComponent(source.ref)}`;
  const etagCache = getCache(commitEtagCaches, fetcher);
  const etagKey = `${source.provider}:${tokenScope(token)}:${commitPath}`;
  const cachedEtag = etagCache.get(etagKey);

  const commitResponse = await readSourceResponse(hosts[source.provider] + commitPath, {
    headers: providerHeaders(source.provider, token),
    fetcher,
    ...(signal ? { signal } : {}),
    ...(cachedEtag ? { etag: cachedEtag.etag } : {}),
  });

  let commit: string | null;
  if (commitResponse.notModified && cachedEtag) {
    commit = cachedEtag.commit;
  } else {
    let resolved: Record<string, unknown>;
    try {
      resolved = object(JSON.parse(commitResponse.body ?? ""));
    } catch {
      throw new InputError("The provider returned malformed metadata.");
    }
    commit = string(source.provider === "github" ? resolved.sha : resolved.id);
    if (!commit || !/^[a-f0-9]{40,64}$/.test(commit))
      throw new InputError("The provider returned an invalid commit identity.");
    if (commitResponse.etag) {
      putBounded(
        etagCache,
        etagKey,
        { etag: commitResponse.etag, commit },
        MAX_CACHED_COMMIT_ETAGS,
      );
    }
  }

  // Commits are immutable: when the project already holds this exact commit and the token is unchanged,
  // reuse its parsed inputs without re-downloading manifests/lockfiles.
  const inputsCache = getCache(commitInputsCaches, fetcher);
  // The owner's private scopes change what the same commit may ask public sources about.
  const inputsKey = `${source.provider}:${tokenScope(token)}:${source.repositoryId}:${commit}:${[...ownerScopes].sort().join(",")}:${folder}`;
  if (source.commit === commit) {
    const cachedInputs = inputsCache.get(inputsKey);
    if (cachedInputs) {
      return structuredClone(cachedInputs);
    }
  }

  const inputs = await inspectProjectFiles(
    async (file, limit = 10 * 1024 * 1024) => {
      const name = folder + file;
      if (
        name.startsWith("/") ||
        name.includes("\\") ||
        name.includes("\0") ||
        name.split("/").some((p) => p === ".." || p === "" || p === ".") ||
        !(
          /(^|\/)package\.json$/.test(file) ||
          [
            "package-lock.json",
            "pnpm-lock.yaml",
            "bun.lock",
            "yarn.lock",
            ".yarnrc.yml",
            ".yarnrc",
            "bunfig.toml",
            ".npmrc",
            ".nvmrc",
            ".node-version",
            ".tool-versions",
          ].includes(file)
        )
      )
        throw new InputError("A repository input path is unsupported.");
      if (source.provider === "github") {
        return readSource(
          hosts.github +
            `${base}/contents/${name.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`,
          {
            headers: {
              ...providerHeaders("github", token),
              Accept: "application/vnd.github.raw+json",
            },
            fetcher,
            ...(signal ? { signal } : {}),
            limit,
            missing: true,
          },
        );
      }
      const raw = await json(
        "gitlab",
        token,
        `${base}/repository/files/${encodeURIComponent(name)}?ref=${commit}`,
        fetcher,
        signal,
        true,
      );
      if (raw === null) return null;
      const data = object(raw);
      if (
        data.encoding !== "base64" ||
        typeof data.content !== "string" ||
        data.content.length > Math.ceil(limit / 3) * 4 + 100
      )
        throw new InputError("A repository file exceeds its supported size or encoding.");
      const bytes = Buffer.from(data.content, "base64");
      if (
        bytes.length > limit ||
        data.file_path !== name ||
        (data.commit_id !== undefined && data.commit_id !== commit)
      )
        throw new InputError("A repository file has incomplete or mismatched commit evidence.");
      return bytes.toString("utf8");
    },
    signal,
    ownerScopes,
    yamlCache,
  );
  inputs.repositoryCommit = commit;
  inputs.coverage.unshift(
    `${source.provider === "github" ? "GitHub" : "GitLab"} read-only repository files at commit ${commit}${
      source.directory ? `, in the folder ${source.directory}` : ""
    }`,
  );
  if (inputs.errors.length === 0) {
    putBounded(inputsCache, inputsKey, structuredClone(inputs), MAX_CACHED_COMMIT_INPUTS);
  }
  return inputs;
}
