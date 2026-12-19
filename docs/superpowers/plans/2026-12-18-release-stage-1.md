# Release Stage 1 (Windows Installer) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A per-user `Versionstead-Setup-<version>.exe`, built and smoke-tested by CI on a tag and attached to a draft GitHub release, that installs a working Versionstead (tray app, coordinator, web UI, `versionstead` command, opt-in sign-in task) with no Node, pnpm or Git.

**Architecture:** A build script stages a folder that mirrors the repository layout (so every relative path keeps working) with real production `node_modules`, then electron-builder packs it into an NSIS installer with `asar: false`. The installed app runs the coordinator and the command on its own Electron executable with `ELECTRON_RUN_AS_NODE=1`. NSIS hooks call a hidden `__installer` action of the installed `scripts/versionstead.mjs`, which stops and restarts only what belongs to this install.

**Tech Stack:** Node 24, Electron 44.5.1, electron-builder 26.18.0 (NSIS), Effect Schema, node:test, GitHub Actions, `gh`.

**Spec:** `docs/superpowers/specs/2026-12-18-release-stage-1-design.md` (approved by the owner 2026-12-18). Read it before any task.

## Global Constraints

- Windows only. No signing, no channels, no self-update, no machine-wide install, nothing that needs admin at install, first launch, upgrade or uninstall.
- Pins: Electron `44.5.1` (unchanged); `electron-builder` `26.18.0` as an exact root devDependency (`.npmrc` has `save-exact=true`). No other new dependency.
- electron-builder config: `appId: "Versionstead.Desktop"` (matches `app.setAppUserModelId` in `apps/desktop/src/main.ts:169`), `productName: "Versionstead"` (so the exe is `Versionstead.exe`), `electronVersion` read from `apps/desktop/package.json`, `asar: false`, `npmRebuild: false`, target `nsis` x64, `nsis.oneClick: true`, `nsis.perMachine: false`, `nsis.artifactName: "Versionstead-Setup-${version}.exe"`, `nsis.include` = `apps/desktop/build/installer.nsh`, `icon` = `apps/desktop/build/icon.png`, `--publish never`. Do not set `electronFuses` (`RunAsNode` must stay enabled).
- Installed layout (spec §1): `<install>\Versionstead.exe`; `<install>\resources\app\` = the stage: `package.json`, `scripts\versionstead.mjs`, `scripts\run-as-node.cmd`, `apps\{desktop,server,web}\dist\`, `apps\{desktop,server}\package.json`, `packages\contracts\{dist,package.json}`, `node_modules\` (real folders, no symlinks).
- `ELECTRON_RUN_AS_NODE=1` is set only in a child process's environment or inside a `.cmd` (after `setlocal`). Never in the tray app's own environment.
- The data directory stays `resolveDataDir()`.
- Ownership rule (spec §4): installer hooks act only on a sign-in task whose action runs this install's `apps\server\dist\bin.js`, a launcher whose text names this install's `scripts\versionstead.mjs`, a coordinator whose `runtime.json` `executable` is this install's exe, and a login Run entry naming this install's exe. Compare Windows paths case-insensitively.
- AGENTS.md rules: subprocesses take argument arrays and fixed executables (`%SystemRoot%\System32\...`). Values reach PowerShell on stdin as base64. No full paths, tokens or file contents in routine logs or error messages. Validate at every boundary. Do not weaken lint, type or workflow checks.
- `scripts/workflows.test.mjs` keeps every rule. Its only change: allow exactly `contents: write` inside the `permissions:` of the job `release` in `release.yml`.
- Safety on this Linux dev machine: never install a real service, never touch the real `~/.local/bin`, PATH or keyring. `scripts/installer-smoke.mjs` runs only on CI or a throwaway Windows machine and refuses otherwise.
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Run `pnpm check` before a task's final commit.
- README describes the installer as **not yet verified on a real PC** until the owner runs it.

## Rulings made while planning (from facts found in the code and in electron-builder's NSIS templates)

- **Silent installs launch nothing.** electron-builder's oneClick installer does not launch the app after `/S`. A silent upgrade (the old uninstaller deletes the install folder recursively, launcher included) would leave the command missing until the app opens. So the post-install hook also rewrites the launcher when this install owned it before the upgrade. The app still installs it on launch (spec §3).
- **Overriding `customCheckAppRunning` replaces electron-builder's default kill.** Our `before` action is therefore the whole check: graceful stops first, then a kill of whatever still runs from the install folder after a 10 s wait.
- **Uninstall from "Apps & features" runs `__installer uninstall`, not the public `versionstead uninstall`.** It is the same steps plus the ownership checks, plus removing a login Run entry that names this exe.
- **On upgrade the host is restarted** when this install owns the task and the owner had not stopped it this boot (`stoppedThisBoot`). That covers a host that had lost the lock to the session coordinator.
- **Task Scheduler cannot set environment variables, so the Electron task action is** `conhost.exe --headless <System32>\cmd.exe /d /s /c ""<app>\scripts\run-as-node.cmd" "<exe>" "<bin.js>" --data-dir ..."`. `run-as-node.cmd` is a committed three-line trampoline, so a checkout and an install have the same layout.
- **The release workflow also runs build plus smoke on pull requests** that touch packaging files. `workflow_dispatch` cannot run a workflow that is not yet on `main`, and the PR run is how this branch gets tested.
- **The tag must equal the version in the root, desktop and server `package.json`.** The app shows the server's version.

## Review Focus

1. **An install path holding spaces or non-ASCII letters** (`C:\Users\José Smith\AppData\Local\Programs\Versionstead`) has to work for the launcher, the trampoline task and the hooks. Pinned in Tasks 1 and 4.
2. **A sign-in task or launcher that belongs to a checkout** must survive install, upgrade and uninstall of the app. Pinned in Task 4.
3. **The hook fails or is missing** (an older install, a broken exe, PowerShell blocked). The installer must still finish: `before` never throws and NSIS ignores its exit code. Pinned in Task 4.
4. **The owner stopped the host before upgrading.** The upgrade must not start it. Pinned in Task 4.
5. **A production dependency, a `package.json` or `"type": "module"` missing from the stage** only shows on a PC without the repo. The stage check runs from a temp folder outside the repo, and the build re-checks `win-unpacked`. Pinned in Task 7.

---

### Task 1: Electron runtime in the command launcher and the sign-in task

**Files:**

- Create: `scripts/run-as-node.cmd`
- Modify: `apps/server/src/adapters/command-launcher.ts`, `apps/server/src/adapters/background-host.ts` (`HostPaths`, `windowsTask`, `requireBuild`, the `schtasks` install call at ~line 823)
- Test: `apps/server/test/command-launcher.test.mjs`, `apps/server/test/background-host.test.mjs`

**Interfaces:**

- Produces:
  - `LauncherContext.electron?: boolean`
  - `windowsLauncher(node: string, entry: string, electron?: boolean): string`
  - `type LauncherStatus = "absent" | "this" | "other" | "foreign"`
  - `launcherStatus(context: LauncherContext): Promise<LauncherStatus>`
  - `HostPaths.electron?: boolean`
  - `RUN_AS_NODE = "run-as-node.cmd"`
  - `windowsTask(paths, { userId, conhost, cmd })`
  - `taskUses(taskXml: string, workspace: string): boolean`

- [ ] **Step 1: Write the failing tests**

```js
test("an Electron launcher sets ELECTRON_RUN_AS_NODE only inside its own cmd scope", () => {
  const text = windowsLauncher(
    "C:\\P\\Versionstead.exe",
    "C:\\P\\resources\\app\\scripts\\versionstead.mjs",
    true,
  );
  assert.equal(
    text,
    '@echo off\r\nsetlocal\r\nrem versionstead launcher\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"C:\\P\\Versionstead.exe" "C:\\P\\resources\\app\\scripts\\versionstead.mjs" %*\r\n',
  );
  // The plain-Node launcher is unchanged.
  assert.equal(
    windowsLauncher("C:\\n\\node.exe", "C:\\r\\v.mjs"),
    '@echo off\r\nrem versionstead launcher\r\n"C:\\n\\node.exe" "C:\\r\\v.mjs" %*\r\n',
  );
});

