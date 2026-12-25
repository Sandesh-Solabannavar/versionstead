import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, normalize } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import type { Project } from "@versionstead/contracts/monitoring";
import {
  decodeActionRunHistory,
  validateProjectChanges,
  type ActionRun,
} from "@versionstead/contracts/project-settings";
import { writeFileAtomically } from "@versionstead/server/atomic-write";
import { stopProcessTree } from "@versionstead/server/adapters/process-tree";
import { toolDirectories } from "@versionstead/server/adapters/tool-paths";

type Running = {
  state: { -readonly [K in keyof ActionRun]: ActionRun[K] };
  child: ChildProcess;
  done: Promise<void>;
  stop: (reason: string) => Promise<void>;
};

/** The owner's login shell: $SHELL when it is an absolute path listed in /etc/shells, else /bin/sh. */
export async function loginShell(env: NodeJS.ProcessEnv = process.env, shells = "/etc/shells") {
  const shell = env.SHELL;
  // csh and tcsh accept -l only as their sole option, so they cannot run `-l -c <command>`.
  if (shell && isAbsolute(shell) && !/^t?csh$/.test(basename(shell))) {
    try {
      const listed = (await readFile(shells, "utf8")).split("\n").map((line) => line.trim());
      if (listed.includes(shell)) {
        await access(shell, constants.X_OK);
        return shell;
      }
    } catch {
      // An unreadable list or a missing shell falls back to /bin/sh.
    }
  }
  return "/bin/sh";
}

/** What the command dialog names as the program that runs owner commands. */
export async function projectActionShell(platform: NodeJS.Platform = process.platform) {
  return platform === "win32" ? "Windows PowerShell" : loginShell();
}

/**
 * The inherited environment without Node/Electron overrides. On macOS and Linux PATH also gains the
 * tool directories that a Finder, Dock or desktop-menu launch lacks; the login shell starts from that
 * PATH, and the owner's profile has the last word on it (see commandLine for a profile that resets it).
 */
export function actionEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
) {
  const result = Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !["NODE_OPTIONS", "ELECTRON_RUN_AS_NODE"].includes(key.toUpperCase()),
    ),
  );
  if (platform !== "win32") result.PATH = toolDirectories(result, platform).join(":");
  return result;
}

/**
 * What the login shell is given to run. A profile that sets PATH afresh (Debian's and Ubuntu's
 * /etc/profile do) drops the tool directories, so an sh-family shell puts them back after the
 * profile's own folders. It stays on the command's first line, so the shell's line numbers hold.
 */
// shortcut: a tool that is also in a system folder runs from there, read the owner's interactive
// shell environment ($SHELL -ilc env) if owners report the wrong version running.
export function commandLine(shell: string, command: string) {
  return /^(?:sh|bash|dash|zsh|ksh|mksh|ash)$/.test(basename(shell))
    ? `PATH="\${PATH:+$PATH:}$VERSIONSTEAD_TOOL_PATH"; export PATH; unset VERSIONSTEAD_TOOL_PATH; ${command}`
    : command;
}

/** A selected project's own folder on this PC; refuses one that moved, or that is not on this PC. */
export async function projectDirectory({ path: selected, repository }: Project): Promise<string> {
  if (
    repository ||
    !isAbsolute(selected) ||
    selected.startsWith("\\\\") ||
    selected.startsWith("//")
  )
    throw new Error("This needs a local project folder.");
  const path = await realpath(selected);
  if (
    path.startsWith("\\\\") ||
    path.startsWith("//") ||
    normalize(path).toLowerCase() !== normalize(selected).toLowerCase() ||
    !(await stat(path)).isDirectory()
  )
    throw new Error("The selected project directory changed. Select it again.");
  return path;
}

// Output is kept in memory only, and only this much of its end (ActionRun allows 65536 characters).
const OUTPUT_KEPT = 60_000;
const OUTPUT_CUT = "[Earlier output is not kept.]\n";
const historyFile = (directory: string) => join(directory, "project-command-history.json");

