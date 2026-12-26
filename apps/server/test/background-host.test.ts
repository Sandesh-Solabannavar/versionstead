import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COORDINATOR_LABEL,
  HostError,
  SYSTEMD_UNIT,
  ServiceUnavailable,
  agentDataDir,
  coordinatorAgent,
  coordinatorArguments,
  encodeTaskXml,
  hostFile,
  launchAgentPlist,
  resolveXdgRuntimeDir,
  runBackgroundHost,
  runCommand,
  systemdUnit,
  taskDataDir,
  taskUses,
  exportTaskXml,
  unitDataDir,
  windowsTask,
  windowsTaskName,
  type CommandResult,
  type HostAction,
  type HostContext,
  type HostPaths,
  type Serving,
} from "../dist/adapters/background-host.js";
import { readRuntime } from "../dist/runtime.js";

const paths = {
  node: "/usr/local/bin/node",
  workspace: "/home/owner/My Projects/versionstead",
  dataDir: "/home/owner/.local/share/Versionstead",
};

test("an installed app's unit runs its exe as Node, and an AppImage's starts the file rather than its mount", () => {
  const app = systemdUnit({
    ...paths,
    node: "/opt/Versionstead/versionstead-desktop",
    electron: true,
  });
  assert.match(app, /^Environment=ELECTRON_RUN_AS_NODE=1$/m);
  assert.match(app, /^ExecStart="\/opt\/Versionstead\/versionstead-desktop" "\/home/m);
  assert.doesNotMatch(app, /KillMode/);
  const image = {
    node: "/home/owner/My Apps/Versionstead-x86_64.AppImage",
    workspace: "/tmp/.mount_VersioAbC/resources/app",
    dataDir: paths.dataDir,
    electron: true,
    appImage: true,
  };
  const unit = systemdUnit(image);
  assert.doesNotMatch(unit, /\.mount_/);
  assert.match(unit, /^ExecStart="\/home\/owner\/My Apps\/Versionstead-x86_64\.AppImage" -e "/m);
  assert.match(unit, / -- --no-sandbox apps\/server\/dist\/bin\.js --data-dir "/);
  // A stop must not signal the mount helper in the same unit.
  assert.match(unit, /^KillMode=process$/m);
  assert.equal(unitDataDir(unit), paths.dataDir);
});

test("the systemd unit pins the data directory, quotes paths with spaces, and refuses what systemd would expand", () => {
  assert.equal(
    systemdUnit(paths),
    [
      "[Unit]",
      "Description=Versionstead monitoring coordinator",
      "",
      "[Service]",
      "Type=simple",
      "WorkingDirectory=/home/owner/My Projects/versionstead",
      'ExecStart="/usr/local/bin/node" "/home/owner/My Projects/versionstead/apps/server/dist/bin.js" --data-dir "/home/owner/.local/share/Versionstead" --port 0 --mode background --host boot-task --web-root "/home/owner/My Projects/versionstead/apps/web/dist"',
      "Restart=on-failure",
      "RestartSec=10",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
  );
  for (const dataDir of [
    "/data/100%",
    "/data/$HOME",
    '/data/"q"',
    "/data/it's",
    "/data/a\\b",
    "/data/a\nb",
    "/data/trailing ",
    "relative",
  ])
    assert.throws(() => systemdUnit({ ...paths, dataDir }), HostError, dataDir);
  // WorkingDirectory= is the one unquoted value, and systemd strips trailing whitespace from assignments.
  assert.throws(() => systemdUnit({ ...paths, workspace: `${paths.workspace} ` }), HostError);
  assert.throws(() => systemdUnit({ ...paths, node: "/usr/local/bin/node " }), HostError);
});

test("a definition names its data directory again, whatever the path holds", () => {
  for (const dataDir of [
    "/home/owner/.local/share/Versionstead",
    "/data/with space/a;b#c=d",
    "/data/{x}[y](z)!~@:,",
    "/data/café/日本語",
  ]) {
    assert.equal(unitDataDir(systemdUnit({ ...paths, dataDir })), dataDir, dataDir);
    assert.equal(agentDataDir(coordinatorAgent({ ...paths, dataDir })), dataDir, dataDir);
  }
  // Only the entities the plist writes are undone, in the right order: text that already looks like
  // an entity comes back as it was.
  for (const dataDir of [
    "/data/A & B <c> d",
    "/data/&amp;lt;",
    "/data/&lt;&gt;&amp;",
    "/data/x&y;z",
  ])
    assert.equal(agentDataDir(coordinatorAgent({ ...paths, dataDir })), dataDir, dataDir);
  // Another path that holds text shaped like the flag is not mistaken for it.
  assert.equal(
    unitDataDir(systemdUnit({ ...paths, workspace: "/w/ --data-dir /elsewhere" })),
    paths.dataDir,
  );
  assert.equal(
    agentDataDir(coordinatorAgent({ ...paths, workspace: "/w/<string>--data-dir</string>" })),
    paths.dataDir,
  );
  // A definition in another shape names nothing.
  assert.equal(unitDataDir("[Service]\nExecStart=/bin/true\n"), null);
  assert.equal(agentDataDir("<plist><dict></dict></plist>"), null);
});

test("refuses to run as root, before it touches anything", async () => {
  for (const platform of ["darwin", "linux"] as const)
    for (const action of ["install", "start", "stop", "restart", "status", "uninstall"] as const)
      await assert.rejects(
        // Deliberately incomplete: the root check runs before anything else is read.
        runBackgroundHost(action, { platform, uid: 0 } as any),
        /own user, not with sudo/,
        `${platform} ${action}`,
      );
});

test("the LaunchAgent runs the same command, restarts only after a failure, and escapes XML", () => {
  const agent = coordinatorAgent({ ...paths, workspace: "/Users/me/A & B <c>" });
  assert.match(
    agent,
    /<string>\/Users\/me\/A &amp; B &lt;c&gt;\/apps\/server\/dist\/bin\.js<\/string>/,
  );
  assert.match(
    agent,
    /<key>KeepAlive<\/key>\n\t<dict>\n\t\t<key>SuccessfulExit<\/key>\n\t\t<false\/>/,
  );
  assert.match(agent, /<key>RunAtLoad<\/key>\n\t<true\/>/);
  assert.doesNotMatch(agent, /LimitLoadToSessionType/);
  assert.deepEqual(
    [...agent.matchAll(/\t\t<string>(.*)<\/string>/g)].map((match) => match[1]),
    coordinatorArguments({ ...paths, workspace: "/Users/me/A &amp; B &lt;c&gt;" }),
  );
  assert.match(
    launchAgentPlist({ label: "dev.versionstead.ui", programArguments: ["/x"], aquaOnly: true }),
    /<key>LimitLoadToSessionType<\/key>\n\t<string>Aqua<\/string>/,
  );
  assert.throws(() => coordinatorAgent({ ...paths, dataDir: "/a\u0007b" }), HostError);
  assert.throws(() => coordinatorAgent({ ...paths, dataDir: "relative" }), HostError);
});

test("service files live where launchd and the systemd manager look", () => {
  assert.equal(
    hostFile("darwin", "/Users/me"),
    `/Users/me/Library/LaunchAgents/${COORDINATOR_LABEL}.plist`,
  );
  assert.equal(hostFile("linux", "/home/me"), `/home/me/.config/systemd/user/${SYSTEMD_UNIT}`);
  assert.equal(hostFile("linux", "/home/me", "/cfg"), `/cfg/systemd/user/${SYSTEMD_UNIT}`);
  assert.equal(
    hostFile("linux", "/home/me", "relative"),
    `/home/me/.config/systemd/user/${SYSTEMD_UNIT}`,
  );
});

test(
  "macOS plutil accepts the generated LaunchAgent",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "vs-plist-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "agent.plist");
    const agentPaths = { ...paths, workspace: "/Users/me/A & B <c>/versionstead" };
    await writeFile(file, coordinatorAgent(agentPaths));
    execFileSync("/usr/bin/plutil", ["-lint", file]);
    const parsed = JSON.parse(
      execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }),
    );
    assert.equal(parsed.Label, COORDINATOR_LABEL);
    assert.deepEqual(parsed.ProgramArguments, coordinatorArguments(agentPaths));
    assert.deepEqual(parsed.KeepAlive, { SuccessfulExit: false });
    assert.equal(parsed.RunAtLoad, true);
  },
);

test(
  "systemd-analyze accepts the generated unit",
  { skip: !existsSync("/usr/bin/systemd-analyze") },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "vs-unit-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const workspace = join(directory, "My Projects", "versionstead");
    await mkdir(join(workspace, "apps", "server", "dist"), { recursive: true });
    await writeFile(join(workspace, "apps", "server", "dist", "bin.js"), "");
    const unit = join(directory, SYSTEMD_UNIT);
    await writeFile(
      unit,
      systemdUnit({ node: process.execPath, workspace, dataDir: join(directory, "data dir") }),
    );
    execFileSync("/usr/bin/systemd-analyze", ["verify", unit], { stdio: "pipe" });
  },
);

