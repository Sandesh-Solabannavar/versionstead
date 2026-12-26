import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  readFile,
  realpath,
  stat as fileStat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  ProjectActionRunner,
  actionEnvironment,
  commandLine,
  loginShell,
} from "../dist/project-actions.js";

async function fixture(t: TestContext, timeout?: number, grace?: number) {
  const root = await mkdtemp(join(tmpdir(), "versionstead-manual-action-"));
  const path = await realpath(root);
  const runner = new ProjectActionRunner(timeout, grace);
  // The POSIX commands below are plain sh; never run them in an owner's fish or nu.
  const shell = process.env.SHELL;
  if (process.platform !== "win32") process.env.SHELL = "/bin/sh";
  t.after(async () => {
    await runner.close();
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
    assert(root.startsWith(join(tmpdir(), "versionstead-manual-action-")));
    await rm(root, { recursive: true, force: true });
  });
  // A partial Project: the runner reads only these fields, and tests rewrite the action command.
  const project = {
    id: "local-project",
    name: "Local",
    path,
    actions: [
      {
        id: "test",
        name: "Test",
        icon: "test",
        shortcut: null,
        command:
          "'Versionstead λ'; (Get-Location).Path; Set-Content -LiteralPath result.txt -Value 'manual-only'; exit 7",
      },
    ],
  } as any;
  return { runner, project, path };
}
async function waitRun(runner, id, rounds = 200) {
  for (let i = 0; i < rounds; i++) {
    const run = runner.read(id);
    if (run.status !== "running") return run;
    await delay(25);
  }
  throw new Error("Command did not finish");
}
// Commands print a marker once they are ready; tests poll for it instead of sleeping and hoping.
async function until(check, what, limit = 5_000) {
  const end = performance.now() + limit;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (performance.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await delay(25);
  }
}
const printed = (runner, id, pattern) => () => runner.read(id).output.match(pattern);
// A killed process still answers signal 0 until its parent reaps it, and a Node or pnpm that is PID 1
// in a container never does: the zombie state in /proc counts as gone. macOS has no /proc; launchd reaps.
const gone = (pid) => async () => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return stat.replace(/^.*\) /s, "")[0] === "Z";
};
const kill = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
test(
  "manual Windows actions run only saved local commands and retain output/exit codes",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { runner, project, path } = await fixture(t);
    await assert.rejects(readFile(join(path, "result.txt")), { code: "ENOENT" });
    await assert.rejects(runner.start({ ...project, repository: {} }, "test"), /local project/);
    await assert.rejects(runner.start(project, "missing"), /no longer exists/);
    const started = await runner.start(project, "test");
    const done = await waitRun(runner, started.id);
    assert.equal(done.status, "failed");
    assert.equal(done.exitCode, 7);
    assert.match(done.output, /Versionstead λ/);
    assert(done.output.includes(path));
    assert.equal((await readFile(join(path, "result.txt"), "utf8")).trim(), "manual-only");
    assert.equal(runner.latest(project.id, "test").id, done.id);
    assert.equal(done.command, project.actions[0].command);
  },
);
test(
  "Windows action stop, deadline, output bounds, removal and shutdown terminate tracked commands",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { runner, project } = await fixture(t, 700);
    project.actions[0].command = "Start-Sleep -Seconds 30";
    const first = await runner.start(project, "test");
    await assert.rejects(runner.start(project, "test"), /Stop the running/);
    const stopped = await runner.stop(first.id);
    assert.equal(stopped.status, "stopped");
    assert.equal(runner.active, false);
    const timed = await runner.start(project, "test");
    assert.equal((await waitRun(runner, timed.id)).status, "stopped");
    assert.match(runner.read(timed.id).error, /longer than its limit of 10 minutes/);
    const removed = await runner.start(project, "test");
    await runner.reconcile([]);
    assert.equal(runner.read(removed.id).status, "stopped");
    const deletedAction = await runner.start(project, "test");
    await runner.reconcile([{ ...project, actions: [] }]);
    assert.equal(runner.read(deletedAction.id).status, "stopped");
    // Its own roomy deadline: under load PowerShell can take longer than 700 ms to start and print,
    // and the time limit would then stop it before it printed everything.
    const roomy = await fixture(t, 30_000);
    roomy.project.actions[0].command = "[Console]::Write('x' * 70000); 'the-end'";
    const large = await roomy.runner.start(roomy.project, "test");
    const limited = await waitRun(roomy.runner, large.id, 1200);
    assert.equal(limited.status, "completed");
    assert(limited.output.length <= 65536);
    assert.match(limited.output, /^\[Earlier output is not kept\.\]\n/);
    assert.match(limited.output, /the-end\r?\n$/);
    project.actions[0].command = "Start-Sleep -Seconds 30";
    const quitting = await runner.start(project, "test");
    await runner.close();
    assert.equal(runner.read(quitting.id).status, "stopped");
    assert.equal(runner.active, false);
    await assert.rejects(runner.start(project, "test"), /shutting down/);
  },
);

