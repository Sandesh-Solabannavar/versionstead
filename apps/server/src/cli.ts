import { decodeApplicationSnapshot, decodeInvitation } from "@versionstead/contracts/application";
import {
  HostError,
  ServiceUnavailable,
  hostActions,
  type HostAction,
} from "./adapters/background-host.ts";
import { readRuntime } from "./runtime.ts";

export const USAGE = `Usage: versionstead <command>

  install                         Put the versionstead command on your PATH
  uninstall                       Remove the command (and the background service, if installed)
  pair                            Print a pairing link for another PC (needs Network access on)
  status                          Show network access, paired clients and the background service
  access                          Print the browser access code (development)
  service <${hostActions.join("|")}> [--linger] [--data-dir ABSOLUTE]
                                  Manage the background service
  help                            Show this text`;

export type Command =
  | { kind: "install" | "uninstall" | "pair" | "status" | "access" | "help" }
  | { kind: "service"; action: HostAction; linger: boolean; dataDir?: string }
  | { kind: "installer"; action: "before" | "after" | "uninstall"; stateFile?: string }
  | { kind: "usage"; message: string };

const usage = (message: string): Command => ({ kind: "usage", message });
const simple = ["install", "uninstall", "pair", "status", "access", "help"] as const;

export function parseCommand(argv: string[]): Command {
  const [name, ...rest] = argv;
  const kind = simple.find((value) => value === name);
  if (kind) return rest.length === 0 ? { kind } : usage(`${kind} takes no arguments.`);
  // Hidden: the Windows installer runs these with the installed exe; USAGE leaves them out.
  if (name === "__installer") {
    const [action, stateFile, ...extra] = rest;
    if ((action === "before" || action === "after") && stateFile && extra.length === 0)
      return { kind: "installer", action, stateFile };
    if (action === "uninstall" && rest.length === 1) return { kind: "installer", action };
    return usage(`Unknown command: ${name}`);
  }
  if (name !== "service") return usage(name ? `Unknown command: ${name}` : "Choose a command.");
  let linger = false;
  let dataDir: string | undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "--linger") linger = true;
    else if (word === "--data-dir") {
      dataDir = rest[++i];
      if (dataDir === undefined) return usage("--data-dir needs a path.");
    } else if (word.startsWith("-")) return usage(`Unknown option: ${word}`);
    else words.push(word);
  }
  const action = hostActions.find((value) => value === words[0]);
  if (words.length !== 1 || !action)
    return usage(`service needs one of: ${hostActions.join(", ")}.`);
  return {
    kind: "service",
    action,
    linger,
    ...(dataDir === undefined ? {} : { dataDir }),
  };
}

export type CliContext = {
  dataDir: string;
  out(line: string): void;
  err(line: string): void;
  fetch?: typeof fetch;
  service?: () => Promise<void>;
};

const NOT_RUNNING = "Versionstead is not running. Open the app or run versionstead service start.";
const UNREADABLE = "Versionstead answered in a way this command does not understand.";

/** Calls the loopback admin API; null when no coordinator answers. */
async function call(context: CliContext, path: string, method: "GET" | "POST") {
  const runtime = await readRuntime(context.dataDir);
  if (!runtime) return null;
  try {
    const response = await (context.fetch ?? fetch)(`${runtime.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: "{}" } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => null)) as unknown,
    };
  } catch {
    return null;
  }
}

export async function pairCommand(context: CliContext): Promise<number> {
  const reply = await call(context, "/api/application/invitation", "POST");
  if (!reply) {
    context.err(NOT_RUNNING);
    return 1;
  }
  if (reply.status === 400) {
    const message = (reply.body as { error?: unknown } | null)?.error;
    if (typeof message === "string" && message.length <= 200) context.err(message);
    context.err("Turn on Network access in Settings › Connections first.");
    return 1;
  }
  try {
    if (reply.status !== 200) throw new Error();
    const invitation = decodeInvitation(reply.body);
    const expires = new Date(invitation.expiresAt);
    if (Number.isNaN(expires.getTime())) throw new Error();
    const time = `${String(expires.getHours()).padStart(2, "0")}:${String(expires.getMinutes()).padStart(2, "0")}`;
    context.out(`Pairing link, valid until ${time} (5 minutes):`);
    context.out(invitation.invitation);
    context.out("Paste it into Add environment → Remote link on the other PC.");
    return 0;
  } catch {
    context.err(UNREADABLE);
    return 1;
  }
}

export async function statusCommand(context: CliContext): Promise<number> {
  const reply = await call(context, "/api/application", "GET");
  let code = 0;
  if (!reply) {
    context.err(NOT_RUNNING);
    code = 1;
  } else {
    try {
      if (reply.status !== 200) throw new Error();
      const { sharing, computers } = decodeApplicationSnapshot(reply.body);
      context.out(
        sharing.enabled
          ? `Network access: on at ${sharing.address}:${sharing.port}`
          : "Network access: off",
      );
      const updaters = sharing.clients.filter((client) => client.canUpdate === true).length;
      context.out(`Paired clients: ${sharing.clients.length} (${updaters} may start updates)`);
      context.out(`PCs this one reads: ${computers.length}`);
    } catch {
      context.err(UNREADABLE);
      code = 1;
    }
  }
  // The service is one line of the report; reading it failing does not fail the command.
  try {
    await context.service?.();
  } catch (error) {
    context.out(
      `Background service: ${error instanceof HostError ? error.message : "its state could not be read."}`,
    );
  }
  return code;
}

/**
 * Removes the service, then the launcher even when the service step fails; 1 if either failed. With no
 * service manager to ask (WSL, containers) there is no service to remove, so that is not a failure.
 */
export async function uninstallEverything(steps: {
  service(): Promise<void>;
  launcher(): Promise<void>;
  err(line: string): void;
}): Promise<number> {
  let code = 0;
  try {
    await steps.service();
  } catch (error) {
    if (error instanceof ServiceUnavailable)
      steps.err(`No background service was removed: ${error.message}`);
    else {
      steps.err(
        error instanceof HostError ? error.message : "The background service could not be removed.",
      );
      code = 1;
    }
  }
  await steps.launcher();
  return code;
}
