import assert from "node:assert/strict";
import test from "node:test";
import {
  clearSourceRateLimits,
  parseRetryAfterMs,
  readSourceResponse,
  SourceHttpError,
} from "../dist/adapters/source-http.js";
import {
  inspectRepository,
  listRepositories,
  parseNextLink,
} from "../dist/adapters/repositories.js";

test("readSourceResponse follows bounded same-origin redirects and blocks cross-origin redirects", async () => {
  const seen: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith("/old")) {
      return new Response(null, {
        status: 301,
        headers: { Location: "/new" },
      });
    }
    if (url.endsWith("/evil")) {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://attacker.example/steal" },
      });
    }
    return new Response('{"ok":true}', { status: 200 });
  };
  const ok = await readSourceResponse("https://api.github.com/old", {
    headers: { Authorization: "Bearer secret" },
    fetcher,
  });
  assert.equal(ok.body, '{"ok":true}');
  assert.deepEqual(seen, ["https://api.github.com/old", "https://api.github.com/new"]);

  await assert.rejects(
    readSourceResponse("https://api.github.com/evil", {
      headers: { Authorization: "Bearer secret" },
      fetcher,
    }),
    (error) => error instanceof SourceHttpError && /unsupported location/.test(error.message),
  );
  // Cross-origin target was never fetched.
  assert.equal(
    seen.some((u) => u.includes("attacker.example")),
    false,
  );
});

test("readSourceResponse scopes cooldowns per (origin, credential), handles 503 Retry-After, and retries plain 503 once", async () => {
  let calls = 0;
  const retryFetcher: typeof fetch = async () => {
    calls++;
    if (calls === 1) return new Response("unavailable", { status: 503 });
    return new Response("ok", { status: 200 });
  };
  const recovered = await readSourceResponse("https://api.github.com/ping", {
    fetcher: retryFetcher,
  });
  assert.equal(recovered.body, "ok");
  assert.equal(calls, 2);

  // 503 with Retry-After starts a cooldown without blind retry.
  let retryAfterCalls = 0;
  const retryAfter503Fetcher: typeof fetch = async () => {
    retryAfterCalls++;
    return new Response("busy", { status: 503, headers: { "Retry-After": "90" } });
  };
  await assert.rejects(
    readSourceResponse("https://api.github.com/busy", { fetcher: retryAfter503Fetcher }),
    (error) =>
      error instanceof SourceHttpError &&
      error.rateLimited === true &&
      error.retryAfterMs === 90_000,
  );
  assert.equal(retryAfterCalls, 1);

  // Anonymous rate limit must NOT block authenticated requests, and a new token gets a fresh bucket.
  let anonCalls = 0;
  let authCalls = 0;
  const scopedFetcher: typeof fetch = async (_input, init) => {
    const auth = new Headers(init?.headers).get("authorization");
    if (!auth) {
      anonCalls++;
      return new Response("rate limited", {
        status: 403,
        headers: { "X-RateLimit-Remaining": "0", "Retry-After": "120" },
      });
    }
    authCalls++;
    return new Response('{"ok":true}', { status: 200 });
  };
  await assert.rejects(
    readSourceResponse("https://api.github.com/releases/latest", { fetcher: scopedFetcher }),
    (error) =>
      error instanceof SourceHttpError &&
      error.rateLimited === true &&
      error.retryAfterMs === 120_000,
  );
  // Second anonymous request hits cooldown without calling fetch.
  await assert.rejects(
    readSourceResponse("https://api.github.com/releases/latest", { fetcher: scopedFetcher }),
    (error) => error instanceof SourceHttpError && error.rateLimited === true,
  );
  assert.equal(anonCalls, 1);
  // Authenticated request to the same origin succeeds immediately.
  const authed = await readSourceResponse("https://api.github.com/user", {
    headers: { Authorization: "Bearer fresh-token" },
    fetcher: scopedFetcher,
  });
  assert.equal(authed.body, '{"ok":true}');
  assert.equal(authCalls, 1);
  clearSourceRateLimits(scopedFetcher);

  assert.equal(parseRetryAfterMs(new Headers({ "Retry-After": "45" })), 45_000);
});

