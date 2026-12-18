// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostError, runBackgroundHost, windowsTask } from "../dist/adapters/background-host.js";
import {
  afterReplace,
  beforeReplace,
  decodeInstallerState,
  installFolderLeftovers,
  ownedCoordinator,
  quitApp,
  registryLoginEntry,
  removeInstall,
} from "../dist/installer-hooks.js";

const install = "C:\\Users\\José Smith\\AppData\\Local\\Programs\\Versionstead";
const EXE = `${install}\\Versionstead.exe`;
const W = `${install}\\resources\\app`;
const D = "C:\\Users\\José Smith\\AppData\\Local\\Versionstead";
const D2 = "D:\\Versionstead data";
const tools = {
  userId: "PC\\josé",
  conhost: "C:\\Windows\\System32\\conhost.exe",
  cmd: "C:\\Windows\\System32\\cmd.exe",
};
const ourTask = windowsTask({ node: EXE, workspace: W, dataDir: D2, electron: true }, tools);
const checkoutTask = windowsTask(
  { node: "C:\\node\\node.exe", workspace: "C:\\src\\versionstead", dataDir: D },
  tools,
);
const pathLike = /[A-Za-z]:\\|\//;
const checkoutLauncher =
  '@echo off\r\nrem versionstead launcher\r\n"C:\\node\\node.exe" "C:\\src\\versionstead\\scripts\\versionstead.mjs" %*\r\n';

/** @param {Partial<import("../dist/installer-hooks.js").InstallerContext>} overrides */
function fake(overrides = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const lines = [];
  const record = (/** @type {string} */ call) => async () => {
    calls.push(call);
  };
  /** @type {import("../dist/installer-hooks.js").InstallerContext} */
  const context = {
    executable: EXE,
    workspace: W,
    dataDir: D,
    taskXml: async () => null,
    service: async (action) => {
      calls.push(`service:${action}`);
    },
    stoppedThisBoot: async () => false,
    launcher: {
      status: async () => "absent",
      install: record("launcher:install"),
      uninstall: record("launcher:uninstall"),
      read: async () => checkoutLauncher,
      restore: async (text) => {
        calls.push(`launcher:restore:${text}`);
      },
    },
    readRuntime: async () => null,
    stopCoordinator: async (dir) => {
      calls.push(`stop:${dir}`);
    },
    quitApp: record("quitApp"),
    leftovers: record("leftovers"),
    loginEntry: { read: async () => null, remove: record("login:remove") },
    out: (line) => lines.push(line),
    ...overrides,
  };
  return { context, calls, lines };
}

const ours = {
  taskXml: async () => ourTask,
  readRuntime: async () => ({ executable: EXE.toUpperCase() }),
  launcher: {
    status: async () => /** @type {const} */ ("this"),
    install: async () => {},
    uninstall: async () => {},
    read: async () => checkoutLauncher,
    restore: async () => {},
  },
};

test("before stops this install's host, coordinators and app, and remembers what to restore", async () => {
  const { context, calls, lines } = fake(ours);
  const state = await beforeReplace(context);
  assert.deepEqual(state, { restartHost: true, launcher: true });
  assert.deepEqual(calls, ["service:stop", `stop:${D}`, `stop:${D2}`, "quitApp", "leftovers"]);
  assert.deepEqual(lines, []);
});

test("before stops one shared data directory once", async () => {
  const sameDir = windowsTask({ node: EXE, workspace: W, dataDir: D, electron: true }, tools);
  const { context, calls } = fake({ ...ours, taskXml: async () => sameDir });
  await beforeReplace(context);
  assert.deepEqual(calls, ["service:stop", `stop:${D}`, "quitApp", "leftovers"]);
});

