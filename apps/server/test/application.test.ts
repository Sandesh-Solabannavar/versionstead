import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { cp, mkdtemp, rm, readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { connect as connectTcp, type AddressInfo } from "node:net";
import { connect as connectTls } from "node:tls";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as Schema from "effect/Schema";
import { MonitoringSnapshot, type Project } from "@versionstead/contracts/monitoring";
import { InputError, MonitoringCoordinator } from "../dist/monitoring.js";
import { ApplicationService } from "../dist/application.js";
import { startServer } from "../dist/server.js";
import {
  listRepositories,
  providerAccount,
  inspectRepository,
} from "../dist/adapters/repositories.js";
import {
  createPeerCertificate,
  peerRequest,
  PeerRequestError,
  peerOrigin,
  evidenceDigest,
  sharedEvidence,
} from "../dist/adapters/paired-computers.js";
import {
  decodeApplicationSnapshot,
  decodeComputerSnapshot,
  parsePairingInvitation,
  type ApplicationSnapshot,
  type ConnectedComputer,
} from "@versionstead/contracts/application";
import type { Status } from "@versionstead/contracts/status";
import { runTool, toolExecutable, inspectGit } from "../dist/adapters/development-tools.js";
import { runKeychain, type CredentialOptions } from "../dist/adapters/keychain.js";
import { fakeKeyring, fakeSecurity, keyringSkip, testCredentials } from "./credentials.ts";

// The saved application state that `readApplication()` returns (StoredApplication in src/application.ts).
type StoredApplication = {
  providers: ApplicationSnapshot["providers"];
  computers: (ConnectedComputer & { snapshot: MonitoringSnapshot | null })[];
  sharing: ApplicationSnapshot["sharing"];
  secrets: { key: string; encrypted: string }[];
};

const sha = "a".repeat(40);
const files = {
  "package.json": JSON.stringify({
    name: "read-only-fixture",
    scripts: { install: "never-execute" },
    dependencies: { example: "^1.0.0" },
  }),
  "package-lock.json": JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { example: "^1.0.0" } },
      "node_modules/example": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
      },
    },
  }),
};
const response = (value) =>
  new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
function providerFixture() {
  const requests = [];
  let failFiles = false;
  let failAuth = false;
  let holdAuth = null;
  let release = null;
  const fetcher = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    requests.push({ url: url.href, headers: init.headers });
    assert(["api.github.com", "gitlab.com"].includes(url.hostname));
    assert.equal(init.redirect, "manual");
    const kind = url.hostname === "api.github.com" ? "github" : "gitlab";
    // A second account of the same provider: its own name and its own repositories.
    const second =
      (init.headers as Record<string, string>)?.Authorization === "Bearer second-token";
    if (url.pathname.endsWith("/user")) {
      if (holdAuth && kind === "github") await holdAuth;
      if (failAuth) return new Response("denied", { status: 401 });
      const owner = second ? "second-owner" : "fixture-owner";
      return response(kind === "github" ? { login: owner } : { username: owner });
    }
    if (second && (url.pathname.endsWith("/user/repos") || url.pathname === "/api/v4/projects"))
      return response([
        kind === "github"
          ? { id: 9, full_name: "second/repo-9", default_branch: "main", private: true }
          : {
              id: 9,
              path_with_namespace: "second/repo-9",
              default_branch: "main",
              visibility: "private",
            },
      ]);
    if (url.pathname.endsWith("/user/repos"))
      return response(
        [1, 2].map((id) => ({
          id,
          full_name: `fixture/repo-${id}`,
          default_branch: "main",
          private: true,
        })),
      );
    if (url.pathname === "/api/v4/projects")
      return response([
        {
          id: 1,
          path_with_namespace: "fixture/repo-1",
          default_branch: "main",
          visibility: "private",
        },
      ]);
    // One repository by name: public ones the account is not a member of, and one that is hidden.
    const named =
      kind === "github"
        ? /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname)?.[1]
        : /^\/api\/v4\/projects\/([^/]+)$/.exec(url.pathname)?.[1];
    if (named) {
      // The provider matches names without regard to case and answers with the one it keeps.
      const name = decodeURIComponent(named).toLowerCase();
      if (name === "public/empty")
        return response(
          kind === "github"
            ? { id: 78, full_name: name, default_branch: null, private: false }
            : { id: 78, path_with_namespace: name, default_branch: null, visibility: "public" },
        );
      if (!name.startsWith("public/")) return new Response("", { status: 404 });
      return response(
        kind === "github"
          ? { id: 77, full_name: name, default_branch: "trunk", private: false }
          : { id: 77, path_with_namespace: name, default_branch: "trunk", visibility: "public" },
      );
    }
    if (url.pathname.endsWith("/releases/latest"))
      return release ? response(release) : new Response("", { status: 404 });
    if (url.pathname.includes("/commits/")) {
      if (failFiles) return new Response("denied", { status: 403 });
      return response(kind === "github" ? { sha } : { id: sha });
    }
    if (url.pathname.includes("/contents/") || url.pathname.includes("/repository/files/")) {
      assert.equal(
        url.searchParams.get("ref"),
        sha,
        "Every file must be read at the resolved immutable commit",
      );
      if (failFiles) return new Response("denied", { status: 403 });
      const name = decodeURIComponent(
        url.pathname.split(kind === "github" ? "/contents/" : "/repository/files/")[1],
      );
      const content = files[name];
      if (!content) return new Response("", { status: 404 });
      return kind === "github"
        ? new Response(content)
        : response({
            encoding: "base64",
            content: Buffer.from(content).toString("base64"),
            file_path: name,
            commit_id: sha,
          });
    }
    throw new Error(`Unexpected fixture route: ${url.pathname}`);
  };
  return {
    fetcher,
    requests,
    failAuth: (value) => {
      failAuth = value;
    },
    holdAuth: (value) => {
      holdAuth = value;
    },
    fail: () => {
      failFiles = true;
    },
    setRelease: (value) => {
      release = value;
    },
  };
}
const project = (provider: "github" | "gitlab" = "github"): Project => ({
  id: randomUUID(),
  name: "fixture/repo-1",
  path: `https://${provider}.com/fixture/repo-1`,
  mode: "maintained",
  packageManager: "unknown",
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
  createdAt: new Date().toISOString(),
  repository: {
    provider,
    repositoryId: "1",
    name: "fixture/repo-1",
    ref: "feature/test",
    commit: null,
    url: `https://${provider}.com/fixture/repo-1`,
  },
});
const temporaryPaths = new WeakMap();
async function cleanupTemporary(t) {
  for (const path of temporaryPaths.get(t) ?? []) {
    assert(path.startsWith(join(tmpdir(), "versionstead-application-")));
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), "versionstead-application-"));
  temporaryPaths.set(t, [...(temporaryPaths.get(t) ?? []), path]);
  return path;
}
async function waitFor(predicate) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error("Timed out waiting for application state.");
}
async function freePort() {
  const server = createHttpServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const port = (server.address() as AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("GitHub and GitLab use the shared read-only parser with immutable commit provenance", async () => {
  for (const kind of ["github", "gitlab"] as const) {
    const fixture = providerFixture();
    assert.equal(await providerAccount(kind, "read-token", fixture.fetcher), "fixture-owner");
    const list = await listRepositories(kind, "read-token", fixture.fetcher);
    assert.equal(list[0].id, "1");
    const inputs = await inspectRepository(project(kind), "read-token", fixture.fetcher);
    assert.equal(inputs.repositoryCommit, sha);
    assert.equal(inputs.dependencies[0].resolved, "1.0.0");
    assert.equal(inputs.dependencies[0].name, "example");
    assert.equal(inputs.errors.length, 0);
    assert.match(inputs.coverage[0], /read-only.*commit/);
    assert(
      fixture.requests.every((r) => r.headers["Authorization"] === "Bearer read-token"),
      `${kind} must send Bearer authorization (works for both PATs and OAuth2 tokens)`,
    );
    fixture.fail();
    await assert.rejects(
      inspectRepository(project(kind), "read-token", fixture.fetcher),
      /read permission/,
    );
    await assert.rejects(
      inspectRepository(
        { ...project(kind), repository: { ...project(kind).repository, name: "../../untrusted" } },
        "read-token",
        fixture.fetcher,
      ),
      /identity/,
    );
  }
});

test("repository discovery reads every page and does not silently truncate accessible repositories", async () => {
  let pages = 0;
  const fetcher = async (input) => {
    const url = new URL(input);
    const page = Number(url.searchParams.get("page"));
    pages++;
    return response(
      Array.from({ length: page === 1 ? 100 : 2 }, (_, i) => ({
        id: (page - 1) * 100 + i + 1,
        full_name: `fixture/repo-${(page - 1) * 100 + i + 1}`,
        default_branch: "main",
        private: false,
      })),
    );
  };
  assert.equal((await listRepositories("github", "token", fetcher)).length, 102);
  assert.equal(pages, 2);
});

test("a listing that runs past its time limit says how far it got and what to do instead", async (t) => {
  // Every page is full, so the listing never ends by itself.
  const page = (from: number) =>
    Array.from({ length: 100 }, (_, i) => ({
      id: from + i + 1,
      full_name: `fixture/repo-${from + i + 1}`,
      default_branch: "main",
      private: false,
    }));
  let pages = 0;
  const slow = async (input) => {
    await delay(30);
    return response(page((Number(new URL(input).searchParams.get("page")) - 1) * 100));
  };
  await assert.rejects(
    listRepositories("github", "token", slow, undefined, 100),
    (error: Error) => {
      const read =
        /^Listing this account's repositories took too long \((\d+) read before the limit\)\. Add a repository by its address with Git URL instead, or narrow what the token can read\.$/.exec(
          error.message,
        );
      assert(read, error.message);
      assert(Number(read[1]) >= 100 && Number(read[1]) % 100 === 0);
      return true;
    },
  );

  // The service passes the adapter's own words on, where it used to blame permissions for everything.
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/user")) return response({ login: "fixture-owner" });
    pages++;
    return response(page((Number(url.searchParams.get("page")) - 1) * 100));
  };
  const app = await ApplicationService.create(
    core,
    fetcher,
    undefined,
    undefined,
    fakeKeyring().options,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  await app.connectProvider("github", "fixture-token");
  const tooMany =
    "Repository discovery exceeds 10,000 entries; narrow provider access before connecting.";
  await assert.rejects(app.repositories("github"), { message: tooMany });
  assert.equal(pages, 100);
  assert.equal(app.snapshot().providers[0].error, tooMany);
});

test("application settings routes require local authentication and validate mutations", async (t) => {
  const { credentials } = await testCredentials(t);
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const fixture = providerFixture();
  const app = await ApplicationService.create(
    core,
    fixture.fetcher,
    undefined,
    undefined,
    credentials,
  );
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({
    port: 0,
    monitoring: core,
    authToken: token,
    application: app,
  });
  t.after(async () => {
    await server.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(server.origin + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  assert.equal((await call("/api/application", undefined, { Authorization: "" })).status, 401);
  assert.equal((await call("/api/application/computers/refresh", { id: "bad-id" })).status, 400);
  const unknown = `/api/application/computers/${randomUUID()}/updates`;
  assert.equal((await call(unknown, { items: [] })).status, 400, "A malformed body is refused");
  assert.equal((await call(unknown, undefined)).status, 400, "An unknown PC is refused");
  assert.equal((await call(`${unknown}/stop`, { extra: 1 })).status, 400);
  const patch = (body) =>
    fetch(`${server.origin}/api/application/clients/updates`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const rules = `/api/application/computers/${randomUUID()}/rules`;
  assert.equal((await call(rules, { findingId: "f" })).status, 400, "A malformed rule is refused");
  assert.equal(
    (await call(rules, { findingId: "f", mode: "snooze", days: 7 })).status,
    400,
    "An unknown PC is refused",
  );
  const triage = await fetch(`${server.origin}/api/application/clients/triage`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "x", allowed: true }),
  });
  assert.deepEqual(
    [triage.status, await triage.json()],
    [400, { error: "This client is no longer paired." }],
  );
  assert.equal((await patch({ id: 1 })).status, 400);
  assert.equal((await patch({ id: "x", allowed: "yes" })).status, 400);
  assert.equal(
    (await patch({ id: "x", allowed: true })).status,
    400,
    "An unknown client is refused",
  );
  assert.equal(
    (await call("/api/application/providers/connect", { kind: "bitbucket", token: "invalid" }))
      .status,
    400,
  );
  assert.equal(
    (await call("/api/application", undefined, { Origin: "https://attacker.invalid" })).status,
    403,
  );
  const state = decodeApplicationSnapshot(await (await call("/api/application")).json());
  const status = await call("/api/status");
  assert.equal(status.status, 200);
  assert.equal(((await status.json()) as Status).capabilities.remoteAgents, true);
  assert.equal(state.preferences.automaticRepositoryScans, true);
  assert(!JSON.stringify(state).includes("secrets"));
  const result = await fetch(server.origin + "/api/application/preferences", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ automaticRepositoryScans: false }),
  });
  assert.equal(result.status, 200);
  assert.equal(
    ((await result.json()) as ApplicationSnapshot).preferences.automaticRepositoryScans,
    false,
  );
  assert.equal((await app.checkUpdate()).update.status, "unpublished");
  fixture.setRelease({
    tag_name: "v99.0.0",
    html_url: "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v99.0.0",
    body: "Fixture release",
  });
  assert.equal((await app.checkUpdate()).update.status, "available");
  // The tray's poll learns of the release from the progress read, and of quiet hours with it.
  const offered = async () =>
    ((await (await call("/api/monitoring/progress")).json()) as { appRelease?: unknown })
      .appRelease;
  assert.deepEqual(await offered(), { version: "99.0.0", quiet: false });
  const clock = (hours: number) =>
    new Date(Date.now() + hours * 3_600_000).toTimeString().slice(0, 5);
  core.changeSettings({ quietHours: { start: clock(-1), end: clock(1) } });
  assert.deepEqual(await offered(), { version: "99.0.0", quiet: true });
  core.changeSettings({ quietHours: null });
  await app.changePreferences({ skippedAppVersion: "99.0.0" });
  assert.equal(await offered(), null, "A skipped release is not announced");
  await app.changePreferences({ skippedAppVersion: null });
  // A skipped release is still reported, and marked, until a newer one is published.
  assert.equal(app.snapshot().update.skipped, false);
  const skipped = await app.changePreferences({ skippedAppVersion: "99.0.0" });
  assert.equal(skipped.update.status, "available");
  assert.equal(skipped.update.skipped, true);
  assert.equal(skipped.preferences.skippedAppVersion, "99.0.0");
  await assert.rejects(app.changePreferences({ skippedAppVersion: "v99 please" }), /version/);
  assert.equal(app.snapshot().preferences.skippedAppVersion, "99.0.0");
  fixture.setRelease({
    tag_name: "v99.1.0",
    html_url: "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v99.1.0",
  });
  const newer = (await app.checkUpdate()).update;
  assert.deepEqual(
    [newer.status, newer.latestVersion, newer.skipped],
    ["available", "99.1.0", false],
  );
  const kept = await app.changePreferences({ skippedAppVersion: null });
  assert.equal(kept.preferences.skippedAppVersion, null);
  fixture.setRelease({ tag_name: "v99.0.0", html_url: "https://attacker.invalid/installer" });
  assert.equal((await app.checkUpdate()).update.status, "failed");
});