test("launcherStatus tells this install's launcher from another copy's and a foreign file", async () => {
  // Simulated Linux home (skip on win32, as the existing simulated-Linux test does):
  // absent → "absent"; ours naming context.entry → "this"; ours naming another entry → "other";
  // a file without LAUNCHER_MARK → "foreign".
});

test("the Electron sign-in task runs the coordinator through the trampoline under cmd", () => {
  const xml = windowsTask(
    {
      node: "C:\\Users\\José Smith\\AppData\\Local\\Programs\\Versionstead\\Versionstead.exe",
      workspace: "C:\\Users\\José Smith\\AppData\\Local\\Programs\\Versionstead\\resources\\app",
      dataDir: "C:\\Users\\José Smith\\AppData\\Roaming\\Versionstead",
      electron: true,
    },
    {
      userId: "D\\u",
      conhost: "C:\\Windows\\System32\\conhost.exe",
      cmd: "C:\\Windows\\System32\\cmd.exe",
    },
  );
  assert.match(
    xml,
    /<Arguments>--headless C:\\Windows\\System32\\cmd\.exe \/d \/s \/c ""C:\\Users\\José Smith\\AppData\\Local\\Programs\\Versionstead\\resources\\app\\scripts\\run-as-node\.cmd" "C:\\Users\\José Smith[^"]*\\Versionstead\.exe" "[^"]*\\apps\\server\\dist\\bin\.js" --data-dir "C:\\Users\\José Smith\\AppData\\Roaming\\Versionstead" .*"<\/Arguments>/,
  );
  assert.equal(taskDataDir(xml), "C:\\Users\\José Smith\\AppData\\Roaming\\Versionstead");
  assert.ok(
    taskUses(xml, "c:\\users\\josé smith\\appdata\\local\\programs\\versionstead\\resources\\app"),
  );
  assert.ok(!taskUses(xml, "C:\\src\\versionstead"));
});