/** Owner-triggered desktop commands. Never imported by the monitoring coordinator. */
export class ProjectActionRunner {
  private runs = new Map<string, Running>();
  // Each command's last result without its output, and the folder it is saved in.
  private history: { directory: string; past: ActionRun[] } | null = null;
  private saving: Promise<void> = Promise.resolve();
  private starting = new Set<string>();
  private closing = false;
  private readonly timeoutMs: number;
  private readonly graceMs: number;
  constructor(timeoutMs = 10 * 60 * 1000, graceMs = 5_000) {
    this.timeoutMs = timeoutMs;
    this.graceMs = graceMs;
  }
  get active() {
    return (
      this.starting.size > 0 ||
      [...this.runs.values()].some((run) => run.state.status === "running")
    );
  }
  /** Saves each command's last result in this folder and reads back what an earlier session left. */
  async keep(directory: string) {
    let past: ActionRun[] = [];
    try {
      const file = historyFile(directory);
      if ((await stat(file)).size <= 512 * 1024)
        past = [...decodeActionRunHistory(JSON.parse(await readFile(file, "utf8")))];
    } catch {
      // A missing or unreadable file is no history; the next result replaces it.
    }
    this.history = { directory, past };
  }
  private remember(change: (past: ActionRun[]) => ActionRun[]) {
    const history = this.history;
    if (!history) return;
    const past = change(history.past).slice(-200);
    history.past = past;
    this.saving = this.saving
      .catch(() => {})
      .then(async () => {
        await mkdir(history.directory, { recursive: true });
        await writeFileAtomically(historyFile(history.directory), JSON.stringify(past), {
          mode: 0o600,
        });
      });
  }

