import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Project } from "@versionstead/contracts/monitoring";
import { inspectRepository, repositoryDirectory } from "../dist/adapters/repositories.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";

const sha = "b".repeat(40);
// One npm project per folder, each with its own dependency, so the folder that was read shows.
const npm = (dependency: string) => ({
  "package.json": JSON.stringify({ name: "fixture", dependencies: { [dependency]: "^1.0.0" } }),
  "package-lock.json": JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { [dependency]: "^1.0.0" } },
      [`node_modules/${dependency}`]: {
        version: "1.0.0",
        resolved: `https://registry.npmjs.org/${dependency}/-/${dependency}-1.0.0.tgz`,
      },
    },
  }),
});
const files: Record<string, string> = {};
for (const [folder, dependency] of [
  ["", "at-root"],
  ["apps/web/", "in-web"],
  ["apps/my api/", "in-api"],
])
  for (const [name, text] of Object.entries(npm(dependency))) files[folder + name] = text;

const alert = (manifest: string) => ({
  state: "open",
  dependency: { package: { ecosystem: "npm", name: "left-pad" }, manifest_path: manifest },
  security_advisory: { ghsa_id: "GHSA-aaaa-bbbb-cccc", summary: "A summary.", severity: "high" },
  security_vulnerability: { severity: "high" },
});

function provider() {
  const read: string[] = [];
  const fetcher = async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const github = url.hostname === "api.github.com";
    if (url.pathname.includes("/commits/")) return Response.json(github ? { sha } : { id: sha });
    if (url.pathname.endsWith("/dependabot/alerts"))
      return Response.json(
        ["package-lock.json", "apps/web/package-lock.json", "apps/website/package-lock.json"].map(
          alert,
        ),
      );
    const name = decodeURIComponent(
      url.pathname.split(github ? "/contents/" : "/repository/files/")[1]!,
    );
    assert.equal(url.searchParams.get("ref"), sha);
    read.push(name);
    const content = files[name];
    if (content === undefined) return new Response("", { status: 404 });
    return github
      ? new Response(content)
      : Response.json({
          encoding: "base64",
          content: Buffer.from(content).toString("base64"),
          file_path: name,
          commit_id: sha,
        });
  };
  return { fetcher, read };
}

const project = (
  kind: "github" | "gitlab",
  directory?: string,
  commit: string | null = null,
): Project => ({
  id: randomUUID(),
  name: "fixture/repo",
  path: `https://${kind}.com/fixture/repo`,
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
    provider: kind,
    repositoryId: "1",
    name: "fixture/repo",
    ref: "main",
    commit,
    url: `https://${kind}.com/fixture/repo`,
    ...(directory === undefined ? {} : { directory }),
  },
});

test("a repository project with a folder is read from that folder, at the commit", async () => {
  for (const kind of ["github", "gitlab"] as const) {
    for (const [directory, dependency] of [
      ["apps/web", "in-web"],
      ["apps/my api", "in-api"],
    ]) {
      const { fetcher, read } = provider();
      const inputs = await inspectRepository(project(kind, directory), "t", fetcher);
      assert.deepEqual(
        inputs.dependencies.map((d) => d.name),
        [dependency],
        `${kind} ${directory}`,
      );
      assert.deepEqual(inputs.errors, []);
      assert.match(inputs.coverage[0]!, new RegExp(`commit ${sha}, in the folder ${directory}$`));
      // Nothing outside the folder is asked for, not even the repository root's files.
      assert(
        read.every((name) => name.startsWith(`${directory}/`)),
        read.join(),
      );
    }
    const { fetcher } = provider();
    const root = await inspectRepository(project(kind), "t", fetcher);
    assert.deepEqual(
      root.dependencies.map((d) => d.name),
      ["at-root"],
    );
    assert.doesNotMatch(root.coverage[0]!, /folder/);
  }
});

test("a folder that is not in the repository is unsupported, never an empty clean scan", async () => {
  const { fetcher } = provider();
  await assert.rejects(
    inspectRepository(project("github", "apps/gone"), "t", fetcher),
    /No package\.json was found/,
  );
});

test("a stored folder that could leave the repository is refused before anything is read", async () => {
  for (const directory of [
    "../other",
    "apps/../..",
    "/apps/web",
    "apps//web",
    "apps\\web",
    "a\nb",
    "",
  ]) {
    const { fetcher, read } = provider();
    await assert.rejects(
      inspectRepository(project("github", directory), "t", fetcher),
      /identity/,
      JSON.stringify(directory),
    );
    assert.deepEqual(read, []);
  }
});

test("the folder the owner types is tidied, and one that is no folder path is refused", () => {
  assert.equal(repositoryDirectory(undefined), undefined);
  assert.equal(repositoryDirectory("  "), undefined);
  assert.equal(repositoryDirectory("/"), undefined);
  assert.equal(repositoryDirectory(" /apps/web/ "), "apps/web");
  assert.equal(repositoryDirectory("apps/my api"), "apps/my api");
  for (const bad of [
    "..",
    "apps/../web",
    "./apps",
    "apps//web",
    "apps\\web",
    "a\tb",
    "a".repeat(301),
  ])
    assert.throws(() => repositoryDirectory(bad), /folder/, JSON.stringify(bad));
});

test("two folders of one commit never share cached inputs", async () => {
  const { fetcher } = provider();
  const names = async (directory?: string) =>
    (await inspectRepository(project("github", directory, sha), "t", fetcher)).dependencies.map(
      (d) => d.name,
    );
  assert.deepEqual(await names("apps/web"), ["in-web"]);
  assert.deepEqual(await names("apps/my api"), ["in-api"]);
  assert.deepEqual(await names(), ["at-root"]);
  assert.deepEqual(await names("apps/web"), ["in-web"]);
});

test("only the alerts for files in the folder are listed, and coverage says so", async () => {
  const { fetcher } = provider();
  const inputs = await inspectRepository(project("github", "apps/web"), "t", fetcher);
  assert.deepEqual(
    inputs.providerAlerts?.alerts?.map((a) => a.manifestPath),
    ["apps/web/package-lock.json"],
  );
  assert(
    inputs.coverage.includes(
      "GitHub Dependabot alerts are listed only for files in the folder apps/web.",
    ),
    inputs.coverage.join("\n"),
  );
  const root = await inspectRepository(project("github"), "t", provider().fetcher);
  assert.equal(root.providerAlerts?.alerts?.length, 3);
});

test("each folder of a repository is a project of its own, named with the folder", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "versionstead-folder-"));
  const coordinator = new MonitoringCoordinator({ dataDir, lookup: false });
  t.after(async () => {
    await coordinator.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const add = (directory?: string) =>
    coordinator.addRepository(
      { ...project("github", directory).repository!, commit: null },
      "maintained",
      false,
    );
  const web = add("apps/web");
  const api = add("apps/my api");
  const root = add();
  assert.equal(add("apps/web").id, web.id);
  assert.equal(new Set([web.id, api.id, root.id]).size, 3);
  assert.deepEqual(
    coordinator.snapshot().projects.map((p) => [p.name, p.repository?.directory]),
    [
      ["fixture/repo/apps/web", "apps/web"],
      ["fixture/repo/apps/my api", "apps/my api"],
      ["fixture/repo", undefined],
    ],
  );
});
