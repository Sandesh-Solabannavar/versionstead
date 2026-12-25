import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFolderCheck, decodeFoundProjects } from "@versionstead/contracts/monitoring";
import { findProjects } from "../dist/adapters/find-projects.js";
import { MonitoringCoordinator } from "../dist/monitoring.js";
import { startServer } from "../dist/server.js";

async function temporary(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "versionstead-find-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function folder(parent: string, name: string, ...files: string[]) {
  await mkdir(join(parent, name), { recursive: true });
  // Not JSON or YAML: finding a project looks at names only and reads no file.
  for (const file of files) await writeFile(join(parent, name, file), "\0unread");
}

test("a parent folder lists the projects inside it, also one level further down in a folder that is no project, and names those it cannot check", async (t) => {
  const root = await temporary(t);
  await folder(root, "web", "package.json", "pnpm-lock.yaml");
  await folder(root, "api", "package.json", "package-lock.json");
  await folder(root, "bot", "package.json", "bun.lock");
  await folder(root, "site", "package.json", "yarn.lock");
  await folder(root, "no-lock", "package.json");
  await folder(root, "old-bun", "package.json", "bun.lockb");
  await folder(root, "two-locks", "package.json", "package-lock.json", "bun.lock");
  await folder(root, "photos", "one.png");
  await folder(root, "lock-only", "bun.lock");
  await folder(root, "group/nested", "package.json", "bun.lock");
  await folder(root, "group/no-lock", "package.json");
  await folder(root, "group/deep/er", "package.json", "bun.lock");
  await folder(root, "group/node_modules", "package.json", "bun.lock");
  // A project's own folders are not searched: a workspace package is no project to add.
  await folder(root, "web/packages", "package.json", "bun.lock");
  await folder(root, "node_modules", "package.json", "bun.lock");
  await folder(root, ".cache", "package.json", "bun.lock");
  await mkdir(join(root, "lock-folder", "bun.lock"), { recursive: true });
  await writeFile(join(root, "lock-folder", "package.json"), "{}");
  await writeFile(join(root, "package.json"), "{}");

  assert.deepEqual(await findProjects(root), {
    path: root,
    projects: [
      { path: join(root, "api"), name: "api", packageManager: "npm" },
      { path: join(root, "bot"), name: "bot", packageManager: "bun" },
      { path: join(root, "group", "nested"), name: "group/nested", packageManager: "bun" },
      { path: join(root, "site"), name: "site", packageManager: "yarn" },
      { path: join(root, "web"), name: "web", packageManager: "pnpm" },
    ],
    unsupported: ["group/no-lock", "lock-folder", "no-lock", "old-bun", "two-locks"],
    unreadable: [],
    truncated: false,
  });
});

test("a linked folder is not followed, so nothing outside the chosen folder is listed", async (t) => {
  const root = await temporary(t);
  const outside = await temporary(t);
  await folder(outside, "secret", "package.json", "bun.lock");
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  await symlink(join(outside, "secret"), join(root, "linked"), "junction");
  assert.deepEqual((await findProjects(root)).projects, []);
});

test("a linked package.json or lockfile is never followed: its folder is named, not offered", async (t) => {
  const root = await temporary(t);
  const outside = await temporary(t);
  await folder(outside, "real", "package.json", "bun.lock");
  await folder(root, "manifest", "bun.lock");
  await folder(root, "lockfile", "package.json");
  try {
    await symlink(join(outside, "real", "package.json"), join(root, "manifest", "package.json"));
    await symlink(join(outside, "real", "bun.lock"), join(root, "lockfile", "bun.lock"));
    // A target that is gone, or on a share that does not answer, is not even looked up.
    await folder(root, "broken", "bun.lock");
    await symlink(join(outside, "gone"), join(root, "broken", "package.json"));
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    t.skip("File symlink creation requires Windows privilege.");
    return;
  }
  const found = await findProjects(root);
  assert.deepEqual(
    [found.projects, found.unsupported, found.unreadable],
    [[], ["broken", "lockfile", "manifest"], []],
  );
});

test("a folder that cannot be read is named, never left out", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    t.skip("Needs POSIX permissions that apply to this user.");
    return;
  }
  const root = await temporary(t);
  await folder(root, "locked", "package.json", "bun.lock");
  await chmod(join(root, "locked"), 0o000);
  const found = await findProjects(root).finally(() => chmod(join(root, "locked"), 0o700));
  assert.deepEqual([found.projects, found.unreadable], [[], ["locked"]]);
});