const macService = `gui/501/${COORDINATOR_LABEL}`;
/** How a `systemctl --user` call appears in a fixture's recorded calls. */
const user = (...args) => ["systemctl --user", ...args].join(" ");

/**
 * A temporary home and built checkout, a recording command runner, and a recording coordinator.
 * `dataDirs` collects every data directory the coordinator was asked about; `ready` answers "host"
 * until `notReady()` ("none") or `occupied()` ("other": another coordinator serves the directory).
 */
async function hostFixture(
  t: TestContext,
  platform: NodeJS.Platform,
  results: Record<string, CommandResult> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "vs-host-home-"));
  const workspace = join(home, "checkout");
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(workspace, "apps", "server", "dist"), { recursive: true });
  await mkdir(join(workspace, "apps", "web", "dist"), { recursive: true });
  await writeFile(join(workspace, "apps", "server", "dist", "bin.js"), "");
  await writeFile(join(workspace, "apps", "web", "dist", "index.html"), "");
  const calls = [];
  const lines = [];
  const dataDirs = new Set();
  /** How long each readiness wait was allowed to take. */
  const waits: number[] = [];
  let serving: Serving = "host";
  const context: HostContext & HostPaths = {
    platform,
    home,
    uid: 501,
    user: "owner",
    node: process.execPath,
    workspace,
    dataDir: join(home, "data"),
    linger: false,
    settleMs: 0,
    tools: {
      launchctl: "/bin/launchctl",
      systemctl: "/usr/bin/systemctl",
      loginctl: "/usr/bin/loginctl",
    },
    out: (line) => void lines.push(line),
    run: async (file, args) => {
      const key = [file.split("/").at(-1), ...args].join(" ");
      calls.push(key);
      return results[key] ?? { code: 0, stdout: "", stderr: "" };
    },
    coordinator: {
      stop: async (dataDir) => (dataDirs.add(dataDir), void calls.push("coordinator stop")),
      ready: async (dataDir, timeoutMs) => (
        dataDirs.add(dataDir),
        calls.push("coordinator ready"),
        waits.push(timeoutMs),
        serving
      ),
      captureSources: async (dataDir) => (
        dataDirs.add(dataDir),
        calls.push("coordinator sources"),
        true
      ),
    },
  };
  return {
    context,
    calls,
    lines,
    dataDirs,
    waits,
    notReady: () => {
      serving = "none";
    },
    occupied: () => {
      serving = "other";
    },
  };
}

test(
  "Linux install writes the unit where the systemd manager looks, enables it, waits, and saves owner sources",
  { skip: process.platform === "win32" },
  async (t) => {
    const results = {};
    const fixture = await hostFixture(t, "linux", results);
    // The manager's XDG_CONFIG_HOME, not this shell's, decides where user units live.
    const config = join(fixture.context.home, "manager-config");
    results["systemctl --user show-environment"] = {
      code: 0,
      stdout: `HOME=/home/owner\nXDG_CONFIG_HOME=${config}\n`,
      stderr: "",
    };
    results["loginctl show-user owner --property=Linger"] = {
      code: 0,
      stdout: "Linger=no\n",
      stderr: "",
    };
    await runBackgroundHost("install", fixture.context);
    const unit = join(config, "systemd", "user", SYSTEMD_UNIT);
    assert.equal(await readFile(unit, "utf8"), systemdUnit(fixture.context));
    assert.deepEqual(fixture.calls, [
      "systemctl --user show-environment",
      "coordinator stop",
      "systemctl --user daemon-reload",
      `systemctl --user enable --now ${SYSTEMD_UNIT}`,
      "loginctl show-user owner --property=Linger",
      "coordinator ready",
      "coordinator sources",
    ]);
    assert.deepEqual(fixture.waits, [45_000]);
    assert(fixture.lines.some((line) => /Lingering: off/.test(line)));
  },
);

test(
  "Linux install with --linger enables lingering and names the keyring limit; without a user manager nothing changes",
  { skip: process.platform === "win32" },
  async (t) => {
    const lingering = await hostFixture(t, "linux");
    lingering.context.linger = true;
    await runBackgroundHost("install", lingering.context);
    assert(lingering.calls.includes("loginctl enable-linger owner"));
    assert(
      lingering.lines.some((line) => /Lingering enabled.*stay locked until you log in/.test(line)),
    );
    // The unit is enabled by the time readiness is awaited, so a host that never answers, or loses the
    // data directory to the desktop's coordinator, still gets the lingering that was asked for.
    for (const [state, failure] of [
      ["notReady", /did not become ready/],
      [
        "occupied",
        /Another coordinator \(the desktop app's, or one started by hand\) serves this data directory/,
      ],
    ] as const) {
      const failing = await hostFixture(t, "linux");
      failing.context.linger = true;
      failing[state]();
      await assert.rejects(runBackgroundHost("install", failing.context), failure, state);
      assert(failing.calls.includes("loginctl enable-linger owner"), state);
      assert(
        failing.lines.some((line) => /Lingering enabled/.test(line)),
        state,
      );
    }
    const missing = await hostFixture(t, "linux", {
      "systemctl --user show-environment": {
        code: 1,
        stdout: "",
        stderr: "Failed to connect to bus",
      },
    });
    await assert.rejects(
      runBackgroundHost("install", missing.context),
      (error) =>
        error instanceof ServiceUnavailable && /systemd --user is unavailable/.test(error.message),
    );
    assert.deepEqual(missing.calls, ["systemctl --user show-environment"]);
    // A systemctl that cannot run at all (WSL, containers) is the same answer: no service manager to ask.
    const noSystemd = await hostFixture(t, "linux");
    noSystemd.context.run = async () => {
      throw new HostError("systemctl did not finish.");
    };
    await assert.rejects(
      runBackgroundHost("status", noSystemd.context),
      (error) => error instanceof ServiceUnavailable,
    );
    assert.equal(existsSync(hostFile("linux", missing.context.home)), false);
  },
);

test(
  "Linux stop, restart and uninstall drive the unit and the coordinator",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await hostFixture(t, "linux");
    await assert.rejects(runBackgroundHost("start", fixture.context), /Run install first/);
    await runBackgroundHost("install", fixture.context);
    fixture.calls.length = 0;
    await runBackgroundHost("stop", fixture.context);
    await runBackgroundHost("restart", fixture.context);
    await runBackgroundHost("uninstall", fixture.context);
    assert.deepEqual(fixture.calls, [
      "systemctl --user show-environment",
      "coordinator stop",
      `systemctl --user stop ${SYSTEMD_UNIT}`,
      "systemctl --user show-environment",
      "coordinator stop",
      `systemctl --user restart ${SYSTEMD_UNIT}`,
      "coordinator ready",
      "systemctl --user show-environment",
      "coordinator stop",
      `systemctl --user disable --now ${SYSTEMD_UNIT}`,
      "systemctl --user daemon-reload",
      `systemctl --user reset-failed ${SYSTEMD_UNIT}`,
    ]);
    assert.equal(existsSync(hostFile("linux", fixture.context.home)), false);
    const slow = await hostFixture(t, "linux");
    slow.notReady();
    await assert.rejects(runBackgroundHost("install", slow.context), /did not become ready/);
  },
);