test("before leaves a checkout's task, coordinator and launcher alone, and saves that launcher", async () => {
  const { context, calls } = fake({
    taskXml: async () => checkoutTask,
    readRuntime: async () => ({ executable: "C:\\node\\node.exe" }),
    launcher: { ...ours.launcher, status: async () => "other" },
  });
  assert.deepEqual(await beforeReplace(context), {
    restartHost: false,
    launcher: false,
    otherLauncher: checkoutLauncher,
  });
  assert.deepEqual(calls, ["quitApp", "leftovers"]);
});

test("before saves no other launcher it cannot read or that is not a plain launcher", async () => {
  for (const read of [
    async () => {
      throw new Error("denied");
    },
    async () => "@echo off\r\necho not ours\r\n",
    async () => `${checkoutLauncher}rem ${"x".repeat(5000)}\r\n`,
  ]) {
    const { context, lines } = fake({
      launcher: { ...ours.launcher, status: async () => "other", read },
    });
    assert.deepEqual(await beforeReplace(context), { restartHost: false, launcher: false });
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0] ?? "", pathLike);
  }
});

test("before does not plan a restart when the owner stopped the host this boot", async () => {
  /** @type {string[]} */
  const asked = [];
  const { context, calls } = fake({
    ...ours,
    stoppedThisBoot: async (dir) => {
      asked.push(dir);
      return true;
    },
  });
  const state = await beforeReplace(context);
  assert.equal(state.restartHost, false);
  assert.equal(state.launcher, true);
  assert.deepEqual(asked, [D2]);
  assert.ok(calls.includes("service:stop"));
});

test("before never rejects when every step throws", async () => {
  const reject = async () => {
    throw new Error(`failed at ${EXE}`);
  };
  const { context, lines } = fake({
    taskXml: reject,
    service: reject,
    stoppedThisBoot: reject,
    launcher: { status: reject, install: reject, uninstall: reject, read: reject, restore: reject },
    readRuntime: reject,
    stopCoordinator: reject,
    quitApp: reject,
    leftovers: reject,
    loginEntry: { read: reject, remove: reject },
  });
  assert.deepEqual(await beforeReplace(context), { restartHost: false, launcher: false });
  // The task, the runtime, the app, the leftovers and the launcher: one line each.
  assert.equal(lines.length, 5);
  for (const line of lines) assert.doesNotMatch(line, pathLike);
});

test("before still stops the host when its stop marker cannot be read, and plans no restart", async () => {
  const { context, calls, lines } = fake({
    ...ours,
    stoppedThisBoot: async () => {
      throw new Error("unreadable");
    },
  });
  assert.equal((await beforeReplace(context)).restartHost, false);
  assert.equal(calls[0], "service:stop");
  assert.equal(lines.length, 1);
});

test("after restores the launcher and starts the host only as recorded", async () => {
  const { context, calls } = fake();
  await afterReplace(context, { restartHost: true, launcher: true });
  assert.deepEqual(calls, ["launcher:install", "service:start"]);
  calls.length = 0;
  await afterReplace(context, { restartHost: false, launcher: false });
  assert.deepEqual(calls, []); // a removed command stays removed
});

test("after puts back a checkout's launcher that the upgrade removed", async () => {
  const { context, calls, lines } = fake();
  await afterReplace(context, {
    restartHost: false,
    launcher: false,
    otherLauncher: checkoutLauncher,
  });
  assert.deepEqual(calls, [`launcher:restore:${checkoutLauncher}`]);
  assert.deepEqual(lines, []);
  const failing = fake({
    launcher: {
      ...ours.launcher,
      restore: async () => {
        throw new Error(`denied at ${EXE}`);
      },
    },
  });
  await afterReplace(failing.context, {
    restartHost: false,
    launcher: false,
    otherLauncher: checkoutLauncher,
  });
  assert.equal(failing.lines.length, 1);
  // It names the checkout's relative command, never a full path.
  assert.doesNotMatch(failing.lines[0] ?? "", /[A-Za-z]:\\/);
});

