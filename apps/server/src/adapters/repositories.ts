import { createHash } from "node:crypto";
import type { ProviderKind, Repository } from "@versionstead/contracts/application";
import { decodeRepositoryList } from "@versionstead/contracts/application";
import type { Project } from "@versionstead/contracts/monitoring";
import { InputError, inspectProjectFiles, object, string, type ProjectInputs } from "./projects.ts";
import { readSource, readSourceResponse } from "./source-http.ts";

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

export async function listRepositories(
  kind: ProviderKind,
  token: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  const repositories: Repository[] = [];
  const discoverySignal = AbortSignal.any([
    AbortSignal.timeout(25000),
    ...(signal ? [signal] : []),
  ]);
  let page = 1;
  let nextPath: string | null =
    kind === "github"
      ? "/user/repos?per_page=100&page=1&sort=updated&affiliation=owner,collaborator,organization_member"
      : "/projects?membership=true&per_page=100&page=1&order_by=last_activity_at";

  while (nextPath !== null) {
    discoverySignal.throwIfAborted();
    const res = await readSourceResponse(hosts[kind] + nextPath, {
      headers: providerHeaders(kind, token),
      fetcher,
      signal: discoverySignal,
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
      const row = object(raw);
      const id = String(row.id ?? "");
      const name = string(kind === "github" ? row.full_name : row.path_with_namespace);
      const branch = string(row.default_branch);
      if (!/^\d+$/.test(id) || !name || !repositoryName(name, kind)) {
        throw new InputError("The provider returned an invalid repository identity.");
      }
      if (!branch) continue; // Empty repositories have no commit to scan.
      repositories.push({
        id,
        name,
        defaultBranch: branch,
        url: `https://${kind === "github" ? "github.com" : "gitlab.com"}/${name}`,
        private: kind === "github" ? row.private === true : row.visibility !== "public",
      });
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

export async function inspectRepository(
  project: Project,
  token: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  ownerScopes: readonly string[] = [],
) {
  const source = project.repository;
  if (
    !source ||
    !repositoryName(source.name, source.provider) ||
    !/^\d+$/.test(source.repositoryId) ||
    !source.ref ||
    source.ref.length > 200 ||
    Array.from(source.ref).some((char) => char.charCodeAt(0) < 32)
  )
    throw new InputError("Invalid selected repository identity.");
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
  const inputsKey = `${source.provider}:${tokenScope(token)}:${source.repositoryId}:${commit}:${[...ownerScopes].sort().join(",")}`;
  if (source.commit === commit) {
    const cachedInputs = inputsCache.get(inputsKey);
    if (cachedInputs) {
      return structuredClone(cachedInputs);
    }
  }

  const inputs = await inspectProjectFiles(
    async (name, limit = 10 * 1024 * 1024) => {
      if (
        name.startsWith("/") ||
        name.includes("\\") ||
        name.includes("\0") ||
        name.split("/").some((p) => p === ".." || p === "" || p === ".") ||
        !(
          /(^|\/)package\.json$/.test(name) ||
          [
            "package-lock.json",
            "pnpm-lock.yaml",
            "bun.lock",
            "bunfig.toml",
            ".npmrc",
            ".nvmrc",
            ".node-version",
          ].includes(name)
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
  );
  inputs.repositoryCommit = commit;
  inputs.coverage.unshift(
    `${source.provider === "github" ? "GitHub" : "GitLab"} read-only repository files at commit ${commit}`,
  );
  if (inputs.errors.length === 0) {
    putBounded(inputsCache, inputsKey, structuredClone(inputs), MAX_CACHED_COMMIT_INPUTS);
  }
  return inputs;
}