test(
  "macOS install bootstraps the LaunchAgent in the gui domain, and start kickstarts a loaded one",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await hostFixture(t, "darwin", {
      "launchctl print gui/501/dev.versionstead.coordinator": {
        code: 113,
        stdout: "",
        stderr: "Could not find service",
      },
    });
    await runBackgroundHost("install", fixture.context);
    const plist = hostFile("darwin", fixture.context.home);
    assert.equal(await readFile(plist, "utf8"), coordinatorAgent(fixture.context));
    assert.deepEqual(fixture.calls, [
      "coordinator stop",
      "launchctl bootout gui/501/dev.versionstead.coordinator",
      `launchctl bootstrap gui/501 ${plist}`,
      "coordinator ready",
      "coordinator sources",
    ]);
    fixture.calls.length = 0;
    await runBackgroundHost("start", fixture.context);
    assert.deepEqual(fixture.calls.slice(0, 2), [
      "launchctl print gui/501/dev.versionstead.coordinator",
      `launchctl bootstrap gui/501 ${plist}`,
    ]);
    const loaded = await hostFixture(t, "darwin");
    await runBackgroundHost("install", loaded.context);
    loaded.calls.length = 0;
    await runBackgroundHost("start", loaded.context);
    assert.deepEqual(loaded.calls.slice(0, 2), [
      "launchctl print gui/501/dev.versionstead.coordinator",
      "launchctl kickstart gui/501/dev.versionstead.coordinator",
    ]);
    const ssh = await hostFixture(t, "darwin");
    ssh.context.run = async (_file, args) =>
      args[0] === "bootstrap"
        ? { code: 125, stdout: "", stderr: "Bootstrap failed: 125" }
        : { code: 0, stdout: "", stderr: "" };
    await assert.rejects(
      runBackgroundHost("install", ssh.context),
      /logged-in Mac desktop session/,
    );
  },
);

test(
  "Linux actions after install use the data directory pinned in the unit, and refuse a different one",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await hostFixture(t, "linux");
    const pinned = fixture.context.dataDir;
    await runBackgroundHost("install", fixture.context);
    // The script gives later actions a data directory only when --data-dir was passed.
    const later = { ...fixture.context, dataDir: undefined };
    fixture.dataDirs.clear();
    fixture.calls.length = 0;
    await runBackgroundHost("start", later);
    await runBackgroundHost("status", later);
    await runBackgroundHost("stop", later);
    assert.deepEqual(fixture.calls, [
      user("show-environment"),
      user("start", SYSTEMD_UNIT),
      "coordinator ready",
      user("show-environment"),
      user("is-enabled", SYSTEMD_UNIT),
      user("is-active", SYSTEMD_UNIT),
      "loginctl show-user owner --property=Linger",
      "coordinator ready",
      user("show-environment"),
      "coordinator stop",
      user("stop", SYSTEMD_UNIT),
    ]);
    await runBackgroundHost("restart", later);
    await runBackgroundHost("uninstall", later);
    assert.deepEqual([...fixture.dataDirs], [pinned]);
    assert.equal(existsSync(hostFile("linux", fixture.context.home)), false);
    // A different --data-dir is refused before anything changes, and the message names no path.
    await runBackgroundHost("install", fixture.context);
    fixture.calls.length = 0;
    const elsewhere = { ...fixture.context, dataDir: join(fixture.context.home, "elsewhere") };
    for (const action of ["start", "stop", "restart", "status", "uninstall"] as const)
      await assert.rejects(
        runBackgroundHost(action, elsewhere),
        (error) =>
          error instanceof HostError &&
          /installed for a different data directory/.test(error.message) &&
          !error.message.includes(fixture.context.home),
        action,
      );
    assert.deepEqual(fixture.calls, Array(5).fill(user("show-environment")));
  },
);

test(
  "macOS actions after install use the data directory pinned in the plist, and refuse a different one",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await hostFixture(t, "darwin");
    const pinned = fixture.context.dataDir;
    await runBackgroundHost("install", fixture.context);
    const later = { ...fixture.context, dataDir: undefined };
    fixture.dataDirs.clear();
    for (const action of ["start", "status", "stop", "restart", "uninstall"] as const)
      await runBackgroundHost(action, later);
    assert.deepEqual([...fixture.dataDirs], [pinned]);
    assert.equal(existsSync(hostFile("darwin", fixture.context.home)), false);
    await runBackgroundHost("install", fixture.context);
    fixture.calls.length = 0;
    const elsewhere = { ...fixture.context, dataDir: join(fixture.context.home, "elsewhere") };
    for (const action of ["start", "stop", "restart", "status", "uninstall"] as const)
      await assert.rejects(
        runBackgroundHost(action, elsewhere),
        (error) =>
          error instanceof HostError &&
          /installed for a different data directory/.test(error.message) &&
          !error.message.includes(fixture.context.home),
        action,
      );
    assert.deepEqual(fixture.calls, []);
  },
);