test("after reports a host that did not become ready without failing", async () => {
  const { context, calls, lines } = fake({
    service: async () => {
      throw new HostError(`The coordinator in ${D} did not answer.`);
    },
    launcher: {
      ...ours.launcher,
      install: async () => {
        throw new Error("denied");
      },
    },
  });
  await afterReplace(context, { restartHost: true, launcher: true });
  assert.deepEqual(calls, []);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.doesNotMatch(line, pathLike);
});

test("uninstall removes only this install's task, launcher and login entry", async () => {
  const mine = fake({
    ...ours,
    launcher: {
      ...ours.launcher,
      status: async () => "this",
      install: async () => {},
      uninstall: async () => {
        mine.calls.push("launcher:uninstall");
      },
    },
    loginEntry: {
      read: async () => `"${EXE.toLowerCase()}" "${W}" --hidden`,
      remove: async () => {
        mine.calls.push("login:remove");
      },
    },
  });
  assert.equal(await removeInstall(mine.context), 0);
  assert.deepEqual(mine.calls, [
    "service:uninstall",
    `stop:${D}`,
    `stop:${D2}`,
    "quitApp",
    "leftovers",
    "launcher:uninstall",
    "login:remove",
  ]);

  const theirs = fake({
    taskXml: async () => checkoutTask,
    readRuntime: async () => ({ executable: "C:\\node\\node.exe" }),
    launcher: { ...ours.launcher, status: async () => "other" },
    loginEntry: {
      read: async () => '"C:\\Other\\Versionstead.exe" --hidden',
      remove: async () => {
        theirs.calls.push("login:remove");
      },
    },
  });
  assert.equal(await removeInstall(theirs.context), 0);
  assert.deepEqual(theirs.calls, ["quitApp", "leftovers"]);
});

test("uninstall carries on past a failed step and reports it in the exit code", async () => {
  const { context, calls, lines } = fake({
    ...ours,
    service: async () => {
      throw new HostError("Task Scheduler could not remove the sign-in task.");
    },
    loginEntry: {
      read: async () => `"${EXE}"`,
      remove: async () => {
        calls.push("login:remove");
      },
    },
  });
  assert.equal(await removeInstall(context), 1);
  assert.ok(calls.includes("login:remove"));
  assert.equal(lines.length, 1);
});

test("the installer state file decodes only a well-formed state", () => {
  assert.deepEqual(decodeInstallerState({ restartHost: true, launcher: false }), {
    restartHost: true,
    launcher: false,
  });
  assert.throws(() => decodeInstallerState({ restartHost: "yes", launcher: false }));
  assert.throws(() => decodeInstallerState(null));
  const saved = { restartHost: false, launcher: false, otherLauncher: checkoutLauncher };
  assert.deepEqual(decodeInstallerState(saved), saved);
  for (const otherLauncher of [
    "@echo off\r\necho hi\r\n",
    `${checkoutLauncher}${"x".repeat(5000)}`,
    1,
  ])
    assert.throws(() => decodeInstallerState({ ...saved, otherLauncher }));
});

test("the login entry is read as base64 and a failed read is an error", async () => {
  /** @type {string[]} */
  const scripts = [];
  const value = `"${EXE}" "${W}" --hidden`;
  const entry = registryLoginEntry(async (script) => {
    scripts.push(script);
    return { code: 0, stdout: Buffer.from(value, "utf8").toString("base64") };
  });
  assert.equal(await entry.read(), value);
  assert.match(scripts[0] ?? "", /Versionstead\.Desktop/);
  assert.equal(await registryLoginEntry(async () => ({ code: 0, stdout: "" })).read(), null);
  await assert.rejects(registryLoginEntry(async () => ({ code: 1, stdout: "" })).read());
  await assert.rejects(registryLoginEntry(async () => ({ code: 0, stdout: "<garbled>" })).read());
  await assert.rejects(registryLoginEntry(async () => ({ code: 1, stdout: "" })).remove());
});