test("parseNextLink handles quoted/unquoted rel=next, commas inside URLs, and rejects cross-origin links", async () => {
  assert.deepEqual(
    parseNextLink(
      '<https://api.github.com/user/repos?affiliation=owner,collaborator&page=2>; rel="next", <https://api.github.com/user/repos?page=3>; rel="last"',
      "https://api.github.com",
    ),
    { kind: "next", path: "/user/repos?affiliation=owner,collaborator&page=2" },
  );
  assert.deepEqual(
    parseNextLink("<https://api.github.com/user/repos?page=2>; rel=next", "https://api.github.com"),
    { kind: "next", path: "/user/repos?page=2" },
  );
  assert.deepEqual(
    parseNextLink('<https://evil.example/user/repos?page=2>; rel="next"', "https://api.github.com"),
    { kind: "invalid" },
  );

  // Valid Link pagination reads all pages.
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.get("cursor") === "p2") {
      return new Response(
        JSON.stringify([
          { id: 2, full_name: "owner/good-two", default_branch: "main", private: true },
        ]),
        {
          status: 200,
          headers: { Link: '<https://api.github.com/user/repos?page=1>; rel="prev"' },
        },
      );
    }
    return new Response(
      JSON.stringify([
        { id: 1, full_name: "owner/good-one", default_branch: "main", private: false },
      ]),
      {
        status: 200,
        headers: { Link: '<https://api.github.com/user/repos?cursor=p2>; rel="next"' },
      },
    );
  };
  const repos = await listRepositories("github", "tok", fetcher);
  assert.deepEqual(
    repos.map((r) => r.name),
    ["owner/good-one", "owner/good-two"],
  );

  // Cross-origin next link throws instead of silently truncating.
  const evilLinkFetcher: typeof fetch = async () =>
    new Response(
      JSON.stringify([{ id: 1, full_name: "owner/one", default_branch: "main", private: false }]),
      {
        status: 200,
        headers: { Link: '<https://evil.example/user/repos?page=2>; rel="next"' },
      },
    );
  await assert.rejects(
    listRepositories("github", "tok", evilLinkFetcher),
    /invalid pagination link/,
  );

  // Malformed row rejects explicitly instead of silently disappearing.
  const badRowFetcher: typeof fetch = async () =>
    new Response(
      JSON.stringify([
        { id: 1, full_name: "owner/good", default_branch: "main", private: false },
        { id: "bad", full_name: "../../escape", default_branch: "main", private: false },
      ]),
      { status: 200 },
    );
  await assert.rejects(
    listRepositories("github", "tok", badRowFetcher),
    /invalid repository identity/,
  );

  // Link pagination still enforces the 100-page ceiling.
  let linkPage = 1;
  const endlessFetcher: typeof fetch = async () => {
    const id = linkPage++;
    return new Response(
      JSON.stringify([
        { id, full_name: `owner/repo-${id}`, default_branch: "main", private: false },
      ]),
      {
        status: 200,
        headers: { Link: `<https://api.github.com/user/repos?cursor=${linkPage}>; rel="next"` },
      },
    );
  };
  await assert.rejects(listRepositories("github", "tok", endlessFetcher), /10,000 entries/);
  assert.equal(linkPage, 101);
});

test("inspectRepository uses commit ETag 304 and immutable commit cache to skip re-downloading manifests", async () => {
  const sha = "a".repeat(40);
  let commitRequests = 0;
  let contentRequests = 0;
  let alertRequests = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    // Alerts change without a commit, so they are no part of what the commit cache saves.
    if (url.includes("/dependabot/alerts")) {
      alertRequests++;
      return Response.json([]);
    }
    if (url.includes("/commits/")) {
      commitRequests++;
      if (headers.get("if-none-match") === '"commit-etag-1"') {
        return new Response(null, { status: 304, headers: { ETag: '"commit-etag-1"' } });
      }
      return new Response(JSON.stringify({ sha }), {
        status: 200,
        headers: { ETag: '"commit-etag-1"' },
      });
    }
    contentRequests++;
    if (url.includes("/contents/package.json")) {
      return new Response(
        JSON.stringify({ name: "demo", version: "1.0.0", dependencies: { lodash: "^4.17.21" } }),
        { status: 200 },
      );
    }
    if (url.includes("/contents/package-lock.json")) {
      return new Response(
        JSON.stringify({
          name: "demo",
          lockfileVersion: 3,
          packages: {
            "": { dependencies: { lodash: "^4.17.21" } },
            "node_modules/lodash": { version: "4.17.21" },
          },
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };
  const project = {
    id: "p1",
    name: "owner/demo",
    path: "https://github.com/owner/demo",
    mode: "maintained",
    packageManager: "npm",
    manifestPath: null,
    lockfilePath: null,
    evidence: {
      status: "not-scanned",
      lastAttempt: null,
      lastSuccess: null,
      coverage: [],
      errors: [],
    },
    dependencies: [],
    createdAt: "2026-12-19T00:00:00.000Z",
    repository: {
      provider: "github",
      repositoryId: "1",
      name: "owner/demo",
      ref: "main",
      commit: null,
      url: "https://github.com/owner/demo",
    },
  } as any;

  const first = await inspectRepository(project, "tok", fetcher);
  assert.equal(first.repositoryCommit, sha);
  assert.equal(first.dependencies.length, 1);
  const firstContents = contentRequests;
  assert.ok(firstContents > 0);

  // Second scan against unchanged commit (with project.repository.commit recorded) gets 304 and performs 0 file-content downloads.
  project.repository.commit = first.repositoryCommit;
  const second = await inspectRepository(project, "tok", fetcher);
  assert.equal(second.repositoryCommit, sha);
  assert.equal(second.dependencies.length, 1);
  assert.equal(commitRequests, 2);
  assert.equal(contentRequests, firstContents);
  assert.equal(alertRequests, 2, "Each scan reads the repository's alerts again");
  assert.deepEqual(second.providerAlerts, {
    source: "GitHub Dependabot alerts",
    note: null,
    alerts: [],
  });
});