test(
  "Linux status reports the unit, its enabled and active state, lingering, and who serves the data directory",
  { skip: process.platform === "win32" },
  async (t) => {
    const results = {};
    const fixture = await hostFixture(t, "linux", results);
    await runBackgroundHost("install", fixture.context);
    const facts = [];
    const status = async (context = fixture.context) => {
      fixture.lines.length = 0;
      await runBackgroundHost("status", { ...context, report: (fact) => void facts.push(fact) });
      return [...fixture.lines];
    };
    results[user("is-enabled", SYSTEMD_UNIT)] = { code: 0, stdout: "enabled\n", stderr: "" };
    results[user("is-active", SYSTEMD_UNIT)] = { code: 0, stdout: "active\n", stderr: "" };
    results["loginctl show-user owner --property=Linger"] = {
      code: 0,
      stdout: "Linger=yes\n",
      stderr: "",
    };
    assert.deepEqual(await status(), [
      "Unit file: installed",
      "Enabled: enabled",
      "Active: active",
      "Lingering: on (runs before login and after logout). Keyring-backed connection credentials stay locked until you log in.",
      "Coordinator: ready (background host)",
    ]);
    // The same state as values, for status --json.
    assert.deepEqual(facts.splice(0), [
      {
        installed: true,
        manager: "active",
        enabled: "enabled",
        lingering: true,
        coordinator: "host",
      },
    ]);
    // A stopped unit exits non-zero but still names its state; no answer at all is "unknown".
    results[user("is-enabled", SYSTEMD_UNIT)] = { code: 1, stdout: "", stderr: "" };
    results[user("is-active", SYSTEMD_UNIT)] = { code: 3, stdout: "inactive\n", stderr: "" };
    results["loginctl show-user owner --property=Linger"] = {
      code: 0,
      stdout: "Linger=no\n",
      stderr: "",
    };
    fixture.notReady();
    const stopped = await status();
    assert.deepEqual(stopped.slice(0, 3), [
      "Unit file: installed",
      "Enabled: unknown",
      "Active: inactive",
    ]);
    assert.match(stopped[3], /^Lingering: off\. Monitoring stops when you log out/);
    assert.equal(stopped[4], "Coordinator: not running as the background host");
    fixture.occupied();
    assert.match(
      (await status())[4],
      /^Coordinator: served by another coordinator \(the desktop app's, or one started by hand\).*Run restart/,
    );
    // With nothing installed and no --data-dir there is no coordinator to ask about.
    await runBackgroundHost("uninstall", fixture.context);
    const gone = await status({ ...fixture.context, dataDir: undefined });
    assert.equal(gone[0], "Unit file: not installed");
    assert.equal(gone.length, 4);
    const down = { installed: true, manager: "inactive", enabled: "unknown", lingering: false };
    assert.deepEqual(facts, [
      { ...down, coordinator: "none" },
      { ...down, coordinator: "other" },
      { ...down, installed: false },
    ]);
  },
);

test(
  "macOS status reports the file, what launchd says about the job, and who serves the data directory",
  { skip: process.platform === "win32" },
  async (t) => {
    const results = {};
    const fixture = await hostFixture(t, "darwin", results);
    await runBackgroundHost("install", fixture.context);
    const print = `launchctl print ${macService}`;
    const status = async (context = fixture.context) => {
      fixture.lines.length = 0;
      fixture.calls.length = 0;
      await runBackgroundHost("status", context);
      return [...fixture.lines];
    };
    results[print] = {
      code: 0,
      stdout: `${macService} = {\n\tstate = running\n\tpid = 42\n}\n`,
      stderr: "",
    };
    assert.deepEqual(await status(), [
      "LaunchAgent: installed",
      "launchd: running",
      "Coordinator: ready (background host)",
    ]);
    assert.deepEqual(fixture.calls, [print, "coordinator ready"]);
    // "state = not running" must not read as running.
    results[print] = {
      code: 0,
      stdout: `${macService} = {\n\tstate = not running\n}\n`,
      stderr: "",
    };
    assert.equal((await status())[1], "launchd: loaded, not running");
    results[print] = { code: 113, stdout: "", stderr: "Could not find service" };
    fixture.notReady();
    assert.deepEqual(await status(), [
      "LaunchAgent: installed",
      "launchd: not loaded",
      "Coordinator: not running as the background host",
    ]);
    fixture.occupied();
    assert.match(
      (await status())[2],
      /^Coordinator: served by another coordinator \(the desktop app's, or one started by hand\).*Run restart/,
    );
    // With nothing installed and no --data-dir there is no coordinator to ask about.
    await runBackgroundHost("uninstall", fixture.context);
    assert.deepEqual(await status({ ...fixture.context, dataDir: undefined }), [
      "LaunchAgent: not installed",
      "launchd: not loaded",
    ]);
  },
);

test(
  "macOS stop, restart and uninstall drive launchctl and the coordinator",
  { skip: process.platform === "win32" },
  async (t) => {
    const print = `launchctl print ${macService}`;
    const results = { [print]: { code: 0, stdout: "\tstate = not running\n", stderr: "" } };
    const fixture = await hostFixture(t, "darwin", results);
    const plist = hostFile("darwin", fixture.context.home);
    await runBackgroundHost("install", fixture.context);
    fixture.calls.length = 0;
    await runBackgroundHost("stop", fixture.context);
    await runBackgroundHost("restart", fixture.context);
    await runBackgroundHost("uninstall", fixture.context);
    assert.deepEqual(fixture.calls, [
      "coordinator stop",
      print,
      "coordinator stop",
      print,
      `launchctl kickstart -k ${macService}`,
      "coordinator ready",
      "coordinator stop",
      `launchctl bootout ${macService}`,
    ]);
    assert.equal(existsSync(plist), false);
    // A job that is not loaded is bootstrapped, not kickstarted.
    results[print] = { code: 113, stdout: "", stderr: "Could not find service" };
    await runBackgroundHost("install", fixture.context);
    fixture.calls.length = 0;
    await runBackgroundHost("restart", fixture.context);
    assert.deepEqual(fixture.calls, [
      "coordinator stop",
      print,
      `launchctl bootstrap gui/501 ${plist}`,
      "coordinator ready",
    ]);
  },
);

test(
  "macOS stop waits for launchd to report the job gone, and says what to do when it keeps running",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await hostFixture(t, "darwin");
    await runBackgroundHost("install", fixture.context);
    const record = fixture.context.run;
    // The job is still shutting down for the first two checks.
    let prints = 0;
    fixture.context.settleMs = 5_000;
    fixture.context.run = async (file, args) =>
      args[0] === "print"
        ? {
            code: 0,
            stdout: `\tstate = ${++prints < 3 ? "running" : "not running"}\n`,
            stderr: "",
          }
        : record(file, args);
    fixture.lines.length = 0;
    await runBackgroundHost("stop", fixture.context);
    assert.equal(prints, 3);
    assert(fixture.lines.some((line) => /^Stopped\./.test(line)));
    // Still running when the wait ends: no "Stopped.", and the next step is named.
    fixture.context.settleMs = 0;
    fixture.context.run = async (file, args) =>
      args[0] === "print"
        ? { code: 0, stdout: "\tstate = running\n", stderr: "" }
        : record(file, args);
    fixture.lines.length = 0;
    await assert.rejects(
      runBackgroundHost("stop", fixture.context),
      (error) =>
        error instanceof HostError &&
        /still running/.test(error.message) &&
        /restart/.test(error.message) &&
        /uninstall/.test(error.message),
    );
    assert.deepEqual(fixture.lines, []);
  },
);

test(
  "a manager XDG_CONFIG_HOME that systemd prints in its $'...' form is refused before anything changes",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await hostFixture(t, "linux", {
      [user("show-environment")]: {
        code: 0,
        stdout: "HOME=/home/owner\nXDG_CONFIG_HOME=$'/home/owner/my config'\n",
        stderr: "",
      },
    });
    for (const action of ["install", "start", "stop", "restart", "status", "uninstall"] as const)
      await assert.rejects(runBackgroundHost(action, fixture.context), /XDG_CONFIG_HOME/, action);
    // Only the read-only look at the manager ran: nothing stopped, nothing written.
    assert.deepEqual(fixture.calls, Array(6).fill(user("show-environment")));
    assert.equal(existsSync(hostFile("linux", fixture.context.home)), false);
  },
);

test(
  "stop, restart and uninstall let the service manager finish when the coordinator will not stop",
  { skip: process.platform === "win32" },
  async (t) => {
    const refusing = (fixture) => {
      fixture.context.coordinator.stop = async () => {
        fixture.calls.push("coordinator stop");
        throw new HostError("The running coordinator refused to stop.");
      };
    };
    const linux = await hostFixture(t, "linux");
    await runBackgroundHost("install", linux.context);
    refusing(linux);
    linux.calls.length = 0;
    await runBackgroundHost("stop", linux.context);
    await runBackgroundHost("restart", linux.context);
    assert.deepEqual(linux.calls, [
      user("show-environment"),
      "coordinator stop",
      user("stop", SYSTEMD_UNIT),
      user("show-environment"),
      "coordinator stop",
      user("restart", SYSTEMD_UNIT),
      "coordinator ready",
    ]);
    await runBackgroundHost("uninstall", linux.context);
    assert.equal(existsSync(hostFile("linux", linux.context.home)), false);
    // When systemd cannot do it either, the owner sees why the coordinator would not stop, and the
    // unit stays so the action can be retried.
    const failed = { code: 1, stdout: "", stderr: "" };
    const stuck = await hostFixture(t, "linux", {
      [user("stop", SYSTEMD_UNIT)]: failed,
      [user("restart", SYSTEMD_UNIT)]: failed,
      [user("disable", "--now", SYSTEMD_UNIT)]: failed,
    });
    await runBackgroundHost("install", stuck.context);
    refusing(stuck);
    for (const action of ["stop", "restart", "uninstall"] as const)
      await assert.rejects(runBackgroundHost(action, stuck.context), /refused to stop/, action);
    assert.equal(existsSync(hostFile("linux", stuck.context.home)), true);

    const print = `launchctl print ${macService}`;
    const idle = { code: 0, stdout: "\tstate = not running\n", stderr: "" };
    const mac = await hostFixture(t, "darwin", { [print]: idle });
    await runBackgroundHost("install", mac.context);
    refusing(mac);
    mac.calls.length = 0;
    await runBackgroundHost("restart", mac.context);
    await runBackgroundHost("stop", mac.context);
    await runBackgroundHost("uninstall", mac.context);
    assert.deepEqual(mac.calls, [
      "coordinator stop",
      print,
      `launchctl kickstart -k ${macService}`,
      "coordinator ready",
      "coordinator stop",
      print,
      "coordinator stop",
      `launchctl bootout ${macService}`,
      print,
    ]);
    assert.equal(existsSync(hostFile("darwin", mac.context.home)), false);
    // A job that is still running is reported with the coordinator's failure, and its plist stays.
    const running = { code: 0, stdout: "\tstate = running\n", stderr: "" };
    const hung = await hostFixture(t, "darwin", { [print]: running });
    await runBackgroundHost("install", hung.context);
    refusing(hung);
    await assert.rejects(
      runBackgroundHost("stop", hung.context),
      /refused to stop\. The LaunchAgent is still running\. Run restart/,
    );
    await assert.rejects(runBackgroundHost("uninstall", hung.context), /refused to stop/);
    assert.equal(existsSync(hostFile("darwin", hung.context.home)), true);
  },
);

