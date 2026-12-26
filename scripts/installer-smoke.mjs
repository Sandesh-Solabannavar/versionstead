#!/usr/bin/env node
// End-to-end check of the real Windows installer, for CI or a throwaway Windows machine only:
//   node scripts/installer-smoke.mjs release/Versionstead-Setup-<version>.exe   (after pnpm build)
// It installs silently, launches the app, reads its window's page, uses the command, runs the installed coordinator, registers the
// sign-in task, upgrades over itself and uninstalls, then removes what it made. It refuses to run where an
// install or a sign-in task already exists. Messages name the step, never a full path.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { debugPort, windowShowsApp } from "./window-page.mjs";

const repo = resolve(import.meta.dirname, "..");
const dist = (path) => pathToFileURL(resolve(repo, path)).href;
const redact = (text) =>
  [repo, process.env.LOCALAPPDATA, tmpdir(), homedir()]
    .filter(Boolean)
    .reduce((out, path) => out.replaceAll(path, "<dir>"), text);
const reasonOf = (error) => redact(error instanceof Error ? error.message : String(error));
const fail = (message) => {
  console.error(`installer smoke: ${message}`);
  process.exit(1);
};

if (process.platform !== "win32") fail("runs only on Windows.");
if (process.env.CI !== "true" && process.env.VERSIONSTEAD_INSTALLER_SMOKE !== "1")
  fail("runs only on CI, or with VERSIONSTEAD_INSTALLER_SMOKE=1 on a throwaway Windows machine.");
const setupArg = process.argv[2];
if (!setupArg || !existsSync(setupArg))
  fail("give the path of an existing Versionstead-Setup exe.");
const setup = resolve(setupArg);

const [{ readRuntime, resolveDataDir, runPowerShell }, host, { decodeStatus }] = await Promise.all([
  import(dist("apps/server/dist/runtime.js")),
  import(dist("apps/server/dist/adapters/background-host.js")),
  import(dist("packages/contracts/dist/status.js")),
]).catch((error) => fail(`the built modules did not load (pnpm build first): ${reasonOf(error)}`));

const localAppData = process.env.LOCALAPPDATA;
const domain = process.env.USERDOMAIN;
if (!localAppData || !domain) fail("LOCALAPPDATA and USERDOMAIN must be set.");
const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
// electron-builder's per-user one-click default is the package name; Windows paths ignore case.
const install = join(localAppData, "Programs", "versionstead");
const exe = join(install, "Versionstead.exe");
const app = join(install, "resources", "app");
const binFolder = join(localAppData, "Programs", "Versionstead", "bin");
const launcher = join(binFolder, "versionstead.cmd");
const taskName = host.windowsTaskName(domain, userInfo().username);
const same = (a, b) => win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
async function step(name, work) {
  try {
    await work();
    console.log(`ok - ${name}`);
  } catch (error) {
    throw new Error(`the ${name} step failed: ${reasonOf(error)}`, { cause: error });
  }
}
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(ms, probe) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await pause(500))
    if (await probe()) return true;
  return probe();
}
// Bounded, argument-array subprocesses; output is kept only for matching, never printed.
function run(file, args, { timeout = 60_000, env = process.env, verbatim = false } = {}) {
  const result = spawnSync(file, args, {
    env,
    timeout,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
  });
  return {
    code: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    error: result.error?.code,
  };
}
const exited = (what, result) =>
  result.error ? `${what} did not finish (${result.error})` : `${what} exited with ${result.code}`;