test("a host without supported credential storage says why in its snapshot and refuses with a 400", async (t) => {
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const app = await ApplicationService.create(
    core,
    providerFixture().fetcher,
    undefined,
    undefined,
    { platform: "freebsd" },
  );
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({
    port: 0,
    monitoring: core,
    authToken: token,
    application: app,
  });
  t.after(async () => {
    await server.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const state = decodeApplicationSnapshot(
    await (await fetch(`${server.origin}/api/application`, { headers })).json(),
  );
  const unsupported = "Protected credential storage is not supported on this platform.";
  assert.equal(state.credentialStorageAvailable, false);
  assert.equal(state.credentialStorageIssue, unsupported);
  const refused = await fetch(`${server.origin}/api/application/providers/connect`, {
    method: "POST",
    headers,
    body: JSON.stringify({ kind: "github", token: "read-token" }),
  });
  assert.equal(refused.status, 400);
  assert.equal(((await refused.json()) as { error: string }).error, unsupported);
  await assert.rejects(app.changeSharing(true, "127.0.0.1", await freePort()), {
    message: unsupported,
  });
  await assert.rejects(app.pairComputer(pairingInvitation()), { message: unsupported });
});

test("reconnecting deletes the previous keychain item and disconnecting deletes the current one", async (t) => {
  const keyring = fakeKeyring();
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const app = await ApplicationService.create(
    core,
    providerFixture().fetcher,
    undefined,
    undefined,
    keyring.options,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  await app.connectProvider("github", "fixture-token-one");
  const stored = (core.readApplication() as StoredApplication).secrets.find(
    (secret) => secret.key === "provider:github",
  );
  assert.match(stored.encrypted, new RegExp(`^keychain:v1:${core.device.id}\\.[A-Za-z0-9_-]{22}$`));
  assert(!JSON.stringify(core.readApplication()).includes("fixture-token-one"));
  assert.deepEqual(
    [...keyring.items.values()],
    [Buffer.from("fixture-token-one").toString("base64")],
  );
  await app.connectProvider("github", "fixture-token-two");
  assert.deepEqual(
    [...keyring.items.values()],
    [Buffer.from("fixture-token-two").toString("base64")],
    "The replaced item is deleted",
  );
  await app.changeProvider("github", false, true);
  assert.equal(keyring.items.size, 0, "Disconnect deletes the keychain item");
  assert.equal((core.readApplication() as StoredApplication).secrets.length, 0);
});

test("a public repository the account is not a member of is found by its name and can be watched", async (t) => {
  const credentials = fakeKeyring().options;
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const fixture = providerFixture();
  const app = await ApplicationService.create(
    core,
    fixture.fetcher,
    undefined,
    undefined,
    credentials,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  for (const kind of ["github", "gitlab"] as const) {
    await app.connectProvider(kind, "fixture-token");
    const listed = await app.repositories(kind);
    assert(!listed.some((repo) => repo.name === "public/tool"));

    const found = await app.findRepository(kind, "Public/Tool");
    assert.deepEqual(found, {
      id: "77",
      name: "public/tool",
      defaultBranch: "trunk",
      url: `https://${kind}.com/public/tool`,
      private: false,
    });
    const asked = new URL(fixture.requests.at(-1).url);
    assert.equal(
      asked.pathname,
      kind === "github" ? "/repos/Public/Tool" : "/api/v4/projects/Public%2FTool",
    );
    // A later listing does not forget it, so it can still be selected.
    await app.repositories(kind);
    const added = await app.selectRepository(kind, "77", undefined, "watch");
    assert.equal(added.repository?.name, "public/tool");
    assert.equal(added.mode, "watch");

    assert.equal(await app.findRepository(kind, "hidden/tool"), null);
    await assert.rejects(app.findRepository(kind, "public/empty"), {
      message: "This repository has no commits yet, so there is nothing to scan.",
    });
    for (const name of ["../x", "one", "a/b?c=d", "a/b c", "x".repeat(300) + "/y"])
      await assert.rejects(app.findRepository(kind, name), {
        message: "Enter the repository as owner/name.",
      });
  }
});

test("selected repositories scan automatically; protected credentials and retained evidence survive restart", async (t) => {
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const dataDir = await temporary(t);
  let core = new MonitoringCoordinator({ dataDir, lookup: false });
  let app;
  const fixture = providerFixture();
  t.after(async () => {
    await app?.close();
    await core.close();
    await cleanupTemporary(t);
  });
  app = await ApplicationService.create(core, fixture.fetcher, undefined, undefined, credentials);
  const token = "fixture-secret-" + randomBytes(32).toString("base64url");
  await app.connectProvider("github", token);
  assert.equal(
    core.snapshot().projects.length,
    0,
    "Connecting must not scan or select any repository",
  );
  const added = await app.selectRepository("github", "1", undefined, "maintained");
  await waitFor(
    () =>
      core.snapshot().projects[0]?.repository.commit === sha &&
      core.snapshot().scanProgress.active === null,
  );
  assert.equal(core.snapshot().projects.length, 1);
  assert.equal(core.snapshot().projects[0].dependencies.length, 1);
  assert.equal(core.snapshot().projects[0].repository.ref, "main");
  assert.equal(core.snapshot().projects[0].evidence.status, "partial");
  assert(!JSON.stringify(app.snapshot()).includes(token));
  assert(!JSON.stringify(core.readApplication()).includes(token));
  assert(
    !Buffer.from(await readFile(join(dataDir, "monitoring.sqlite"))).includes(Buffer.from(token)),
    "Plaintext credentials must not be in SQLite",
  );
  await app.changePreferences({ automaticRepositoryScans: false });
  await app.selectRepository("github", "2", undefined, "watch");
  assert.equal(core.snapshot().projects[1].evidence.status, "not-scanned");
  const evidence = core.snapshot().projects[0];
  fixture.fail();
  core.requestScan({ target: "projects", projectId: added.id });
  await waitFor(() => core.snapshot().projects[0].evidence.status === "failed");
  assert.deepEqual(core.snapshot().projects[0].dependencies, evidence.dependencies);
  assert.equal(core.snapshot().projects[0].evidence.lastSuccess, evidence.evidence.lastSuccess);
  assert.equal(core.snapshot().projects[0].repository.commit, sha);
  await app.close();
  await core.close();
  core = new MonitoringCoordinator({ dataDir, lookup: false });
  app = await ApplicationService.create(core, fixture.fetcher, undefined, undefined, credentials);
  assert.equal(app.snapshot().providers[0].account, "fixture-owner");
  assert.equal((await app.repositories("github")).length, 2);
  assert.equal(app.snapshot().preferences.automaticRepositoryScans, false);
  await app.changeProvider("github", false, true);
  assert.equal((core.readApplication() as StoredApplication).secrets.length, 0);
  assert.equal(core.snapshot().projects.length, 2);
});

test("a second account of one provider has its own token, repositories and switch", async (t) => {
  const credentials = fakeKeyring().options;
  const dataDir = await temporary(t);
  let core = new MonitoringCoordinator({ dataDir, lookup: false });
  core.changeSettings({ paused: true });
  const fixture = providerFixture();
  let app = await ApplicationService.create(
    core,
    fixture.fetcher,
    undefined,
    undefined,
    credentials,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const accounts = () =>
    app.snapshot().providers.map((p) => [p.kind, p.slot, p.account, p.enabled]);
  for (const kind of ["github", "gitlab"] as const) {
    await app.connectProvider(kind, "first-token");
    // The CLI holds one sign-in, and the same account twice would be one account with two rows.
    await assert.rejects(app.connectProvider(kind, undefined, true, 2), {
      message:
        "A second account is connected with a token; the signed-in CLI is used for the first.",
    });
    await assert.rejects(app.connectProvider(kind, "first-token", false, 2), {
      message: "That account is already connected. Enter a token of another account.",
    });
    await app.connectProvider(kind, "second-token", false, 2);
    await assert.rejects(app.connectProvider(kind, "second-token"), {
      message: "That account is already connected. Enter a token of another account.",
    });
  }
  assert.deepEqual(accounts(), [
    ["github", undefined, "fixture-owner", true],
    ["gitlab", undefined, "fixture-owner", true],
    ["github", 2, "second-owner", true],
    ["gitlab", 2, "second-owner", true],
  ]);
  assert.deepEqual(
    (await app.repositories("github", 2)).map((repo) => repo.name),
    ["second/repo-9"],
  );
  assert.deepEqual(
    (await app.repositories("github")).map((repo) => repo.name),
    ["fixture/repo-1", "fixture/repo-2"],
  );
  // A repository belongs to the account that lists it.
  await assert.rejects(app.selectRepository("github", "9", undefined, "watch"), {
    message: "Choose a repository from this connected provider.",
  });
  fixture.requests.length = 0;
  const added = await app.selectRepository("github", "9", undefined, "maintained", undefined, 2);
  assert.equal(added.repository?.slot, 2);
  core.requestScan({ target: "projects", projectId: added.id });
  await waitFor(
    () =>
      core.snapshot().projects[0]?.repository.commit === sha &&
      core.snapshot().scanProgress.active === null,
  );
  assert(fixture.requests.length > 0);
  assert(
    fixture.requests.every((r) => r.headers["Authorization"] === "Bearer second-token"),
    "The scan reads with the account the repository was chosen from",
  );

  // Pausing the first account leaves the second one's repository scanning, and the other way round.
  await app.changeProvider("github", false);
  fixture.requests.length = 0;
  core.requestScan({ target: "projects", projectId: added.id });
  await waitFor(() => fixture.requests.length > 0 && core.snapshot().scanProgress.active === null);
  assert.notEqual(core.snapshot().projects[0].evidence.status, "failed");
  await app.changeProvider("github", true);
  await app.changeProvider("github", false, false, 2);
  core.requestScan({ target: "projects", projectId: added.id });
  await waitFor(() => core.snapshot().projects[0].evidence.status === "failed");
  await app.changeProvider("github", true, false, 2);

  // Both accounts are still there after a restart, each with its own credential.
  await app.close();
  await core.close();
  core = new MonitoringCoordinator({ dataDir, lookup: false });
  core.changeSettings({ paused: true });
  app = await ApplicationService.create(core, fixture.fetcher, undefined, undefined, credentials);
  assert.equal(accounts().length, 4);
  assert.deepEqual(
    (await app.repositories("github", 2)).map((repo) => repo.name),
    ["second/repo-9"],
  );
  const checked = await app.discover(true);
  assert.deepEqual(
    checked.providers.map((p) => [p.account, p.error]),
    [
      ["fixture-owner", null],
      ["fixture-owner", null],
      ["second-owner", null],
      ["second-owner", null],
    ],
  );

  // Disconnecting the second account forgets only its credential and its row.
  const secrets = () => (core.readApplication() as StoredApplication).secrets.map((s) => s.key);
  assert.deepEqual(secrets().sort(), [
    "provider:github",
    "provider:github:2",
    "provider:gitlab",
    "provider:gitlab:2",
  ]);
  await app.changeProvider("github", false, true, 2);
  assert.deepEqual(secrets().sort(), ["provider:github", "provider:gitlab", "provider:gitlab:2"]);
  assert.deepEqual(accounts(), [
    ["github", undefined, "fixture-owner", true],
    ["gitlab", undefined, "fixture-owner", true],
    ["gitlab", 2, "second-owner", true],
  ]);
  await assert.rejects(app.repositories("github", 2), {
    message: "Connect and enable this provider first.",
  });
  assert.equal(core.snapshot().projects.length, 1, "Its repository keeps its evidence");
});

test("source control refresh rechecks authentication, retains errors and pause state, and cannot undo disconnect", async (t) => {
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const dataDir = await temporary(t);
  const core = new MonitoringCoordinator({ dataDir, lookup: false });
  core.changeSettings({ paused: true });
  const fixture = providerFixture();
  const app = await ApplicationService.create(
    core,
    fixture.fetcher,
    undefined,
    undefined,
    credentials,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  await app.connectProvider("github", "fixture-github-token");
  await app.connectProvider("gitlab", "fixture-gitlab-token");
  await app.changeProvider("gitlab", false);
  fixture.requests.length = 0;
  await app.readSnapshot();
  assert.equal(
    fixture.requests.length,
    0,
    "Routine polling must not repeatedly probe provider authentication",
  );
  fixture.failAuth(true);
  const failed = await app.discover(true);
  assert.equal(fixture.requests.filter((r) => new URL(r.url).pathname.endsWith("/user")).length, 2);
  assert(failed.providers.every((p) => p.account === "fixture-owner" && p.error && p.checkedAt));
  assert.equal(failed.providers.find((p) => p.kind === "gitlab").enabled, false);
  assert.equal(core.snapshot().projects.length, 0);
  fixture.failAuth(false);
  const recovered = await app.discover(true);
  assert(recovered.providers.every((p) => p.error === null));
  assert.equal(recovered.providers.find((p) => p.kind === "gitlab").enabled, false);
  assert(
    fixture.requests.every((r) => new URL(r.url).pathname.endsWith("/user")),
    "Refresh must not discover or scan unselected repositories",
  );
  let release;
  fixture.holdAuth(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const before = fixture.requests.length;
  const pending = app.discover(true);
  await waitFor(() => fixture.requests.length > before);
  await app.changeProvider("github", false, true);
  release();
  const state = await pending;
  assert.equal(state.providers.find((p) => p.kind === "github").account, null);
  assert.equal(state.providers.find((p) => p.kind === "github").enabled, false);
  assert.equal((core.readApplication() as StoredApplication).secrets.length, 1);
});

test("two HTTPS coordinators pair once, retain remote evidence offline, and revoke access", async (t) => {
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const hostCore = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  const clientCore = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  hostCore.changeSettings({ paused: true });
  clientCore.changeSettings({ paused: true });
  let host = await ApplicationService.create(
    hostCore,
    undefined,
    undefined,
    undefined,
    credentials,
  );
  const declared = [];
  let client = await ApplicationService.create(
    clientCore,
    undefined,
    (origin, fingerprint, path, options) => {
      if (path === "/evidence") declared.push(options.features);
      return peerRequest(origin, fingerprint, path, options);
    },
    undefined,
    credentials,
  );
  t.after(async () => {
    await client.close();
    await host.close();
    await clientCore.close();
    await hostCore.close();
    await cleanupTemporary(t);
  });
  const folder = join(await temporary(t), "private-project");
  await mkdir(folder);
  await writeFile(join(folder, "package.json"), files["package.json"]);
  await writeFile(join(folder, "package-lock.json"), files["package-lock.json"]);
  await hostCore.addProject({ path: folder, mode: "maintained" });
  const port = await freePort();
  await host.changeSharing(true, "127.0.0.1", port);
  const invitation = host.createInvitation();
  const paired = await client.pairComputer(invitation.invitation);
  assert.equal(paired.computers.length, 1);
  const remote = paired.computers[0];
  const evidence = () => client.computerSnapshot(remote.id).snapshot;
  assert(!("snapshot" in remote), "The application read carries no remote snapshot");
  assert.equal(evidence().device.id, hostCore.snapshot().device.id);
  assert(!JSON.stringify(evidence()).includes(folder));
  assert.equal(host.snapshot().sharing.clients.length, 1);
  // Replaying an already-used one-time invitation still fails on the host.
  await assert.rejects(
    client.pairComputer(invitation.invitation),
    /did not accept the pairing link/,
  );
  // Re-pairing the same device with a fresh invitation updates credentials in place and retains evidence.
  const freshInvitation = host.createInvitation();
  const repaired = await client.pairComputer(freshInvitation.invitation);
  assert.equal(repaired.computers.length, 1);
  assert.equal(repaired.computers[0].id, remote.id);
  assert.equal(host.snapshot().sharing.clients.length, 1);
  const decoded = JSON.parse(Buffer.from(invitation.invitation, "base64url").toString("utf8"));
  await assert.rejects(
    peerRequest(decoded.origin, decoded.fingerprint, "/pair", {
      body: { code: decoded.code, label: "Replay", deviceId: randomUUID() },
    }),
    /did not accept the pairing link/,
  );
  await client.scanComputer(remote.id);
  await waitFor(
    () =>
      hostCore.snapshot().history.length >= 2 && hostCore.snapshot().scanProgress.active === null,
  );
  await client.refreshComputer(remote.id);
  assert.deepEqual(
    [...new Set(declared)],
    ["settings-repositories-connections-v11"],
    "A current client declares its marker on every evidence request, so the host sends it the full evidence",
  );
  const received = evidence();
  assert(received.projects[0].dependencies.length);
  await client.close();
  await host.close();
  host = await ApplicationService.create(hostCore, undefined, undefined, undefined, credentials);
  client = await ApplicationService.create(
    clientCore,
    undefined,
    undefined,
    undefined,
    credentials,
  );
  assert.match(client.snapshot().computers[0].error, /not been checked/);
  await client.refreshComputer(remote.id);
  assert.equal(client.snapshot().computers[0].error, null);
  assert.deepEqual(evidence(), received);
  await host.changeSharing(false);
  await client.refreshComputer(remote.id);
  assert.deepEqual(evidence(), received);
  assert.match(client.snapshot().computers[0].error, /retained/);
  await host.changeSharing(true, "127.0.0.1", port);
  await client.refreshComputer(remote.id);
  assert.equal(client.snapshot().computers[0].error, null);
  const old = host.snapshot().sharing.clients[0];
  host.revokeClient(old.id);
  await client.refreshComputer(remote.id);
  assert.match(client.snapshot().computers[0].error, /revoked/);
  assert.deepEqual(evidence(), received);
  await client.removeComputer(remote.id);
  assert.equal(client.snapshot().computers.length, 0);
  assert(
    !(clientCore.readApplication() as StoredApplication).secrets.some((secret) =>
      secret.key.startsWith("computer:"),
    ),
  );
});

test("a paired client may start updates only after the owner allows it, and the choice survives a restart", async (t) => {
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  t.after(async () => {
    await core.close();
    await cleanupTemporary(t);
  });
  const id = randomUUID();
  seedApplication(core, {
    sharing: {
      clients: [
        { id, label: "Laptop", deviceId: randomUUID(), createdAt: new Date().toISOString() },
      ],
    },
  });
  let app = await ApplicationService.create(core);
  assert.notEqual(app.snapshot().sharing.clients[0].canUpdate, true);
  assert.equal(app.changeClientUpdates(id, true).sharing.clients[0].canUpdate, true);
  app = await ApplicationService.create(core);
  assert.equal(app.snapshot().sharing.clients[0].canUpdate, true);
  assert.equal(app.changeClientUpdates(id, false).sharing.clients[0].canUpdate, false);
  assert.throws(() => app.changeClientUpdates("unknown", true), /no longer paired/);
});

test("a paired client's update request reaches the host's desktop app only while the owner allows it", async (t) => {
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const fixture = providerFixture();
  fixture.setRelease({
    tag_name: "v99.0.0",
    html_url: "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v99.0.0",
  });
  const host = await ApplicationService.create(
    core,
    fixture.fetcher,
    undefined,
    undefined,
    credentials,
  );
  t.after(async () => {
    await host.close();
    await core.close();
    await cleanupTemporary(t);
  });
  await host.changeSharing(true, "127.0.0.1", await freePort());
  const invitation = JSON.parse(
    Buffer.from(host.createInvitation().invitation, "base64url").toString("utf8"),
  );
  const { token } = (await peerRequest(invitation.origin, invitation.fingerprint, "/pair", {
    body: { code: invitation.code, label: "Laptop", deviceId: randomUUID() },
  })) as { token: string };
  const updates = (options: { body?: unknown } = {}) =>
    peerRequest(invitation.origin, invitation.fingerprint, "/updates", { token, ...options });
  const start = () =>
    updates({
      body: {
        items: [
          { installationId: "a".repeat(32), expectedVersion: "1.0.0", targetVersion: "1.1.0" },
        ],
      },
    });
  const label = core.snapshot().device.label;
  const refused = { message: `${label} has not allowed updates from this PC.` };
  await assert.rejects(start(), refused);
  assert.deepEqual(await updates(), {
    allowed: false,
    appRunning: false,
    batch: null,
    app: { version: host.snapshot().update.currentVersion, update: null },
  });
  const { id } = host.snapshot().sharing.clients[0];
  host.changeClientUpdates(id, true);
  // Allowed, so the request reaches the broker, which finds no desktop app waiting for it.
  await assert.rejects(start(), {
    message: `Versionstead's desktop app isn't running on ${label}, or nobody is signed in.`,
  });
  assert.deepEqual(await updates(), {
    allowed: true,
    appRunning: false,
    batch: null,
    app: { version: host.snapshot().update.currentVersion, update: null },
  });
  // A release the owner skipped here is not installed from another PC either.
  const updateApp = () =>
    peerRequest(invitation.origin, invitation.fingerprint, "/updates/app", { token, body: {} });
  await host.checkUpdate();
  await host.changePreferences({ skippedAppVersion: "99.0.0" });
  await assert.rejects(updateApp(), {
    message: `Versionstead 99.0.0 is skipped on ${label}. Update it there.`,
  });
  await host.changePreferences({ skippedAppVersion: null });
  await assert.rejects(updateApp(), {
    message: `Versionstead's desktop app isn't running on ${label}, or nobody is signed in.`,
  });
  host.changeClientUpdates(id, false);
  await assert.rejects(start(), refused);
});

test("certificate pins are checked before sending credentials and peer endpoints reject browser/admin access", async (t) => {
  const certificate = await createPeerCertificate();
  let requests = 0;
  const server = createHttpsServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    requests++;
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await assert.rejects(
    peerRequest(origin, "b".repeat(64), "/evidence", {
      token: randomBytes(32).toString("base64url"),
      nonce: randomBytes(32).toString("base64url"),
    }),
    /verify its certificate/,
  );
  assert.equal(requests, 0, "The wrong certificate must never receive HTTP headers or credentials");
  assert.throws(() => peerOrigin("https://example.com:4389"));
  assert.throws(() => peerOrigin("http://192.168.1.2:4389"));
  assert.throws(() => peerOrigin("https://127.0.0.1:4389/admin"));
  const { credentials, available } = await testCredentials(t);
  if (!available) return t.skip(keyringSkip);
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const app = await ApplicationService.create(core, undefined, undefined, undefined, credentials);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  await app.changeSharing(true, "127.0.0.1", await freePort());
  const state = app.snapshot();
  const get = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      httpsRequest(
        `https://127.0.0.1:${state.sharing.port}${path}`,
        { rejectUnauthorized: false, headers },
        (reply) => {
          reply.resume();
          resolve(reply.statusCode);
        },
      )
        .on("error", reject)
        .end();
    });
  assert.equal(await get("/evidence"), 401);
  assert.equal(await get("/api/application", { Origin: "https://attacker.invalid" }), 403);
  assert.equal(await get("/api/shutdown"), 401);
  assert.equal(sharedEvidence(core.snapshot()).notifications.length, 0);
  const local = core.snapshot();
  const input = await inspectRepository(project(), "fixture-token", providerFixture().fetcher);
  const dependency = {
    ...input.dependencies[0],
    origin: "git",
    requested: "git+https://owner:fixture-secret@example.invalid/repository",
  };
  // The snapshot is changed on purpose to stand for private local evidence.
  (local as any).projects = [
    {
      ...project(),
      repository: undefined,
      path: "C:/private/project",
      manifestPath: "C:/private/project/package.json",
      lockfilePath: "C:/private/project/package-lock.json",
      dependencies: [dependency],
    },
  ];
  const shared = sharedEvidence(local);
  assert(!JSON.stringify(shared).includes("C:/private"));
  assert(!JSON.stringify(shared).includes("fixture-secret"));
  assert.equal(shared.projects[0].dependencies[0].origin, "git");
});

test("shared evidence leaves out the feature marker, so a PC on the previous build still decodes it", async (t) => {
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  t.after(async () => {
    await core.close();
    await cleanupTemporary(t);
  });
  // The receiving side of the previous build (marker v7) accepted only the markers it knew.
  const previousBuild = Schema.decodeUnknownSync(
    Schema.Struct({
      ...MonitoringSnapshot.fields,
      features: Schema.optional(
        Schema.Literals(
          [1, 2, 3, 4, 5, 6, 7].map((version) => `settings-repositories-connections-v${version}`),
        ),
      ),
    }),
  );
  const local = core.snapshot();
  assert.equal(local.features, "settings-repositories-connections-v11");
  assert.throws(() => previousBuild(local), "The marker alone would make that PC refuse it");
  const shared = sharedEvidence(local);
  assert(!("features" in shared), "No receiving PC reads a remote's marker");
  // Evidence crosses the network as JSON.
  assert.doesNotThrow(() => previousBuild(JSON.parse(JSON.stringify(shared))));
});

function seedApplication(
  core,
  {
    computers = [],
    automaticAppUpdateChecks = false,
    secrets = [],
    sharing = {},
    providers = {},
  } = {},
) {
  core.readApplication(); // Creates the table the first write needs.
  core.writeApplication({
    preferences: { gitEnabled: false, automaticRepositoryScans: false, automaticAppUpdateChecks },
    providers: ["github", "gitlab"].map((kind) => ({
      kind,
      enabled: false,
      account: null,
      checkedAt: null,
      error: null,
      ...providers[kind],
    })),
    computers,
    sharing: {
      enabled: false,
      address: "",
      port: 4389,
      fingerprint: null,
      error: null,
      clients: [],
      ...sharing,
    },
    secrets,
    clientHashes: [],
  });
}
const pairedComputer = (label) => ({
  id: randomUUID(),
  label,
  origin: "https://127.0.0.1:4389",
  fingerprint: "a".repeat(64),
  deviceId: randomUUID(),
  checkedAt: null,
  error: null,
  snapshot: null,
  enabled: true,
});
// A pairing code as another PC's Create pairing link encodes it.
function pairingInvitation() {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      origin: "https://100.64.1.2:4389",
      fingerprint: "a".repeat(64),
      deviceId: randomUUID(),
      label: "Studio",
      code: randomBytes(32).toString("base64url"),
    }),
  ).toString("base64url");
}

test("concurrent polling does not let a stalled or failing PC block other PCs, and removal/disable never rejects the poll", async (t) => {
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const [first, removed, disabled, last] = ["first", "removed", "disabled", "last"].map(
    pairedComputer,
  );
  seedApplication(core, { computers: [first, removed, disabled, last] });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const app = await ApplicationService.create(core);
  const refreshed: string[] = [];
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lastFinished!: () => void;
  const lastDone = new Promise<void>((resolve) => {
    lastFinished = resolve;
  });
  t.after(async () => {
    release?.();
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const refresh = app.refreshComputer.bind(app);
  app.refreshComputer = async (id) => {
    refreshed.push(id);
    if (id === first.id) {
      await held;
      throw new Error("unexpected refresh failure");
    }
    try {
      return await refresh(id);
    } finally {
      if (id === last.id) lastFinished();
    }
  };
  t.mock.timers.tick(30000);
  const polling = (app as any).polling;
  // Concurrency check: `last` finishes even while `first` is still held.
  await lastDone;
  assert.ok(refreshed.includes(first.id));
  assert.ok(refreshed.includes(last.id));
  await app.removeComputer(removed.id);
  await app.changeComputer(disabled.id, false);
  release?.();
  await polling;
  const computers = app.snapshot().computers;
  assert.deepEqual(
    computers.map((c) => [c.label, c.enabled]),
    [
      ["first", true],
      ["disabled", false],
      ["last", true],
    ],
  );
  assert.match(
    computers.find((c) => c.id === last.id)!.error ?? "",
    /Reconnect this source/,
    "refreshComputer still records per-PC failures for the UI",
  );
});

test("a failing app update check never rejects the poll", async (t) => {
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  seedApplication(core, { automaticAppUpdateChecks: true });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const app = await ApplicationService.create(core);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  let checks = 0;
  app.checkUpdate = async () => {
    checks++;
    throw new Error("unexpected update failure");
  };
  t.mock.timers.tick(30000);
  await (app as any).polling;
  assert.equal(checks, 1);
});

test("a release check that failed is tried again within the hour, and a good answer holds for a day", async (t) => {
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  seedApplication(core, { automaticAppUpdateChecks: true });
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let offline = true;
  let checks = 0;
  const fetcher = (async (url: string | URL | Request) => {
    if (!String(url).endsWith("/releases/latest")) return new Response("{}", { status: 404 });
    checks++;
    if (offline) throw new Error("offline");
    return Response.json({
      tag_name: "v0.0.1",
      html_url: "https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.0.1",
    });
  }) as typeof fetch;
  const app = await ApplicationService.create(core, fetcher);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const hour = 3_600_000;
  const after = async (ms: number) => {
    t.mock.timers.tick(ms);
    await (app as any).polling;
    return [checks, app.snapshot().update.status];
  };
  assert.deepEqual(await after(30_000), [1, "failed"]);
  // Not at every poll: an offline PC asks once an hour, far under GitHub's limit.
  assert.deepEqual(await after(30 * 60_000), [1, "failed"]);
  offline = false;
  assert.deepEqual(await after(31 * 60_000), [2, "current"]);
  assert.deepEqual(await after(23 * hour), [2, "current"]);
  assert.deepEqual(await after(2 * hour), [3, "current"]);
});

test("a keyring locked when monitoring starts is rechecked a minute later: paired PCs say why, then recover", async (t) => {
  const keyring = fakeKeyring({ locked: true });
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const computer = pairedComputer("studio");
  computer.origin = `https://127.0.0.1:${await freePort()}`;
  const handle = `${core.device.id}.${"A".repeat(22)}`;
  keyring.items.set(handle, Buffer.from(randomBytes(32).toString("base64url")).toString("base64"));
  seedApplication(core, {
    computers: [computer],
    secrets: [{ key: `computer:${computer.id}`, encrypted: `keychain:v1:${handle}` }],
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const app = await ApplicationService.create(
    core,
    undefined,
    undefined,
    undefined,
    keyring.options,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  await app.refreshComputer(computer.id);
  const locked = app.snapshot();
  assert.equal(locked.credentialStorageAvailable, false);
  assert.match(locked.credentialStorageIssue, /^Unlock your login keyring/);
  assert.match(
    locked.computers[0].error,
    /^Unlock your login keyring.* Last received evidence is retained\.$/,
  );
  keyring.unlock();
  await app.refreshComputer(computer.id);
  assert.match(
    app.snapshot().computers[0].error,
    /^Unlock your login keyring/,
    "A failed check is reused for a minute",
  );
  t.mock.timers.tick(61_000);
  await app.refreshComputer(computer.id);
  assert.equal(app.snapshot().credentialStorageAvailable, true);
  assert.match(
    app.snapshot().computers[0].error,
    /studio.*not accepting connections/,
    "The saved credential was read; only the network failed",
  );
});

test("a sharing listener that could not start for a locked keyring starts from the poll once it unlocks", async (t) => {
  const keyring = fakeKeyring({ locked: true });
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const certificate = createPeerCertificate("127.0.0.1");
  const handle = `${core.device.id}.${"B".repeat(22)}`;
  keyring.items.set(handle, Buffer.from(JSON.stringify(certificate)).toString("base64"));
  const port = await freePort();
  seedApplication(core, {
    sharing: { enabled: true, address: "127.0.0.1", port, fingerprint: certificate.fingerprint },
    secrets: [{ key: "certificate", encrypted: `keychain:v1:${handle}` }],
  });
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const app = await ApplicationService.create(
    core,
    undefined,
    undefined,
    undefined,
    keyring.options,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  assert.match(app.snapshot().sharing.error, /^Unlock your login keyring/);
  keyring.unlock();
  t.mock.timers.tick(30_000);
  await (app as any).polling;
  assert.match(app.snapshot().sharing.error, /^Unlock your login keyring/, "Reused for a minute");
  t.mock.timers.tick(30_000);
  await (app as any).polling;
  assert.equal(app.snapshot().sharing.error, null);
  assert.equal(app.snapshot().sharing.fingerprint, certificate.fingerprint);
  await new Promise((resolve, reject) => {
    const socket = connectTcp(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(undefined);
    });
    socket.once("error", reject);
  });
});

const unreadableCertificate =
  "The saved HTTPS certificate of this PC could not be read. Turn Network access off and on to create a new one; paired PCs must then pair again.";
const expiredCertificate =
  "The HTTPS certificate of this PC has expired. Turn Network access off and on to create a new one; paired PCs must then pair again.";
const unreadableNotice =
  "This PC created a new HTTPS certificate because the saved one could not be read. Paired PCs must pair again.";
const expiredNotice =
  "This PC created a new HTTPS certificate because the saved one had expired. Paired PCs must pair again.";
const day = 86_400_000;
const keychainSilent =
  "The OS keychain did not answer in time. If it is showing a prompt, answer it, then try again.";

// The certificate a listener serves, as a pairing client sees it.
const servedFingerprint = (port) =>
  new Promise((resolve, reject) => {
    const socket = connectTls({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const { fingerprint256 } = socket.getPeerCertificate();
      socket.destroy();
      resolve(fingerprint256.replaceAll(":", "").toLowerCase());
    });
    socket.once("error", reject);
  });

// A coordinator that restarts with a saved HTTPS certificate pinned as `pin` and Network access on (or
// off). `item` is what the keyring holds for it (null: the keychain item is gone), as after a reset login
// keychain or a data folder copied to another PC. `options` replaces the keyring's own credential options.
async function restartedSharing(
  t: TestContext,
  keyring: ReturnType<typeof fakeKeyring>,
  {
    pin,
    item,
    notice,
    enabled = true,
    options = keyring.options,
  }: {
    pin: string;
    item: string | null;
    notice?: string;
    enabled?: boolean;
    options?: CredentialOptions;
  },
) {
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const handle = `${core.device.id}.${"C".repeat(22)}`;
  const reference = `keychain:v1:${handle}`;
  if (item !== null) keyring.items.set(handle, Buffer.from(item).toString("base64"));
  const port = await freePort();
  seedApplication(core, {
    sharing: { enabled, address: "127.0.0.1", port, fingerprint: pin, notice },
    secrets: [{ key: "certificate", encrypted: reference }],
  });
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const app = await ApplicationService.create(core, undefined, undefined, undefined, options);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  return { app, core, reference, port };
}

// A certificate that cannot be served is never replaced behind the owner's back: a restart and the poll
// keep sharing off with a message, and turning Network access on creates the new one and says so.
async function renewedByOwner(t, { pin, item, error, notice }) {
  const keyring = fakeKeyring();
  const { app, core, reference, port } = await restartedSharing(t, keyring, { pin, item });
  const kept = [...keyring.items.keys()];
  const noListener = /Enable HTTPS sharing on this PC first/;
  assert.equal(app.snapshot().sharing.error, error, "Start-up");
  assert.throws(() => app.createInvitation(), noListener);
  t.mock.timers.tick(30_000);
  await (app as any).polling;
  assert.equal(app.snapshot().sharing.error, error, "The poll retry");
  assert.throws(() => app.createInvitation(), noListener);
  assert.deepEqual((core.readApplication() as StoredApplication).secrets, [
    { key: "certificate", encrypted: reference },
  ]);
  assert.deepEqual([...keyring.items.keys()], kept, "Nothing was replaced");

  const renewed = decodeApplicationSnapshot(await app.changeSharing(true, "127.0.0.1", port));
  assert.notEqual(renewed.sharing.fingerprint, pin);
  assert.equal(renewed.sharing.error, null);
  assert.equal(renewed.sharing.notice, notice);
  const [saved] = (core.readApplication() as StoredApplication).secrets;
  assert.match(saved.encrypted, /^keychain:v1:/);
  assert.notEqual(saved.encrypted, reference, "The old reference is replaced");
  assert.equal(keyring.items.size, 1, "The old item is deleted, the new one kept");
  const [stored] = keyring.items.values();
  assert.equal(
    JSON.parse(Buffer.from(stored, "base64").toString("utf8")).fingerprint,
    renewed.sharing.fingerprint,
  );
  assert.equal(await servedFingerprint(port), renewed.sharing.fingerprint);
  const link = JSON.parse(Buffer.from(app.createInvitation().invitation, "base64url").toString());
  assert.equal(link.fingerprint, renewed.sharing.fingerprint, "Pairing links carry the new pin");

  // Off clears the notice. Nobody is paired, so the certificate goes with it, and the next enable
  // makes another and says nothing: no PC has to pair again.
  assert.equal((await app.changeSharing(false)).sharing.notice, null);
  assert.equal(keyring.items.size, 0);
  const again = await app.changeSharing(true, "127.0.0.1", port);
  assert.notEqual(again.sharing.fingerprint, renewed.sharing.fingerprint);
  assert.equal(again.sharing.notice, null);
  assert.equal(keyring.items.size, 1);
}

test("a saved certificate whose keychain item is gone is replaced only when the owner turns sharing on", async (t) => {
  await renewedByOwner(t, {
    pin: createPeerCertificate("127.0.0.1").fingerprint,
    item: null,
    error: unreadableCertificate,
    notice: unreadableNotice,
  });
});

test("a saved certificate that does not parse is replaced only when the owner turns sharing on", async (t) => {
  await renewedByOwner(t, {
    pin: createPeerCertificate("127.0.0.1").fingerprint,
    item: "this is not a certificate record",
    error: unreadableCertificate,
    notice: unreadableNotice,
  });
});

test("an expired certificate is replaced only when the owner turns sharing on", async (t) => {
  const lapsed = createPeerCertificate("127.0.0.1", new Date(Date.now() - 400 * day));
  await renewedByOwner(t, {
    pin: lapsed.fingerprint,
    item: JSON.stringify(lapsed),
    error: expiredCertificate,
    notice: expiredNotice,
  });
});

// Two PCs, each with Network access on over real HTTPS on loopback and its own stand-in keyring.
async function twoSharingPcs(t: TestContext) {
  const pc = async () => {
    const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
    core.changeSettings({ paused: true });
    const app = await ApplicationService.create(
      core,
      undefined,
      undefined,
      undefined,
      fakeKeyring().options,
    );
    t.after(async () => {
      await app.close();
      await core.close();
    });
    const port = await freePort();
    await app.changeSharing(true, "127.0.0.1", port);
    return { app, core, origin: `https://127.0.0.1:${port}` };
  };
  const pcs = { desk: await pc(), den: await pc() };
  t.after(() => cleanupTemporary(t));
  return pcs;
}

test("one pairing link connects both PCs when each owner agrees to it", async (t) => {
  const { desk, den } = await twoSharingPcs(t);
  const link = den.app.createInvitation(true).invitation;
  assert.equal(parsePairingInvitation(link).identity.mutual, true);

  const paired = await desk.app.pairComputer(link, undefined, true);
  assert.equal(paired.backError, null);
  // The desk reads the den, and is one of its paired clients.
  assert.deepEqual(
    paired.computers.map((c) => [c.deviceId, c.origin, c.error]),
    [[den.core.device.id, den.origin, null]],
  );
  assert.deepEqual(
    den.app.snapshot().sharing.clients.map((c) => c.deviceId),
    [desk.core.device.id],
  );
  // And the den reads the desk, without a second link.
  const [back] = den.app.snapshot().computers;
  assert.equal(back.deviceId, desk.core.device.id);
  assert.equal(back.origin, desk.origin);
  assert.deepEqual(
    desk.app.snapshot().sharing.clients.map((c) => c.deviceId),
    [den.core.device.id],
  );
  const read = await den.app.refreshComputer(back.id);
  assert.equal(read.computers[0].error, null);
  assert.equal(den.app.computerSnapshot(back.id).snapshot?.device.id, desk.core.device.id);
  // Neither side's update or triage permission is granted by this.
  for (const pcs of [desk, den])
    assert.deepEqual(
      pcs.app.snapshot().sharing.clients.map((c) => [c.canUpdate, c.canTriage]),
      [[undefined, undefined]],
    );
  // The link the desk made for the way back was used, and no other is left open.
  assert.throws(() => (desk.app as any).acceptPair("x".repeat(43), "Other", randomUUID()), {
    message: /invalid, expired, or already used/,
  });
});

test("the way back is offered only for a link made for both ways, and only with Network access on here", async (t) => {
  const { desk, den } = await twoSharingPcs(t);
  const oneWay = den.app.createInvitation().invitation;
  assert.equal(parsePairingInvitation(oneWay).identity.mutual, undefined);
  await assert.rejects(desk.app.pairComputer(oneWay, undefined, true), {
    message: /did not ask to read this PC/,
  });
  await desk.app.changeSharing(false);
  const bothWays = den.app.createInvitation(true).invitation;
  await assert.rejects(desk.app.pairComputer(bothWays, undefined, true), {
    message: "Enable HTTPS sharing on this PC first.",
  });
  await assert.rejects(desk.app.pairComputer(bothWays, { host: "den", port: 22 }, true), {
    message: /over SSH/,
  });
  assert.equal(den.app.snapshot().sharing.clients.length, 0, "No refusal used the link up");
  // Unticked, the same link pairs one way as before.
  const paired = await desk.app.pairComputer(bothWays);
  assert.equal(paired.backError, null);
  assert.equal(paired.computers.length, 1);
  assert.equal(den.app.snapshot().computers.length, 0);
});

test("a PC adds the other one only when its own owner made the link for both ways", async (t) => {
  const { desk, den } = await twoSharingPcs(t);
  const send = (link: string, back: string) => {
    const { identity } = parsePairingInvitation(link);
    return peerRequest(identity.origin, identity.fingerprint, "/pair", {
      body: { code: identity.code, label: "Desk", deviceId: desk.core.device.id, back },
    }) as Promise<{ token: string; back?: unknown }>;
  };
  // A one-way link: the client is paired, and its offer of the way back is refused.
  const unasked = await send(
    den.app.createInvitation().invitation,
    desk.app.createInvitation().invitation,
  );
  assert.match(unasked.token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(String(unasked.back), /did not ask to read that PC/);
  assert.equal(den.app.snapshot().computers.length, 0);

  // A link for both ways, answered with an invitation to some other PC than the one pairing.
  const elsewhere = Buffer.from(
    JSON.stringify({
      ...parsePairingInvitation(desk.app.createInvitation().invitation).identity,
      deviceId: randomUUID(),
    }),
  ).toString("base64url");
  const swapped = await send(den.app.createInvitation(true).invitation, elsewhere);
  assert.match(String(swapped.back), /another PC/);
  assert.equal(den.app.snapshot().computers.length, 0);
});

test("a connected PC is asked to scan one project, and a project it no longer has costs no turn", async (t) => {
  const { desk, den } = await twoSharingPcs(t);
  const folder = join(await temporary(t), "den-project");
  await mkdir(folder);
  await writeFile(join(folder, "package.json"), files["package.json"]);
  await writeFile(join(folder, "package-lock.json"), files["package-lock.json"]);
  const monitored = await den.core.addProject({ path: folder, mode: "maintained" });
  const paired = await desk.app.pairComputer(den.app.createInvitation().invitation);
  const [{ id }] = paired.computers;
  const asked = t.mock.method(den.core, "requestScan");
  const logged: { event: string; fields: Record<string, unknown> }[] = [];
  den.app.audit = (event) => logged.push(event);
  const [reader] = den.app.snapshot().sharing.clients;
  // The den says when each paired PC last read it: pairing ends with a first read.
  assert.ok(Date.now() - Date.parse(reader.lastReadAt ?? "") < 60_000, "Last read just now");

  await assert.rejects(desk.app.scanComputer(id, randomUUID()), {
    message: `That project is no longer monitored on ${den.core.device.label}. Refresh to see its current projects.`,
  });
  await desk.app.scanComputer(id, monitored.id);
  assert.deepEqual(asked.mock.calls.at(-1).arguments, [
    { target: "projects", projectId: monitored.id },
    reader.label,
  ]);
  // The den's own history and log say who asked: its owner did not start this scan.
  const attempt = () => den.core.snapshot().history[0];
  while (!attempt() || attempt().status === "scanning")
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([attempt().trigger, attempt().requestedBy], ["manual", reader.label]);
  assert.deepEqual(logged, [
    {
      level: "info",
      event: "client.scan_requested",
      fields: { client: reader.id, target: "project" },
    },
  ]);
  // The accepted request is the one that counts against the ten seconds between scans.
  await assert.rejects(desk.app.scanComputer(id), { message: /asked to scan recently/ });
  assert.equal(asked.mock.callCount(), 2);

  // A pairing code the den refuses is in its log too, with how many tries the link has had.
  const { identity } = parsePairingInvitation(den.app.createInvitation().invitation);
  const wrong = Buffer.from(JSON.stringify({ ...identity, code: "A".repeat(43) }));
  await assert.rejects(desk.app.pairComputer(wrong.toString("base64url")));
  assert.deepEqual(logged.at(-1), {
    level: "warn",
    event: "pairing.refused",
    fields: { attempts: 1 },
  });
});

test("removing a connected PC says whether that PC was told to end this PC's access", async (t) => {
  const { desk, den } = await twoSharingPcs(t);
  const pair = async () =>
    (await desk.app.pairComputer(den.app.createInvitation().invitation)).computers[0].id;
  const listed = () => den.app.snapshot().sharing.clients.length;

  const told = await desk.app.removeComputer(await pair());
  assert.equal(told.revokeError, null);
  assert.equal(told.computers.length, 0);
  assert.equal(listed(), 0, "The den dropped the desk");

  // The den ended the pairing first: there is nothing left there to end.
  const ended = await pair();
  den.app.revokeClient(den.app.snapshot().sharing.clients[0].id);
  assert.equal((await desk.app.removeComputer(ended)).revokeError, null);

  // The den cannot be reached: the desk forgets it all the same, and says the den still lists it.
  const unreachable = await pair();
  const label = den.core.device.label;
  await den.app.changeSharing(false);
  const untold = await desk.app.removeComputer(unreachable);
  assert.equal(
    untold.revokeError,
    `${label}'s address answered, but Versionstead is not accepting connections there.`,
  );
  assert.equal(untold.computers.length, 0);
  assert.equal(listed(), 1, "Still an authorized client there");
  assert(
    !(desk.core.readApplication() as StoredApplication).secrets.some((secret) =>
      secret.key.startsWith("computer:"),
    ),
    "The credential is forgotten either way",
  );
});

test("Network access turned off keeps its certificate only while a paired PC depends on it", async (t) => {
  const { desk, den } = await twoSharingPcs(t);
  const saved = () =>
    (den.core.readApplication() as StoredApplication).secrets.some(
      (secret) => secret.key === "certificate",
    );
  await desk.app.pairComputer(den.app.createInvitation().invitation);
  const pin = den.app.snapshot().sharing.fingerprint;
  await den.app.changeSharing(false);
  assert.equal(saved(), true, "The desk holds this pin, so it must survive the switch");
  await den.app.changeSharing(true);
  assert.equal(den.app.snapshot().sharing.fingerprint, pin);

  // Nobody is paired any more: the credential leaves the keychain with the last of them, or with the switch.
  await den.app.changeSharing(false);
  den.app.revokeClient(den.app.snapshot().sharing.clients[0].id);
  for (let tries = 0; saved() && tries < 100; tries++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(saved(), false, "Removed with the last paired PC");
  assert.equal(den.app.snapshot().sharing.fingerprint, null, "No pin is shown for a removed one");
  await den.app.changeSharing(true);
  assert.notEqual(den.app.snapshot().sharing.fingerprint, pin);
  await den.app.changeSharing(false);
  assert.equal(saved(), false, "Removed when Network access is turned off");
});

test("a PC running on a copy of another PC's data folder is not taken for that PC", async (t) => {
  const start = async (dataDir: string) => {
    const core = new MonitoringCoordinator({ dataDir, lookup: false });
    core.changeSettings({ paused: true });
    const app = await ApplicationService.create(
      core,
      undefined,
      undefined,
      undefined,
      fakeKeyring().options,
    );
    t.after(async () => {
      await app.close();
      await core.close();
    });
    await app.changeSharing(true, "127.0.0.1", await freePort());
    return { app, core };
  };
  const first = await temporary(t);
  await new MonitoringCoordinator({ dataDir: first, lookup: false }).close();
  const second = await temporary(t);
  await cp(first, second, { recursive: true });
  const den = await start(first);
  const copy = await start(second);
  const desk = await start(await temporary(t));
  t.after(() => cleanupTemporary(t));
  assert.equal(copy.core.device.id, den.core.device.id, "The copy carries the same identity");
  const link = (pc: typeof den) => pc.app.createInvitation().invitation;

  // The two cannot pair, and now say why. A PC's own link pasted back is still the simple mistake.
  await assert.rejects(copy.app.pairComputer(link(den)), { message: /share one identity/ });
  await assert.rejects(den.app.pairComputer(link(den)), {
    message: "This invitation belongs to this PC. Create it on the other PC.",
  });

  // A third PC that reads the den is not quietly pointed at the copy while the den still answers.
  const [original] = (await desk.app.pairComputer(link(den))).computers;
  await assert.rejects(desk.app.pairComputer(link(copy)), {
    message: /still answers at .* share one identity/,
  });
  assert.deepEqual(
    desk.app.snapshot().computers.map((c) => [c.id, c.origin, c.fingerprint]),
    [[original.id, original.origin, original.fingerprint]],
  );
  assert.equal(copy.app.snapshot().sharing.clients.length, 0, "The copy's link was not used up");

  // With the den gone, the same identity at a new place is that PC again, as after a new certificate.
  await den.app.changeSharing(false);
  const [moved] = (await desk.app.pairComputer(link(copy))).computers;
  assert.equal(moved.id, original.id);
  assert.equal(moved.fingerprint, copy.app.snapshot().sharing.fingerprint);
});

test("the certificate's expiry is told ahead, and a host still running when it passes stops serving it", async (t) => {
  const keyring = fakeKeyring();
  // Made 360 days ago, so it has just under five days left.
  const ageing = createPeerCertificate("127.0.0.1", new Date(Date.now() - 360 * day));
  const expiresAt = new X509Certificate(ageing.cert).validToDate.toISOString();
  const { app, core, port } = await restartedSharing(t, keyring, {
    pin: ageing.fingerprint,
    item: JSON.stringify(ageing),
  });
  const served = decodeApplicationSnapshot(app.snapshot()).sharing;
  assert.equal(served.error, null);
  assert.equal(served.certificateExpiresAt, expiresAt);
  assert.equal(await servedFingerprint(port), ageing.fingerprint);

  // The PC stays on past the date: nothing restarts it, so the poll is what notices.
  t.mock.timers.setTime(Date.parse(expiresAt) + 1000);
  t.mock.timers.tick(30_000);
  await (app as any).polling;
  const lapsed = decodeApplicationSnapshot(app.snapshot()).sharing;
  assert.equal(lapsed.error, expiredCertificate);
  assert.equal(lapsed.certificateExpiresAt, null);
  assert.throws(() => app.createInvitation(), /Enable HTTPS sharing on this PC first/);
  await assert.rejects(servedFingerprint(port), "Nothing answers on the port any more");
  assert.equal((core.readApplication() as StoredApplication).sharing.error, expiredCertificate);

  const renewed = decodeApplicationSnapshot(await app.changeSharing(true, "127.0.0.1", port));
  assert.equal(renewed.sharing.error, null);
  assert.equal(renewed.sharing.notice, expiredNotice);
  assert.ok(Date.parse(renewed.sharing.certificateExpiresAt!) > Date.now() + 300 * day);
});

test("sharing that is off, or that could not start, names no certificate expiry", async (t) => {
  const keyring = fakeKeyring();
  const certificate = createPeerCertificate("127.0.0.1");
  const { app } = await restartedSharing(t, keyring, {
    pin: certificate.fingerprint,
    item: JSON.stringify(certificate),
    enabled: false,
  });
  assert.equal(decodeApplicationSnapshot(app.snapshot()).sharing.certificateExpiresAt, null);
});

test("a renewal whose listener could not start keeps its notice until the new certificate is served", async (t) => {
  const keyring = fakeKeyring();
  const lost = createPeerCertificate("127.0.0.1");
  const { app, core, reference, port } = await restartedSharing(t, keyring, {
    pin: lost.fingerprint,
    item: null, // The keychain item of the saved certificate is gone.
  });
  assert.equal(app.snapshot().sharing.error, unreadableCertificate, "Start-up");
  // Something else holds the port, so the owner's switch creates and stores the new certificate and
  // then cannot serve it. The PCs that pinned the old one are cut off already.
  const blocker = createHttpServer();
  t.after(() => blocker.close());
  await new Promise((resolve) => blocker.listen(port, "127.0.0.1", () => resolve(undefined)));
  await assert.rejects(app.changeSharing(true, "127.0.0.1", port), {
    message: /^Could not start HTTPS sharing/,
  });
  assert.equal(app.snapshot().sharing.notice, unreadableNotice);
  const failed = core.readApplication() as StoredApplication;
  assert.equal(failed.sharing.enabled, false);
  assert.equal(failed.sharing.notice, unreadableNotice, "Saved with the failure");
  assert.equal(failed.sharing.fingerprint, lost.fingerprint, "The pin is still the old one");
  const [stored] = failed.secrets;
  assert.notEqual(stored.encrypted, reference, "The new certificate is stored");
  assert.equal(keyring.items.size, 1);

  // The next enable reads that new certificate, which is not the stored pin yet: it keeps the notice.
  await new Promise((resolve) => blocker.close(resolve));
  const live = decodeApplicationSnapshot(await app.changeSharing(true, "127.0.0.1", port));
  assert.notEqual(live.sharing.fingerprint, lost.fingerprint);
  assert.equal(live.sharing.error, null);
  assert.equal(
    live.sharing.notice,
    unreadableNotice,
    "Told still: this certificate just went live",
  );
  assert.equal((core.readApplication() as StoredApplication).sharing.notice, unreadableNotice);
  assert.equal(await servedFingerprint(port), live.sharing.fingerprint);
  assert.equal(
    (core.readApplication() as StoredApplication).secrets[0].encrypted,
    stored.encrypted,
    "Not replaced again",
  );

  // Turning sharing off and on clears the notice; with nobody paired the next certificate is a new one.
  assert.equal((await app.changeSharing(false)).sharing.notice, null);
  const again = await app.changeSharing(true, "127.0.0.1", port);
  assert.equal(again.sharing.notice, null);
});

test("a locked store never causes a new certificate: both paths report the store's message", async (t) => {
  const keyring = fakeKeyring({ locked: true });
  const saved = createPeerCertificate("127.0.0.1");
  const { app, core, reference, port } = await restartedSharing(t, keyring, {
    pin: saved.fingerprint,
    item: JSON.stringify(saved),
    notice: unreadableNotice, // Left by a renewal before this restart.
  });
  const handle = reference.slice("keychain:v1:".length);
  const locked = /^Unlock your login keyring/;
  assert.match(app.snapshot().sharing.error, locked, "Start-up");
  t.mock.timers.tick(30_000);
  await (app as any).polling;
  assert.match(app.snapshot().sharing.error, locked, "The poll retry");
  await assert.rejects(app.changeSharing(true, "127.0.0.1", port), { message: locked });
  assert.match(app.snapshot().sharing.error, locked, "The owner's switch");
  assert.deepEqual((core.readApplication() as StoredApplication).secrets, [
    { key: "certificate", encrypted: reference },
  ]);
  assert.deepEqual([...keyring.items.keys()], [handle], "No new item");
  assert.equal(
    (core.readApplication() as StoredApplication).sharing.notice,
    unreadableNotice,
    "Neither renewed nor cleared",
  );
  // Unlocked, the saved certificate is served as it was; this enable did not renew, so it clears the notice.
  keyring.unlock();
  t.mock.timers.tick(61_000);
  await (app as any).polling;
  const unlocked = await app.changeSharing(true, "127.0.0.1", port);
  assert.equal(unlocked.sharing.fingerprint, saved.fingerprint);
  assert.equal(unlocked.sharing.notice, null);
  assert.equal(await servedFingerprint(port), saved.fingerprint);
  assert.deepEqual([...keyring.items.keys()], [handle]);
});

test("a keychain read that never answers is a storage failure, so the owner's switch does not renew the certificate", async (t) => {
  const keyring = fakeKeyring();
  const saved = createPeerCertificate("127.0.0.1");
  // A read of the silent item outlives its time limit, which the real runner rejects; everything else
  // is answered, so a replacement certificate could be stored and read back if one were made.
  let silent = null;
  const run = (file, args, input, timeout) =>
    silent !== null && args[0] === "lookup" && args.at(-1) === silent
      ? runKeychain(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], "", 50)
      : keyring.options.run(file, args, input, timeout);
  // Sharing was off before this restart, so the owner's switch is the first thing to read the certificate.
  const { app, core, reference, port } = await restartedSharing(t, keyring, {
    pin: saved.fingerprint,
    item: JSON.stringify(saved),
    enabled: false,
    options: { ...keyring.options, run },
  });
  const handle = reference.slice("keychain:v1:".length);
  silent = handle;
  await assert.rejects(app.changeSharing(true, "127.0.0.1", port), { message: keychainSilent });
  assert.equal(app.snapshot().sharing.error, keychainSilent, "The storage's own message");
  assert.equal(app.snapshot().sharing.notice ?? null, null);
  assert.deepEqual((core.readApplication() as StoredApplication).secrets, [
    { key: "certificate", encrypted: reference },
  ]);
  assert.deepEqual([...keyring.items.keys()], [handle], "Nothing was stored in its place");
  // It was not remembered as an unreadable credential: once the keychain answers and the storage is
  // checked again, the same certificate is served at once.
  silent = null;
  assert.equal(await app.checkCredentialStorage(true), null);
  const again = await app.changeSharing(true, "127.0.0.1", port);
  assert.equal(again.sharing.fingerprint, saved.fingerprint);
  assert.equal(again.sharing.notice ?? null, null);
  assert.equal(await servedFingerprint(port), saved.fingerprint);
  assert.deepEqual([...keyring.items.keys()], [handle]);
});

test("a DPAPI run that never finishes makes credential storage unavailable for a minute, then clears itself", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const computer = pairedComputer("studio");
  seedApplication(core, {
    computers: [computer],
    secrets: [{ key: `computer:${computer.id}`, encrypted: "QUJD" }],
  });
  const app = await ApplicationService.create(core, undefined, undefined, undefined, {
    platform: "win32",
  });
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  await app.readSnapshot(); // Its tool discovery finishes under the real SystemRoot.
  // A SystemRoot without PowerShell gives the run no exit code, as a timeout does.
  const systemRoot = process.env.SystemRoot;
  process.env.SystemRoot = await temporary(t);
  try {
    await app.refreshComputer(computer.id);
  } finally {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
  }
  const message = "Windows did not finish reading the protected credential. Try again.";
  assert.equal(app.snapshot().computers[0].error, `${message} Last received evidence is retained.`);
  assert.equal(app.snapshot().credentialStorageAvailable, false);
  assert.equal(app.snapshot().credentialStorageIssue, message);
  // The check is held for a minute and then run again, which finds DPAPI usable.
  t.mock.timers.tick(61_000);
  assert.equal(await app.checkCredentialStorage(), null);
  assert.equal(app.snapshot().credentialStorageAvailable, true);
});

test("a keyring that locks after a successful check is reported locked, never taken for a missing credential", async (t) => {
  const keyring = fakeKeyring();
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const computers = ["read", "removed"].map(pairedComputer);
  const secrets = [];
  for (const [index, computer] of computers.entries()) {
    computer.origin = `https://127.0.0.1:${await freePort()}`;
    const handle = `${core.device.id}.${String(index).repeat(22)}`;
    keyring.items.set(
      handle,
      Buffer.from(randomBytes(32).toString("base64url")).toString("base64"),
    );
    secrets.push({ key: `computer:${computer.id}`, encrypted: `keychain:v1:${handle}` });
  }
  seedApplication(core, { computers, secrets });
  const app = await ApplicationService.create(
    core,
    undefined,
    undefined,
    undefined,
    keyring.options,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const [read, removed] = computers;
  await app.refreshComputer(removed.id); // Reads its token while the keyring is open.
  // A successful check is held, so each call below meets the locked keyring on its own; secret-tool
  // answers a locked lookup or clear exactly as it answers a missing item.
  const lockedDuring = async (operation) => {
    assert.equal((await app.discover(true)).credentialStorageAvailable, true, "Refresh rechecks");
    keyring.lock();
    await operation();
    assert.match(app.snapshot().credentialStorageIssue, /^Unlock your login keyring/);
    keyring.unlock();
  };
  await lockedDuring(() => app.refreshComputer(read.id));
  assert.match(
    app.snapshot().computers[0].error,
    /^Unlock your login keyring.* Last received evidence is retained\.$/,
  );
  const port = await freePort();
  await lockedDuring(() =>
    assert.rejects(app.changeSharing(true, "127.0.0.1", port), {
      message: /^Unlock your login keyring/,
    }),
  );
  await lockedDuring(() => app.removeComputer(removed.id));
  assert.deepEqual(
    app.snapshot().computers.map((c) => c.id),
    [read.id],
  );
  assert.equal(keyring.items.size, 2, "The removed PC's item stays in the locked keyring");
});

test("pairing proves the credential store works before it uses up the other PC's invitation", async (t) => {
  const presented = [];
  const peer = async (_origin, _fingerprint, path) => {
    presented.push(path);
    throw new Error("The test never reaches the other PC.");
  };
  const opened = [];
  t.after(async () => {
    for (const { app, core } of opened) {
      await app.close();
      await core.close();
    }
    await cleanupTemporary(t);
  });
  const open = async (credentials) => {
    const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
    core.changeSettings({ paused: true });
    const app = await ApplicationService.create(core, undefined, peer, undefined, credentials);
    opened.push({ app, core });
    return app;
  };
  // Windows: DPAPI that cannot run (this SystemRoot has no PowerShell) fails a throwaway protect first.
  const windows = await open({ platform: "win32" });
  await windows.readSnapshot(); // Its tool discovery finishes under the real SystemRoot.
  const systemRoot = process.env.SystemRoot;
  process.env.SystemRoot = await temporary(t);
  try {
    await assert.rejects(
      windows.pairComputer(pairingInvitation()),
      /Windows did not finish protecting the credential/,
    );
  } finally {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
  }
  // macOS and Linux: a keyring locked since the last successful check is probed again, not trusted.
  const keyring = fakeKeyring();
  const linux = await open(keyring.options);
  assert.equal((await linux.readSnapshot()).credentialStorageAvailable, true);
  keyring.lock();
  await assert.rejects(linux.pairComputer(pairingInvitation()), {
    message: /^Unlock your login keyring/,
  });
  assert.deepEqual(presented, [], "Neither invitation reached its PC");
});

test("a credential missing from the keychain is read again at most once a minute, and only Linux probes after it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const opened = [];
  t.after(async () => {
    for (const { app, core } of opened) {
      await app.close();
      await core.close();
    }
    await cleanupTemporary(t);
  });
  for (const store of [fakeKeyring(), fakeSecurity()]) {
    const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
    core.changeSettings({ paused: true });
    const computer = pairedComputer("studio");
    const handle = `${core.device.id}.${"F".repeat(22)}`; // Never stored.
    seedApplication(core, {
      computers: [computer],
      secrets: [{ key: `computer:${computer.id}`, encrypted: `keychain:v1:${handle}` }],
    });
    const app = await ApplicationService.create(
      core,
      undefined,
      undefined,
      undefined,
      store.options,
    );
    opened.push({ app, core });
    await app.readSnapshot(); // The storage check.
    const checked = store.calls.length;
    for (let poll = 0; poll < 6; poll++) {
      t.mock.timers.tick(30_000);
      await (app as any).polling;
    }
    const calls = store.calls.slice(checked);
    const linux = store.options.platform === "linux";
    assert.equal(
      calls.filter((call) => call.args.includes(handle)).length,
      3,
      "Three minutes of polls read the item three times",
    );
    assert.equal(
      calls.filter((call) => call.args[0] === (linux ? "store" : "-i")).length,
      linux ? 3 : 0,
      "Only Linux, where a locked lookup looks like a missing item, probes after one",
    );
    // A store locked since then is still reported as locked once the minute is up.
    store.lock();
    t.mock.timers.tick(30_000);
    await (app as any).polling;
    assert.match(
      app.snapshot().computers[0].error,
      linux ? /^Unlock your login keyring/ : /^Unlock your macOS login keychain/,
    );
    await app.close(); // Its interval must not poll during the next store's minutes.
  }
});

test("provider refresh and repository lists on a locked keyring say to unlock it, not to reconnect", async (t) => {
  const keyring = fakeKeyring({ locked: true });
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const handle = `${core.device.id}.${"E".repeat(22)}`;
  keyring.items.set(handle, Buffer.from("fixture-token").toString("base64"));
  seedApplication(core, {
    providers: { github: { enabled: true, account: "fixture-owner" } },
    secrets: [{ key: "provider:github", encrypted: `keychain:v1:${handle}` }],
  });
  const app = await ApplicationService.create(
    core,
    providerFixture().fetcher,
    undefined,
    undefined,
    keyring.options,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const unlock = /^Unlock your login keyring/;
  assert.match((await app.discover(true)).providers[0].error, unlock);
  await assert.rejects(app.repositories("github"), { message: unlock });
  assert.match((core.readApplication() as StoredApplication).providers[0].error, unlock);
});

// A paired PC whose evidence comes from a second coordinator through an injected peer, so a refresh
// needs neither HTTPS nor protected credentials and runs on every platform.
async function pairedApplication(t) {
  const { credentials } = await testCredentials(t);
  const remote = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  remote.changeSettings({ paused: true });
  // The name it was paired under: a reader takes a PC's name from its evidence, not this machine's.
  remote.renameDevice("remote");
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const computer = { ...pairedComputer("remote"), deviceId: remote.device.id };
  seedApplication(core, { computers: [computer] });
  const peer = {
    offline: false,
    /** What each evidence request said the reader holds. */
    asked: [] as unknown[],
    /** Where each request went, with the certificate pin and credential it carried. */
    reached: [] as unknown[][],
    /** Addresses nothing answers at. */
    gone: new Set<string>(),
    answer: null as null | ((options: { nonce?: string }) => unknown),
  };
  const opened = [];
  t.after(async () => {
    for (const app of opened) await app.close();
    await core.close();
    await remote.close();
    await cleanupTemporary(t);
  });
  const open = async () => {
    const app = await ApplicationService.create(
      core,
      undefined,
      async (origin, fingerprint, path, options = {}) => {
        assert.equal(path, "/evidence");
        peer.reached.push([origin, fingerprint, options.token]);
        if (peer.offline || peer.gone.has(origin)) throw new Error("offline");
        peer.asked.push(options.have);
        if (peer.answer) return peer.answer(options);
        // As the listener does: a reader that names the evidence it holds is told when that is current.
        const snapshot = sharedEvidence(remote.snapshot());
        return options.have !== undefined && options.have === evidenceDigest(snapshot)
          ? { nonce: options.nonce, unchanged: true }
          : { nonce: options.nonce, snapshot };
      },
      undefined,
      credentials,
    );
    // Pairing stores this token protected; the injected peer only needs the service to find one.
    (app as any).plainSecrets.set(`computer:${computer.id}`, "fixture-token");
    opened.push(app);
    return app;
  };
  return { core, remote, computer, peer, open, app: await open() };
}

test("a connected PC that was renamed is listed under its new name after the next read", async (t) => {
  const { app, core, remote, computer, peer } = await pairedApplication(t);
  remote.renameDevice("Studio desk");
  const read = await app.refreshComputer(computer.id);
  assert.equal(read.computers[0].label, "Studio desk");
  assert.equal((core.readApplication() as StoredApplication).computers[0].label, "Studio desk");
  // A name this PC would refuse in a pairing link is not taken from evidence either.
  for (const label of ["x".repeat(101), "two\nlines", ""]) {
    peer.answer = (options) => ({
      nonce: options.nonce,
      snapshot: { ...sharedEvidence(remote.snapshot()), device: { ...remote.device, label } },
    });
    await app.refreshComputer(computer.id);
    assert.equal(app.snapshot().computers[0].label, "Studio desk");
    assert.equal(app.snapshot().computers[0].error, null);
  }
});

test("a refresh that brings the evidence already held is not saved, and a changed one is", async (t) => {
  const { app, core, remote, computer } = await pairedApplication(t);
  const writes = t.mock.method(core, "writeApplication");
  const saved = () => (core.readApplication() as StoredApplication).computers[0];

  await app.refreshComputer(computer.id);
  assert.equal(writes.mock.callCount(), 1, "The first evidence is a durable change");
  const first = app.snapshot().computers[0];
  assert.match(first.snapshotDigest, /^[a-f0-9]{64}$/);
  assert(!("snapshot" in first), "The record the interface polls does not copy the evidence");
  assert.equal(saved().snapshot, null, "application_state omits large inline peer snapshots");
  assert.equal(core.readPeerSnapshot(computer.id)?.snapshot.device.id, remote.device.id);
  assert.equal(saved().checkedAt, first.checkedAt);

  await delay(20);
  await app.refreshComputer(computer.id);
  await app.refreshComputer(computer.id);
  assert.equal(writes.mock.callCount(), 1, "Identical evidence leaves the saved state alone");
  const unchanged = app.snapshot().computers[0];
  assert.equal(unchanged.snapshotDigest, first.snapshotDigest);
  assert(unchanged.checkedAt > first.checkedAt, "The time of the check still advances in memory");
  assert.equal(saved().checkedAt, first.checkedAt, "It is saved only along with a durable change");

  remote.changeSettings({ pcIntervalMinutes: 17 });
  await app.refreshComputer(computer.id);
  assert.equal(writes.mock.callCount(), 2, "Changed evidence is saved");
  assert.equal(core.readPeerSnapshot(computer.id)?.snapshot.settings.pcIntervalMinutes, 17);
  const changed = app.snapshot().computers[0];
  assert.notEqual(changed.snapshotDigest, first.snapshotDigest);
  assert.equal(saved().checkedAt, changed.checkedAt, "A save carries the latest check time");
  assert.equal(app.computerSnapshot(computer.id).snapshot.settings.pcIntervalMinutes, 17);
});

test("a refresh names the evidence it holds, keeps it when the PC says nothing changed, and trusts that only when it asked", async (t) => {
  const { app, remote, computer, peer } = await pairedApplication(t);
  await app.refreshComputer(computer.id);
  const first = app.snapshot().computers[0];
  assert.deepEqual(peer.asked, [undefined], "Nothing is held before the first evidence");

  await delay(20);
  await app.refreshComputer(computer.id);
  // The digest this PC computed is the one the other PC computes: only then can it answer "unchanged".
  assert.deepEqual(peer.asked, [undefined, first.snapshotDigest]);
  const unchanged = app.snapshot().computers[0];
  assert.equal(unchanged.error, null);
  assert.equal(unchanged.snapshotDigest, first.snapshotDigest);
  assert(unchanged.checkedAt > first.checkedAt, "An unchanged answer is still a successful check");
  assert.equal(app.computerSnapshot(computer.id).snapshot.device.id, remote.device.id);

  remote.changeSettings({ pcIntervalMinutes: 17 });
  await app.refreshComputer(computer.id);
  assert.equal(app.computerSnapshot(computer.id).snapshot.settings.pcIntervalMinutes, 17);

  // "Unchanged" with another request's nonce is not an answer to this request.
  peer.answer = () => ({ nonce: "x".repeat(43), unchanged: true });
  await app.refreshComputer(computer.id);
  assert.match(app.snapshot().computers[0].error, /retained/);
  assert.equal(app.computerSnapshot(computer.id).snapshot.settings.pcIntervalMinutes, 17);
});

test("a PC that says nothing changed to a reader holding nothing is not believed", async (t) => {
  const { app, computer, peer } = await pairedApplication(t);
  peer.answer = (options) => ({ nonce: options.nonce, unchanged: true });
  await app.refreshComputer(computer.id);
  assert.deepEqual(peer.asked, [undefined]);
  const read = app.snapshot().computers[0];
  assert.match(read.error, /retained/);
  assert.equal(read.snapshotDigest, null);
});

test("a connected PC's address is changed only once the same PC answers there, with the pairing kept", async (t) => {
  const { app, core, computer, peer } = await pairedApplication(t);
  await app.refreshComputer(computer.id);
  const before = app.snapshot().computers[0];
  const moved = "https://192.168.1.77:4389";

  // Nothing answers at the new address yet: the old one stays.
  peer.gone.add(moved);
  await assert.rejects(app.changeComputerAddress(computer.id, moved), (error: Error) => {
    assert.match(
      error.message,
      /remote did not answer at 192\.168\.1\.77:4389, so its address was not changed/,
    );
    return true;
  });
  assert.equal(app.snapshot().computers[0].origin, before.origin);
  await assert.rejects(app.changeComputerAddress(computer.id, "http://example.com"), {
    message: "Use an HTTPS address on your LAN or Tailscale network.",
  });
  await assert.rejects(app.changeComputerAddress(randomUUID(), moved), {
    message: "This PC is no longer connected.",
  });

  peer.gone.clear();
  peer.reached.length = 0;
  const changed = (await app.changeComputerAddress(computer.id, moved)).computers[0];
  assert.equal(changed.origin, moved);
  assert.equal(changed.id, before.id, "The same connection, not a new pairing");
  assert.equal(changed.error, null);
  // The new address was asked with the certificate pin and credential of the existing pairing.
  assert.deepEqual(peer.reached[0], [moved, computer.fingerprint, "fixture-token"]);
  assert.equal((core.readApplication() as StoredApplication).computers[0].origin, moved);
  // Later refreshes go to the new address.
  peer.reached.length = 0;
  await app.refreshComputer(computer.id);
  assert.equal(peer.reached[0][0], moved);
});

test("an address where another PC answers is refused", async (t) => {
  const { app, computer, peer } = await pairedApplication(t);
  await app.refreshComputer(computer.id);
  const before = app.snapshot().computers[0].origin;
  const other = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  const evidence = sharedEvidence(other.snapshot());
  // Closed here: Windows cannot delete its database while it is open.
  await other.close();
  peer.answer = (options) => ({ nonce: options.nonce, snapshot: evidence });
  await assert.rejects(
    app.changeComputerAddress(computer.id, "https://192.168.1.78:4389"),
    /so its address was not changed/,
  );
  assert.equal(app.snapshot().computers[0].origin, before);
});

test("a failure that repeats is saved once, and so is the recovery that follows it", async (t) => {
  const { app, core, computer, peer } = await pairedApplication(t);
  await app.refreshComputer(computer.id);
  const received = app.computerSnapshot(computer.id);
  const writes = t.mock.method(core, "writeApplication");
  peer.offline = true;
  for (let attempt = 0; attempt < 3; attempt++) await app.refreshComputer(computer.id);
  assert.equal(writes.mock.callCount(), 1, "Only the first failure changes what is saved");
  assert.match(
    (core.readApplication() as StoredApplication).computers[0].error,
    /remote did not answer.*retained/,
  );
  const failed = app.computerSnapshot(computer.id);
  assert.deepEqual(failed.snapshot, received.snapshot, "Evidence is retained through the outage");
  assert.equal(failed.checkedAt, received.checkedAt, "so is the time it was received");
  assert.deepEqual(
    core.readPeerSnapshot(computer.id)?.snapshot,
    JSON.parse(JSON.stringify(received.snapshot)),
    "and the saved peer_snapshots copy is untouched by the failure",
  );
  peer.offline = false;
  await app.refreshComputer(computer.id);
  assert.equal(writes.mock.callCount(), 2, "Recovery clears the saved error");
  assert.equal((core.readApplication() as StoredApplication).computers[0].error, null);
  await app.refreshComputer(computer.id);
  assert.equal(writes.mock.callCount(), 2);
});

test("pausing a paired PC is saved and survives a restart", async (t) => {
  const { app, core, computer, open } = await pairedApplication(t);
  await app.changeComputer(computer.id, false);
  assert.equal((core.readApplication() as StoredApplication).computers[0].enabled, false);
  await app.close();
  const reopened = await open();
  assert.equal(reopened.snapshot().computers[0].enabled, false);
  await reopened.changeComputer(computer.id, true);
  assert.equal((core.readApplication() as StoredApplication).computers[0].enabled, true);
});

test("the evidence digest is the same after a restart, so only the cleared error is saved", async (t) => {
  const { app, core, computer, open } = await pairedApplication(t);
  await app.refreshComputer(computer.id);
  const before = app.snapshot().computers[0].snapshotDigest;
  await app.close();
  const reopened = await open();
  assert.equal(reopened.snapshot().computers[0].snapshotDigest, before);
  assert.match(reopened.snapshot().computers[0].error, /not been checked/);
  const writes = t.mock.method(core, "writeApplication");
  await reopened.refreshComputer(computer.id);
  assert.equal(writes.mock.callCount(), 1, "The error that restart set is cleared and saved");
  assert.equal((core.readApplication() as StoredApplication).computers[0].error, null);
  await reopened.refreshComputer(computer.id);
  assert.equal(writes.mock.callCount(), 1, "Evidence unchanged by the restart is not rewritten");
});

test("the polled application read carries no remote snapshot; the snapshot route returns one PC's evidence", async (t) => {
  const { app, core, remote, computer, peer } = await pairedApplication(t);
  const token = randomBytes(32).toString("base64url");
  const server = await startServer({
    port: 0,
    monitoring: core,
    authToken: token,
    application: app,
  });
  t.after(() => server.close());
  const call = (path, init = {}, authorization = `Bearer ${token}`) =>
    fetch(server.origin + path, {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: authorization },
    });
  const route = `/api/application/computers/${computer.id}/snapshot`;

  const empty = await call(route);
  assert.equal(empty.status, 200);
  const none = decodeComputerSnapshot(await empty.json());
  assert.deepEqual(
    [none.snapshotDigest, none.checkedAt, none.snapshot],
    [null, null, null],
    "A PC that has sent nothing has no evidence, digest, or check time",
  );
  assert.match(none.error, /not been checked/);

  await app.refreshComputer(computer.id);
  const polled = await (await call("/api/application")).text();
  assert(!polled.includes('"snapshot"'), "The polled read must not carry the remote snapshot");
  const listed = decodeApplicationSnapshot(JSON.parse(polled)).computers[0];
  assert.match(listed.snapshotDigest, /^[a-f0-9]{64}$/);
  const evidence = decodeComputerSnapshot(await (await call(route)).json());
  assert.equal(evidence.snapshot.device.id, remote.device.id);
  assert.equal(evidence.snapshotDigest, listed.snapshotDigest);
  assert.equal(evidence.checkedAt, listed.checkedAt);
  assert.equal(evidence.error, null);

  peer.offline = true;
  await app.refreshComputer(computer.id);
  const retained = decodeComputerSnapshot(await (await call(route)).json());
  assert.match(retained.error, /remote did not answer/);
  assert.equal(retained.snapshotDigest, evidence.snapshotDigest);
  assert.equal(retained.checkedAt, evidence.checkedAt, "Retained evidence keeps its age");
  assert.deepEqual(retained.snapshot, evidence.snapshot);

  assert.equal((await call(route, {}, "")).status, 401);
  assert.equal((await call(route, {}, `Bearer ${"x".repeat(43)}`)).status, 401);
  assert.equal((await call("/api/application/computers/not-an-id/snapshot")).status, 400);
  assert.equal((await call(`/api/application/computers/${randomUUID()}/snapshot`)).status, 404);
  assert.equal((await call(route, { method: "POST", body: "{}" })).status, 404);
});

test("tool discovery runs at startup and when asked, never because the interface polls", async (t) => {
  const { credentials } = await testCredentials(t);
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const app = await ApplicationService.create(core, undefined, undefined, undefined, credentials);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  // Startup probed the tools already, so the first read needs no discovery of its own.
  if (await toolExecutable("git"))
    assert.equal((await app.readSnapshot()).tools.git.available, true);
  const discover = t.mock.method(app, "discover");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (let poll = 0; poll < 5; poll++) {
    await app.readSnapshot();
    t.mock.timers.tick(61_000);
  }
  assert.equal(discover.mock.callCount(), 0, "Polling must not probe the tools again");
  await app.discover();
  assert.equal(discover.mock.callCount(), 1, "An explicit refresh still does");
});

test("a tool discovery that finishes after a later one never replaces its result", async (t) => {
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  type DiscoveredTools = Required<ApplicationSnapshot["tools"]>;
  const answers: ((value: DiscoveredTools) => void)[] = [];
  const tools = () => new Promise<DiscoveredTools>((resolve) => answers.push(resolve));
  const { credentials } = await testCredentials(t);
  const app = await ApplicationService.create(core, undefined, undefined, tools, credentials);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const found = (version) => {
    const tool = { available: true, version };
    return { git: tool, github: tool, gitlab: tool, tailscale: tool, ssh: tool };
  };
  // answers[0] is the startup probe.
  const first = app.discover();
  const second = app.discover();
  answers[2](found("second"));
  assert.equal((await second).tools.git.version, "second");
  answers[1](found("first"));
  assert.equal((await first).tools.git.version, "second", "The older discovery finished last");
  answers[0](found("startup"));
  assert.equal((await app.readSnapshot()).tools.git.version, "second");
  // An older discovery that finishes first still applies until the later one arrives.
  const third = app.discover();
  const fourth = app.discover();
  answers[3](found("third"));
  assert.equal((await third).tools.git.version, "third");
  answers[4](found("fourth"));
  assert.equal((await fourth).tools.git.version, "fourth");
});

test("Git context never executes clean/process filters or inherited project overrides", async (t) => {
  if (!(await toolExecutable("git"))) return t.skip("Git is unavailable on this host.");
  const folder = await temporary(t);
  t.after(() => cleanupTemporary(t));
  await runTool("git", ["-c", "init.templateDir=", "init", folder]);
  const args = ["-c", "core.hooksPath=", "-C", folder];
  await writeFile(join(folder, ".gitattributes"), "tracked filter=fixture\n");
  await writeFile(join(folder, "tracked"), "original\n");
  await runTool("git", [...args, "add", "--", ".gitattributes", "tracked"]);
  await runTool("git", [
    ...args,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "Fixture",
  ]);
  const command = "node -e \"require('fs').writeFileSync('filter-ran','unsafe')\"";
  await runTool("git", [...args, "config", "filter.fixture.clean", command]);
  await runTool("git", [...args, "config", "filter.fixture.process", command]);
  await runTool("git", [...args, "config", "filter.fixture.required", "true"]);
  await writeFile(join(folder, "tracked"), "changed\n");
  const before = process.env.GIT_WORK_TREE;
  process.env.GIT_WORK_TREE = join(folder, "untrusted-override");
  try {
    const result = await inspectGit(folder);
    assert(result);
    assert.match(result.commit, /^[a-f0-9]{40}$/);
    assert.equal(result.dirty, true);
    await assert.rejects(readFile(join(folder, "filter-ran")), { code: "ENOENT" });
  } finally {
    if (before === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = before;
  }
});

async function commitFixture(folder) {
  const args = ["-c", "core.hooksPath=", "-C", folder];
  await runTool("git", ["-c", "init.templateDir=", "init", "--quiet", folder]);
  await runTool("git", [...args, "add", "--all"]);
  await runTool("git", [
    ...args,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "Fixture",
  ]);
  return args;
}

test("Git status beyond the output bound reports a dirty tree instead of losing the context", async (t) => {
  if (!(await toolExecutable("git"))) return t.skip("Git is unavailable on this host.");
  const folder = await temporary(t);
  t.after(() => cleanupTemporary(t));
  // Each deleted tracked file is one porcelain line; together they pass runTool's 64 KiB bound.
  const names = Array.from(
    { length: 700 },
    (_, index) => `${String(index).padStart(4, "0")}-${"n".repeat(100)}`,
  );
  await Promise.all(names.map((name) => writeFile(join(folder, name), "x")));
  const args = await commitFixture(folder);
  await Promise.all(names.map((name) => rm(join(folder, name))));
  await assert.rejects(
    runTool("git", [...args, "status", "--porcelain", "--untracked-files=no"]),
    /could not complete/,
    "The fixture must exceed the output bound",
  );
  const result = await inspectGit(folder);
  assert(result);
  assert.match(result.commit, /^[a-f0-9]{40,64}$/);
  assert.equal(result.dirty, true);
});

test("a failed Git inspection keeps the recorded Git context; turning Git context off still clears it", async (t) => {
  if (!(await toolExecutable("git"))) return t.skip("Git is unavailable on this host.");
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const app = await ApplicationService.create(core);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  const folder = await temporary(t);
  await writeFile(join(folder, "package.json"), files["package.json"]);
  await writeFile(join(folder, "package-lock.json"), files["package-lock.json"]);
  await commitFixture(folder);
  const added = await core.addProject({ path: folder, mode: "maintained" });
  const scanGit = async () => {
    const previous = core.snapshot().history[0]?.id;
    core.requestScan({ target: "projects", projectId: added.id });
    await waitFor(() => {
      const latest = core.snapshot().history[0];
      return latest?.id !== previous && latest?.status !== "scanning";
    });
    return core.snapshot().projects[0].git;
  };
  const retained = "Git context could not be refreshed; the last recorded context is shown.";
  const coverage = () => core.snapshot().projects[0].evidence.coverage;
  const recorded = await scanGit();
  assert.match(recorded.commit, /^[a-f0-9]{40,64}$/);
  assert.equal(coverage().includes(retained), false, "A fresh context is current");
  // Without its repository directory, git can no longer inspect the folder.
  await rename(join(folder, ".git"), join(folder, ".git-away"));
  assert.deepEqual(await scanGit(), recorded);
  assert.ok(coverage().includes(retained), "Retained Git context must not read as current");
  await app.changePreferences({ gitEnabled: false });
  assert.equal(await scanGit(), undefined);
  assert.equal(coverage().includes(retained), false);
});

test("Git discovery follows the Git context preference: located but not run while it is off", async (t) => {
  if (!(await toolExecutable("git"))) return t.skip("Git is unavailable on this host.");
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const app = await ApplicationService.create(core);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  assert.match((await app.discover()).tools.git.version, /^git version/);
  await app.changePreferences({ gitEnabled: false });
  assert.deepEqual((await app.discover()).tools.git, { available: true, version: null });
  await app.changePreferences({ gitEnabled: true });
  assert.match((await app.discover()).tools.git.version, /^git version/);
});

test("changing the Git context preference refreshes the Git status, and no other preference does", async (t) => {
  if (!(await toolExecutable("git"))) return t.skip("Git is unavailable on this host.");
  const { credentials } = await testCredentials(t);
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const app = await ApplicationService.create(core, undefined, undefined, undefined, credentials);
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  assert.match((await app.readSnapshot()).tools.git.version, /^git version/);
  // The version shown depends on whether Git may run, and polling no longer rediscovers it.
  const off = await app.changePreferences({ gitEnabled: false });
  assert.deepEqual(off.tools.git, { available: true, version: null });
  const on = await app.changePreferences({ gitEnabled: true });
  assert.match(on.tools.git.version, /^git version/);
  const discover = t.mock.method(app, "discover");
  await app.changePreferences({ automaticRepositoryScans: false });
  await app.changePreferences({ gitEnabled: true });
  assert.equal(
    discover.mock.callCount(),
    0,
    "Only a change of the Git preference probes the tools",
  );
});

test("peer snapshot migration is atomic on write failure and prefers newer inline snapshots after a downgrade", async (t) => {
  const { credentials } = await testCredentials(t);
  const remote = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  remote.changeSettings({ paused: true, pcIntervalMinutes: 42 });
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  t.after(async () => {
    await core.close();
    await remote.close();
    await cleanupTemporary(t);
  });
  const legacyComputer = {
    ...pairedComputer("legacy-pc"),
    deviceId: remote.device.id,
    snapshot: sharedEvidence(remote.snapshot()),
  };
  seedApplication(core, { computers: [legacyComputer] });

  // Simulate a failure when inserting into peer_snapshots by adding a trigger that aborts the insert.
  const db = (core as any).storage.database;
  db.exec(`
    CREATE TABLE IF NOT EXISTS peer_snapshots (computer_id TEXT PRIMARY KEY, digest TEXT NOT NULL, value TEXT NOT NULL);
    CREATE TRIGGER fail_peer_insert BEFORE INSERT ON peer_snapshots
    BEGIN SELECT RAISE(ABORT, 'disk full'); END;
  `);
  await assert.rejects(
    ApplicationService.create(core, undefined, undefined, undefined, credentials),
    /disk full/,
  );
  // Atomic transaction rolled back: inline snapshot in application_state must still be intact!
  const rolledBack = core.readApplication() as StoredApplication;
  assert.equal(rolledBack.computers[0]?.snapshot?.settings.pcIntervalMinutes, 42);
  assert.equal(core.readPeerSnapshot(legacyComputer.id), null);

  // Drop the trigger and open normally: legacy inline snapshot migrates atomically into peer_snapshots.
  db.exec("DROP TRIGGER fail_peer_insert");
  const migrated = await ApplicationService.create(
    core,
    undefined,
    undefined,
    undefined,
    credentials,
  );
  assert.equal(
    migrated.computerSnapshot(legacyComputer.id)?.snapshot?.settings.pcIntervalMinutes,
    42,
  );
  assert.equal((core.readApplication() as StoredApplication).computers[0]?.snapshot, null);
  assert.equal(core.readPeerSnapshot(legacyComputer.id)?.snapshot.settings.pcIntervalMinutes, 42);
  await migrated.close();

  // Downgrade + re-upgrade: if an older build wrote a newer inline snapshot into application_state,
  // re-opening on this build must prefer the non-null inline snapshot over the older peer_snapshots row.
  remote.changeSettings({ pcIntervalMinutes: 99 });
  const newerInline = sharedEvidence(remote.snapshot());
  const existing = core.readApplication() as StoredApplication;
  core.writeApplication({
    ...existing,
    computers: existing.computers.map((c) => ({ ...c, snapshot: newerInline })),
  });
  const reupgraded = await ApplicationService.create(
    core,
    undefined,
    undefined,
    undefined,
    credentials,
  );
  t.after(() => reupgraded.close());
  assert.equal(
    reupgraded.computerSnapshot(legacyComputer.id)?.snapshot?.settings.pcIntervalMinutes,
    99,
  );
  assert.equal(core.readPeerSnapshot(legacyComputer.id)?.snapshot.settings.pcIntervalMinutes, 99);
});

test("in-place re-pairing retains evidence, resets host update permission, and ignores late 401s from stale polls", async (t) => {
  const keyring = fakeKeyring();
  const hostCore = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  const clientCore = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  hostCore.changeSettings({ paused: true });
  clientCore.changeSettings({ paused: true });
  const host = await ApplicationService.create(
    hostCore,
    undefined,
    undefined,
    undefined,
    keyring.options,
  );
  const port = await freePort();
  await host.changeSharing(true, "127.0.0.1", port);

  let holdEvidence: (() => void) | null = null;
  let releaseEvidence: (() => void) | null = null;
  let holdOnce = false;
  const client = await ApplicationService.create(
    clientCore,
    undefined,
    async (origin, fingerprint, path, options = {}) => {
      if (path === "/evidence" && holdOnce) {
        holdOnce = false;
        const gate = new Promise<void>((resolve) => {
          releaseEvidence = resolve;
        });
        holdEvidence?.();
        await gate;
      }
      return peerRequest(origin, fingerprint, path, options);
    },
    undefined,
    keyring.options,
  );
  t.after(async () => {
    releaseEvidence?.();
    await client.close();
    await host.close();
    await clientCore.close();
    await hostCore.close();
    await cleanupTemporary(t);
  });

  const inv1 = host.createInvitation();
  const firstPair = await client.pairComputer(inv1.invitation);
  const remoteId = firstPair.computers[0]!.id;
  const clientRecordId = host.snapshot().sharing.clients[0]!.id;
  host.changeClientUpdates(clientRecordId, true);
  host.changeClientTriage(clientRecordId, true);
  assert.equal(host.snapshot().sharing.clients[0]?.canUpdate, true);
  assert.equal(host.snapshot().sharing.clients[0]?.canTriage, true);
  assert.equal(client.computerSnapshot(remoteId)?.snapshot?.device.id, hostCore.device.id);

  // Start an in-flight poll using the old token, then re-pair while it is paused.
  holdOnce = true;
  let inFlightStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    inFlightStarted = resolve;
  });
  holdEvidence = inFlightStarted;
  const stalePoll = client.refreshComputer(remoteId);
  await started;

  const inv2 = host.createInvitation();
  const repaired = await client.pairComputer(inv2.invitation);
  assert.equal(repaired.computers.length, 1);
  assert.equal(repaired.computers[0]?.id, remoteId);
  assert.equal(repaired.computers[0]?.error, null);
  // Host replaced the client entry and reset canUpdate to off (least privilege).
  assert.equal(host.snapshot().sharing.clients.length, 1);
  assert.equal(host.snapshot().sharing.clients[0]?.canUpdate, undefined);
  assert.equal(host.snapshot().sharing.clients[0]?.canTriage, undefined);

  // Let the stale poll finish with 401 from the replaced token: it must NOT mark the re-paired PC blocked.
  releaseEvidence?.();
  await stalePoll;
  assert.equal(client.snapshot().computers[0]?.error, null);
  assert.equal((client as any).peerSupervisor.read(remoteId).phase, "connected");
});

test("CLI token refresh recovers from 401, coalesces concurrent 401s, rejects wrong accounts, and respects disconnect/reconnect races", async (t) => {
  const keyring = fakeKeyring();
  // The background host runs as the owner, so connecting and refreshing work there as in the app session.
  const core = new MonitoringCoordinator({
    dataDir: await temporary(t),
    lookup: false,
    mode: "background",
  });
  core.changeSettings({ paused: true });

  let validToken = "token-v1";
  let accountForToken = (tok: string) => (tok === "token-other" ? "other-user" : "fixture-owner");
  let cliReads = 0;
  let cliGate: Promise<void> | null = null;
  let nextCliToken = "token-v2";

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const tok = auth.replace(/^Bearer /, "");
    if (url.pathname.endsWith("/user")) {
      if (
        tok === validToken ||
        tok === nextCliToken ||
        tok === "manual-token" ||
        tok === "token-other"
      ) {
        return response({ login: accountForToken(tok) });
      }
      return new Response("unauthorized", { status: 401 });
    }
    if (url.pathname.endsWith("/user/repos")) {
      if (tok !== validToken) return new Response("unauthorized", { status: 401 });
      return response([
        { id: 1, full_name: "fixture-owner/app", default_branch: "main", private: true },
      ]);
    }
    return new Response("not found", { status: 404 });
  };

  const app = await ApplicationService.create(
    core,
    fetcher,
    undefined,
    async () => ({
      git: { available: false, version: null },
      github: { available: true, version: "gh 2.0" },
      gitlab: { available: false, version: null },
      tailscale: { available: true, version: "1.80.0" },
      ssh: { available: false, version: null },
    }),
    keyring.options,
    {
      probeTailscale: async () => ({
        running: true,
        ip: "100.64.9.9",
        dnsName: "box.tail.ts.net",
        error: null,
      }),
      readCliToken: async () => {
        cliReads++;
        if (cliGate) await cliGate;
        return nextCliToken;
      },
    },
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });

  // Tailscale probe wiring in discover() populates ApplicationSnapshot.tailscale.
  assert.equal((await app.readSnapshot()).tailscale?.ip, "100.64.9.9");

  // Connect via CLI with token-v1.
  nextCliToken = "token-v1";
  await app.connectProvider("github", undefined, true);
  assert.equal(cliReads, 1);

  // Expire token-v1 -> token-v2; two concurrent 401 calls coalesce into ONE CLI refresh and both succeed.
  validToken = "token-v2";
  nextCliToken = "token-v2";
  cliReads = 0;
  let releaseGate!: () => void;
  cliGate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const call1 = app.repositories("github");
  const call2 = app.repositories("github");
  await delay(10);
  releaseGate();
  cliGate = null;
  const [r1, r2] = await Promise.all([call1, call2]);
  assert.equal(r1.length, 1);
  assert.equal(r2.length, 1);
  assert.equal(cliReads, 1, "Concurrent 401s must coalesce into one CLI refresh");

  // If the CLI switched to a different account, refresh refuses to overwrite the saved credential.
  validToken = "token-v3";
  nextCliToken = "token-other";
  await assert.rejects(app.repositories("github"), /Repository discovery failed/);

  // Disconnecting while a CLI refresh is in flight must NOT save the refreshed token back.
  nextCliToken = "token-v3";
  let releaseDisconnectGate!: () => void;
  cliGate = new Promise<void>((resolve) => {
    releaseDisconnectGate = resolve;
  });
  const duringDisconnect = app.repositories("github").catch(() => null);
  await delay(10);
  await app.changeProvider("github", false, true);
  releaseDisconnectGate();
  cliGate = null;
  await duringDisconnect;
  assert.equal(app.snapshot().providers.find((p) => p.kind === "github")?.account, null);
  assert.equal(
    (core.readApplication() as StoredApplication).secrets.some((s) => s.key === "provider:github"),
    false,
  );

  // Reconnecting with a manual token while a CLI refresh is in flight must NOT be overwritten by the CLI token.
  validToken = "token-v4";
  nextCliToken = "token-v4";
  await app.connectProvider("github", undefined, true);
  validToken = "token-v5";
  nextCliToken = "token-v5";
  let releaseManualGate!: () => void;
  cliGate = new Promise<void>((resolve) => {
    releaseManualGate = resolve;
  });
  const duringManual = app.repositories("github").catch(() => null);
  await delay(10);
  await app.connectProvider("github", "manual-token", false);
  releaseManualGate();
  cliGate = null;
  await duringManual;
  assert.equal(await (app as any).secret("provider:github"), "manual-token");
});

test("CLI token refresh rechecks after keyring store resolves and retries late 401s with the already-saved token", async (t) => {
  const keyring = fakeKeyring();
  let holdStoreFor: string | null = null;
  let onStorePaused: (() => void) | null = null;
  let releaseStore: (() => void) | null = null;
  const wrappedRun: typeof keyring.options.run = async (file, args, input = "") => {
    const result = await keyring.options.run!(file, args, input);
    if (
      args[0] === "store" &&
      holdStoreFor &&
      input === Buffer.from(holdStoreFor).toString("base64")
    ) {
      holdStoreFor = null;
      const gate = new Promise<void>((resolve) => {
        releaseStore = resolve;
      });
      onStorePaused?.();
      await gate;
    }
    return result;
  };
  const credentials = { ...keyring.options, run: wrappedRun };

  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });

  let validToken = "token-v1";
  let nextCliToken = "token-v1";
  let cliReads = 0;
  let holdFirst401 = false;
  let on401Held: (() => void) | null = null;
  let release401: (() => void) | null = null;

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const tok = auth.replace(/^Bearer /, "");
    if (url.pathname.endsWith("/user")) {
      if (tok === validToken || tok === nextCliToken || tok === "manual-token") {
        return response({ login: "fixture-owner" });
      }
      return new Response("unauthorized", { status: 401 });
    }
    if (url.pathname.endsWith("/user/repos")) {
      if (tok !== validToken) {
        if (holdFirst401) {
          holdFirst401 = false;
          const gate = new Promise<void>((resolve) => {
            release401 = resolve;
          });
          on401Held?.();
          await gate;
        }
        return new Response("unauthorized", { status: 401 });
      }
      return response([
        { id: 1, full_name: "fixture-owner/app", default_branch: "main", private: true },
      ]);
    }
    return new Response("not found", { status: 404 });
  };

  const app = await ApplicationService.create(
    core,
    fetcher,
    undefined,
    async () => ({
      git: { available: false, version: null },
      github: { available: true, version: "gh 2.0" },
      gitlab: { available: false, version: null },
      tailscale: { available: false, version: null },
      ssh: { available: false, version: null },
    }),
    credentials,
    {
      readCliToken: async () => {
        cliReads++;
        return nextCliToken;
      },
    },
  );
  t.after(async () => {
    releaseStore?.();
    release401?.();
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });

  // 1. Disconnect while protectSecret() / keyring store is in flight: must NOT write back or succeed.
  await app.connectProvider("github", undefined, true);
  validToken = "token-v2";
  nextCliToken = "token-v2";
  holdStoreFor = "token-v2";
  let storePaused!: () => void;
  const paused1 = new Promise<void>((resolve) => {
    storePaused = resolve;
  });
  onStorePaused = storePaused;
  const duringDisconnect = app.repositories("github");
  await paused1;
  await app.changeProvider("github", false, true);
  releaseStore?.();
  await assert.rejects(duringDisconnect, /Repository discovery failed/);
  assert.equal(app.snapshot().providers.find((p) => p.kind === "github")?.account, null);
  assert.equal(
    (core.readApplication() as StoredApplication).secrets.some((s) => s.key === "provider:github"),
    false,
  );
  assert.equal(keyring.items.size, 0, "Discarded keyring handle must be cleaned up");

  // 2. Manual reconnect while protectSecret() / keyring store is in flight: manual token must win.
  validToken = "token-v3";
  nextCliToken = "token-v3";
  await app.connectProvider("github", undefined, true);
  validToken = "token-v4";
  nextCliToken = "token-v4";
  holdStoreFor = "token-v4";
  let storePaused2!: () => void;
  const paused2 = new Promise<void>((resolve) => {
    storePaused2 = resolve;
  });
  onStorePaused = storePaused2;
  const duringManual = app.repositories("github");
  await paused2;
  await app.connectProvider("github", "manual-token", false);
  releaseStore?.();
  await assert.rejects(duringManual, /Repository discovery failed/);
  assert.equal(await (app as any).secret("provider:github"), "manual-token");
  assert.equal(keyring.items.size, 1, "Only the manual token handle should remain in the keyring");

  // 3. Late-arriving 401 after another request already finished refreshing retries with the saved token.
  validToken = "token-v5";
  nextCliToken = "token-v5";
  await app.connectProvider("github", undefined, true);
  validToken = "token-v6";
  nextCliToken = "token-v6";
  cliReads = 0;
  holdFirst401 = true;
  let held401!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    held401 = resolve;
  });
  on401Held = held401;
  const slowRequest = app.repositories("github");
  await firstHeld;
  // Fast request gets 401, refreshes CLI token to token-v6, and completes before slowRequest sees 401.
  const fastRepos = await app.repositories("github");
  assert.equal(fastRepos.length, 1);
  assert.equal(cliReads, 1);
  // Release slowRequest's stale 401: it should retry with the already-saved token-v6 without re-reading CLI.
  release401?.();
  const slowRepos = await slowRequest;
  assert.equal(slowRepos.length, 1);
  assert.equal(cliReads, 1);
});