test(
  "install, start and restart say so at once when the desktop's own coordinator serves the data directory",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const platform of ["linux", "darwin"] as const) {
      const fixture = await hostFixture(t, platform);
      await runBackgroundHost("install", fixture.context);
      fixture.occupied();
      for (const action of ["start", "restart", "install"] as const)
        await assert.rejects(
          runBackgroundHost(action, fixture.context),
          /Another coordinator \(the desktop app's, or one started by hand\) serves this data directory.*Run restart/,
          `${platform} ${action}`,
        );
      // Only the first, successful install saved owner sources; the failed one did not go on to.
      assert.equal(fixture.calls.filter((call) => call === "coordinator sources").length, 1);
    }
  },
);

test(
  "uninstall with nothing installed is a best-effort no-op that succeeds",
  { skip: process.platform === "win32" },
  async (t) => {
    const failed = { code: 113, stdout: "", stderr: "Could not find service" };
    const linux = await hostFixture(t, "linux", {
      [user("disable", "--now", SYSTEMD_UNIT)]: failed,
    });
    await runBackgroundHost("uninstall", linux.context);
    assert.deepEqual(linux.calls, [
      user("show-environment"),
      user("disable", "--now", SYSTEMD_UNIT),
    ]);
    assert.deepEqual(linux.lines, ["The background host is not installed."]);
    const mac = await hostFixture(t, "darwin", { [`launchctl bootout ${macService}`]: failed });
    await runBackgroundHost("uninstall", mac.context);
    assert.deepEqual(mac.calls, [`launchctl bootout ${macService}`]);
    assert.deepEqual(mac.lines, ["The background host is not installed."]);
    // A second uninstall after a real one behaves the same; other actions still point at install.
    await runBackgroundHost("install", mac.context);
    await runBackgroundHost("uninstall", mac.context);
    mac.lines.length = 0;
    await runBackgroundHost("uninstall", mac.context);
    assert.deepEqual(mac.lines, ["The background host is not installed."]);
    await assert.rejects(runBackgroundHost("stop", mac.context), /Run install first/);
  },
);

test(
  "install for a different data directory also stops the host of the one it replaces",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const platform of ["linux", "darwin"] as const) {
      const fixture = await hostFixture(t, platform);
      const first = fixture.context.dataDir;
      const second = join(fixture.context.home, "second data");
      const stops = () => fixture.calls.filter((call) => call === "coordinator stop").length;
      await runBackgroundHost("install", fixture.context);
      fixture.calls.length = 0;
      await runBackgroundHost("install", fixture.context);
      assert.equal(stops(), 1, `${platform}: the same directory is stopped once`);
      fixture.calls.length = 0;
      fixture.dataDirs.clear();
      await runBackgroundHost("install", { ...fixture.context, dataDir: second });
      assert.equal(stops(), 2, `${platform}: the replaced directory is stopped too`);
      assert.deepEqual([...fixture.dataDirs].sort(), [first, second].sort());
      // The definition now pins the new directory.
      fixture.dataDirs.clear();
      await runBackgroundHost("stop", { ...fixture.context, dataDir: undefined });
      assert.deepEqual([...fixture.dataDirs], [second]);
    }
  },
);

test(
  "a definition that names no data directory sends later actions back to install",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await hostFixture(t, "linux");
    const file = hostFile("linux", fixture.context.home);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "[Service]\nExecStart=/usr/bin/true\n");
    for (const action of ["start", "stop", "restart", "status", "uninstall"] as const)
      await assert.rejects(runBackgroundHost(action, fixture.context), /Run install again/, action);
    assert(!fixture.calls.some((call) => call.startsWith("coordinator")));
    await runBackgroundHost("install", fixture.context);
    assert.equal(unitDataDir(await readFile(file, "utf8")), fixture.context.dataDir);
  },
);

const winTask = "Versionstead coordinator (DESK-owner)";
const oldTask = "Versionstead Monitoring (S-1-5-21-1)";
/** How a schtasks call appears in a fixture's recorded calls. */
const schtasks = (...args) => ["schtasks.exe", ...args].join(" ");

/**
 * hostFixture for Windows: a stand-in Task Scheduler that keeps the registered task XML and its state,
 * and a whoami that names the owner's SID. `oldTaskExists()` makes the old boot task answer.
 */
async function windowsFixture(t: TestContext) {
  const fixture = await hostFixture(t, "win32");
  fixture.context.domain = "DESK";
  delete fixture.context.tools; // The fixed System32 locations, which the stand-in never runs.
  await mkdir(fixture.context.dataDir, { recursive: true });
  const files = new Set();
  const tempFiles = [];
  let registered = null as string | null;
  let state = "Ready";
  let old = false;
  /** What the stand-in PowerShell answers for the data directory's access list. */
  let acl = {
    code: 0 as number | null,
    stdout: "O:S-1-5-21-1D:PAI(A;OICI;FA;;;S-1-5-21-1)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
  };
  const scripts = [] as { script: string; input: string }[];
  fixture.context.powershell = async (script, input) => {
    scripts.push({ script, input });
    if (script.includes("Export-ScheduledTask")) {
      fixture.calls.push("powershell Export-ScheduledTask");
      assert.equal(Buffer.from(input, "base64").toString("utf8"), winTask);
      // Task Scheduler's own export may lead with a byte order mark.
      return registered
        ? {
            code: 0,
            stdout: `${Buffer.from(`\uFEFF${registered}`, "utf8").toString("base64")}\r\n`,
          }
        : { code: 1, stdout: "" };
    }
    fixture.calls.push("powershell Get-Acl");
    return acl;
  };
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const missing = {
    code: 1,
    stdout: "",
    stderr: "ERROR: The system cannot find the file specified.",
  };
  fixture.context.run = async (file, args) => {
    files.add(file);
    const name = win32.basename(file);
    if (name === "whoami.exe") {
      fixture.calls.push(["whoami.exe", ...args].join(" "));
      return ok('"desk\\owner","S-1-5-21-1"\r\n');
    }
    // The temporary task file is named by its own path, which differs on every run.
    const key = args[0] === "/Create" ? [args[0], args[1], "<tmp>", ...args.slice(3)] : args;
    fixture.calls.push(schtasks(...key));
    switch (args[0]) {
      case "/Query":
        if (args.at(-1) === oldTask) return old ? ok() : missing;
        if (!registered) return missing;
        // /XML would come back in the console code page; versionstead reads XML through PowerShell.
        assert.notEqual(args[1], "/XML");
        return ok(`"\\${winTask}","N/A","${state}"\r\n`);
      case "/Create": {
        tempFiles.push(args[2]);
        const bytes = await readFile(args[2]);
        assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
        registered = bytes.subarray(2).toString("utf16le");
        return ok();
      }
      case "/Run":
        state = "Running";
        return ok();
      case "/End":
        state = "Ready";
        return ok();
      case "/Delete":
        registered = null;
        return ok();
      default:
        return missing;
    }
  };
  return {
    ...fixture,
    files,
    tempFiles,
    registered: () => registered,
    scripts,
    oldTaskExists: () => {
      old = true;
    },
    aclAnswers: (answer: { code: number | null; stdout: string }) => {
      acl = answer;
    },
  };
}