// The launcher through cmd.exe as a user's terminal runs it: /s strips the outer quotes only.
function command(args) {
  for (const value of [launcher, ...args])
    check(!/["%]/.test(value), "a path holds a quote or %, which cmd.exe cannot pass.");
  const line = [launcher, ...args].map((value) => `"${value}"`).join(" ");
  return run(join(system32, "cmd.exe"), ["/d", "/s", "/c", `"${line}"`], {
    timeout: 300_000,
    verbatim: true,
  });
}
const withoutRunAsNode = () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
};
const taskExists = () =>
  run(join(system32, "schtasks.exe"), ["/Query", "/TN", taskName]).code === 0;
function userPathHasBin() {
  const result = run(join(system32, "reg.exe"), ["query", "HKCU\\Environment", "/v", "Path"]);
  const value = /^\s*Path\s+REG_\w+\s+(.*)$/im.exec(result.output)?.[1] ?? "";
  const key = (entry) =>
    entry
      .trim()
      .replace(/[\\/]+$/, "")
      .toLowerCase();
  return value.split(";").some((entry) => key(entry) === key(binFolder));
}
const PROCESSES_SCRIPT = `
$dir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) }).Count
`;
async function processesFromInstall() {
  const input = Buffer.from(`${install}\\`, "utf8").toString("base64");
  const { code, stdout } = await runPowerShell(PROCESSES_SCRIPT, input);
  check(code === 0 && /^\d+$/.test(stdout.trim()), "the process list could not be read.");
  return Number(stdout.trim());
}

if (existsSync(install)) fail("Versionstead is already installed here; use a throwaway machine.");
if (taskExists()) fail("a Versionstead sign-in task already exists; use a throwaway machine.");

const coordinatorData = await mkdtemp(join(tmpdir(), "versionstead-smoke-"));
const hostData = await mkdtemp(join(tmpdir(), "versionstead-smoke-host-"));
let coordinator;
try {
  await step("silent install", async () => {
    const result = run(setup, ["/S"], { timeout: 300_000 });
    check(result.code === 0, exited("the installer", result));
    check(existsSync(exe), "Versionstead.exe is not in the install folder.");
    check(
      existsSync(join(app, "scripts", "versionstead.mjs")),
      "resources\\app\\scripts\\versionstead.mjs is missing.",
    );
    // electron-updater reads this file to find the release feed; it must name this repository.
    const updateFile = join(install, "resources", "app-update.yml");
    check(existsSync(updateFile), "resources\\app-update.yml is missing.");
    const lines = (await readFile(updateFile, "utf8")).split(/\r?\n/).map((line) => line.trim());
    const [owner, repoName] = (process.env.GITHUB_REPOSITORY ?? "").split("/");
    for (const line of [
      "provider: github",
      ...(owner && repoName ? [`owner: ${owner}`, `repo: ${repoName}`] : []),
    ])
      check(lines.includes(line), `resources\\app-update.yml lacks "${line}".`);
  });

  await step("first launch writes the command", async () => {
    spawn(exe, ["--hidden", `--remote-debugging-port=${debugPort}`], {
      detached: true,
      stdio: "ignore",
      env: withoutRunAsNode(),
    }).unref();
    check(
      await waitFor(60_000, () => existsSync(launcher)),
      "bin\\versionstead.cmd did not appear within 60 s.",
    );
    check(
      await waitFor(10_000, userPathHasBin),
      "the user PATH does not hold the launcher folder.",
    );
  });

  // A hidden start still loads the window; this is the installed page itself, read from inside it.
  await step("window page", async () => {
    check(
      await waitFor(60_000, () => windowShowsApp(debugPort)),
      "the window did not show the app within 60 s.",
    );
  });

  await step("versionstead help", async () => {
    const result = command(["help"]);
    check(result.code === 0, exited("versionstead help", result));
    check(result.output.includes("Usage: versionstead"), "versionstead help printed no usage.");
  });

  await step("installed coordinator", async () => {
    coordinator = spawn(
      exe,
      [
        join(app, "apps", "server", "dist", "bin.js"),
        "--data-dir",
        coordinatorData,
        "--port",
        "0",
        "--mode",
        "interactive",
        "--host",
        "session",
        "--web-root",
        join(app, "apps", "web", "dist"),
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "ignore", windowsHide: true },
    );
    const exit = new Promise((done) => coordinator.once("exit", done));
    coordinator.once("error", () => {}); // A spawn failure shows as the missing runtime.json below.
    let runtime = null;
    await waitFor(30_000, async () => (runtime = await readRuntime(coordinatorData)) !== null);
    check(runtime !== null, "the coordinator wrote no runtime.json within 30 s.");
    check(
      runtime.executable !== undefined && same(runtime.executable, exe),
      "runtime.json does not name the installed Versionstead.exe.",
    );
    const request = (path, init = {}) =>
      fetch(`${runtime.origin}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    const status = await request("/api/status");
    check(status.ok, `GET /api/status answered ${status.status}.`);
    decodeStatus(await status.json());
    const shutdown = await request("/api/shutdown", { method: "POST", body: "{}" });
    check(shutdown.ok, `POST /api/shutdown answered ${shutdown.status}.`);
    check(
      await Promise.race([exit.then(() => true), pause(30_000).then(() => false)]),
      "the coordinator did not exit within 30 s of shutdown.",
    );
  });

  await step("sign-in task", async () => {
    const result = command(["service", "install", "--data-dir", hostData]);
    // A runner that gives InteractiveToken tasks no session registers the task but never serves it.
    if (result.code !== 0) {
      check(/did not become ready/.test(result.output), exited("service install", result));
      console.log(
        "Task registered; this runner gives InteractiveToken tasks no session, so start was not proven.",
      );
    }
    const xml = await host.exportTaskXml(taskName);
    check(host.taskUses(xml, app), "the sign-in task does not run the installed coordinator.");
    check(host.taskDataDir(xml) === hostData, "the sign-in task has another data directory.");
  });

  await step("upgrade over itself", async () => {
    const result = run(setup, ["/S"], { timeout: 300_000 });
    check(result.code === 0, exited("the upgrade", result));
    check(taskExists(), "the sign-in task is gone after the upgrade.");
    check(
      host.taskUses(await host.exportTaskXml(taskName), app),
      "the sign-in task no longer runs the installed coordinator.",
    );
    check(existsSync(launcher), "the after hook did not restore bin\\versionstead.cmd.");
    check(existsSync(hostData), "the sign-in task's data directory is gone.");
  });

  await step("silent uninstall", async () => {
    const dataDir = resolveDataDir();
    check(existsSync(dataDir), "the app's default data directory does not exist before uninstall.");
    // The uninstaller copies itself to a temp folder and returns at once; the copy does the work.
    const result = run(join(install, "Uninstall Versionstead.exe"), ["/S"], { timeout: 120_000 });
    check(result.code === 0, exited("the uninstaller", result));
    check(
      await waitFor(90_000, () => !existsSync(exe)),
      "Versionstead.exe is still there 90 s after uninstall.",
    );
    check(!existsSync(launcher), "bin\\versionstead.cmd is still there.");
    check(!userPathHasBin(), "the user PATH still holds the launcher folder.");
    check(!taskExists(), "the sign-in task is still registered.");
    check(existsSync(hostData), "uninstall removed the sign-in task's data directory.");
    check(existsSync(dataDir), "uninstall removed the default data directory.");
    check((await processesFromInstall()) === 0, "a process still runs from the install folder.");
  });
  console.log("Installer smoke passed.");
} catch (error) {
  console.error(`installer smoke: ${error instanceof Error ? error.message : "failed."}`);
  process.exitCode = 1;
} finally {
  coordinator?.kill();
  if (existsSync(exe)) run(exe, ["--quit"], { timeout: 20_000, env: withoutRunAsNode() });
  const schtasks = join(system32, "schtasks.exe");
  run(schtasks, ["/End", "/TN", taskName]);
  run(schtasks, ["/Delete", "/TN", taskName, "/F"]);
  for (const dir of [coordinatorData, hostData, install])
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
