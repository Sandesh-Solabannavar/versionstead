#!/usr/bin/env node
// End-to-end check of the AppImage's own update, for CI or a throwaway Linux machine only (after pnpm build):
//   node scripts/update-smoke.mjs OLD.AppImage FEED_FOLDER [PORT]
// OLD.AppImage is an earlier build made with `pnpm dist:linux --mock-updates`; FEED_FOLDER is the
// release-mock/ of a newer build of the same kind. It serves the folder on the loopback port the old
// build looks at (4319 unless given), starts a copy of the old AppImage with a home of its own, asks its
// window to download and install the update the way the update drawer does, and checks that the file was
// replaced by the new one and that the app came back as the new version. It needs a display (xvfb-run).
// Messages name the step, never a full path.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startMockUpdateServer } from "./mock-update-server.mjs";

const repo = resolve(import.meta.dirname, "..");
const redact = (text) =>
  [repo, tmpdir(), homedir()].reduce((out, path) => out.replaceAll(path, "<dir>"), text);
const fail = (message) => {
  console.error(`update smoke: ${message}`);
  process.exit(1);
};
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(ms, probe) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await pause(500)) {
    const found = await probe();
    if (found) return found;
  }
  return probe();
}
async function step(name, work) {
  try {
    const result = await work();
    console.log(`ok - ${name}`);
    return result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`the ${name} step failed: ${redact(reason)}`, { cause: error });
  }
}
const sha256 = async (file) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");

/** The version and file that a latest-linux.yml names. */
export function feedRelease(yml) {
  const field = (name) => new RegExp(`^${name}: (\\S+)\\s*$`, "m").exec(yml)?.[1] ?? null;
  const version = field("version");
  const path = field("path");
  check(
    version !== null && /^\d+\.\d+\.\d+/.test(version) && path !== null && /^[\w.-]+$/.test(path),
    "latest-linux.yml names no version and file.",
  );
  return { version, path };
}