test("schtasks: install registers the task for this user, clears a stop and waits for the host", async (t) => {
  const fixture = await windowsFixture(t);
  const { dataDir } = fixture.context;
  await writeFile(join(dataDir, "stopped.json"), JSON.stringify({ boot: 1 }));
  await runBackgroundHost("install", fixture.context);
  assert.deepEqual(fixture.calls, [
    "whoami.exe /user /fo csv /nh",
    schtasks("/Query", "/TN", oldTask),
    "powershell Get-Acl",
    schtasks("/Query", "/TN", winTask),
    "coordinator stop",
    // An old instance that hangs or is still exiting would make /Run a no-op under IgnoreNew.
    schtasks("/End", "/TN", winTask),
    schtasks("/Create", "/XML", "<tmp>", "/TN", winTask, "/F"),
    schtasks("/Run", "/TN", winTask),
    "coordinator ready",
    "coordinator sources",
  ]);
  // A minute-repeat trigger covers a /Run that Task Scheduler dropped, so the wait outlasts one repeat.
  assert.deepEqual(fixture.waits, [65_000]);
  // The data directory reaches PowerShell on stdin, never inside the script.
  const [read] = fixture.scripts;
  assert.equal(Buffer.from(read?.input ?? "", "base64").toString("utf8"), dataDir);
  assert(!(read?.script ?? "").includes(dataDir));
  // Fixed System32 locations; PATH is never searched.
  assert.deepEqual([...fixture.files].sort(), [
    "C:\\Windows\\System32\\schtasks.exe",
    "C:\\Windows\\System32\\whoami.exe",
  ]);
  assert.equal(
    fixture.registered(),
    windowsTask(fixture.context, {
      userId: "DESK\\owner",
      conhost: "C:\\Windows\\System32\\conhost.exe",
      cmd: "C:\\Windows\\System32\\cmd.exe",
    }),
  );
  assert.equal(fixture.tempFiles.length, 1);
  assert.equal(existsSync(fixture.tempFiles[0]), false);
  assert.equal(existsSync(dirname(fixture.tempFiles[0])), false);
  assert.equal(existsSync(join(dataDir, "stopped.json")), false);
  assert.equal(
    fixture.lines.at(-1),
    "Versionstead sign-in task installed. It starts when you sign in and stops when you sign out.",
  );
});

test("schtasks: install refuses while the old boot task exists", async (t) => {
  const fixture = await windowsFixture(t);
  fixture.oldTaskExists();
  await assert.rejects(
    runBackgroundHost("install", fixture.context),
    /schtasks \/Delete \/TN "Versionstead Monitoring \(S-1-5-21-1\)" \/F/,
  );
  assert(!fixture.calls.some((call) => call.startsWith(schtasks("/Create"))));
  assert(!fixture.calls.includes("coordinator stop"));
});

test("schtasks: install refuses while the old task's LocalService grant is on the data directory", async (t) => {
  // A standard user usually cannot see a task an administrator registered, but can read this grant.
  const fixture = await windowsFixture(t);
  fixture.aclAnswers({
    code: 0,
    stdout: "O:S-1-5-21-1D:PAI(A;OICI;FA;;;S-1-5-21-1)(A;OICI;FA;;;SY)(A;OICI;0x1301bf;;;LS)",
  });
  await assert.rejects(
    runBackgroundHost("install", fixture.context),
    (error) =>
      error instanceof HostError &&
      error.message.includes('schtasks /Delete /TN "Versionstead Monitoring (S-1-5-21-1)" /F') &&
      error.message.includes("/remove:g *S-1-5-19 /T") &&
      !error.message.includes(fixture.context.home),
  );
  assert(!fixture.calls.some((call) => call.startsWith(schtasks("/Create"))));
  assert(!fixture.calls.includes("coordinator stop"));
});

test("schtasks: install goes ahead when the data directory has no LocalService grant, or its list cannot be read", async (t) => {
  for (const answer of [
    // Only inherited LocalService access, which the old installer never wrote.
    { code: 0, stdout: "O:S-1-5-21-1D:AI(A;OICIID;FA;;;S-1-5-21-1)(A;OICIID;0x1200a9;;;LS)" },
    { code: 1, stdout: "" },
    { code: null, stdout: "" },
  ]) {
    const fixture = await windowsFixture(t);
    fixture.aclAnswers(answer);
    await runBackgroundHost("install", fixture.context);
    assert.match(fixture.lines.at(-1) ?? "", /sign-in task installed/, JSON.stringify(answer));
  }
  // A failed read still leaves the visible-task check in force.
  const fixture = await windowsFixture(t);
  fixture.aclAnswers({ code: 1, stdout: "" });
  fixture.oldTaskExists();
  await assert.rejects(runBackgroundHost("install", fixture.context), /schtasks \/Delete/);
});

test("schtasks: running install twice replaces the task", async (t) => {
  const fixture = await windowsFixture(t);
  await runBackgroundHost("install", fixture.context);
  fixture.calls.length = 0;
  await runBackgroundHost("install", fixture.context);
  assert(fixture.calls.includes(schtasks("/Create", "/XML", "<tmp>", "/TN", winTask, "/F")));
  assert.equal(fixture.tempFiles.length, 2);
  assert(fixture.tempFiles.every((file) => !existsSync(file)));
  assert.match(fixture.lines.at(-1) ?? "", /sign-in task installed/);
});

test("schtasks: stop ends the task and leaves it installed; start clears the stop and runs it", async (t) => {
  const fixture = await windowsFixture(t);
  await assert.rejects(runBackgroundHost("start", fixture.context), /Run install first/);
  await runBackgroundHost("install", fixture.context);
  const later = { ...fixture.context, dataDir: undefined };
  fixture.calls.length = 0;
  fixture.lines.length = 0;
  await runBackgroundHost("stop", later);
  assert.deepEqual(fixture.calls, [
    schtasks("/Query", "/TN", winTask),
    "powershell Export-ScheduledTask",
    "coordinator stop",
    schtasks("/End", "/TN", winTask),
  ]);
  assert.deepEqual(fixture.lines, [
    "Stopped. The sign-in task stays installed and starts again after Windows restarts, or with versionstead service start.",
  ]);
  assert.notEqual(fixture.registered(), null);
  // The stand-in coordinator records nothing, as when none answers: stop itself records the stop for
  // the repeating trigger, and start clears it before running the task.
  const marker = join(fixture.context.dataDir, "stopped.json");
  assert.equal(typeof JSON.parse(await readFile(marker, "utf8")).boot, "number");
  fixture.calls.length = 0;
  fixture.lines.length = 0;
  await runBackgroundHost("start", later);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(fixture.calls, [
    schtasks("/Query", "/TN", winTask),
    "powershell Export-ScheduledTask",
    schtasks("/Run", "/TN", winTask),
    "coordinator ready",
  ]);
  assert.deepEqual(fixture.lines, ["The sign-in task is running."]);
  await writeFile(marker, JSON.stringify({ boot: 1 }));
  fixture.calls.length = 0;
  await runBackgroundHost("restart", later);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(fixture.calls, [
    schtasks("/Query", "/TN", winTask),
    "powershell Export-ScheduledTask",
    "coordinator stop",
    schtasks("/End", "/TN", winTask),
    schtasks("/Run", "/TN", winTask),
    "coordinator ready",
  ]);
});