test("refreshComputer classifies malformed evidence distinctly and preserves classified SSH diagnostics", async (t) => {
  const { credentials } = await testCredentials(t);
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const computer = pairedComputer("bad-peer");
  seedApplication(core, { computers: [computer] });
  const { SshConnectionError } = await import("../dist/adapters/ssh-connections.js");
  let mode: "malformed" | "ssh" = "malformed";
  const app = await ApplicationService.create(
    core,
    undefined,
    async () => {
      if (mode === "malformed") return { nonce: "n", snapshot: { broken: true } };
      throw new SshConnectionError("SSH host key is not trusted yet.");
    },
    undefined,
    credentials,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  (app as any).plainSecrets.set(`computer:${computer.id}`, "fixture-token");

  await app.refreshComputer(computer.id);
  assert.match(app.snapshot().computers[0]?.error ?? "", /could not read/i);

  mode = "ssh";
  await app.refreshComputer(computer.id);
  assert.match(app.snapshot().computers[0]?.error ?? "", /SSH host key is not trusted yet/);
  // The SSH message holds its own advice; the page still says when it is tried again.
  const failure = app.snapshot().computers[0]?.failure;
  assert.deepEqual(failure?.steps, []);
  assert(Date.parse(failure?.retryAt ?? "") > Date.now());
});

test("a paired PC's failure says what to try and when it retries, and is never saved", async (t) => {
  const { credentials } = await testCredentials(t);
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const computer = pairedComputer("office");
  seedApplication(core, { computers: [computer] });
  let kind = "transient";
  const app = await ApplicationService.create(
    core,
    undefined,
    async () => {
      throw new PeerRequestError(kind as "transient", "raw detail");
    },
    undefined,
    credentials,
  );
  const token = "a".repeat(43);
  const server = await startServer({
    port: 0,
    monitoring: core,
    application: app,
    authToken: token,
    webRoot: await temporary(t),
  });
  t.after(async () => {
    await server.close();
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  (app as any).plainSecrets.set(`computer:${computer.id}`, "fixture-token");
  const shown = () => app.snapshot().computers[0]!;

  // A refresh that failed is an error to whoever asked for it, never "refreshed".
  const refreshed = await fetch(`${server.origin}/api/application/computers/refresh`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: computer.id }),
  });
  assert.equal(refreshed.status, 400);
  assert.match(((await refreshed.json()) as { error: string }).error, /office did not answer/);
  assert(shown().failure!.steps.length > 0);
  const wait = Date.parse(shown().failure!.retryAt!) - Date.now();
  assert(wait > 20_000 && wait <= 30_000, `Retries in ${wait} ms`);
  assert(!("failure" in (core.readApplication() as StoredApplication).computers[0]!));

  // A revoked pairing is not retried by itself, so no time is promised.
  kind = "unauthorized";
  await app.refreshComputer(computer.id);
  assert.match(shown().error!, /office.*revoked/);
  assert.equal(shown().failure!.retryAt, null);

  // A credential this PC cannot unlock says so, and drops the advice of the failure before it.
  (app as any).secret = async () => {
    throw new InputError("The saved credential could not be unlocked on this monitoring host.");
  };
  await app.refreshComputer(computer.id);
  assert.match(shown().error!, /credential for office could not be unlocked/);
  assert.equal(shown().failure, undefined);
});

