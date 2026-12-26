#!/usr/bin/env node
// End-to-end check of a Linux package, for CI or a throwaway Linux machine only (after pnpm build):
//   node scripts/linux-smoke.mjs /usr/bin/versionstead-desktop                 (the installed .deb)
//   node scripts/linux-smoke.mjs release/Versionstead-x86_64.AppImage
// It needs a display (xvfb-run) and a systemd user session. It launches the app, reads its window's page, uses the command, quits the
// app, runs the background service and removes what it made. It refuses to run where the command or the
// service already exists. Messages name the step, never a full path.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { debugPort, windowShowsApp } from "./window-page.mjs";

const repo = resolve(import.meta.dirname, "..");
const dist = (path) => pathToFileURL(resolve(repo, path)).href;
const redact = (text) =>
  [repo, tmpdir(), homedir()].reduce((out, path) => out.replaceAll(path, "<dir>"), text);
const fail = (message) => {
  console.error(`linux smoke: ${message}`);
  process.exit(1);
};
if (process.platform !== "linux") fail("runs only on Linux.");
if (process.env.CI !== "true" && process.env.VERSIONSTEAD_PACKAGE_SMOKE !== "1")
  fail("runs only on CI, or with VERSIONSTEAD_PACKAGE_SMOKE=1 on a throwaway Linux machine.");
const program = resolve(process.argv[2] ?? "");
try {
  accessSync(program, constants.X_OK);
  if (!process.argv[2]) throw new Error();
} catch {
  fail("give the path of the installed app or the AppImage.");
}

const [{ readRuntime, resolveDataDir }, { decodeStatus }] = await Promise.all([
  import(dist("apps/server/dist/runtime.js")),
  import(dist("packages/contracts/dist/status.js")),
]).catch(() => fail("the built modules did not load (pnpm build first)."));

const command = join(homedir(), ".local", "bin", "versionstead");
const unit = "versionstead.service";
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(ms, probe) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await pause(500))
    if (await probe()) return true;
  return probe();
}
// Bounded, argument-array subprocesses.
function run(file, args) {
  const result = spawnSync(file, args, {
    timeout: 120_000,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { code: result.status, output };
}
function required(what, file, args) {
  const { code, output } = run(file, args);
  check(code === 0, `${what} exited with ${code}: ${output.slice(-500)}`);
  return output;
}
const systemctl = (...args) => run("systemctl", ["--user", ...args]);
async function step(name, work) {
  try {
    await work();
    console.log(`ok - ${name}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`the ${name} step failed: ${redact(reason)}`, { cause: error });
  }
}
async function request(dataDir, path, init = {}) {
  const runtime = await readRuntime(dataDir);
  check(runtime !== null, "no coordinator is running.");
  const response = await fetch(`${runtime.origin}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  check(response.ok, `${path} answered ${response.status}.`);
  return response;
}
/** The coordinator answers, and still reads the app's files: an AppImage's mount could have gone. */
async function serves(dataDir) {
  decodeStatus(await (await request(dataDir, "/api/status")).json());
  check((await (await request(dataDir, "/")).text()).includes("<html"), "no web app is served.");
}
const stopped = (dataDir) =>
  waitFor(30_000, async () => (await readRuntime(dataDir).catch(() => null)) === null);

if (existsSync(command)) fail("a versionstead command already exists; use a throwaway machine.");
if (systemctl("cat", unit).code === 0)
  fail("a Versionstead service already exists; use a throwaway machine.");

const appData = resolveDataDir();
const hostData = await mkdtemp(join(tmpdir(), "versionstead smoke host-"));
let app;
try {
  if (program.endsWith(".AppImage"))
    await step("update feed", async () => {
      // electron-updater reads this file to find the release feed; it must name this repository.
      const file = "resources/app-update.yml";
      const { status } = spawnSync(program, ["--appimage-extract", file], {
        cwd: hostData,
        timeout: 120_000,
        stdio: "ignore",
      });
      check(status === 0, `--appimage-extract exited with ${status}.`);
      const root = join(hostData, "squashfs-root");
      const lines = (await readFile(join(root, file), "utf8")).split("\n").map((l) => l.trim());
      await rm(root, { recursive: true });
      const [owner, name] = (process.env.GITHUB_REPOSITORY ?? "").split("/");
      for (const line of [
        "provider: github",
        ...(owner && name ? [`owner: ${owner}`, `repo: ${name}`] : []),
      ])
        check(lines.includes(line), `${file} lacks "${line}".`);
    });

  await step("first launch", async () => {
    app = spawn(program, ["--hidden", `--remote-debugging-port=${debugPort}`], {
      stdio: "inherit",
    });
    check(await waitFor(60_000, () => existsSync(command)), "no command appeared within 60 s.");
    check(
      await waitFor(60_000, async () => (await readRuntime(appData).catch(() => null)) !== null),
      "no coordinator started within 60 s.",
    );
    await serves(appData);
  });

  // A hidden start still loads the window; this is the packaged page itself, read from inside it.
  await step("window page", async () => {
    check(
      await waitFor(60_000, () => windowShowsApp(debugPort)),
      "the window did not show the app within 60 s.",
    );
  });

  await step("versionstead help", () => {
    const output = required("versionstead help", command, ["help"]);
    check(output.includes("Usage: versionstead"), "versionstead help printed no usage.");
  });

  await step("quit", async () => {
    const exit = new Promise((done) => app.once("exit", done));
    required("--quit", program, ["--quit"]);
    check(
      await Promise.race([exit.then(() => true), pause(30_000).then(() => false)]),
      "the app did not quit within 30 s.",
    );
    await pause(2_000);
    await serves(appData);
    await request(appData, "/api/shutdown", { method: "POST", body: "{}" });
    check(await stopped(appData), "the coordinator did not stop.");
  });

  await step("background service", async () => {
    required("service install", command, ["service", "install", "--data-dir", hostData]);
    check(
      systemctl("cat", unit).output.includes(`ExecStart="${program}"`) ||
        !program.endsWith(".AppImage"),
      "the service does not start the AppImage file.",
    );
    await serves(hostData);
    // As at logout: systemd's own stop, which signals the processes of the unit.
    required("systemctl stop", "systemctl", ["--user", "stop", unit]);
    const { output } = systemctl("show", unit, "-p", "Result");
    check(output.trim() === "Result=success", `the service stopped with ${output.trim()}.`);
    required("service start", command, ["service", "start"]);
    await serves(hostData);
  });

  await step("uninstall", async () => {
    required("versionstead uninstall", command, ["uninstall"]);
    check(!existsSync(command), "the command is still there.");
    check(systemctl("cat", unit).code !== 0, "the service is still there.");
    check(await stopped(hostData), "the service's coordinator still runs.");
    const mounts = async () =>
      (await readFile("/proc/self/mounts", "utf8")).includes(".mount_Versio");
    check(await waitFor(15_000, async () => !(await mounts())), "an AppImage mount was left.");
  });
  console.log("Linux smoke passed.");
} catch (error) {
  console.error(`linux smoke: ${error instanceof Error ? error.message : "failed."}`);
  process.exitCode = 1;
} finally {
  app?.kill();
  systemctl("disable", "--now", unit);
  await rm(hostData, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