test("schtasks: status and uninstall read the pinned data directory back from Task Scheduler", async (t) => {
  const fixture = await windowsFixture(t);
  const pinned = fixture.context.dataDir;
  const status = async (context) => {
    fixture.lines.length = 0;
    await runBackgroundHost("status", context);
    return [...fixture.lines];
  };
  assert.deepEqual(await status(fixture.context), [
    "Sign-in task: not installed",
    "Task Scheduler: not registered",
    "Coordinator: ready (background host)",
  ]);
  await runBackgroundHost("install", fixture.context);
  const later = { ...fixture.context, dataDir: undefined };
  fixture.dataDirs.clear();
  assert.deepEqual(await status(later), [
    "Sign-in task: installed",
    "Task Scheduler: Running",
    "Coordinator: ready (background host)",
  ]);
  // The same directory, written with a trailing separator, is accepted.
  await status({ ...fixture.context, dataDir: `${pinned}/` });
  const elsewhere = { ...fixture.context, dataDir: join(fixture.context.home, "elsewhere") };
  fixture.calls.length = 0;
  for (const action of ["start", "stop", "restart", "status", "uninstall"] as const)
    await assert.rejects(
      runBackgroundHost(action, elsewhere),
      (error) =>
        error instanceof HostError &&
        /installed for a different data directory/.test(error.message) &&
        !error.message.includes(fixture.context.home),
      action,
    );
  assert.deepEqual(
    fixture.calls,
    Array(5)
      .fill([schtasks("/Query", "/TN", winTask), "powershell Export-ScheduledTask"])
      .flat(),
  );
  await writeFile(join(pinned, "stopped.json"), JSON.stringify({ boot: 1 }));
  fixture.calls.length = 0;
  fixture.lines.length = 0;
  await runBackgroundHost("uninstall", later);
  assert.deepEqual(fixture.calls, [
    schtasks("/Query", "/TN", winTask),
    "powershell Export-ScheduledTask",
    "coordinator stop",
    schtasks("/End", "/TN", winTask),
    schtasks("/Delete", "/TN", winTask, "/F"),
  ]);
  assert.deepEqual(fixture.lines, [
    "Sign-in task removed. Evidence in the data directory is kept.",
  ]);
  assert.equal(existsSync(join(pinned, "stopped.json")), false);
  assert.deepEqual([...fixture.dataDirs], [pinned]);
  fixture.lines.length = 0;
  await runBackgroundHost("uninstall", later);
  assert.deepEqual(fixture.lines, ["The background host is not installed."]);
});

test("schtasks: the desktop's own coordinator owning the data directory is reported", async (t) => {
  const fixture = await windowsFixture(t);
  fixture.occupied();
  await assert.rejects(runBackgroundHost("install", fixture.context), /Another coordinator/);
  fixture.lines.length = 0;
  await runBackgroundHost("status", { ...fixture.context, dataDir: undefined });
  assert.match(fixture.lines.at(-1) ?? "", /served by another coordinator/);
});

test("other platforms are refused", async () => {
  await assert.rejects(
    // Deliberately incomplete: unsupported platforms are refused before anything else is read.
    runBackgroundHost("install", { platform: "freebsd" } as any),
    /versionstead service supports Windows, macOS and Linux\./,
  );
});

test(
  "systemd: install, stop, start, status and uninstall manage a real user service",
  {
    skip:
      process.platform !== "linux" || process.env.VERSIONSTEAD_SYSTEMD_SMOKE !== "1"
        ? "Runs in CI with a user manager (VERSIONSTEAD_SYSTEMD_SMOKE=1); never on a machine with an installed host."
        : false,
    timeout: 240_000,
  },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "vs-systemd-"));
    const lines = [];
    const context: import("../dist/adapters/background-host.js").HostContext = {
      platform: "linux",
      home: homedir(),
      uid: process.getuid(),
      user: userInfo().username,
      node: process.execPath,
      workspace: fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, ""),
      dataDir,
      linger: false,
      run: runCommand,
      out: (line) => void lines.push(line),
    };
    t.after(async () => {
      await runBackgroundHost("uninstall", context).catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    });
    const active = async () =>
      (await runCommand("/usr/bin/systemctl", ["--user", "is-active", SYSTEMD_UNIT])).stdout.trim();
    await runBackgroundHost("install", context);
    assert.equal(await active(), "active");
    const runtime = await readRuntime(dataDir);
    assert.equal(runtime?.host, "boot-task");
    assert.equal(runtime?.mode, "background");
    await runBackgroundHost("stop", context);
    assert.equal(await readRuntime(dataDir), null);
    assert.notEqual(await active(), "active");
    await runBackgroundHost("start", context);
    assert.equal((await readRuntime(dataDir))?.host, "boot-task");
    lines.length = 0;
    await runBackgroundHost("status", context);
    assert(lines.includes("Coordinator: ready (background host)"), lines.join("\n"));
    await runBackgroundHost("uninstall", context);
    assert.equal(existsSync(hostFile("linux", homedir())), false);
  },
);

const winPaths = {
  node: "C:\\Program Files\\nodejs\\node.exe",
  workspace: "D:\\My Code\\versionstead",
  dataDir: "C:\\Users\\Zoë Ann\\AppData\\Local\\Versionstead",
};
test("Windows coordinator command uses backslash paths", () => {
  assert.deepEqual(coordinatorArguments(winPaths, win32).slice(1, 4), [
    "D:\\My Code\\versionstead\\apps\\server\\dist\\bin.js",
    "--data-dir",
    winPaths.dataDir,
  ]);
  assert.equal(
    coordinatorArguments(paths)[1],
    "/home/owner/My Projects/versionstead/apps/server/dist/bin.js",
  );
});
test("the Windows task runs headless as the user, restarts every minute, and reads back its data directory", () => {
  const xml = windowsTask(winPaths, {
    userId: "DESK\\Zoë Ann",
    conhost: "C:\\Windows\\System32\\conhost.exe",
    cmd: "C:\\Windows\\System32\\cmd.exe",
  });
  for (const part of [
    "<LogonTrigger>",
    "<Interval>PT1M</Interval>",
    "<LogonType>InteractiveToken</LogonType>",
    "<RunLevel>LeastPrivilege</RunLevel>",
    "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "<Priority>5</Priority>",
    "<Command>C:\\Windows\\System32\\conhost.exe</Command>",
    "<UserId>DESK\\Zoë Ann</UserId>",
  ])
    assert.ok(xml.includes(part), part);
  assert.match(
    xml,
    /<Arguments>--headless "C:\\Program Files\\nodejs\\node.exe" "D:\\My Code\\versionstead\\apps\\server\\dist\\bin.js" --data-dir /,
  );
  assert.equal(taskDataDir(xml), winPaths.dataDir);
  assert.equal(
    taskDataDir(
      windowsTask(
        { ...winPaths, dataDir: "C:\\a&b<c>" },
        { userId: "u", conhost: "c", cmd: "C:\\cmd.exe" },
      ),
    ),
    "C:\\a&b<c>",
  );
  // Paths without spaces that contain cmd.exe metacharacters must still be quoted inside cmd /c.
  const ampXml = windowsTask(
    {
      node: "C:\\Tools\\App&1\\Versionstead.exe",
      workspace: "C:\\Tools\\App^2(x)\\app",
      dataDir: "C:\\Users\\A&B\\Versionstead",
      electron: true,
    },
    {
      userId: "u",
      conhost: "C:\\Windows\\System32\\conhost.exe",
      cmd: "C:\\Windows\\System32\\cmd.exe",
    },
  );
  assert.match(ampXml, /--data-dir "C:\\Users\\A&amp;B\\Versionstead"/);
  assert.equal(taskDataDir(ampXml), "C:\\Users\\A&B\\Versionstead");
  assert.deepEqual([...encodeTaskXml("<T/>").subarray(0, 4)], [0xff, 0xfe, 0x3c, 0x00]);
});
test("the Windows task refuses paths it cannot quote", () => {
  for (const dataDir of ['C:\\a"b', "C:\\100%", "C:\\a\nb", "relative"])
    assert.throws(
      () =>
        windowsTask({ ...winPaths, dataDir }, { userId: "u", conhost: "c", cmd: "C:\\cmd.exe" }),
      HostError,
    );
  assert.equal(windowsTaskName("DESK", "Zoë Ann"), "Versionstead coordinator (DESK-Zoë Ann)");
  assert.throws(() => windowsTaskName("DESK", "a/b"), HostError);
});
test("a Windows directory with a trailing backslash is normalized so no quote is escaped", () => {
  const xml = windowsTask(
    { ...winPaths, dataDir: "D:\\My Data\\", workspace: "D:\\My Code\\versionstead\\" },
    { userId: "u", conhost: "c", cmd: "C:\\cmd.exe" },
  );
  assert.ok(!xml.includes('\\"'));
  assert.equal(taskDataDir(xml), "D:\\My Data");
  assert.equal(
    taskDataDir(
      windowsTask(
        { ...winPaths, dataDir: "C:\\" },
        { userId: "u", conhost: "c", cmd: "C:\\cmd.exe" },
      ),
    ),
    "C:\\",
  );
});

