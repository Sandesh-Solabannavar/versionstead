#!/usr/bin/env node
// The versionstead command. From the repository root, with Node.js 24, after `pnpm build`:
//   node scripts/versionstead.mjs <install|uninstall|pair|status|doctor|backup|restore|findings|scan|mcp|access|help>
//   node scripts/versionstead.mjs service <install|start|stop|restart|status|uninstall> [--linger] [--data-dir ABSOLUTE]
// `install` puts a `versionstead` launcher on your PATH that runs this script.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile, readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const workspace = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dist = (file) => pathToFileURL(resolve(workspace, "apps/server/dist", file)).href;
// The installed app runs this script with its own exe and ELECTRON_RUN_AS_NODE=1.
const electron = process.versions.electron !== undefined;
// For findings and scan, 1 means a finding is open; a command that could not run confirms nothing (3).
const failed = ["findings", "scan"].includes(process.argv[2]) ? 3 : 1;
const fail = (message, code = failed) => {
  console.error(message);
  process.exit(code);
};

// The launcher and the service run this same Node executable, so it must be the Node 24 the coordinator requires.
if (process.versions.node.split(".")[0] !== "24")
  fail("Run this command with Node.js 24; the background host uses the same Node executable.");
let cli, host, runtime, launcher, stopMarker, hooks, appimage;
try {
  await import("node:sqlite");
  [cli, host, runtime, launcher, stopMarker, hooks, appimage] = await Promise.all([
    import(dist("cli.js")),
    import(dist("adapters/background-host.js")),
    import(dist("runtime.js")),
    import(dist("adapters/command-launcher.js")),
    import(dist("stop-marker.js")),
    import(dist("installer-hooks.js")),
    import(dist("appimage.js")),
  ]);
} catch {
  fail("Build Versionstead first with pnpm build, and use a Node.js 24 with SQLite support.");
}

// What the launcher and the service start: an AppImage by its own file, since its mount changes each run.
const ownAppImage = electron ? appimage.ownAppImage() : null;
const program = {
  node: ownAppImage ?? process.execPath,
  electron,
  appImage: ownAppImage !== null,
};

/** Starts the installed app with an address; a running one takes it over and this copy exits. */
function openApp(address) {
  const env = { ...process.env };
  // Without this the exe starts as the app, not as Node.
  delete env.ELECTRON_RUN_AS_NODE;
  spawn(program.node, [address], { env, detached: true, stdio: "ignore", windowsHide: true })
    // Nothing is left to tell once this command has exited.
    .on("error", () => {})
    .unref();
}

const command = cli.parseCommand(process.argv.slice(2));
if (command.kind === "usage") fail(`${command.message}\n${cli.USAGE}`, 2);
if (command.kind === "help") {
  console.log(cli.USAGE);
  process.exit(0);
}
if (command.kind === "service" && command.dataDir !== undefined && !isAbsolute(command.dataDir))
  fail("--data-dir must be an absolute path.", 2);
if (command.kind === "installer" && !electron)
  fail("Only the installed Versionstead app runs installer steps.", 2);
if (command.stateFile !== undefined && !isAbsolute(command.stateFile))
  fail("The installer state file must be an absolute path.", 2);
if (command.kind === "access") {
  // Source in a checkout, so it works under `pnpm dev`; the installed app has only dist.
  const source = resolve(workspace, "apps/server/src/access.ts");
  await import(existsSync(source) ? pathToFileURL(source).href : dist("access.js"));
  process.exit(process.exitCode ?? 0);
}

const resolveData = () => {
  try {
    return runtime.resolveDataDir();
  } catch (error) {
    return fail(
      error instanceof Error ? error.message : "The data directory could not be resolved.",
    );
  }
};
const out = (line) => console.log(line);
// Install pins a data directory: --data-dir, else the one this environment resolves. Every other action
// works on the installed one and is given a data directory only when --data-dir names one to check against it.
async function service(action, { linger = false, dataDir, coordinator, sink, report } = {}) {
  await host.runBackgroundHost(action, {
    platform: process.platform,
    home: homedir(),
    uid: process.getuid?.() ?? -1,
    user: userInfo().username,
    domain: process.env.USERDOMAIN,
    systemRoot: process.env.SystemRoot,
    ...program,
    workspace,
    dataDir:
      dataDir === undefined ? (action === "install" ? resolveData() : undefined) : resolve(dataDir),
    linger,
    run: host.runCommand,
    out: sink ?? out,
    report,
    coordinator,
  });
}
const launcherContext = () => ({
  platform: process.platform,
  home: homedir(),
  env: process.env,
  ...program,
  entry: fileURLToPath(import.meta.url),
  out,
});

