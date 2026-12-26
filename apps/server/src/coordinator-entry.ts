import { randomBytes, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createCoordinatorLogger, type CoordinatorLogger } from "./logger.ts";
import { MonitoringCoordinator } from "./monitoring.ts";
import {
  acquireCoordinatorLock,
  DEV_ORIGIN,
  StartupFailure,
  startupFailurePrefix,
  windowsPolicyBlocked,
  removeRuntime,
  resolveDataDir,
  writeRuntime,
} from "./runtime.ts";
import { startServer } from "./server.ts";
import { bootTime, recordStop, stickyStop, stoppedThisBoot } from "./stop-marker.ts";

const { values } = parseArgs({
  // Not the default, which counts this script as an argument in an AppImage (see appImageScript).
  args: process.argv.slice(2),
  options: {
    port: { type: "string", default: "4318" },
    "data-dir": { type: "string" },
    "web-root": { type: "string" },
    mode: { type: "string", default: "interactive" },
    host: { type: "string", default: "session" },
    "dev-origin": { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log(
    "Versionstead coordinator\nUsage: node apps/server/dist/bin.js [--port 4318] [--data-dir ABSOLUTE] [--mode interactive|background] [--host session|boot-task|unconfigured] [--web-root ABSOLUTE]\nLoopback only. Use pnpm run access for browser access.",
  );
} else {
  let release: (() => void) | undefined;
  let coordinator: MonitoringCoordinator | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let logger: CoordinatorLogger | undefined;
  let dataDir: string | undefined;
  const ownerId = randomUUID();
  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      logger?.info("coordinator.stopping", { pid: process.pid });
      try {
        try {
          await server?.close();
        } finally {
          try {
            await coordinator?.close();
          } finally {
            if (dataDir) await removeRuntime(dataDir, ownerId);
          }
        }
      } finally {
        release?.();
      }
      logger?.info("coordinator.stopped", { pid: process.pid });
    })();
    return stopping;
  };
  let crashing = false;
  const fatalCrash = (kind: "unhandled_rejection" | "uncaught_exception", error: unknown) => {
    if (crashing) return;
    crashing = true;
    const label = kind === "unhandled_rejection" ? "unhandled rejection" : "uncaught exception";
    console.error(`Versionstead coordinator stopped unexpectedly (${label}).`);
    logger?.error(`process.${kind}`, error);
    process.exitCode = 1;
    // Bound cleanup so a hung close() cannot keep the coordinator lock held forever.
    const forceExit = setTimeout(() => process.exit(1), 5_000);
    forceExit.unref();
    void stop().finally(() => {
      clearTimeout(forceExit);
      process.exit(1);
    });
  };
  process.on("unhandledRejection", (reason) => fatalCrash("unhandled_rejection", reason));
  process.on("uncaughtException", (error) => fatalCrash("uncaught_exception", error));
  try {
    // The command script refuses any other Node too; the storage and the tests are only proven on 24.
    if (process.versions.node.split(".")[0] !== "24")
      throw new StartupFailure(
        `This is Node.js ${process.versions.node}, and Versionstead runs on Node.js 24`,
      );
    const port = Number(values.port);
    if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new StartupFailure("Port must be an integer between 0 and 65535");
    }
    if (values.mode !== "interactive" && values.mode !== "background")
      throw new StartupFailure("Invalid coordinator mode");
    if (values.host !== "session" && values.host !== "boot-task" && values.host !== "unconfigured")
      throw new StartupFailure("Invalid coordinator host");
    if (values["data-dir"] && !isAbsolute(values["data-dir"]))
      throw new StartupFailure("Data directory must be absolute");
    if (values["web-root"] && !isAbsolute(values["web-root"]))
      throw new StartupFailure("Web root must be absolute");
    if (values["dev-origin"] && values["dev-origin"] !== DEV_ORIGIN)
      throw new StartupFailure("Invalid development origin");
    dataDir = values["data-dir"] ? resolve(values["data-dir"]) : resolveDataDir();
    const sticky = stickyStop({ platform: process.platform, mode: values.mode, host: values.host });
    if (sticky && (await stoppedThisBoot(dataDir, bootTime()))) {
      // Exit before the lock and the runtime descriptor: nothing of this process is left to clean up.
      console.error(
        "This background host was stopped; it starts again with versionstead service start or after Windows restarts.",
      );
      process.exit(0);
    }
    release = acquireCoordinatorLock(dataDir);
    logger = createCoordinatorLogger(dataDir);
    coordinator = new MonitoringCoordinator({
      dataDir,
      mode: values.mode,
      host: values.host,
      sourceFetch: fetch,
    });
    const token = randomBytes(32).toString("base64url");
    logger.addSecret(token);
    server = await startServer({
      port,
      webRoot: values["web-root"] ?? fileURLToPath(new URL("../../web/dist/", import.meta.url)),
      monitoring: coordinator,
      authToken: token,
      logger,
      ...(values["dev-origin"] ? { devOrigin: values["dev-origin"] } : {}),
      onShutdown: () => {
        // The marker lands before the process can exit, or the next one-minute trigger restarts the host.
        const recorded = sticky
          ? recordStop(dataDir as string, bootTime()).catch(() => undefined)
          : Promise.resolve();
        void recorded.then(stop).catch(() => {
          process.exitCode = 1;
        });
      },
    });
    await writeRuntime(dataDir, {
      origin: server.origin,
      pid: process.pid,
      ownerId,
      token,
      mode: values.mode,
      host: values.host,
      executable: process.execPath,
      ...(values["dev-origin"] ? { devOrigin: values["dev-origin"] } : {}),
    });
    logger.info("coordinator.started", {
      pid: process.pid,
      mode: values.mode,
      host: values.host,
    });
    console.log(`Versionstead coordinator: ${server.origin}`);
    const signalStop = () => {
      void stop().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", signalStop);
    process.once("SIGTERM", signalStop);
  } catch (error) {
    const conflict =
      error instanceof StartupFailure && error.message.startsWith("A coordinator already");
    if (conflict && values.host === "boot-task") {
      // A desktop session that started first (both open at login) serves this data directory; a clean
      // exit keeps launchd's KeepAlive and systemd's Restart=on-failure from retrying every ten seconds.
      // On macOS and Linux the desktop starts an installed host instead of a coordinator of its own
      // (startInstalledHost), so this is left for a host that could not start then, and for Windows.
      // ponytail: monitoring then stays with that session coordinator until `versionstead service
      // restart` (on Windows, until it exits and the task repeats); hand over if owners hit this.
      console.error(
        "Another Versionstead coordinator already serves this data directory; this background host stays stopped.",
      );
      await stop();
      process.exitCode = 0;
    } else {
      logger?.error("coordinator.start_failed", error);
      // Only fixed, path-free messages are shown as they are; the desktop reads this marked line.
      console.error(
        error instanceof StartupFailure ||
          (error instanceof Error && error.message === windowsPolicyBlocked)
          ? `${startupFailurePrefix}${error.message}`
          : (error as NodeJS.ErrnoException | null)?.code === "EADDRINUSE"
            ? `${startupFailurePrefix}Port ${values.port} is already in use on this PC. Stop what holds it, or choose another with --port.`
            : "Versionstead could not start. Check the local data directory and Node 24 runtime.",
      );
      await stop();
      process.exitCode = 1;
    }
  }
}