test(
  "schtasks: install, status, stop, start and uninstall manage a real sign-in task",
  {
    skip: process.platform !== "win32" || process.env.VERSIONSTEAD_SCHTASKS_SMOKE !== "1",
    // Under the CI step's 5-minute kill, so finally still runs. A host that never answers spends two
    // 65-second readiness waits (install, start); one that answers is ready in seconds, and install then
    // saves owner sources in at most about 105 seconds.
    timeout: 270_000,
  },
  async (t) => {
    // A space and a non-ASCII letter check the XML read-back and entity handling of the data directory.
    const dataDir = await mkdtemp(join(tmpdir(), "vs smoke ü-"));
    const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const accountUser = userInfo().username;
    const domain = process.env.USERDOMAIN;
    assert.ok(domain, "USERDOMAIN is set on a Windows runner");
    const name = windowsTaskName(domain, accountUser);
    const lines = [] as string[];
    const context = {
      platform: "win32" as NodeJS.Platform,
      home: homedir(),
      uid: 1000,
      user: accountUser,
      domain,
      systemRoot: process.env.SystemRoot,
      linger: false,
      node: process.execPath,
      workspace: join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
      dataDir,
      run: runCommand,
      out: (line: string) => lines.push(line),
    };
    const query = (...args: string[]) =>
      runCommand(join(system32, "schtasks.exe"), ["/Query", ...args, "/TN", name]);
    // The test uses the owner's real task name and deletes it at the end.
    if ((await query()).code === 0) {
      await rm(dataDir, { recursive: true, force: true });
      t.skip("Never on a machine with an installed sign-in task.");
      return;
    }
    // A runner that gives InteractiveToken tasks no session registers the task but never serves it.
    const notReady = /did not become ready/;
    const tolerant = async (action: HostAction) => {
      try {
        await runBackgroundHost(action, context);
        return true;
      } catch (error) {
        if (!(error instanceof HostError) || !notReady.test(error.message)) throw error;
        console.log(
          "Task registered; this runner gives InteractiveToken tasks no session, so start was not proven.",
        );
        return false;
      }
    };
    try {
      await tolerant("install");
      assert.equal(taskDataDir(await exportTaskXml(name)), dataDir);
      lines.length = 0;
      await runBackgroundHost("status", context);
      assert.ok(lines.includes("Sign-in task: installed"), lines.join("\n"));
      await runBackgroundHost("stop", context);
      await tolerant("start");
      await runBackgroundHost("uninstall", context);
      assert.notEqual((await query()).code, 0);
    } finally {
      await runBackgroundHost("uninstall", context).catch(() => null);
      // Directly, because the uninstall above depends on the read-back this test checks.
      const schtasksExe = join(system32, "schtasks.exe");
      await runCommand(schtasksExe, ["/End", "/TN", name]).catch(() => null);
      await runCommand(schtasksExe, ["/Delete", "/TN", name, "/F"]).catch(() => null);
      await rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test("resolveXdgRuntimeDir falls back to /run/user/<uid> on non-root Linux SSH sessions", () => {
  assert.equal(
    resolveXdgRuntimeDir({}, 1000, "linux", (path) => path === "/run/user/1000"),
    "/run/user/1000",
  );
  assert.equal(
    resolveXdgRuntimeDir({ XDG_RUNTIME_DIR: "/custom" }, 1000, "linux", () => true),
    "/custom",
  );
  assert.equal(
    resolveXdgRuntimeDir({}, 0, "linux", () => true),
    undefined,
  );
  assert.equal(
    resolveXdgRuntimeDir({}, 1000, "linux", () => false),
    undefined,
  );
  assert.equal(
    resolveXdgRuntimeDir({}, 1000, "darwin", () => true),
    undefined,
  );
});

test("the task XML is read through PowerShell as base64 UTF-8, so a non-ASCII data directory survives", async () => {
  const xml = windowsTask(
    { node: "C:\\node.exe", workspace: "C:\\vs", dataDir: "C:\\Users\\Zoë\\vs data" },
    {
      userId: "DESK\\Zoë",
      conhost: "C:\\Windows\\System32\\conhost.exe",
      cmd: "C:\\Windows\\System32\\cmd.exe",
    },
  );
  const answer = (result: { code: number | null; stdout: string }) => async () => result;
  const encoded = Buffer.from(`\uFEFF${xml}`, "utf8").toString("base64");
  assert.equal(
    taskDataDir(await exportTaskXml(winTask, answer({ code: 0, stdout: `${encoded}\r\n` }))),
    "C:\\Users\\Zoë\\vs data",
  );
  const seen: string[] = [];
  await exportTaskXml(winTask, async (script, input) => {
    seen.push(script, Buffer.from(input, "base64").toString("utf8"));
    return { code: 0, stdout: encoded };
  });
  assert.equal(seen[1], winTask);
  assert.ok(!seen[0]?.includes(winTask), "the task name never enters the script");
  await assert.rejects(exportTaskXml(winTask, answer({ code: 1, stdout: "" })), HostError);
  await assert.rejects(exportTaskXml(winTask, answer({ code: 0, stdout: "<Task>" })), HostError);
  await assert.rejects(
    exportTaskXml(winTask, answer({ code: 3, stdout: "versionstead-constrained-language" })),
    /Constrained Language Mode/,
  );
});

test("the Electron sign-in task runs the coordinator through the trampoline under cmd", () => {
  const xml = windowsTask(
    {
      node: "C:\\Users\\José Smith\\AppData\\Local\\Programs\\Versionstead\\Versionstead.exe",
      workspace: "C:\\Users\\José Smith\\AppData\\Local\\Programs\\Versionstead\\resources\\app",
      dataDir: "C:\\Users\\José Smith\\AppData\\Roaming\\Versionstead",
      electron: true,
    },
    {
      userId: "D\\u",
      conhost: "C:\\Windows\\System32\\conhost.exe",
      cmd: "C:\\Windows\\System32\\cmd.exe",
    },
  );
  assert.match(
    xml,
    /<Arguments>--headless C:\\Windows\\System32\\cmd\.exe \/d \/s \/c ""C:\\Users\\José Smith\\AppData\\Local\\Programs\\Versionstead\\resources\\app\\scripts\\run-as-node\.cmd" "C:\\Users\\José Smith[^"]*\\Versionstead\.exe" "[^"]*\\apps\\server\\dist\\bin\.js" --data-dir "C:\\Users\\José Smith\\AppData\\Roaming\\Versionstead" .*"<\/Arguments>/,
  );
  assert.equal(taskDataDir(xml), "C:\\Users\\José Smith\\AppData\\Roaming\\Versionstead");
  assert.ok(
    taskUses(xml, "c:\\users\\josé smith\\appdata\\local\\programs\\versionstead\\resources\\app"),
  );
  assert.ok(!taskUses(xml, "C:\\src\\versionstead"));
});

test("a plain-Node task is unchanged and still reads as this checkout's", () => {
  const xml = windowsTask(winPaths, {
    userId: "u",
    conhost: "C:\\Windows\\System32\\conhost.exe",
    cmd: "C:\\Windows\\System32\\cmd.exe",
  });
  assert.doesNotMatch(xml, /cmd\.exe|run-as-node/);
  assert.ok(taskUses(xml, winPaths.workspace));
  assert.ok(!taskUses(xml, "D:\\Other"));
});
