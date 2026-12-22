import assert from "node:assert/strict";
import test, { after } from "node:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// The coordinator module resolves its data directory on import; never touch the owner's monitoring.
const data = await mkdtemp(join(tmpdir(), "versionstead-node-data-"));
process.env.VERSIONSTEAD_DATA_DIR = join(data, "coordinator");
const { coordinatorLaunch, nodeExecutable } = await import("../dist/coordinator.js");
after(() => rm(data, { recursive: true, force: true }));

const windows = process.platform === "win32";
async function withEnvironment<T>(
  changes: Record<string, string | undefined>,
  action: () => Promise<T>,
): Promise<T> {
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await action();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
async function scripts(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "versionstead-node-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, "shims"));
  return base;
}
async function executableFile(path, contents) {
  await writeFile(path, contents);
  await chmod(path, 0o755);
}

test("the desktop starts the coordinator with a Node 24 that it verified by running it", async () => {
  assert.equal(
    await withEnvironment({ VERSIONSTEAD_NODE_EXECUTABLE: process.execPath }, nodeExecutable),
    process.execPath,
  );
  await assert.rejects(
    withEnvironment({ VERSIONSTEAD_NODE_EXECUTABLE: "relative/node" }, nodeExecutable),
    /must be absolute/,
  );
  await assert.rejects(
    withEnvironment(
      { VERSIONSTEAD_NODE_EXECUTABLE: join(tmpdir(), "versionstead-no-such-node") },
      nodeExecutable,
    ),
    /Node\.js 24/,
  );
});

test(
  "a version-manager shim is run by its own name and the real Node behind it is what starts",
  { skip: windows },
  async (t) => {
    const base = await scripts(t);
    // Dispatches on the name it was invoked by, like Volta, mise and snap; its real name does nothing.
    const program = join(base, "multi-call");
    await executableFile(
      program,
      `#!/bin/sh
case "$(basename "$0")" in
  node) exec "${process.execPath}" "$@" ;;
  *) echo "dispatched on $0" >&2; exit 1 ;;
esac
`,
    );
    await symlink(program, join(base, "shims", "node"));
    const shim = join(base, "shims", "node");
    assert.equal(
      await withEnvironment({ VERSIONSTEAD_NODE_EXECUTABLE: shim }, nodeExecutable),
      process.execPath,
    );
    // The same shim found through PATH, the way a version manager is normally installed.
    assert.equal(
      await withEnvironment(
        {
          VERSIONSTEAD_NODE_EXECUTABLE: undefined,
          PATH: `${join(base, "shims")}${delimiter}${process.env.PATH}`,
        },
        nodeExecutable,
      ),
      process.execPath,
    );
  },
);

test("a working Node that is not version 24 is not started", { skip: windows }, async (t) => {
  const base = await scripts(t);
  const stub = join(base, "shims", "node-22");
  const reply = JSON.stringify({ version: "22.12.0", execPath: join(base, "node-22") });
  await executableFile(stub, `#!/bin/sh\nprintf '%s' '${reply}'\n`);
  await assert.rejects(
    withEnvironment({ VERSIONSTEAD_NODE_EXECUTABLE: stub }, nodeExecutable),
    /Node\.js 24/,
  );
});

test("a packaged app runs the coordinator on its own executable as Node", async () => {
  const launch = await coordinatorLaunch(true, "C:\\P\\Versionstead.exe", () =>
    assert.fail("no Node search"),
  );
  assert.equal(launch.file, "C:\\P\\Versionstead.exe");
  assert.equal(launch.env?.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.deepEqual(await coordinatorLaunch(false, "x", async () => "/n/node"), { file: "/n/node" });
});

test("a packaged AppImage starts the coordinator from its file, which outlives the app's mount", async () => {
  const mount = "/tmp/.mount_VersioAAA";
  await withEnvironment({ APPIMAGE: "/home/o/V.AppImage", APPDIR: mount }, async () => {
    const own = await coordinatorLaunch(true, `${mount}/versionstead-desktop`);
    assert.equal(own.file, "/home/o/V.AppImage");
    assert.equal(own.appImage, true);
    assert.equal(own.env?.ELECTRON_RUN_AS_NODE, "1");
    // Started from another app's AppImage: that file is not this app.
    const other = await coordinatorLaunch(true, "/opt/Versionstead/versionstead-desktop");
    assert.equal(other.file, "/opt/Versionstead/versionstead-desktop");
    assert.equal(other.appImage, undefined);
  });
});
