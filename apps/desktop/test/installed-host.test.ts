import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  coordinatorAgent,
  hostFile,
  systemdUnit,
} from "@versionstead/server/adapters/background-host";

// Set before the module loads: it resolves its data directory once.
process.env.VERSIONSTEAD_DATA_DIR = join(tmpdir(), "vs-installed-host", "data");
// The service's own data folder. A systemd unit takes no Windows path, and these tests run there too.
const dataDir = "/tmp/vs-installed-host/data";
// Where the service file is looked for follows it, and GitHub's Linux runners set it.
delete process.env.XDG_CONFIG_HOME;
const { startInstalledHost } = await import("../dist/coordinator.js");

const home = "/home/owner";
const paths = (dir: string) => ({
  node: "/usr/bin/node",
  workspace: "/opt/versionstead",
  dataDir: dir,
});
const connected = { runtime: { host: "boot-task" } };

function attempt(
  platform: NodeJS.Platform,
  definition: string | null,
  more: { start?: () => Promise<void>; ready?: () => Promise<unknown> } = {},
) {
  const calls: string[] = [];
  const result = startInstalledHost({
    platform,
    home,
    configHome: undefined,
    dataDir,
    read: async (path: string) => {
      calls.push(`read ${path}`);
      if (definition === null) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return definition;
    },
    start: async () => {
      calls.push("start");
      await more.start?.();
    },
    ready: async () => {
      calls.push("ready");
      return (more.ready ? more.ready() : connected) as never;
    },
    report: (line: string) => void calls.push(`report ${line}`),
  });
  return { calls, result };
}

test("the app starts the background service installed for its data folder instead of a coordinator of its own", async () => {
  for (const [platform, definition] of [
    ["linux", systemdUnit(paths(dataDir))],
    ["darwin", coordinatorAgent(paths(dataDir))],
  ] as const) {
    const { calls, result } = attempt(platform, definition);
    assert.equal(await result, connected, platform);
    assert.deepEqual(calls, [`read ${hostFile(platform, home)}`, "start", "ready"], platform);
  }
});

test("with no service, or one for another data folder, the app starts its own as before", async () => {
  for (const definition of [null, systemdUnit(paths("/somewhere/else")), "not a unit"]) {
    const { calls, result } = attempt("linux", definition);
    assert.equal(await result, null);
    assert.deepEqual(calls, [`read ${hostFile("linux", home)}`]);
  }
  // Windows restarts its sign-in task every minute, and asking Task Scheduler means PowerShell.
  const windows = attempt("win32", systemdUnit(paths(dataDir)));
  assert.equal(await windows.result, null);
  assert.deepEqual(windows.calls, []);
});

test("a service that cannot be started falls back to the app's own coordinator, and says so", async () => {
  const failing = attempt("linux", systemdUnit(paths(dataDir)), {
    start: async () => {
      throw new Error(`systemd could not start versionstead.service in ${dataDir}`);
    },
  });
  assert.equal(await failing.result, null);
  assert.deepEqual(failing.calls.slice(0, 2), [`read ${hostFile("linux", home)}`, "start"]);
  assert.match(failing.calls[2]!, /^report The background service could not be started/);
  assert.doesNotMatch(failing.calls[2]!, /vs-installed-host/, "No path in the line");
  // Started, but it does not answer: the same.
  const silent = attempt("linux", systemdUnit(paths(dataDir)), { ready: async () => null });
  assert.equal(await silent.result, null);
  assert.match(silent.calls.at(-1)!, /^report The background service could not be started/);
});