/** Runs one expression in the window's page over the DevTools protocol and resolves what it returns. */
async function inPage(port, expression) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((target) => String(target.url).startsWith("versionstead://app"));
  check(page, "the app's page is not open.");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    await new Promise((opened, refused) => {
      socket.addEventListener("open", opened, { once: true });
      socket.addEventListener(
        "error",
        () => refused(new Error("the page refused the connection.")),
        {
          once: true,
        },
      );
    });
    const answer = new Promise((done, lost) => {
      socket.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        if (message.id === 1) done(message);
      });
      socket.addEventListener("close", () => lost(new Error("the page went away.")));
    });
    socket.send(
      JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
    const { result, error } = await answer;
    check(!error && !result?.exceptionDetails, "the page could not run the request.");
    return result.result.value;
  } finally {
    socket.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.platform !== "linux") fail("runs only on Linux.");
  if (process.env.CI !== "true" && process.env.VERSIONSTEAD_PACKAGE_SMOKE !== "1")
    fail("runs only on CI, or with VERSIONSTEAD_PACKAGE_SMOKE=1 on a throwaway Linux machine.");
  const [, , oldArgument, feedArgument, portArgument = "4319"] = process.argv;
  const old = resolve(oldArgument ?? "");
  const feed = resolve(feedArgument ?? "");
  const port = Number(portArgument);
  try {
    accessSync(old, constants.X_OK);
    accessSync(join(feed, "latest-linux.yml"), constants.R_OK);
    if (!oldArgument || !feedArgument || !Number.isInteger(port)) throw new Error();
  } catch {
    fail("give the old AppImage, the folder of the newer build, and optionally the feed's port.");
  }
  const { readRuntime } = await import(
    pathToFileURL(resolve(repo, "apps/server/dist/runtime.js")).href
  ).catch(() => fail("the built modules did not load (pnpm build first)."));

  const root = await mkdtemp(join(tmpdir(), "versionstead update smoke-"));
  const program = join(root, "app", "Versionstead-x86_64.AppImage");
  const dataDir = join(root, "data");
  const debugPort = 9300 + (process.pid % 500);
  // A home of its own: the command, the login entry and the settings the app makes stay in it.
  const env = {
    ...process.env,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    XDG_DATA_HOME: join(root, "home", ".local", "share"),
    XDG_CACHE_HOME: join(root, "home", ".cache"),
    VERSIONSTEAD_DATA_DIR: dataDir,
    VERSIONSTEAD_USER_DATA: join(root, "user"),
  };
  const application = async () => {
    const runtime = await readRuntime(dataDir).catch(() => null);
    if (!runtime) return null;
    const response = await fetch(`${runtime.origin}/api/application`, {
      headers: { Authorization: `Bearer ${runtime.token}` },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    return response?.ok ? response.json() : null;
  };
  const running = async () => (await application())?.update?.currentVersion ?? null;
  let server;
  let app;
  try {
    const release = await step("feed", async () => {
      const found = feedRelease(await readFile(join(feed, "latest-linux.yml"), "utf8"));
      accessSync(join(feed, found.path), constants.R_OK);
      server = await startMockUpdateServer({ rootDir: feed, port });
      return { ...found, hash: await sha256(join(feed, found.path)) };
    });

    const before = await step("first launch of the old version", async () => {
      await mkdir(join(root, "app"));
      await mkdir(env.HOME);
      await copyFile(old, program);
      await chmod(program, 0o755);
      check((await sha256(program)) !== release.hash, "the old AppImage is the new one.");
      app = spawn(
        program,
        ["--hidden", `--remote-debugging-port=${debugPort}`, "--remote-allow-origins=*"],
        { env, stdio: "inherit" },
      );
      const version = await waitFor(90_000, running);
      check(version, "no coordinator answered within 90 s.");
      check(version !== release.version, `the old AppImage is already ${release.version}.`);
      check(
        await waitFor(60_000, () =>
          inPage(debugPort, "typeof window.versionstead?.downloadAppUpdate").then(
            (kind) => kind === "function",
            () => false,
          ),
        ),
        "the window's page did not load within 60 s.",
      );
      return version;
    });

    await step("download", async () => {
      // The drawer's own button: check the feed, then fetch the file and compare its SHA-512.
      void inPage(debugPort, "window.versionstead.downloadAppUpdate().then(() => true)").catch(
        () => {},
      );
      let state;
      const downloaded = await waitFor(180_000, async () => {
        state = await inPage(debugPort, "window.versionstead.appUpdate()").catch(() => state);
        return state?.status === "downloaded" || state?.status === "error";
      });
      check(downloaded && state.status === "downloaded", `the update ended as ${state?.status}.`);
      check(state.version === release.version, `it downloaded ${state.version}.`);
    });

    await step("install and restart", async () => {
      const exit = new Promise((done) => app.once("exit", done));
      const answer = await inPage(debugPort, "window.versionstead.installAppUpdate()").catch(
        // The app may quit before it answers.
        () => null,
      );
      check(!answer?.refusal, `the install was refused: ${answer?.refusal}`);
      check(
        await Promise.race([exit.then(() => true), pause(60_000).then(() => false)]),
        "the old app did not quit within 60 s.",
      );
      check(
        await waitFor(60_000, async () => (await sha256(program)) === release.hash),
        "the AppImage file was not replaced by the new one.",
      );
      const version = await waitFor(120_000, async () =>
        (await running()) === release.version ? release.version : null,
      );
      check(version, `the app did not come back as ${release.version} (it was ${before}).`);
    });

    await step("quit", async () => {
      const quit = spawnSync(program, ["--quit"], { env, timeout: 60_000, stdio: "ignore" });
      check(quit.status === 0, `--quit exited with ${quit.status}.`);
      const runtime = await readRuntime(dataDir).catch(() => null);
      if (runtime)
        await fetch(`${runtime.origin}/api/shutdown`, {
          method: "POST",
          body: "{}",
          headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" },
          signal: AbortSignal.timeout(10_000),
        }).catch(() => {});
      check(
        await waitFor(30_000, async () => (await readRuntime(dataDir).catch(() => null)) === null),
        "the coordinator did not stop.",
      );
    });
    console.log(`Update smoke passed: ${before} to ${release.version}.`);
  } catch (error) {
    console.error(`update smoke: ${error instanceof Error ? error.message : "failed."}`);
    process.exitCode = 1;
  } finally {
    app?.kill();
    spawnSync(program, ["--quit"], { env, timeout: 30_000, stdio: "ignore" });
    await server?.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}