test("the login shell is $SHELL only when /etc/shells lists it, never csh or a relative path", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "versionstead-shells-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const shells = join(base, "shells");
  const zsh = join(base, "zsh");
  const tcsh = join(base, "tcsh");
  for (const file of [zsh, tcsh]) {
    await writeFile(file, "");
    await chmod(file, 0o755);
  }
  await writeFile(shells, `# /etc/shells\n/bin/sh\n${zsh}\n${tcsh}\n`);
  assert.equal(await loginShell({ SHELL: zsh }, shells), zsh);
  assert.equal(await loginShell({ SHELL: join(base, "unlisted") }, shells), "/bin/sh");
  assert.equal(await loginShell({ SHELL: "zsh" }, shells), "/bin/sh");
  assert.equal(await loginShell({ SHELL: tcsh }, shells), "/bin/sh");
  assert.equal(await loginShell({}, shells), "/bin/sh");
  assert.equal(await loginShell({ SHELL: zsh }, join(base, "missing")), "/bin/sh");
});

test("commands get the tool directories on PATH and never Node or Electron overrides", () => {
  const env = actionEnvironment(
    { PATH: "/custom/bin", NODE_OPTIONS: "--require x", ELECTRON_RUN_AS_NODE: "1", HOME: "/h" },
    "darwin",
  );
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  const path = String(env.PATH).split(":");
  assert.equal(path[0], "/custom/bin");
  assert(path.includes("/usr/local/bin") && path.includes("/opt/homebrew/bin"));
  assert.equal(actionEnvironment({ Path: "C:\\x" }, "win32").Path, "C:\\x");
});

test(
  "manual POSIX actions run only saved local commands in a login shell and retain output/exit codes",
  { skip: process.platform === "win32" },
  async (t) => {
    const { runner, project, path } = await fixture(t);
    project.actions[0].command =
      "printf 'Versionstead λ\\n'; pwd; printf manual-only > result.txt; exit 7";
    await assert.rejects(readFile(join(path, "result.txt")), { code: "ENOENT" });
    await assert.rejects(runner.start({ ...project, repository: {} }, "test"), /local project/);
    await assert.rejects(runner.start(project, "missing"), /no longer exists/);
    const started = await runner.start(project, "test");
    const done = await waitRun(runner, started.id);
    assert.equal(done.status, "failed");
    assert.equal(done.exitCode, 7);
    assert.match(done.output, /Versionstead λ/);
    assert(done.output.includes(path));
    assert.equal((await readFile(join(path, "result.txt"), "utf8")).trim(), "manual-only");
    assert.equal(runner.latest(project.id, "test").id, done.id);
    assert.equal(done.command, project.actions[0].command);
  },
);

// start() must run the owner's shell as a login shell and strip Node overrides from its environment.
const bash =
  process.platform !== "win32" && (await loginShell({ SHELL: "/bin/bash" })) === "/bin/bash";
test(
  "POSIX actions start the owner's shell as a login shell without Node overrides",
  { skip: !bash },
  async (t) => {
    const { runner, project, path } = await fixture(t);
    // The fixture restores SHELL. A scratch HOME keeps the owner's own profile out of the result.
    const saved = { HOME: process.env.HOME, NODE_OPTIONS: process.env.NODE_OPTIONS };
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    process.env.SHELL = "/bin/bash";
    process.env.HOME = path;
    process.env.NODE_OPTIONS = "--no-warnings";
    project.actions[0].command =
      'shopt -q login_shell && echo login-shell; echo "shell=$0"; echo "node-options=${NODE_OPTIONS-unset}"';
    const done = await waitRun(runner, (await runner.start(project, "test")).id);
    assert.equal(done.status, "completed");
    assert.match(done.output, /^login-shell$/m);
    assert.match(done.output, /^shell=\/bin\/bash$/m);
    assert.match(done.output, /^node-options=unset$/m);
  },
);