test("failed repository rescan retains previous evidence and commit even with immutable commit caching", async (t) => {
  const keyring = fakeKeyring();
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  const fixture = providerFixture();
  const app = await ApplicationService.create(
    core,
    fixture.fetcher,
    undefined,
    undefined,
    keyring.options,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  await app.connectProvider("github", "fixture-secret-token");
  const added = await app.selectRepository("github", "1", undefined, "maintained");
  await waitFor(
    () =>
      core.snapshot().projects[0]?.repository?.commit === sha &&
      core.snapshot().scanProgress.active === null,
  );
  const evidence = core.snapshot().projects[0]!;
  assert.equal(evidence.dependencies.length, 1);

  fixture.fail();
  core.requestScan({ target: "projects", projectId: added.id });
  await waitFor(() => core.snapshot().projects[0]?.evidence.status === "failed");
  assert.deepEqual(core.snapshot().projects[0]?.dependencies, evidence.dependencies);
  assert.equal(core.snapshot().projects[0]?.evidence.lastSuccess, evidence.evidence.lastSuccess);
  assert.equal(core.snapshot().projects[0]?.repository?.commit, sha);
});

async function outboundFixture(t) {
  const keyring = fakeKeyring();
  const core = new MonitoringCoordinator({ dataDir: await temporary(t), lookup: false });
  core.changeSettings({ paused: true });
  const requests = [];
  const answer = { status: 200 };
  const app = await ApplicationService.create(
    core,
    (async (url, init = {}) => {
      requests.push({ url: String(url), ...init });
      return new Response("", { status: answer.status });
    }) as typeof fetch,
    undefined,
    undefined,
    keyring.options,
  );
  t.after(async () => {
    await app.close();
    await core.close();
    await cleanupTemporary(t);
  });
  return { app, core, keyring, requests, answer };
}

test("the notification address is tried once, kept in the keychain, and never saved in plain text", async (t) => {
  const { app, core, keyring, requests, answer } = await outboundFixture(t);
  assert.equal(app.snapshot().outbound.configured, false);
  for (const bad of [
    "http://ntfy.example/topic",
    "ntfy.example/topic",
    "https://user:pass@ntfy.example/topic",
    `https://ntfy.example/${"a".repeat(2100)}`,
  ])
    await assert.rejects(app.changeOutbound(bad), { message: /https address/ });
  assert.deepEqual(requests, [], "A refused address is never contacted");

  answer.status = 403;
  await assert.rejects(app.changeOutbound("https://ntfy.example/topic-secret"), {
    message: "The notification address did not accept the message. Check it and try again.",
  });
  assert.equal(app.snapshot().outbound.configured, false);
  assert.equal(keyring.items.size, 0);

  answer.status = 200;
  requests.length = 0;
  const saved = await app.changeOutbound("https://ntfy.example/topic-secret");
  assert.equal(saved.outbound.configured, true);
  assert.deepEqual(
    requests.map((request) => [request.url, request.method, request.redirect]),
    [["https://ntfy.example/topic-secret", "POST", "error"]],
  );
  assert.match(String(requests[0].body), /Versionstead will send notifications here/);
  assert(!JSON.stringify(core.readApplication()).includes("topic-secret"));
  assert(!JSON.stringify(app.snapshot()).includes("topic-secret"));
  assert.equal(keyring.items.size, 1);

  assert.equal((await app.changeOutbound(null)).outbound.configured, false);
  assert.equal(keyring.items.size, 0, "Removing the address deletes the keychain item");
});

test("a summary goes to the notification address once, and counts as shown when nothing else shows it", async (t) => {
  const { app, core, requests, answer } = await outboundFixture(t);
  let summary = null;
  const acknowledged = [];
  // Only the summary on offer matters here; the scans that produce one are covered elsewhere.
  core.progressSnapshot = (() => ({
    scanProgress: { active: null, queued: [] },
    notificationSummary: summary,
  })) as unknown as typeof core.progressSnapshot;
  core.acknowledgeNotificationSummary = (id) => acknowledged.push(id);
  const critical = {
    id: "first",
    title: "Critical advisory: lodash in shop-api",
    body: "1 newly detected security advisory. Across 1 project. Click to review.",
    newAdvisoryCount: 1,
    quiet: false,
  };

  summary = critical;
  await app.deliverOutbound();
  assert.deepEqual(requests, [], "Nothing is sent before an address is set");

  await app.changeOutbound("https://ntfy.example/topic-secret");
  requests.length = 0;
  const start = Date.now();
  await app.deliverOutbound(start);
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].body,
    "Critical advisory: lodash in shop-api\n1 newly detected security advisory. Across 1 project.",
  );
  assert.equal(requests[0].headers.Priority, "high");
  assert.equal(app.snapshot().outbound.error, null);
  assert.ok(app.snapshot().outbound.lastSentAt);

  await app.deliverOutbound(start + 30_000);
  assert.equal(requests.length, 1, "One message per summary");
  assert.deepEqual(acknowledged, [], "The desktop gets a minute to show it first");
  await app.deliverOutbound(start + 61_000);
  assert.deepEqual(acknowledged, ["first"]);
  assert.equal(requests.length, 1);

  // Quiet hours hold this channel as they hold the native notification.
  summary = { ...critical, id: "quiet", quiet: true };
  await app.deliverOutbound(start + 62_000);
  assert.equal(requests.length, 1);

  // A message that did not arrive is tried again, and says so meanwhile.
  summary = { ...critical, id: "second", newAdvisoryCount: 0, title: "2 updates available" };
  answer.status = 500;
  await app.deliverOutbound(start + 63_000);
  assert.equal(requests.length, 2);
  assert.match(app.snapshot().outbound.error, /did not accept/);
  answer.status = 200;
  await app.deliverOutbound(start + 64_000);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].headers.Priority, "default");
  assert.equal(app.snapshot().outbound.error, null);
});

