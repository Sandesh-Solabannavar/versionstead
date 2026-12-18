#!/usr/bin/env node
// The versionstead command. From the repository root, with Node.js 24, after `pnpm build`:
//   node scripts/versionstead.mjs <install|uninstall|pair|status|access|help>
//   node scripts/versionstead.mjs service <install|start|stop|restart|status|uninstall> [--linger] [--data-dir ABSOLUTE]
// `install` puts a `versionstead` launcher on your PATH that runs this script.
import { homedir, userInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const workspace = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dist = (file) => pathToFileURL(resolve(workspace, "apps/server/dist", file)).href;
const fail = (message, code = 1) => {
  console.error(message);
  process.exit(code);
};

// The launcher and the service run this same Node executable, so it must be the Node 24 the coordinator requires.
if (process.versions.node.split(".")[0] !== "24")
  fail("Run this command with Node.js 24; the background host uses the same Node executable.");
let cli, host, runtime, launcher;
try {
  await import("node:sqlite");
  [cli, host, runtime, launcher] = await Promise.all([
    import(dist("cli.js")),
    import(dist("adapters/background-host.js")),
    import(dist("runtime.js")),
    import(dist("adapters/command-launcher.js")),
  ]);
} catch {
  fail("Build Versionstead first with pnpm build, and use a Node.js 24 with SQLite support.");
}

const command = cli.parseCommand(process.argv.slice(2));
if (command.kind === "usage") fail(`${command.message}\n${cli.USAGE}`, 2);
if (command.kind === "help") {
  console.log(cli.USAGE);
  process.exit(0);
}
if (command.kind === "service" && command.dataDir !== undefined && !isAbsolute(command.dataDir))
  fail("--data-dir must be an absolute path.", 2);
if (command.kind === "access") {
  // Source, not dist, so it works under `pnpm dev`.
  await import("../apps/server/src/access.ts");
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
async function service(action, { linger = false, dataDir } = {}) {
  await host.runBackgroundHost(action, {
    platform: process.platform,
    home: homedir(),
    uid: process.getuid?.() ?? -1,
    user: userInfo().username,
    domain: process.env.USERDOMAIN,
    systemRoot: process.env.SystemRoot,
    node: process.execPath,
    workspace,
    dataDir:
      dataDir === undefined ? (action === "install" ? resolveData() : undefined) : resolve(dataDir),
    linger,
    run: host.runCommand,
    out,
  });
}
const launcherContext = () => ({
  platform: process.platform,
  home: homedir(),
  env: process.env,
  node: process.execPath,
  entry: fileURLToPath(import.meta.url),
  out,
});

try {
  switch (command.kind) {
    case "service":
      await service(command.action, command);
      break;
    case "install":
      await launcher.installCommand(launcherContext());
      break;
    case "uninstall":
      process.exitCode = await cli.uninstallEverything({
        service: () => service("uninstall"),
        launcher: () => launcher.uninstallCommand(launcherContext()),
        err: (line) => console.error(line),
      });
      break;
    default: {
      const context = {
        dataDir: resolveData(),
        out,
        err: (line) => console.error(line),
        service: () => service("status"),
      };
      process.exitCode = await (command.kind === "pair"
        ? cli.pairCommand(context)
        : cli.statusCommand(context));
    }
  }
} catch (error) {
  console.error(
    error instanceof host.HostError
      ? error.message
      : "The command failed. Run versionstead status for details.",
  );
  process.exitCode = 1;
}