test(
  "a login profile that resets PATH, as Debian's does, does not lose the tool directories",
  { skip: !bash },
  async (t) => {
    const { runner, project, path } = await fixture(t);
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    const tools = join(path, "tools");
    await mkdir(tools);
    await writeFile(join(tools, "versionstead-fixture-tool"), "#!/bin/sh\necho tool-ran\n");
    await chmod(join(tools, "versionstead-fixture-tool"), 0o755);
    await writeFile(join(path, ".bash_profile"), "PATH=/usr/local/bin:/usr/bin:/bin\n");
    process.env.SHELL = "/bin/bash";
    process.env.HOME = path;
    process.env.PATH = `${tools}:${saved.PATH}`;
    project.actions[0].command =
      'versionstead-fixture-tool; echo "first=${PATH%%:*}"; echo "left=${VERSIONSTEAD_TOOL_PATH-unset}"';
    const done = await waitRun(runner, (await runner.start(project, "test")).id);
    assert.equal(done.status, "completed", done.output);
    assert.match(done.output, /^tool-ran$/m);
    // The profile's own folders stay first, and the helper variable does not reach the command.
    assert.match(done.output, /^first=\/usr\/local\/bin$/m);
    assert.match(done.output, /^left=unset$/m);
    assert.equal(done.command, project.actions[0].command);
  },
);

test("only sh-family shells get the line that restores the tool directories", () => {
  for (const shell of ["/bin/sh", "/usr/bin/bash", "/bin/zsh", "/bin/dash", "/usr/bin/ksh"])
    assert.match(
      commandLine(shell, "pnpm test"),
      /^PATH="\$\{PATH:\+\$PATH:\}\$VERSIONSTEAD_TOOL_PATH"; .*; pnpm test$/,
    );
  for (const shell of ["/usr/bin/fish", "/usr/bin/nu", "/usr/bin/xonsh"])
    assert.equal(commandLine(shell, "pnpm test"), "pnpm test");
});

test(
  "POSIX action stop, deadline, output bounds, removal and shutdown terminate the process group",
  { skip: process.platform === "win32" },
  async (t) => {
    const { runner, project } = await fixture(t, 700, 200);
    project.actions[0].command = "sleep 30";
    const first = await runner.start(project, "test");
    await assert.rejects(runner.start(project, "test"), /Stop the running/);
    const stopped = await runner.stop(first.id);
    assert.equal(stopped.status, "stopped");
    assert.equal(runner.active, false);
    const timed = await runner.start(project, "test");
    assert.equal((await waitRun(runner, timed.id)).status, "stopped");
    assert.match(runner.read(timed.id).error, /longer than its limit of 10 minutes/);
    const removed = await runner.start(project, "test");
    await runner.reconcile([]);
    assert.equal(runner.read(removed.id).status, "stopped");
    const deletedAction = await runner.start(project, "test");
    await runner.reconcile([{ ...project, actions: [] }]);
    assert.equal(runner.read(deletedAction.id).status, "stopped");
    project.actions[0].command = "sleep 30";
    const quitting = await runner.start(project, "test");
    await runner.close();
    assert.equal(runner.read(quitting.id).status, "stopped");
    assert.equal(runner.active, false);
    await assert.rejects(runner.start(project, "test"), /shutting down/);
  },
);

test(
  "a POSIX command that prints more than 64 KiB runs to its end and keeps the last part",
  { skip: process.platform === "win32" },
  async (t) => {
    const { runner, project } = await fixture(t, 30_000, 200);
    project.actions[0].command = "echo the-start; yes | head -c 200000; echo the-end";
    const done = await waitRun(runner, (await runner.start(project, "test")).id, 1200);
    assert.equal(done.status, "completed");
    assert.equal(done.error, null);
    assert(done.output.length <= 65536);
    assert(done.output.length > 50_000, "most of the limit is used for the last part");
    assert.match(done.output, /^\[Earlier output is not kept\.\]\n/);
    assert.match(done.output, /y\nthe-end\n$/);
    assert.doesNotMatch(done.output, /the-start/);
  },
);

test(
  "a command's own time limit replaces the ten-minute one, and the stop names the limit",
  { skip: process.platform === "win32" },
  async (t) => {
    // The runner's own limit is 300 ms here, so only the command's limit lets it finish.
    const { runner, project } = await fixture(t, 300, 200);
    project.actions[0].command = "sleep 1; echo done";
    const cut = await waitRun(runner, (await runner.start(project, "test")).id);
    assert.equal(cut.status, "stopped");
    assert.equal(cut.error, "The command ran longer than its limit of 10 minutes.");
    project.actions[0].timeoutMinutes = 1;
    const done = await waitRun(runner, (await runner.start(project, "test")).id);
    assert.equal(done.status, "completed");
    assert.match(done.output, /^done$/m);
  },
);

