import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  decodeGlobalToolUpdateBatchRequest,
  decodeGlobalToolUpdateRequest,
} from "@versionstead/contracts/global-tool-updates";
import { decodeAcceptedResponse } from "@versionstead/contracts/monitoring";
import {
  decodeActionRequest,
  decodeOpenProjectRequest,
  decodeRunActionRequest,
} from "@versionstead/contracts/project-settings";
import { toolDirectories, toolExecutable } from "@versionstead/server/adapters/tool-paths";
import {
  coordinatorRequest,
  ensureCoordinator,
  pollCoordinator,
  readyCoordinator,
  recoverCoordinator,
  restartCoordinator,
  StartupError,
  type CoordinatorPoll,
  dataDir,
} from "./coordinator.js";
import {
  currentUpdateItems,
  GlobalToolUpdateRunner,
  globalToolUpdateDependencies,
} from "./global-tool-updates.js";
import { launch, openProject } from "./open-project.js";
import { ProjectActionRunner, projectActionShell } from "./project-actions.js";

/**
 * What the native (GPUI) desktop runs through Node: starting the coordinator, updating global tools and
 * running project commands. It starts this process for the first such request and closes its input once
 * nothing runs, so an idle window needs no Node. Requests and replies are JSON lines on stdin and stdout:
 * `{id, op, input}` and `{id, value}` or `{id, error}`, each with `active` while a command or an update runs.
 */
const actions = new ProjectActionRunner();
const updates = new GlobalToolUpdateRunner({
  ...globalToolUpdateDependencies,
  refresh: async () => {
    const connected = await readyCoordinator();
    if (!connected) throw new Error("Monitoring is unavailable.");
    const response = await coordinatorRequest(connected.runtime, "/api/scans", {
      method: "POST",
      body: JSON.stringify({ target: "pc" }),
    });
    if (!response.ok) throw new Error("The PC rescan could not start.");
    decodeAcceptedResponse(await response.json());
  },
});
const snapshot = async () => (await readyCoordinator())?.snapshot ?? null;
/** A start-up failure's own message was written for the owner; any other may hold a path. */
const monitoring = async (verb: string, connect: () => Promise<unknown>) => {
  try {
    return (await connect()) !== null;
  } catch (error) {
    if (error instanceof StartupError) throw error;
    throw new Error(
      `Monitoring could not ${verb}. Check Node.js 24 and the background host status, then retry. Saved evidence is retained.`,
      { cause: error },
    );
  }
};
/** Electron's `shell.openPath` for the native window: shows a folder in the desktop's file manager. */
const openPath = async (path: string) => {
  const file = await toolExecutable("xdg-open", toolDirectories());
  if (!file) return "No file manager was found.";
  return launch(path, { file, args: [path] }).then(
    () => "",
    () => "It was refused.",
  );
};
const runId = (input: unknown) => {
  if (typeof input !== "string" || !/^[a-f0-9-]{36}$/.test(input))
    throw new Error("Invalid command identifier.");
  return input;
};

const operations: Record<string, (input: unknown) => unknown> = {
  ensure: () => monitoring("start", ensureCoordinator),
  restart: () => monitoring("restart", restartCoordinator),
  recover: () => monitoring("restart", () => recoverCoordinator(false)),
  "tool-start": async (input) =>
    updates.start(currentUpdateItems(await snapshot(), [decodeGlobalToolUpdateRequest(input)])[0]!),
  "tool-command": async (input) => {
    const [item] = currentUpdateItems(await snapshot(), [decodeGlobalToolUpdateRequest(input)]);
    return (await globalToolUpdateDependencies.resolve(item!)).command;
  },
  // Every package is checked against the current evidence before any of them starts.
  "tool-all": async (input) =>
    updates.startAll(
      currentUpdateItems(await snapshot(), decodeGlobalToolUpdateBatchRequest(input).items),
    ),
  "tool-stop": () => updates.stopAll(),
  "tool-status": () => ({ runs: updates.read(), batch: updates.readBatch() }),
  "open-project": async (input) => {
    const { projectId, target } = decodeOpenProjectRequest(input);
    const project = (await snapshot())?.projects.find((item) => item.id === projectId);
    if (!project) throw new Error("This selected project is unavailable. Refresh and retry.");
    // The native window runs on Linux only, where no folder has to be shown inside its parent.
    await openProject(project, target, { openPath, showItemInFolder: () => {} });
  },
  "open-logs": async () => {
    if (await openPath(join(dataDir, "logs")))
      throw new Error("The logs folder could not be opened.");
  },
  "action-shell": () => projectActionShell(),
  "action-run": async (input) => {
    const { projectId, actionId, expectedCommand } = decodeRunActionRequest(input);
    const project = (await snapshot())?.projects.find((item) => item.id === projectId);
    if (!project) throw new Error("This selected project is unavailable. Refresh and retry.");
    if (project.actions?.find((action) => action.id === actionId)?.command !== expectedCommand)
      throw new Error("This command changed. Refresh and review it before running.");
    return actions.start(project, actionId);
  },
  "action-latest": (input) => {
    const { projectId, actionId } = decodeActionRequest(input);
    return actions.latest(projectId, actionId);
  },
  "action-status": (input) => actions.read(runId(input)),
  "action-stop": (input) => actions.stop(runId(input)),
  "action-stop-project": async (input) => {
    if (typeof input === "string") await actions.stopProject(input);
    return null;
  },
};

const active = () => actions.active || updates.active;
async function answer(line: string) {
  const { id, op, input } = JSON.parse(line) as { id: number; op: string; input: unknown };
  let reply: object;
  try {
    if (!Object.hasOwn(operations, op)) throw new Error("Unknown request.");
    reply = { value: (await operations[op]!(input)) ?? null };
  } catch (error) {
    reply = { error: error instanceof Error ? error.message.slice(0, 500) : "The request failed." };
  }
  process.stdout.write(`${JSON.stringify({ id, active: active(), ...reply })}\n`);
}

// A running command stops when its project or saved action is removed from monitoring.
let last: CoordinatorPoll | null = null;
const reconcile = setInterval(() => {
  if (!actions.active) return;
  void pollCoordinator(last, true).then((poll) => {
    last = poll ?? last;
    return poll?.projects && actions.reconcile(poll.projects);
  });
}, 30_000);

const input = createInterface({ input: process.stdin });
input.on("line", (line) => void answer(line));
// The window quit, or needs nothing more: stop what still runs, as quitting the Electron app does.
input.on("close", () => {
  clearInterval(reconcile);
  void Promise.all([actions.close(), updates.close()]).finally(() => process.exit(0));
});