// Windows only: the installer runs these from the installed exe (see installer-hooks.ts).
function installerContext() {
  const system32 = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const taskName = () => {
    if (!process.env.USERDOMAIN)
      throw new host.HostError("Windows did not report your account's domain.");
    return host.windowsTaskName(process.env.USERDOMAIN, userInfo().username);
  };
  // The host stops whatever coordinator holds the task's data directory; spare one this exe does not run.
  const coordinator = hooks.ownedCoordinator(
    process.execPath,
    runtime.readRuntime,
    host.coordinatorControl,
  );
  return {
    executable: process.execPath,
    workspace,
    dataDir: resolveData(),
    async taskXml() {
      const name = taskName();
      const query = await host.runCommand(win32.join(system32, "schtasks.exe"), [
        "/Query",
        "/TN",
        name,
      ]);
      return query.code === 0 ? host.exportTaskXml(name) : null;
    },
    service: (action) => service(action, { coordinator }),
    stoppedThisBoot: (dir) => stopMarker.stoppedThisBoot(dir, stopMarker.bootTime()),
    launcher: {
      status: () => launcher.launcherStatus(launcherContext()),
      install: () => launcher.installCommand(launcherContext()),
      uninstall: () => launcher.uninstallCommand(launcherContext()),
      read: () => launcher.readLauncher(launcherContext()),
      restore: (text) => launcher.restoreLauncher(launcherContext(), text),
    },
    readRuntime: runtime.readRuntime,
    stopCoordinator: (dir) => host.coordinatorControl.stop(dir),
    quitApp: () => hooks.quitApp(process.execPath),
    // Spares this process and the installer that started it, which may run from the install folder.
    leftovers: () =>
      hooks.installFolderLeftovers(dirname(process.execPath), [process.pid, process.ppid]),
    loginEntry: hooks.registryLoginEntry(),
    out,
  };
}

async function installerStep(step) {
  const context = installerContext();
  if (step.action === "uninstall") return hooks.removeInstall(context);
  if (step.action === "before") {
    const state = await hooks.beforeReplace(context);
    await writeFile(step.stateFile, JSON.stringify(state)).catch(() =>
      out("What to restore after the upgrade could not be saved."),
    );
    return 0;
  }
  let state = { restartHost: false, launcher: false };
  try {
    state = hooks.decodeInstallerState(JSON.parse(await readFile(step.stateFile, "utf8")));
  } catch {
    // No state from `before` (an older install, or its step failed): restore nothing.
  }
  await hooks.afterReplace(context, state);
  return 0;
}

try {
  switch (command.kind) {
    case "service":
      await service(command.action, command);
      break;
    case "install":
      await launcher.installCommand(launcherContext());
      break;
    case "installer":
      process.exitCode = await installerStep(command);
      break;
    case "uninstall":
      process.exitCode = await cli.uninstallEverything({
        service: () => service("uninstall"),
        launcher: () => launcher.uninstallCommand(launcherContext()),
        err: (line) => console.error(line),
      });
      // After the service is gone, so the background host is not holding the data folder.
      if (command.credentials)
        process.exitCode ||= await cli.forgetCredentialsCommand({
          dataDir: resolveData(),
          out,
          err: (line) => console.error(line),
        });
      break;
    default: {
      const context = {
        dataDir: resolveData(),
        out,
        err: (line) => console.error(line),
        // With this command's data directory, so a service installed for another one is not reported as this one's.
        service: (sink, report) => service("status", { sink, report, dataDir: context.dataDir }),
      };
      if (command.kind === "pair") process.exitCode = await cli.pairCommand(context);
      else if (command.kind === "mcp")
        process.exitCode = await (await import(dist("mcp.js"))).mcpCommand(context);
      else if (command.kind === "findings")
        process.exitCode = await cli.findingsCommand(context, command);
      else if (command.kind === "scan") process.exitCode = await cli.scanCommand(context, command);
      else if (command.kind === "export")
        process.exitCode = await cli.exportCommand(context, command);
      else if (command.kind === "open")
        process.exitCode = await cli.openCommand(
          {
            ...context,
            // Only an installed app runs this script with its own exe, which is what gets started.
            ...(electron && { launch: openApp }),
          },
          command,
        );
      else if (command.kind === "backup")
        process.exitCode = await cli.backupCommand(context, command);
      else if (command.kind === "restore")
        process.exitCode = await cli.restoreCommand(context, command);
      else if (command.kind === "doctor")
        process.exitCode = await cli.doctorCommand(context, {
          compact: command.compact,
          json: command.json,
        });
      else process.exitCode = await cli.statusCommand(context, { json: command.json });
    }
  }
} catch (error) {
  console.error(
    error instanceof host.HostError
      ? error.message
      : "The command failed. Run versionstead status for details.",
  );
  process.exitCode = failed;
}