test(
  "a new runner reads back each command's last result, without its output",
  { skip: process.platform === "win32" },
  async (t) => {
    const { runner, project, path } = await fixture(t);
    const file = join(path, "project-command-history.json");
    await runner.keep(path);
    assert.equal(runner.latest(project.id, "test"), null);
    project.actions[0].command = "echo secret-$((1+1))-output; exit 3";
    const done = await waitRun(runner, (await runner.start(project, "test")).id);
    assert.match(done.output, /secret-2-output/);
    assert.match(done.finishedAt, /^\d{4}-\d\d-\d\dT/);
    await runner.close();
    assert.doesNotMatch(await readFile(file, "utf8"), /secret-2-output/);
    if (process.platform !== "win32") assert.equal((await fileStat(file)).mode & 0o777, 0o600);

    const next = new ProjectActionRunner();
    t.after(() => next.close());
    await next.keep(path);
    assert.deepEqual(next.latest(project.id, "test"), { ...done, output: "" });
    assert.equal(next.latest(project.id, "other"), null);
    // A second run of the same command replaces its record; this session's output is still shown.
    project.actions[0].command = "echo again";
    const again = await waitRun(next, (await next.start(project, "test")).id);
    assert.match(next.latest(project.id, "test").output, /again/);
    await next.stopProject(project.id);
    const last = new ProjectActionRunner();
    await last.keep(path);
    assert.equal(last.latest(project.id, "test"), null, "a removed project's results go too");
    assert.equal(again.status, "completed");

    // An unreadable file is no history, and the next result replaces it.
    await writeFile(file, "{not json");
    const fresh = new ProjectActionRunner();
    t.after(() => fresh.close());
    await fresh.keep(path);
    assert.equal(fresh.latest(project.id, "test"), null);
  },
);

test(
  "POSIX Stop ends a background job too, by SIGTERM and by SIGKILL when the command ignores SIGTERM",
  { skip: process.platform === "win32", timeout: 20_000 },
  async (t) => {
    const { runner, project } = await fixture(t, 30_000, 200);
    const jobs = [];
    t.after(() => jobs.forEach((pid) => kill(pid)));
    for (const command of [
      "sleep 30 & echo $!; wait",
      // The job inherits the ignored SIGTERM, so only the SIGKILL after the grace period ends it.
      "trap '' TERM; sleep 30 & echo $!; wait",
    ]) {
      project.actions[0].command = command;
      const run = await runner.start(project, "test");
      const [, pid] = await until(printed(runner, run.id, /^(\d+)$/m), `the pid from ${command}`);
      jobs.push(Number(pid));
      assert.equal((await runner.stop(run.id)).status, "stopped");
      // A signal to the shell alone would leave the job running.
      await until(gone(Number(pid)), `the background job of "${command}" to end`);
    }
  },
);

test(
  "POSIX Stop kills a process of the group that ignores SIGTERM and holds no output pipe",
  { skip: process.platform === "win32", timeout: 20_000 },
  async (t) => {
    const { runner, project } = await fixture(t, 30_000, 200);
    const jobs = [];
    t.after(() => jobs.forEach((pid) => kill(pid)));
    // The shell dies of SIGTERM and its output closes, but the job ignores SIGTERM and writes to
    // /dev/null, so nothing keeps the run waiting for it.
    project.actions[0].command = "(trap '' TERM; exec sleep 30) >/dev/null 2>&1 & echo $!; wait";
    const run = await runner.start(project, "test");
    const [, pid] = await until(printed(runner, run.id, /^(\d+)$/m), "the pid of the job");
    jobs.push(Number(pid));
    assert.equal((await runner.stop(run.id)).status, "stopped");
    // The grace period is 200 ms; SIGKILL follows it.
    await until(gone(Number(pid)), "the job that ignored SIGTERM to be killed", 1_500);
  },
);

test(
  "POSIX stop finishes when a command ignores SIGTERM or leaves a detached child holding its output",
  { skip: process.platform === "win32", timeout: 20_000 },
  async (t) => {
    const { runner, project } = await fixture(t, 30_000, 200);
    let detachedPid;
    t.after(() => detachedPid && kill(detachedPid));
    project.actions[0].command = "trap '' TERM; echo ready; sleep 30";
    const ignoring = await runner.start(project, "test");
    await until(printed(runner, ignoring.id, /^ready$/m), "the command to ignore SIGTERM");
    assert.equal((await runner.stop(ignoring.id)).status, "stopped");
    // A child in its own session keeps the output pipes open after the whole group is gone.
    project.actions[0].command = `"${process.execPath}" -e "const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{detached:true,stdio:['ignore','inherit','inherit']});console.log('detached='+c.pid);c.unref()"; sleep 30`;
    const detached = await runner.start(project, "test");
    const [, pid] = await until(
      printed(runner, detached.id, /^detached=(\d+)$/m),
      "its child's pid",
    );
    detachedPid = Number(pid);
    const stopping = performance.now();
    assert.equal((await runner.stop(detached.id)).status, "stopped");
    assert(
      performance.now() - stopping < 5_000,
      "Stop must not wait for a detached child holding the output pipes",
    );
  },
);
