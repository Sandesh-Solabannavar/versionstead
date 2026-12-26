import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MonitoringCoordinator } from "../dist/monitoring.js";

async function checkout(root: string, folder: string, name: unknown) {
  const path = join(root, folder);
  await mkdir(path, { recursive: true });
  await writeFile(
    join(path, "package.json"),
    JSON.stringify({ ...(name === undefined ? {} : { name }), dependencies: {} }),
  );
  await writeFile(
    join(path, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }),
  );
  return path;
}

async function monitor(t) {
  const root = await mkdtemp(join(tmpdir(), "versionstead-name-"));
  const coordinator = new MonitoringCoordinator({ dataDir: join(root, "state"), lookup: false });
  coordinator.changeSettings({ paused: true });
  t.after(async () => {
    await coordinator.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const scan = async (projectId: string) => {
    const previous = coordinator.snapshot().history[0]?.id;
    coordinator.requestScan({ target: "projects", projectId });
    for (let attempt = 0; attempt < 400; attempt++) {
      const latest = coordinator.snapshot().history[0];
      if (latest?.id !== previous && latest?.status !== "scanning") return;
      await delay(20);
    }
    throw new Error("The scan did not finish.");
  };
  const names = () => coordinator.snapshot().projects.map((project) => project.name);
  return { root, coordinator, scan, names };
}

test("a new project takes its package.json name at its first scan, and a second one with that name keeps its folder beside it", async (t) => {
  const { root, coordinator, scan, names } = await monitor(t);
  const main = await coordinator.addProject({
    path: await checkout(root, "storefront", "@acme/storefront"),
    mode: "maintained",
  });
  // A second checkout of the same package, such as a Git worktree in a folder with a generated name.
  const worktree = await coordinator.addProject({
    path: await checkout(root, "t3-178978cb", "@acme/storefront"),
    mode: "maintained",
  });
  assert.deepEqual(names(), ["storefront", "t3-178978cb"]);
  await scan(main.id);
  await scan(worktree.id);
  assert.deepEqual(names(), ["@acme/storefront", "@acme/storefront (t3-178978cb)"]);
});

test("the package.json name is a default only: a renamed project and an already scanned one keep their names", async (t) => {
  const { root, coordinator, scan, names } = await monitor(t);
  const renamed = await coordinator.addProject({
    path: await checkout(root, "one", "package-one"),
    mode: "maintained",
  });
  coordinator.changeProject(renamed.id, { name: "My shop" });
  await scan(renamed.id);
  assert.deepEqual(names(), ["My shop"]);

  const scanned = await coordinator.addProject({
    path: await checkout(root, "two", "package-two"),
    mode: "maintained",
  });
  await scan(scanned.id);
  // Renamed back to the folder's name on purpose: a later scan does not undo that.
  coordinator.changeProject(scanned.id, { name: "two" });
  await checkout(root, "two", "package-three");
  await scan(scanned.id);
  assert.deepEqual(names(), ["My shop", "two"]);
});

test("a package.json with no usable name leaves the folder's name", async (t) => {
  const { root, coordinator, scan, names } = await monitor(t);
  const cases = [undefined, "", "  ", 7, "bad\u0007name", "x".repeat(161)];
  for (const [index, name] of cases.entries()) {
    const project = await coordinator.addProject({
      path: await checkout(root, `folder-${index}`, name),
      mode: "maintained",
    });
    await scan(project.id);
  }
  assert.deepEqual(
    names(),
    cases.map((_, index) => `folder-${index}`),
  );
});