test("a very large folder is searched up to a limit, and says so", async (t) => {
  const root = await temporary(t);
  for (const name of ["a", "b", "c"]) await folder(root, name, "package.json", "bun.lock");
  const found = await findProjects(root, 2);
  assert.deepEqual(
    [found.projects.map((project) => project.name), found.truncated],
    [["a", "b"], true],
  );
});

test("the folders one level further down are searched up to the same limit, and it says so", async (t) => {
  const root = await temporary(t);
  await folder(root, "app", "package.json", "bun.lock");
  for (const name of ["a", "b", "c"])
    await folder(root, `repo/${name}`, "package.json", "bun.lock");
  const found = await findProjects(root, 2);
  assert.deepEqual(
    [found.projects.map((project) => project.name), found.truncated],
    [["app", "repo/a", "repo/b"], true],
  );
  assert.equal((await findProjects(root, 3)).truncated, false);
});

test("the route finds projects without adding any, and needs the access code", async (t) => {
  const root = await temporary(t);
  await folder(root, "app", "package.json", "bun.lock");
  const data = await mkdtemp(join(tmpdir(), "versionstead-find-"));
  const coordinator = new MonitoringCoordinator({ dataDir: join(data, "state"), lookup: false });
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: "x".repeat(43) });
  t.after(async () => {
    await server.close();
    await coordinator.close();
    // Windows cannot delete the database while it is open.
    await rm(data, { recursive: true, force: true });
  });
  const find = (path: string, token = "x".repeat(43)) =>
    fetch(`${server.origin}/api/projects/find`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ path }),
    });
  const response = await find(root);
  assert.equal(response.status, 200);
  assert.deepEqual(
    decodeFoundProjects(await response.json()).projects.map((project) => project.name),
    ["app"],
  );
  assert.deepEqual(coordinator.snapshot().projects, []);
  assert.equal((await find(root, "y".repeat(43))).status, 401);
  for (const path of ["relative", join(root, "missing"), join(root, "app", "bun.lock"), "//nas/x"])
    assert.equal((await find(path)).status, 400, path);
});

test("the folder check route reads a folder without recording it, and needs the access code", async (t) => {
  const root = await temporary(t);
  await mkdir(join(root, "app"));
  await writeFile(
    join(root, "app", "package.json"),
    JSON.stringify({ dependencies: { example: "^1.0.0" } }),
  );
  await writeFile(
    join(root, "app", "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      example: {specifier: ^1.0.0, version: 1.0.0}\npackages:\n  example@1.0.0: {resolution: {integrity: sha512-example}}\nsnapshots:\n  example@1.0.0: {}\n",
  );
  const data = await mkdtemp(join(tmpdir(), "versionstead-check-"));
  const coordinator = new MonitoringCoordinator({ dataDir: join(data, "state"), lookup: false });
  const server = await startServer({ port: 0, monitoring: coordinator, authToken: "x".repeat(43) });
  t.after(async () => {
    await server.close();
    await coordinator.close();
    await rm(data, { recursive: true, force: true });
  });
  const check = (body: unknown, token = "x".repeat(43)) =>
    fetch(`${server.origin}/api/folder-checks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  const response = await check({ path: join(root, "app") });
  assert.equal(response.status, 200);
  const answer = decodeFolderCheck(await response.json());
  // With no lookups nothing was checked, and the answer says so instead of reading as clean.
  assert.deepEqual(
    [answer.packageManager, answer.packages, answer.advisories, answer.updates],
    ["pnpm", { total: 1, advisoriesUnchecked: 1, versionsUnchecked: 1 }, [], []],
  );
  assert.match(answer.errors.join(" "), /lookups are disabled/);
  assert.deepEqual([coordinator.snapshot().projects, coordinator.snapshot().history], [[], []]);
  assert.equal((await check({ path: join(root, "app") }, "y".repeat(43))).status, 401);
  for (const body of [
    {},
    { path: 1 },
    { path: "relative" },
    { path: join(root, "missing") },
    { path: join(root, "app", "package.json") },
    { path: "//nas/x" },
    { path: `/${"a".repeat(4097)}` },
    { path: root },
  ])
    assert.equal((await check(body)).status, 400, JSON.stringify(body).slice(0, 60));
});