  async start(project: Project, actionId: string): Promise<ActionRun> {
    if (this.closing) throw new Error("The desktop is shutting down.");
    if (project.repository) throw new Error("Actions require a local project checkout.");
    const action = validateProjectChanges({ actions: project.actions ?? [] }).actions!.find(
      (a) => a.id === actionId,
    );
    if (!action) throw new Error("This action no longer exists. Refresh the project.");
    if (
      this.starting.has(project.id) ||
      [...this.runs.values()].some(
        (run) => run.state.projectId === project.id && run.state.status === "running",
      )
    )
      throw new Error("Stop the running action before starting another in this project.");
    if (
      this.active &&
      [...this.runs.values()].filter((run) => run.state.status === "running").length +
        this.starting.size >=
        4
    )
      throw new Error("At most four project commands can run at once.");
    this.starting.add(project.id);
    try {
      const path = await projectDirectory(project);
      const windows = process.platform === "win32";
      const systemRoot = process.env.SystemRoot;
      if (windows && (!systemRoot || !isAbsolute(systemRoot)))
        throw new Error("Windows command execution is unavailable.");
      const shell = windows ? null : await loginShell();
      const env = actionEnvironment();
      const line = shell && env.PATH ? commandLine(shell, action.command) : action.command;
      if (this.closing) throw new Error("The desktop is shutting down.");
      const id = randomUUID();
      const state: Running["state"] = {
        id,
        projectId: project.id,
        actionId,
        command: action.command,
        status: "running",
        output: "",
        exitCode: null,
        error: null,
      };
      // The command is explicitly authored by the owner, not derived from repository metadata.
      const child =
        shell === null
          ? spawn(
              join(systemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
              [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-EncodedCommand",
                Buffer.from(
                  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [Console]::OutputEncoding\n" +
                    action.command +
                    "\nif (-not $?) { exit 1 }; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }",
                  "utf16le",
                ).toString("base64"),
              ],
              {
                cwd: path,
                windowsHide: true,
                shell: false,
                stdio: ["ignore", "pipe", "pipe"],
                env,
              },
            )
          : // A process group of its own, so Stop reaches everything the shell starts.
            spawn(shell, ["-l", "-c", line], {
              cwd: path,
              detached: true,
              shell: false,
              stdio: ["ignore", "pipe", "pipe"],
              env: line === action.command ? env : { ...env, VERSIONSTEAD_TOOL_PATH: env.PATH },
            });
      let stopped: Promise<void> | undefined;
      let finished = false;
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const stop = (reason: string): Promise<void> => {
        if (stopped) return stopped;
        if (finished) return Promise.resolve();
        state.error = reason;
        stopped = stopProcessTree(child, done, this.graceMs);
        return stopped;
      };
      const decoders = [new StringDecoder("utf8"), new StringDecoder("utf8")];
      let text = "";
      let cut = false;
      const output = (more: string) => {
        text += more;
        if (text.length > OUTPUT_KEPT) {
          cut = true;
          text = text.slice(-OUTPUT_KEPT);
          // Never start on the second half of a character that takes two code units.
          if (text.charCodeAt(0) >= 0xdc00 && text.charCodeAt(0) <= 0xdfff) text = text.slice(1);
        }
        state.output = cut ? OUTPUT_CUT + text : text;
      };
      child.stdout!.on("data", (chunk: Buffer) => output(decoders[0]!.write(chunk)));
      child.stderr!.on("data", (chunk: Buffer) => output(decoders[1]!.write(chunk)));
      const minutes = action.timeoutMinutes;
      const timer = setTimeout(
        () => {
          void stop(`The command ran longer than its limit of ${minutes ?? 10} minutes.`);
        },
        minutes ? minutes * 60_000 : this.timeoutMs,
      );
      child.once("error", () => {
        state.status = "failed";
        state.error = "The command shell could not start.";
      });
      child.once("close", (code) => {
        finished = true;
        clearTimeout(timer);
        output(decoders.map((d) => d.end()).join(""));
        state.exitCode = code;
        if (state.status === "running")
          state.status = stopped ? "stopped" : code === 0 ? "completed" : "failed";
        state.finishedAt = new Date().toISOString();
        this.remember((past) => [
          ...past.filter((r) => r.projectId !== state.projectId || r.actionId !== state.actionId),
          { ...state, output: "" },
        ]);
        resolveDone();
      });
      for (const [oldId, run] of this.runs)
        if (run.state.status !== "running" && this.runs.size >= 20) this.runs.delete(oldId);
      this.runs.set(id, { state, child, done, stop });
      return { ...state };
    } catch {
      throw new Error("The action could not start. Verify the local directory and saved command.");
    } finally {
      this.starting.delete(project.id);
    }
  }
  read(id: string): ActionRun {
    const run = this.runs.get(id);
    if (!run) throw new Error("This command result is no longer available.");
    return { ...run.state };
  }
  latest(projectId: string, actionId: string): ActionRun | null {
    const run = [...this.runs.values()].findLast(
      (r) => r.state.projectId === projectId && r.state.actionId === actionId,
    );
    if (run) return { ...run.state };
    return (
      this.history?.past.find((r) => r.projectId === projectId && r.actionId === actionId) ?? null
    );
  }
  async stop(id: string): Promise<ActionRun> {
    const run = this.runs.get(id);
    if (!run) throw new Error("This command result is no longer available.");
    await run.stop("Stopped by the owner.");
    return this.read(id);
  }
  async close() {
    this.closing = true;
    while (this.starting.size) await delay(20);
    await Promise.all(
      [...this.runs.values()]
        .filter((run) => run.state.status === "running")
        .map((run) => run.stop("Versionstead UI is quitting.")),
    );
    await this.saving.catch(() => {});
  }
  async stopProject(projectId: string) {
    await Promise.all(
      [...this.runs.values()]
        .filter((run) => run.state.projectId === projectId && run.state.status === "running")
        .map((run) => run.stop("The project is being removed.")),
    );
    this.remember((past) => past.filter((r) => r.projectId !== projectId));
    await this.saving.catch(() => {});
  }
  async reconcile(projects: readonly Pick<Project, "id" | "actions">[]) {
    const actions = new Map(
      projects.map((project) => [
        project.id,
        new Set((project.actions ?? []).map((action) => action.id)),
      ]),
    );
    await Promise.all(
      [...this.runs.values()]
        .filter(
          (run) =>
            !actions.get(run.state.projectId)?.has(run.state.actionId) &&
            run.state.status === "running",
        )
        .map((run) => run.stop("This project or saved action was removed from monitoring.")),
    );
  }
}
