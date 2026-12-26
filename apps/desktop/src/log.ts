import { createCoordinatorLogger } from "@versionstead/server/logger";

/**
 * Keeps what the desktop process reports in `<dataDir>/logs/desktop.log`, with the coordinator log's
 * redaction, size limit and owner-only file: an installed app has no console to read. Every line
 * still goes to the console. A crash is watched, not handled, so what happens after it is unchanged.
 */
export function keepDesktopLog(
  dataDir: string,
  output: { error: (...parts: unknown[]) => void } = console,
  events: {
    on(
      event: "uncaughtExceptionMonitor" | "warning",
      listener: (error: Error, origin?: string) => void,
    ): unknown;
  } = process,
) {
  const logger = createCoordinatorLogger(dataDir, { name: "desktop" });
  const print = output.error.bind(output);
  output.error = (...parts) => {
    print(...parts);
    logger.error("desktop.error", undefined, { message: parts.map(String).join(" ") });
  };
  events.on("uncaughtExceptionMonitor", (error, origin) =>
    logger.error(`process.${origin}`, error),
  );
  // An unhandled rejection that Electron only warns about arrives here. Its text can hold a path.
  events.on("warning", (warning) =>
    logger.warn("process.warning", {
      errorName: warning.name,
      errorCode: (warning as { code?: string }).code,
    }),
  );
}