test("a saved connections record that cannot be read is set aside, and monitoring starts without it", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { DATABASE_FILE } = await import("../dist/runtime.js");
  const root = await mkdtemp(join(tmpdir(), "versionstead-lost-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const good = {
    preferences: {
      gitEnabled: true,
      automaticRepositoryScans: true,
      automaticAppUpdateChecks: false,
    },
    providers: ["github", "gitlab"].map((kind) => ({
      kind,
      enabled: false,
      account: null,
      checkedAt: null,
      error: null,
    })),
    computers: [],
    sharing: {
      enabled: false,
      address: "",
      port: 4389,
      fingerprint: null,
      error: null,
      clients: [],
    },
    secrets: [],
    clientHashes: [],
  };
  const records = [
    // Not JSON, a record with fields missing, and one that reads but breaks a limit.
    "not json",
    JSON.stringify({ preferences: {} }),
    JSON.stringify({
      ...good,
      secrets: Array.from({ length: 21 }, (_, index) => ({ key: `k${index}`, encrypted: "x" })),
    }),
  ];
  for (const [index, record] of records.entries()) {
    const dataDir = join(root, String(index));
    // The evidence this PC collected is in the same database, and must stay readable.
    const seed = new MonitoringCoordinator({ dataDir, lookup: false });
    seed.changeSettings({ paused: true });
    await seed.close();
    const database = new DatabaseSync(join(dataDir, DATABASE_FILE));
    database.exec(
      "CREATE TABLE IF NOT EXISTS application_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)",
    );
    database.prepare("INSERT OR REPLACE INTO application_state VALUES (1, ?)").run(record);
    database.close();
    const aside = () => {
      const reader = new DatabaseSync(join(dataDir, DATABASE_FILE));
      try {
        return reader
          .prepare("SELECT value FROM application_state_unreadable")
          .all()
          .map((row) => row.value);
      } finally {
        reader.close();
      }
    };
    const open = async () => {
      const core = new MonitoringCoordinator({ dataDir, lookup: false });
      const service = await ApplicationService.create(
        core,
        undefined,
        undefined,
        undefined,
        fakeKeyring().options,
      );
      return { core, service, close: () => service.close().then(() => core.close()) };
    };

    let app = await open();
    const lostAt = app.service.snapshot().connectionsLostAt;
    assert.match(lostAt ?? "", /^\d{4}-\d\d-\d\dT/, record.slice(0, 20));
    assert.equal(
      app.core.snapshot().settings.paused,
      true,
      "What monitoring recorded is still there",
    );
    assert.equal(app.service.snapshot().sharing.enabled, false, "Nothing is granted");
    assert.deepEqual(app.service.snapshot().computers, []);
    assert.deepEqual(aside(), [record], "The record is kept as it was");
    await app.close();

    // The owner is still told after a restart, the record is not set aside twice, and each start
    // until they have read it leaves a line in the log.
    app = await open();
    assert.equal(app.service.snapshot().connectionsLostAt, lostAt);
    assert.deepEqual(aside(), [record]);
    const logged: unknown[][] = [];
    const token = randomBytes(32).toString("base64url");
    const server = await startServer({
      port: 0,
      monitoring: app.core,
      authToken: token,
      application: app.service,
      logger: {
        logPath: "",
        addSecret: () => {},
        info: () => {},
        warn: (...line) => void logged.push(line),
        error: () => {},
      },
    });
    try {
      assert.deepEqual(logged, [["application.connections_unreadable", { since: lostAt }]]);
      const post = (bearer: string) =>
        fetch(`${server.origin}/api/application/connections-lost`, {
          method: "POST",
          headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
          body: "{}",
        });
      assert.equal((await post("wrong")).status, 401);
      assert.equal(app.service.snapshot().connectionsLostAt, lostAt);
      const read = await post(token);
      assert.equal(read.status, 200);
      assert.equal(((await read.json()) as { connectionsLostAt: unknown }).connectionsLostAt, null);
    } finally {
      await server.close();
      await app.close();
    }
    app = await open();
    assert.equal(app.service.snapshot().connectionsLostAt, null);
    await app.close();
  }
});

test("a readable connections record is never set aside", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { DATABASE_FILE } = await import("../dist/runtime.js");
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-kept-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  for (let start = 0; start < 2; start++) {
    const core = new MonitoringCoordinator({ dataDir, lookup: false });
    const service = await ApplicationService.create(
      core,
      undefined,
      undefined,
      undefined,
      fakeKeyring().options,
    );
    assert.equal(service.snapshot().connectionsLostAt, null);
    await service.close();
    await core.close();
  }
  const reader = new DatabaseSync(join(dataDir, DATABASE_FILE));
  const { n } = reader
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='application_state_unreadable'")
    .get()!;
  // Closed before the folder is removed: Windows cannot delete an open database.
  reader.close();
  assert.equal(n, 0);
});