test("leftovers send the install folder and the processes to spare on stdin, never in the script", async () => {
  /** @type {{ script: string; input: string }[]} */
  const runs = [];
  await installFolderLeftovers(install, [4242, 7], async (script, input) => {
    runs.push({ script, input });
    return { code: 0, stdout: "" };
  });
  const [run] = runs;
  assert.ok(run);
  assert.doesNotMatch(run.script, /José/);
  assert.deepEqual(JSON.parse(Buffer.from(run.input, "base64").toString("utf8")), {
    folder: install,
    keep: [4242, 7],
  });
  await assert.rejects(installFolderLeftovers(install, [1], async () => ({ code: 1, stdout: "" })));
});

test("quitApp waits for the exe it starts to exit", async () => {
  // Node refuses the unknown --quit option and exits at once.
  await quitApp(process.execPath);
});

test(
  "quitApp starts the app without ELECTRON_RUN_AS_NODE, so it runs as the app",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "vs-quit-"));
    const saved = process.env.ELECTRON_RUN_AS_NODE;
    t.after(async () => {
      if (saved === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = saved;
      await rm(dir, { recursive: true, force: true });
    });
    const app = join(dir, "app");
    await writeFile(
      app,
      `#!/bin/sh\nprintf '%s %s' "\${ELECTRON_RUN_AS_NODE-unset}" "$1" > "$0.out"\n`,
    );
    await chmod(app, 0o755);
    process.env.ELECTRON_RUN_AS_NODE = "1";
    await quitApp(app);
    assert.equal(await readFile(`${app}.out`, "utf8"), "unset --quit");
  },
);

test("the host stops or removes its task without stopping a coordinator this install does not run", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vs-installer-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // A rooted path counts as absolute for Windows too, and the stop marker lands in a real folder.
  const dataDir = join(home, "data");
  await mkdir(dataDir);
  const task = windowsTask({ node: EXE, workspace: W, dataDir, electron: true }, tools);
  for (const action of /** @type {const} */ (["stop", "uninstall"]))
    for (const [runs, expected] of /** @type {const} */ ([
      ["C:\\node\\node.exe", []],
      [EXE.toUpperCase(), [dataDir]],
    ])) {
      /** @type {string[]} */
      const stopped = [];
      /** @type {import("../dist/adapters/background-host.js").CoordinatorControl} */
      const inner = {
        stop: async (dir) => void stopped.push(dir),
        ready: async () => "none",
        captureSources: async () => false,
      };
      await runBackgroundHost(action, {
        platform: "win32",
        home,
        uid: 1,
        user: "josé",
        domain: "PC",
        node: EXE,
        workspace: W,
        electron: true,
        linger: false,
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        powershell: async () => ({
          code: 0,
          stdout: Buffer.from(task, "utf8").toString("base64"),
        }),
        out: () => {},
        coordinator: ownedCoordinator(EXE, async () => ({ executable: runs }), inner),
      });
      assert.deepEqual(stopped, expected, `${action} ${runs}`);
    }
});

test("the installer's coordinator control passes readiness through and stops only its own", async () => {
  /** @type {string[]} */
  const calls = [];
  /** @type {import("../dist/adapters/background-host.js").CoordinatorControl} */
  const inner = {
    stop: async (dir) => void calls.push(`stop:${dir}`),
    ready: async (dir, ms) => (calls.push(`ready:${dir}:${ms}`), "host"),
    captureSources: async (dir) => (calls.push(`capture:${dir}`), true),
  };
  /** @type {Record<string, { executable?: string } | null>} */
  const runtimes = { [D]: { executable: EXE.toLowerCase() }, [D2]: {}, "D:\\none": null };
  const control = ownedCoordinator(EXE, async (dir) => runtimes[dir] ?? null, inner);
  for (const dir of [D, D2, "D:\\none"]) await control.stop(dir);
  assert.equal(await control.ready(D, 5), "host");
  assert.equal(await control.captureSources(D), true);
  assert.deepEqual(calls, [`stop:${D}`, `ready:${D}:5`, `capture:${D}`]);
});