test("a plain-Node task is unchanged and still reads as this checkout's", () => {
  // The existing windowsTask expectations keep passing with cmd passed in. taskUses(xml, workspace) is true,
  // and false for a different workspace.
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/command-launcher.test.mjs apps/server/test/background-host.test.mjs`

Expected: FAIL. The new exports are missing and the third launcher argument is ignored.

- [ ] **Step 3: Implement**
  - `scripts/run-as-node.cmd`, exact content, CRLF line endings. Add a `.gitattributes` line `*.cmd text eol=crlf`.
    ```
    @echo off
    set "ELECTRON_RUN_AS_NODE=1"
    %*
    ```
  - `windowsLauncher` with `electron` adds `setlocal` and the `set` line, exactly as the test shows. The existing refusals apply.
  - `installCommand` passes `context.electron`.
  - `launcherStatus` reuses `ownership()` and `where()`. It returns `"this"` when the text contains `context.entry`, compared case-insensitively on win32.
  - `windowsTask`, when `paths.electron` is set, wraps the existing `coordinatorArguments(…)` command:
    `${cmd} /d /s /c "${'"' + win32.join(workspace, "scripts", RUN_AS_NODE) + '"'} ${command}"`.
    Validate `cmd` the same way as `conhost`.
  - `taskUses` decodes `<Arguments>` like `taskDataDir` and checks, case-insensitively, that it contains `win32.join(workspace, "apps", "server", "dist", "bin.js")`.
  - `schtasks` install passes `cmd: context.tools?.cmd ?? win32.join(system32, "cmd.exe")`. Add `cmd?: string` to `HostContext.tools`.
  - `installPaths` carries `electron`.
  - `requireBuild` also checks that the trampoline is readable when `electron` is set.

- [ ] **Step 4: Run the tests and confirm they pass** (same command). Expected: PASS.

- [ ] **Step 5: Commit**

  `git commit -m "feat(server): run the command and the sign-in task on an Electron runtime"`

### Task 2: The coordinator reports its executable and whether it is packaged

**Files:**

- Modify: `apps/server/src/runtime.ts` (`RuntimeFile`, `readRuntime`, `writeRuntime`), `apps/server/src/bin.ts:105`, `packages/contracts/src/monitoring.ts:309`, `apps/server/src/monitoring.ts:238`
- Test: `apps/server/test/monitoring.test.mjs` (or the test that already covers `writeRuntime`/`readRuntime`; find it with `rg writeRuntime apps/server/test`)

**Interfaces:**

- Produces:
  - `CoordinatorRuntime.executable?: string`. It is written by every coordinator, and is absent in descriptors from older coordinators.
  - `MonitoringSnapshot.runtime.packaged?: boolean`. It is true when the coordinator runs under Electron (`process.versions.electron !== undefined`).

- [ ] **Step 1: Write the failing tests**

```js
test("runtime.json carries the coordinator's executable", async () => {
  await writeRuntime(dir, {
    origin: "http://127.0.0.1:1",
    pid: process.pid,
    token: "a".repeat(43),
    mode: "interactive",
    host: "session",
    executable: process.execPath,
  });
  assert.equal((await readRuntime(dir))?.executable, process.execPath);
});
test("a descriptor without executable still reads", async () => {
  /* write the JSON by hand without it; readRuntime returns it with executable undefined */
});
test("the snapshot says a Node coordinator is not packaged", () => {
  /* new coordinator → snapshot.runtime.packaged === false */
});
```

- [ ] **Step 2: Run the tests and confirm they fail.**

  Run: `pnpm --filter @versionstead/contracts build && pnpm --filter @versionstead/server build && node --test apps/server/test/<file>`

- [ ] **Step 3: Implement**
  - `executable: Schema.optional(Schema.String)` in `RuntimeFile`. Pass it through both functions.
  - `bin.ts` writes `executable: process.execPath`.
  - `packaged: Schema.optional(Schema.Boolean)` in the contract's runtime. It is optional so that the desktop can still decode snapshots from an older running coordinator.
  - `monitoring.ts` sets it in both `runtime` objects.

- [ ] **Step 4: Run the tests and confirm they pass.**

- [ ] **Step 5: Commit**

  `git commit -m "feat(server): report the coordinator's executable and packaged runtime"`

### Task 3: Background service copy for an installed app

**Files:**

- Modify: `apps/web/src/monitoring-view.ts` (`serviceCommand`, `lifecycleRows`, `lifecycleNote`, `backgroundSetup`), `apps/web/src/pages.tsx:3176-3233`
- Test: `apps/web/src/monitoring-view.test.ts`

**Interfaces:**

- Consumes: `snapshot.runtime.packaged` (Task 2).
- Produces:
  - `lifecycleRows(platform, host, desktop, packaged = false)`
  - `lifecycleNote(platform, packaged = false)`
  - `backgroundSetup(platform, packaged = false)`

- [ ] **Step 1: Write the failing tests**

```ts
test("an installed app's background setup uses the versionstead command", () => {
  const setup = backgroundSetup("win32", true);
  assert.equal(setup?.command, "versionstead service install");
  assert.equal(setup?.intro, "In a terminal, run:");
  assert.match(lifecycleNote("win32", true), /versionstead service install/);
  assert.doesNotMatch(lifecycleNote("win32", true), /scripts\/versionstead\.mjs/);
  // A checkout keeps today's text.
  assert.equal(backgroundSetup("win32")?.command, "node scripts/versionstead.mjs service install");
});
```

- [ ] **Step 2: Run the test and confirm it fails.** Run: `node --test apps/web/src/monitoring-view.test.ts`

- [ ] **Step 3: Implement**
  - `serviceCommand` becomes `const serviceCommand = (packaged: boolean) => packaged ? "versionstead service" : "node scripts/versionstead.mjs service"`.
  - The packaged `intro` is `"In a terminal, run:"` on all three platforms. The checkout intros are unchanged.
  - `pages.tsx` passes `snapshot.runtime.packaged === true`.

- [ ] **Step 4: Run the test and confirm it passes.**

- [ ] **Step 5: Commit**

  `git commit -m "feat(web): show the versionstead command for an installed app's background service"`

### Task 4: Installer hooks (`__installer before|after|uninstall`)

**Files:**

- Create: `apps/server/src/installer-hooks.ts`, `apps/server/test/installer-hooks.test.mjs`
- Modify: `apps/server/src/cli.ts` (`parseCommand`; `USAGE` unchanged), `apps/server/test/cli.test.mjs`, `scripts/versionstead.mjs`

**Interfaces:**

- Consumes:
  - from Task 1: `launcherStatus`, `taskUses`, `LauncherContext.electron`, `HostPaths.electron`;
  - from Task 2: `CoordinatorRuntime.executable`;
  - existing: `taskDataDir`, `exportTaskXml`, `windowsTaskName`, `coordinatorControl.stop`, `stoppedThisBoot`, `bootTime`, `installCommand`, `uninstallCommand`, `runBackgroundHost`, `runPowerShell`.
- Produces (`installer-hooks.ts`):

  ```ts
  export type InstallerState = { restartHost: boolean; launcher: boolean };
  export const decodeInstallerState: (input: unknown) => InstallerState; // Effect Schema
  export type InstallerContext = {
    executable: string; // this install's Versionstead.exe
    workspace: string; // this install's resources\app
    dataDir: string; // resolveDataDir()
    taskXml(): Promise<string | null>; // null when no sign-in task exists
    service(action: "stop" | "start" | "uninstall"): Promise<void>;
    stoppedThisBoot(dataDir: string): Promise<boolean>;
    launcher: {
      status(): Promise<LauncherStatus>;
      install(): Promise<void>;
      uninstall(): Promise<void>;
    };
    readRuntime(dataDir: string): Promise<{ executable?: string } | null>;
    stopCoordinator(dataDir: string): Promise<void>; // coordinatorControl.stop
    quitApp(): Promise<void>; // runs `<exe> --quit`, waits ≤15 s for it to exit
    leftovers(): Promise<void>; // waits ≤10 s, then force-stops processes still running from the install folder (not itself)
    loginEntry: { read(): Promise<string | null>; remove(): Promise<void> };
    out(line: string): void;
  };
  export function beforeReplace(context: InstallerContext): Promise<InstallerState>; // never rejects
  export function afterReplace(context: InstallerContext, state: InstallerState): Promise<void>; // never rejects
  export function removeInstall(context: InstallerContext): Promise<number>; // 0, or 1 if a step failed
  ```
  - `cli.ts` `Command` gains `{ kind: "installer"; action: "before" | "after" | "uninstall"; stateFile?: string }`. It parses `__installer before <file>`, `__installer after <file>` and `__installer uninstall`. Any other shape is `usage`.

- [ ] **Step 1: Write the failing tests** (fakes record calls into an array)

```js
test("before stops this install's host, coordinators and app, and remembers what to restore", async () => {
  // taskXml = a windowsTask({electron:true, workspace: W, dataDir: D2}); readRuntime(D) and readRuntime(D2)
  // return { executable: "C:\\P\\VERSIONSTEAD.EXE" } (case differs); launcher.status() = "this".
  const state = await beforeReplace(fake);
  assert.deepEqual(state, { restartHost: true, launcher: true });
  assert.deepEqual(calls, ["service:stop", "stop:" + D, "stop:" + D2, "quitApp", "leftovers"]);
});
test("before leaves a checkout's task, coordinator and launcher alone", async () => {
  // taskXml from workspace "C:\\src\\versionstead"; runtime executable "C:\\node\\node.exe"; launcher "other".
  assert.deepEqual(await beforeReplace(fake), { restartHost: false, launcher: false });
  assert.deepEqual(calls, ["quitApp", "leftovers"]);
});
test("before does not plan a restart when the owner stopped the host this boot", async () => {
  // stoppedThisBoot → true; result.restartHost === false; service:stop still called.
});
test("before never rejects when every step throws", async () => {
  // every fake method rejects; resolves to { restartHost: false, launcher: false } and writes one line per failure, no paths.
});
test("after restores the launcher and starts the host only as recorded", async () => {
  await afterReplace(fake, { restartHost: true, launcher: true });
  assert.deepEqual(calls, ["launcher:install", "service:start"]);
  calls.length = 0;
  await afterReplace(fake, { restartHost: false, launcher: false });
  assert.deepEqual(calls, []); // a removed command stays removed
});
test("after reports a host that did not become ready without failing", async () => {
  /* service start rejects with HostError → resolves, line printed */
});
test("uninstall removes only this install's task, launcher and login entry", async () => {
  // ours: calls include "service:uninstall", "launcher:uninstall", "login:remove"; exit 0.
  // checkout task/launcher and a Run entry naming another exe: none of the three; exit 0.
});
test("parseCommand reads the hidden installer actions and USAGE does not mention them", () => {
  assert.deepEqual(parseCommand(["__installer", "before", "C:\\t\\s.json"]), {
    kind: "installer",
    action: "before",
    stateFile: "C:\\t\\s.json",
  });
  assert.deepEqual(parseCommand(["__installer", "uninstall"]), {
    kind: "installer",
    action: "uninstall",
  });
  assert.equal(parseCommand(["__installer", "after"]).kind, "usage");
  assert.doesNotMatch(USAGE, /__installer/);
});
```

- [ ] **Step 2: Run the tests and confirm they fail.**

  Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/installer-hooks.test.mjs apps/server/test/cli.test.mjs`

- [ ] **Step 3: Implement `installer-hooks.ts` and the parse.** Order inside `beforeReplace`:
  1. Read the task. It is ours when `taskUses`. `pinned = taskDataDir`.
  2. `restartHost = ours && pinned && !stoppedThisBoot(pinned)`.
  3. If ours, `service("stop")`.
  4. For each distinct dir of `[dataDir, pinned]`, call `stopCoordinator(dir)` when the runtime's `executable` equals ours (case-insensitive).
  5. `quitApp()`.
  6. `leftovers()`.
  7. `launcher = status() === "this"`.

  Each step goes in its own try/catch and writes a fixed line on failure.

  `removeInstall` order:
  1. If the task is ours, `service("uninstall")`.
  2. The coordinator stops, as in step 4 above.
  3. `quitApp()` and `leftovers()`.
  4. If `launcher.status() === "this"`, `launcher.uninstall()`.
  5. If the Run entry contains our exe (case-insensitive), `loginEntry.remove()`.

- [ ] **Step 4: Wire `scripts/versionstead.mjs`**
  - `const electron = process.versions.electron !== undefined;`. Pass `electron` in `service()`'s context and in `launcherContext()`.
  - `access` imports `apps/server/src/access.ts` when that file exists, else `dist("access.js")`. The stage has no `src`.
  - `installer`: refuse with exit 2 unless `electron` (message `"Only the installed Versionstead app runs installer steps."`). Build the real `InstallerContext`:
    - `executable = process.execPath`, `workspace`, `dataDir = resolveData()`;
    - `taskXml` via `/Query` then `exportTaskXml(windowsTaskName(...))`;
    - `service` via the existing `service()`;
    - `quitApp` with `spawn(process.execPath, ["--quit"], { env: <process.env without ELECTRON_RUN_AS_NODE>, windowsHide: true })`;
    - `leftovers` and `loginEntry` via `runPowerShell` with fixed scripts:
      - leftovers: `Get-CimInstance Win32_Process` where `ExecutablePath` starts with the install folder (passed base64 on stdin), excluding the calling Node process (its `process.pid` travels on stdin with the folder). Then `Wait-Process -Timeout 10`, then `Stop-Process -Force`.
      - loginEntry: read and remove the `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `Versionstead.Desktop`. Confirm in Electron 44's `app.setLoginItemSettings` docs that `name` defaults to the AppUserModelId; if it does not, use the documented default.

    `before` writes `JSON.stringify(state)` to `stateFile`. `after` reads it with `decodeInstallerState`, and a missing or invalid file means `{restartHost:false, launcher:false}`. Exit code: 0 for before/after, and `removeInstall`'s for uninstall.

- [ ] **Step 5: Run the tests and confirm they pass.** Then run `node scripts/versionstead.mjs __installer uninstall` under plain Node. Expected: exit 2 with the refusal line.

- [ ] **Step 6: Commit**

  `git commit -m "feat: installer hooks that stop and restore only this install's pieces"`

### Task 5: Desktop on the packaged runtime

**Files:**

- Modify: `apps/desktop/src/coordinator.ts` (`connectCoordinator` spawn at ~line 365/402), `apps/desktop/src/login-item.ts` (`LoginItemContext`, `windowsItem`), `apps/desktop/src/window.ts`, `apps/desktop/src/main.ts` (`loginContext`, single-instance block at line 511)
- Test: `apps/desktop/test/node-executable.test.mjs`, `apps/desktop/test/login-item.test.mjs`, and a window test (find the existing `window.js` test with `rg "dist/window.js" apps/desktop/test`)

**Interfaces:**

- Produces:
  - `usePackagedRuntime(): void`
  - `coordinatorLaunch(packaged: boolean, execPath?: string, findNode?: () => Promise<string>): Promise<{ file: string; env?: NodeJS.ProcessEnv }>`
  - `LoginItemContext.packaged: boolean`
  - `secondInstanceAction(argv: readonly string[]): "quit" | "show" | "none"` (in `window.ts`)

- [ ] **Step 1: Write the failing tests**

```js
test("a packaged app runs the coordinator on its own executable as Node", async () => {
  const launch = await coordinatorLaunch(true, "C:\\P\\Versionstead.exe", () =>
    assert.fail("no Node search"),
  );
  assert.equal(launch.file, "C:\\P\\Versionstead.exe");
  assert.equal(launch.env?.ELECTRON_RUN_AS_NODE, "1");
  assert.deepEqual(await coordinatorLaunch(false, "x", async () => "/n/node"), { file: "/n/node" });
});
test("the packaged Windows login entry passes no app path", async () => {
  // packaged: true → setLoginItemSettings receives { openAtLogin, path: executable, args: ["--hidden"] }
  // packaged: false → args: [appPath, "--hidden"] (unchanged)
});
test("a second launch with --quit quits the tray app", () => {
  assert.equal(secondInstanceAction(["exe", "--quit"]), "quit");
  assert.equal(secondInstanceAction(["exe", "--hidden"]), "none");
  assert.equal(secondInstanceAction(["exe"]), "show");
});
```

- [ ] **Step 2: Run the tests and confirm they fail.**

  Run: `pnpm --filter @versionstead/desktop... build && pnpm --filter @versionstead/desktop test`

- [ ] **Step 3: Implement**
  - `coordinator.ts` keeps `let packaged = false` and sets it from `usePackagedRuntime()`.
  - The spawn uses `coordinatorLaunch(packaged)`, adding `env` to the spawn options when present. Unpackaged behavior is unchanged.
  - `main.ts`: call `if (app.isPackaged) usePackagedRuntime();` near `setAppUserModelId`. `loginContext()` passes `packaged: app.isPackaged`.
  - When `--quit` is in `process.argv` and this process got the single-instance lock, call `app.exit(0)` before anything else starts.
  - `second-instance` switches on `secondInstanceAction(argv)`: `"quit"` → `app.quit()`, `"show"` → today's `showWindow`.

- [ ] **Step 4: Run the tests and confirm they pass.**

- [ ] **Step 5: Commit**

  `git commit -m "feat(desktop): run on the packaged runtime and quit on --quit"`

### Task 6: The `versionstead` command from the installed app

**Files:**

- Create: `apps/desktop/src/command-item.ts`, `apps/desktop/test/command-item.test.mjs`
- Modify:
  - `packages/contracts/src/desktop.ts` (state schema, two channels, bridge members)
  - `apps/desktop/src/preload.cts`
  - `apps/desktop/src/main.ts` (IPC handlers; launch-time install after `whenReady`)
  - `apps/web/src/settings.tsx` (a row in the "Desktop app" group next to `LoginItemRow`, line ~113)
  - `apps/desktop/test/bridge.test.mjs` (it checks the channel set; it must still pass)

**Interfaces:**

- Consumes: `installCommand`, `uninstallCommand` and `launcherStatus` with `electron: true` (Task 1).
- Produces:
  - contracts: `CommandItemState = Schema.Struct({ available: Schema.Boolean, status: Schema.Literals(["absent", "this", "other", "foreign"]) })`, `decodeCommandItemState`, and `decodeCommandItemChange = Schema.decodeUnknownSync(Schema.Boolean)`.
  - channels: `commandItem: "versionstead:command-item"`, `commandItemSet: "versionstead:command-item-set"`.
  - bridge: `commandItem?: () => Promise<unknown>`, `setCommandItem?: (installed: boolean) => Promise<unknown>`.
  - `command-item.ts`:
    - `commandOnLaunch(input: { wanted: boolean | null; firstLaunch: boolean; status: LauncherStatus }): { install: boolean; wanted: boolean | null }`
    - `readCommandWanted(directory: string): Promise<boolean | null>`
    - `saveCommandWanted(directory: string, wanted: boolean): Promise<void>`

    The choice is stored as `{"wanted":boolean}` in `<userData>/command.json`. An unreadable file means null.

- [ ] **Step 1: Write the failing tests**

```js
test("the command is installed on a fresh first launch and whenever it is wanted but missing", () => {
  assert.deepEqual(commandOnLaunch({ wanted: null, firstLaunch: true, status: "absent" }), {
    install: true,
    wanted: true,
  });
  assert.deepEqual(commandOnLaunch({ wanted: null, firstLaunch: false, status: "absent" }), {
    install: false,
    wanted: null,
  });
  assert.deepEqual(commandOnLaunch({ wanted: true, firstLaunch: false, status: "absent" }), {
    install: true,
    wanted: true,
  });
  // Removal sticks; another copy's launcher or a foreign file is never replaced at launch.
  assert.deepEqual(commandOnLaunch({ wanted: false, firstLaunch: false, status: "absent" }), {
    install: false,
    wanted: false,
  });
  assert.deepEqual(commandOnLaunch({ wanted: true, firstLaunch: false, status: "other" }), {
    install: false,
    wanted: true,
  });
  assert.deepEqual(commandOnLaunch({ wanted: null, firstLaunch: true, status: "foreign" }), {
    install: false,
    wanted: null,
  });
});
test("the choice round-trips and a corrupt file reads as undecided", async () => {
  /* save true → read true; write "{" → null */
});
```

- [ ] **Step 2: Run the tests and confirm they fail.**

- [ ] **Step 3: Implement**
  - `main.ts`, when `app.isPackaged && process.platform === "win32"`, builds the launcher context with `node: process.execPath`, `entry: join(app.getAppPath(), "scripts", "versionstead.mjs")`, `electron: true` and `out: () => {}`.
  - `firstLaunch` is `!existsSync(join(userData, "window-settings.json"))`, read before anything saves.
  - After ready, apply `commandOnLaunch`, without blocking the window. A failure logs only `"The versionstead command could not be installed."`.
  - `commandItem` returns `{ available, status }`; available is packaged and win32.
  - `commandItemSet(true)` saves wanted=true and installs. That replaces an `"other"` launcher; `installCommand` already leaves a foreign one alone.
  - `commandItemSet(false)` saves wanted=false and uninstalls if the status is `"this"`.
  - Both handlers return the read-back state and call `assertActionSender`, like the login item handlers.
  - The web `CommandItemRow` renders only when `available`, with this exact copy:
    - Label: "versionstead command"
    - `this`: "Installed for your user. Open a new terminal to run versionstead status or versionstead service install." Button: **Remove**.
    - `absent`: "Not installed. Install puts versionstead on your PATH for your user." Button: **Install**.
    - `other`: "A versionstead command from another copy of Versionstead is on your PATH. Install points it at this app." Button: **Install**.
    - `foreign`: "Another program named versionstead is on your PATH, so Versionstead leaves it alone." **Install** is disabled.

    Use the `Button` component and `reportError` the way `LoginItemRow` does.

- [ ] **Step 4: Run the tests and confirm they pass.**

  Run: `pnpm --filter @versionstead/desktop... build && pnpm --filter @versionstead/desktop test && node --test apps/web/src/*.test.ts`

- [ ] **Step 5: Commit**

  `git commit -m "feat(desktop): install the versionstead command from the installed app"`

### Task 7: Packaging (stage, electron-builder, NSIS hooks)

**Files:**

- Create:
  - `scripts/dist-win.mjs`, `scripts/dist-win.test.mjs`
  - `apps/desktop/build/installer.nsh`
  - `apps/desktop/build/icon.png`: 256×256, rendered once from `apps/web/public/assets/icon.svg` with a transparent background. The rendering script is not committed.
- Modify:
  - root `package.json` (devDependency `electron-builder: "26.18.0"`; script `"dist:win": "node scripts/dist-win.mjs"`; the `test` script also runs `scripts/dist-win.test.mjs`)
  - `pnpm-lock.yaml`
  - `.gitignore` (`release/`)

**Interfaces:**

- Consumes: `scripts/run-as-node.cmd` (Task 1), `__installer` (Task 4), `--quit` (Task 5).
- Produces (exported from `dist-win.mjs`):
  - `releaseVersion(versions: { root: string; desktop: string; server: string }, tag?: string): string`. It throws unless all three are equal and, when a tag is given, `tag === "v" + version`.
  - `sha256sums(files: string[]): Promise<string>`. One line per file, `<hex>  <basename>\n`, in the order given.
  - CLI: `node scripts/dist-win.mjs [--tag vX.Y.Z] [--stage-only]`. It writes `release/Versionstead-Setup-<v>.exe`, `.exe.blockmap`, `latest.yml` and `SHA256SUMS`, and prints the installer's path as its last line.

- [ ] **Step 1: Write the failing tests**

```js
test("the release version must agree everywhere and with the tag", () => {
  assert.equal(
    releaseVersion({ root: "0.2.0", desktop: "0.2.0", server: "0.2.0" }, "v0.2.0"),
    "0.2.0",
  );
  assert.throws(
    () => releaseVersion({ root: "0.2.0", desktop: "0.2.0", server: "0.2.0" }, "v0.2.1"),
    /tag v0\.2\.1/,
  );
  assert.throws(
    () => releaseVersion({ root: "0.2.0", desktop: "0.2.1", server: "0.2.0" }),
    /desktop/,
  );
});
test("SHA256SUMS lists each file's hash and name", async () => {
  // a temp file with "abc" → "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  a.txt\n"
});
```

- [ ] **Step 2: Run the tests and confirm they fail.** Run: `node --test scripts/dist-win.test.mjs`

- [ ] **Step 3: Read electron-builder 26.18.0's NSIS templates** before writing `installer.nsh`. Run `pnpm add -Dw electron-builder@26.18.0`, then read the pinned version's `node_modules/app-builder-lib/templates/nsis/{common.nsh,installSection.nsh,uninstaller.nsh,include/allowOnlyOneInstallerInstance.nsh}`. Confirm:
  - `customCheckAppRunning` replaces the default check in both the installer and the uninstaller;
  - `customInstall` runs after the files are in place;
  - `customUnInstall` runs before files are removed;
  - the names of `${isUpdated}`, `BUILD_UNINSTALLER`, `APP_EXECUTABLE_FILENAME` and `$PLUGINSDIR`.

  Record any difference as a ledger ruling.

- [ ] **Step 4: Implement `installer.nsh`.** Write one helper macro that does nothing unless `$INSTDIR\resources\app\scripts\versionstead.mjs` exists. When it does, it:
  - sets `ELECTRON_RUN_AS_NODE=1` with `System::Call 'Kernel32::SetEnvironmentVariable(...)'`;
  - runs `nsExec::Exec '"$INSTDIR\Versionstead.exe" "$INSTDIR\resources\app\scripts\versionstead.mjs" __installer <args>'`;
  - pops and ignores the exit code;
  - clears the variable.

  Then:
  - `customCheckAppRunning`:
    - installer: `before "$PLUGINSDIR\versionstead-upgrade.json"`;
    - uninstaller: `before "$PLUGINSDIR\versionstead-uninstall.json"`, whose state is unused.
  - `customInstall`: `after "$PLUGINSDIR\versionstead-upgrade.json"` when that file exists.
  - `customUnInstall`: when not `${isUpdated}`, run `uninstall`.

- [ ] **Step 5: Implement `dist-win.mjs`**
  1. Check versions with `releaseVersion`, and check that every `dist` is built.
  2. Run `pnpm --filter @versionstead/desktop deploy --prod --legacy --config.node-linker=hoisted <tmp>/deploy`, with `<tmp>` from `mkdtemp(join(tmpdir(), "versionstead-stage-"))`, outside the repo.
  3. Build `<tmp>/app` with the Global Constraints layout:
     - `node_modules` from the deploy;
     - the `dist` folders and `package.json` files copied from the repo, also over `node_modules/@versionstead/{server,contracts}/dist`;
     - `scripts/versionstead.mjs` and `scripts/run-as-node.cmd`;
     - a root `package.json` with `name: "versionstead"`, `productName`, `version`, `"type": "module"`, `main: "apps/desktop/dist/main.js"`, `private: true`, and the deploy's `dependencies`.
  4. Run the stage check:
     - fail on any symlink under the stage (`lstat`);
     - run `process.execPath <tmp>/app/scripts/versionstead.mjs help` and expect exit 0 with `Usage: versionstead`;
     - `import()` `apps/server/dist/server.js`, `apps/desktop/dist/coordinator.js` and `node_modules/@versionstead/server/dist/runtime.js` from the stage in a child Node, and expect exit 0.
  5. Stop here with `--stage-only`. Otherwise refuse unless win32.
  6. Run electron-builder's `build()` API with `projectDir: <tmp>/app`, the Global Constraints config, `directories: { output: <repo>/release, buildResources: <repo>/apps/desktop/build }` and `publish: "never"`.
  7. Check `release/win-unpacked/resources/app/` for `apps/server/dist/bin.js`, `apps/web/dist/index.html`, `scripts/run-as-node.cmd` and `node_modules/effect/package.json`, and check that `resources/app.asar` is absent.
  8. Write `SHA256SUMS`.
  9. Remove `<tmp>`.

  If a step fails, its message names the step and no full paths.

- [ ] **Step 6: Verify on Linux.**
  - Run `node --test scripts/dist-win.test.mjs`. Expected: PASS.
  - Run `pnpm build && node scripts/dist-win.mjs --stage-only`. Expected: the stage check passes.

  The full installer builds only on Windows. The first real run is Task 8's PR workflow.

- [ ] **Step 7: Commit**

  `git commit -m "build: Windows installer with electron-builder (NSIS) from a staged app"`

### Task 8: Installer smoke and release workflow

**Files:**

- Create: `scripts/installer-smoke.mjs`, `.github/workflows/release.yml`
- Modify: `scripts/workflows.test.mjs`

**Interfaces:**

- Consumes:
  - `pnpm dist:win` and its outputs (Task 7);
  - from the repo's built `apps/server/dist`: `readRuntime`, `exportTaskXml`, `windowsTaskName`, `taskDataDir`, `taskUses`;
  - `decodeStatus`.
- Produces:
  - `writeGrantViolations(name: string, lines: string[]): string[]`, exported from `workflows.test.mjs` or a sibling helper. It returns the offending lines.

- [ ] **Step 1: Write the failing guard tests**

```js
test("only release.yml's release job may write contents", () => {
  const release = [
    "permissions:",
    "  contents: read",
    "jobs:",
    "  build:",
    "    timeout-minutes: 5",
    "  release:",
    "    permissions:",
    "      contents: write",
    "    timeout-minutes: 5",
  ];
  assert.deepEqual(writeGrantViolations("release.yml", release), []);
  assert.equal(writeGrantViolations("ci.yml", release).length, 1);
  assert.equal(
    writeGrantViolations("release.yml", ["permissions:", "  contents: write"]).length,
    1,
  );
  assert.equal(
    writeGrantViolations(
      "release.yml",
      release.map((l) => l.replace("contents: write", "packages: write")),
    ).length,
    1,
  );
  assert.equal(
    writeGrantViolations("release.yml", [
      "jobs:",
      "  build:",
      "    permissions:",
      "      contents: write",
    ]).length,
    1,
  );
});
```

The existing "read-only token" test switches to `writeGrantViolations`, keeping the `pull_request_target` and `write-all` checks.

- [ ] **Step 2: Run the test and confirm it fails, implement the helper, then confirm it passes.** Run: `node --test scripts/workflows.test.mjs`

- [ ] **Step 3: Implement `installer-smoke.mjs <setup.exe>`.**

  The script refuses unless `process.platform === "win32"` and `CI === "true"` or `VERSIONSTEAD_INSTALLER_SMOKE === "1"`. It also refuses if `%LOCALAPPDATA%\Programs\Versionstead` or the sign-in task already exists.

  Each step asserts its result, in this order:
  1. `setup.exe /S` exits 0. Then `Versionstead.exe` and `resources\app\scripts\versionstead.mjs` exist.
  2. Start `Versionstead.exe --hidden` detached, with `ELECTRON_RUN_AS_NODE` removed. Within 60 s, `Programs\Versionstead\bin\versionstead.cmd` exists and the user PATH contains that folder (`reg query HKCU\Environment /v Path`).
  3. `cmd.exe /d /c "<bin>\versionstead.cmd" help` exits 0 and prints `Usage: versionstead`.
  4. Start the installed coordinator on a fresh temp data dir: `ELECTRON_RUN_AS_NODE=1 Versionstead.exe <app>\apps\server\dist\bin.js --data-dir <tmp> --port 0 --mode interactive --host session --web-root <app>\apps\web\dist`.
     - Within 30 s, `readRuntime(tmp)` gives `executable` equal to the installed exe.
     - `GET /api/status` decodes with `decodeStatus`.
     - `POST /api/shutdown` is accepted and the process exits.
  5. `versionstead.cmd service install --data-dir <tmp2>` either succeeds or fails only with "did not become ready" (the existing smoke's tolerance). Then the exported task XML satisfies `taskUses(xml, <app>)` and `taskDataDir(xml) === tmp2`.
  6. Upgrade over itself: `setup.exe /S` again. The task still exists and `taskUses`, `versionstead.cmd` exists again (restored by the `after` hook), and `tmp2` exists.
  7. Uninstall: `"<install>\Uninstall Versionstead.exe" /S`, then poll for up to 90 s until `Versionstead.exe` is gone. Then:
     - the launcher is gone and the user PATH lacks the folder;
     - `schtasks /Query /TN <name>` is non-zero;
     - `tmp2` and the default data dir still exist;
     - no process runs from the install folder.

  `finally` removes the task, the temp dirs and the install folder, best-effort. Output names steps, not paths.

- [ ] **Step 4: Write `release.yml`.**
  - Triggers:
    - `push` of tags `v*.*.*`;
    - `workflow_dispatch`;
    - `pull_request` with `paths`: `apps/desktop/build/**`, `scripts/dist-win.mjs`, `scripts/installer-smoke.mjs`, `scripts/run-as-node.cmd`, `scripts/versionstead.mjs`, `apps/server/src/installer-hooks.ts`, `.github/workflows/release.yml`.
  - Top-level `permissions: contents: read`.
  - Job `build`:
    - `windows-latest`, `timeout-minutes: 45`;
    - checkout with `persist-credentials: false`, then setup-node and pnpm, pinned to the same SHAs as `ci.yml`;
    - `pnpm install --frozen-lockfile`;
    - `pnpm check`;
    - `node scripts/dist-win.mjs` plus `--tag "$GITHUB_REF_NAME"` on tag pushes;
    - `node scripts/installer-smoke.mjs release/Versionstead-Setup-*.exe`. Resolve the glob in a `shell: bash` step.
    - `actions/upload-artifact`, pinned as in `ci.yml`, uploads the exe, `.blockmap`, `latest.yml` and `SHA256SUMS`, with `if-no-files-found: error`.
    - Each step gets a `timeout-minutes`.
  - Job `release`:
    - `needs: build`, `if: startsWith(github.ref, 'refs/tags/v')`, `ubuntu-latest`, `timeout-minutes: 5`, `permissions: contents: write`;
    - `actions/download-artifact`, pinned to the full commit of its latest v7 release (`gh api repos/actions/download-artifact/releases/latest`) with a `# vX.Y.Z` comment;
    - write `notes.md` with this exact section:
      ```
      ## Installing on Windows

      The installer is not code-signed yet. Windows SmartScreen shows "Windows protected your PC": choose **More info → Run anyway**. It installs for your user only and needs no administrator rights.

      SHA-256 of `Versionstead-Setup-<version>.exe`: `<hash>`
      ```
    - `gh release create "$GITHUB_REF_NAME" --repo "$GITHUB_REPOSITORY" --draft --verify-tag --title "Versionstead <version>" --generate-notes --notes-file notes.md <files>`, with `GH_TOKEN: ${{ github.token }}`. Confirm with `gh release create --help` that `--notes-file` combines with `--generate-notes`. If it does not, fetch the generated notes with `gh api repos/$GITHUB_REPOSITORY/releases/generate-notes` and concatenate them first.

- [ ] **Step 5: Run `node --test scripts/workflows.test.mjs` and `pnpm check`.** Expected: PASS.

- [ ] **Step 6: Commit**

  `git commit -m "ci: build, smoke-test and draft-release the Windows installer"`

  The workflow's first real run is the PR. Ask the owner before pushing.

### Task 9: Documentation

**Files:**

- Modify: `README.md`, `docs/background-host.md`, `docs/development.md`, `docs/roadmap.md`

- [ ] **Step 1: Write the docs.**
  - README gains an **Install (Windows)** section covering:
    - downloading `Versionstead-Setup-<version>.exe` from Releases;
    - the SmartScreen note;
    - that it is per-user with no admin;
    - what it installs: the tray app, the `versionstead` command on first launch, and opt-in `versionstead service install`;
    - that removing it from "Apps & features" removes the task and the command and keeps data.

    State that the installer is CI-tested but **not yet verified on a real PC**.

  - `docs/background-host.md`: the packaged runtime (`ELECTRON_RUN_AS_NODE`, `run-as-node.cmd`, the cmd-wrapped task action) and the ownership rule for installer hooks.
  - `docs/development.md`:
    - `pnpm dist:win` (Windows only) and `--stage-only`;
    - the release steps: bump `version` in the root, `apps/desktop` and `apps/server` `package.json`, tag `v<version>`, push the tag, check the draft release, publish it by hand;
    - that the PR workflow runs on packaging changes.
  - `docs/roadmap.md`: stage 1 shipped as above; stage 2 is `versionstead update` using `latest.yml`.

- [ ] **Step 2: Run `pnpm check`.** Expected: PASS.

- [ ] **Step 3: Commit**

  `git commit -m "docs: Windows installer, packaged runtime and release steps"`
