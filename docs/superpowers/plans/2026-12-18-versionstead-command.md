# `versionstead` Command and Per-User Background Service Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `versionstead` command (install, uninstall, service, pair, status, access) that works the same on
Windows, macOS and Linux without admin or sudo, with Windows moved from the admin LocalService boot task
to a t3code-style per-user sign-in task.

**Architecture:** `scripts/versionstead.mjs` is a thin entry point that parses arguments and dispatches to
compiled modules in `apps/server/dist`. The service logic stays in
`apps/server/src/adapters/background-host.ts`, which gains a `schtasks` branch beside `launchd()` and
`systemd()`. A new `command-launcher.ts` puts the command on PATH; a new `cli.ts` implements `pair` and
`status` over the coordinator's loopback API; a new `stop-marker.ts` makes a Windows stop stick.

**Tech Stack:** Node 24 (ESM, `node:test`), TypeScript 7 (`tsc`), Effect Schema contracts, Windows
`schtasks.exe` / `conhost.exe`, PowerShell for the user PATH, React 19 web (copy only).

**Spec:** `docs/superpowers/specs/2026-12-18-versionstead-command-design.md`

## Global Constraints

- No admin or sudo on any normal path. `--linger` stays optional and runs `loginctl` without sudo.
- Subprocesses: argument arrays only, fixed executable locations (`%SystemRoot%\System32\schtasks.exe`,
  `%SystemRoot%\System32\conhost.exe`; PATH never searched), the existing `runCommand` limits (30 s,
  256 KiB). Never interpolate paths into shell strings.
- Never print tokens, pairing codes or full paths in routine output, except `pair` (the link) and `access`
  (the code), which are explicit owner commands.
- Node 24 is pinned: the launcher and the service run the Node executable that ran the install.
- The Windows task is per user: `LogonTrigger` for the user, `TimeTrigger` repeating `PT1M`,
  `InteractiveToken`, `LeastPrivilege`, `IgnoreNew`, `ExecutionTimeLimit` `PT0S`, no battery stop,
  priority 5, action `%SystemRoot%\System32\conhost.exe --headless <coordinator command>`, XML written as
  UTF-16LE with BOM, registered with `schtasks /Create /XML <file> /TN <name> /F`.
- Windows task name: `Versionstead coordinator (<DOMAIN>-<user>)`.
- The old task is named `Versionstead Monitoring (<SID>)`.
- Windows launcher folder: `%LOCALAPPDATA%\Programs\Versionstead\bin`, never inside the data directory.
- macOS/Linux launcher folder: `~/.local/bin`, or `~/bin` when it exists and `~/.local/bin` does not.
- A stop of the Windows background host lasts until `versionstead service start|restart|install` or the
  next Windows boot. macOS/Linux behavior is unchanged.
- The tray's Start monitoring is unchanged on every platform.
- `pnpm check` passes; `scripts/workflows.test.mjs` passes (every job and new step has `timeout-minutes`).
- Historical dated sections in docs and everything under `docs/superpowers/` stay as written.

## Review Focus

1. Windows paths with spaces or non-ASCII letters (a user named `Zoë Ann`, a checkout under
   `D:\My Code`): the task XML, its read-back and the `.cmd` launcher keep them exact; `"`, `%` and
   control characters are refused with a message. → Task 1 and Task 4 tests.
2. Running `service install` or `versionstead install` twice: the task is replaced, PATH holds the folder
   once, and a `versionstead` launcher that is not ours is never overwritten. → Task 3 and Task 4 tests.
3. `pair`/`status` with no coordinator running, or with Network access off: one clear line, exit 1, no
   stack trace. → Task 5 tests.
4. Stop on Windows, then the one-minute trigger fires: the coordinator exits at once and stays stopped;
   after a reboot (different boot time) it runs. → Task 2 tests.
5. On Windows the desktop's own coordinator already owns the data directory: install reports the existing
   "desktop's own coordinator" message, and each minute's retry exits cleanly with code 0. → Task 3 test
   (install path) and the existing `bin.ts` conflict branch, unchanged.

---

### Task 1: Platform-aware coordinator command and the Windows task XML

**Files:**

- Modify: `apps/server/src/adapters/background-host.ts` (`coordinatorArguments`, new exports below)
- Test: `apps/server/test/background-host.test.mjs`

**Interfaces:**

- Produces:
  - `coordinatorArguments(paths: HostPaths, path?: typeof posix | typeof win32): string[]` — default
    `posix`, so macOS/Linux output is byte-for-byte unchanged.
  - `WINDOWS_TASK_PREFIX = "Versionstead coordinator"`, `OLD_WINDOWS_TASK_PREFIX = "Versionstead Monitoring ("`.
  - `windowsTaskName(domain: string, user: string): string` → `Versionstead coordinator (<domain>-<user>)`;
    throws `HostError` for characters Task Scheduler cannot name (`\ / : * ? " < > |`, control chars).
  - `windowsTask(paths: HostPaths, options: { userId: string; conhost: string }): string` — the XML text.
    Paths must be `win32.isAbsolute`; `"`, `%` and control characters throw `HostError`.
  - `taskDataDir(xml: string): string | null` — the `--data-dir` value, undoing exactly the XML escaping.
  - `encodeTaskXml(xml: string): Buffer` — UTF-16LE with BOM `FF FE`.

- [ ] **Step 1: Write the failing tests**

```js
const winPaths = {
  node: "C:\\Program Files\\nodejs\\node.exe",
  workspace: "D:\\My Code\\versionstead",
  dataDir: "C:\\Users\\Zoë Ann\\AppData\\Local\\Versionstead",
};
test("Windows coordinator command uses backslash paths", () => {
  assert.deepEqual(coordinatorArguments(winPaths, win32).slice(1, 4), [
    "D:\\My Code\\versionstead\\apps\\server\\dist\\bin.js",
    "--data-dir",
    winPaths.dataDir,
  ]);
  assert.equal(
    coordinatorArguments(paths)[1],
    "/home/owner/My Projects/versionstead/apps/server/dist/bin.js",
  );
});
test("the Windows task runs headless as the user, restarts every minute, and reads back its data directory", () => {
  const xml = windowsTask(winPaths, {
    userId: "DESK\\Zoë Ann",
    conhost: "C:\\Windows\\System32\\conhost.exe",
  });
  for (const part of [
    "<LogonTrigger>",
    "<Interval>PT1M</Interval>",
    "<LogonType>InteractiveToken</LogonType>",
    "<RunLevel>LeastPrivilege</RunLevel>",
    "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "<Priority>5</Priority>",
    "<Command>C:\\Windows\\System32\\conhost.exe</Command>",
    "<UserId>DESK\\Zoë Ann</UserId>",
  ])
    assert.ok(xml.includes(part), part);
  assert.match(
    xml,
    /<Arguments>--headless "C:\\Program Files\\nodejs\\node.exe" "D:\\My Code\\versionstead\\apps\\server\\dist\\bin.js" --data-dir /,
  );
  assert.equal(taskDataDir(xml), winPaths.dataDir);
  assert.equal(
    taskDataDir(windowsTask({ ...winPaths, dataDir: "C:\\a&b<c>" }, { userId: "u", conhost: "c" })),
    "C:\\a&b<c>",
  );
  assert.deepEqual([...encodeTaskXml("<T/>").subarray(0, 4)], [0xff, 0xfe, 0x3c, 0x00]);
});
test("the Windows task refuses paths it cannot quote", () => {
  for (const dataDir of ['C:\\a"b', "C:\\100%", "C:\\a\nb", "relative"])
    assert.throws(
      () => windowsTask({ ...winPaths, dataDir }, { userId: "u", conhost: "c" }),
      HostError,
    );
  assert.equal(windowsTaskName("DESK", "Zoë Ann"), "Versionstead coordinator (DESK-Zoë Ann)");
  assert.throws(() => windowsTaskName("DESK", "a/b"), HostError);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/background-host.test.mjs`
Expected: FAIL — `windowsTask` is not exported.

- [ ] **Step 3: Implement the exports above in `background-host.ts`**

Quote each Windows argument that contains a space with `"`; the existing `xml()` escaper is reused for
the XML. Keep every existing export's behavior.

- [ ] **Step 4: Run the tests; all background-host tests pass**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/background-host.test.mjs`
Expected: PASS (existing systemd/launchd tests unchanged).

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/adapters/background-host.ts apps/server/test/background-host.test.mjs
git commit -m "feat(server): Windows per-user task definition for the background host"
```

### Task 2: A stop that sticks on Windows

**Files:**

- Create: `apps/server/src/stop-marker.ts`
- Modify: `apps/server/src/bin.ts` (startup check before the lock; record on `/api/shutdown`)
- Test: `apps/server/test/stop-marker.test.mjs`

**Interfaces:**

- Produces (all in `stop-marker.ts`):
  - `STOP_MARKER = "stopped.json"`, content `{"boot": <seconds>}`.
  - `bootTime(now?: number, uptimeSeconds?: number): number` → `Math.round(now / 1000 - uptimeSeconds)`
    (defaults `Date.now()`, `os.uptime()`).
  - `recordStop(dataDir: string, boot: number): Promise<void>`.
  - `stoppedThisBoot(dataDir: string, boot: number): Promise<boolean>` — true when the marker's boot is
    within 120 s of `boot`; a marker from another boot, or unreadable, is removed and returns false.
  - `clearStop(dataDir: string): Promise<void>` — missing file is fine.
  - `stickyStop(options: { platform: NodeJS.Platform; mode: string; host: string }): boolean` → true only
    for `win32` + `background` + `boot-task`.

- [ ] **Step 1: Write the failing tests**

```js
test("a recorded stop holds for the same boot only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vs-stop-"));
  await recordStop(dir, 1_000_000);
  assert.equal(await stoppedThisBoot(dir, 1_000_060), true);
  assert.equal(await stoppedThisBoot(dir, 1_500_000), false);
  assert.equal(existsSync(join(dir, STOP_MARKER)), false); // the other boot's marker is removed
  await recordStop(dir, 5);
  await clearStop(dir);
  await clearStop(dir);
  assert.equal(await stoppedThisBoot(dir, 5), false);
});
test("only the Windows background host keeps its stop", () => {
  assert.equal(stickyStop({ platform: "win32", mode: "background", host: "boot-task" }), true);
  for (const o of [
    { platform: "linux", mode: "background", host: "boot-task" },
    { platform: "win32", mode: "interactive", host: "session" },
  ])
    assert.equal(stickyStop(o), false);
  assert.equal(bootTime(10_000_000, 400), 9_600);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/stop-marker.test.mjs`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `stop-marker.ts`, then wire `bin.ts`**

In `bin.ts`, after resolving `dataDir` and before `acquireCoordinatorLock`: when `stickyStop(...)` and
`await stoppedThisBoot(dataDir, bootTime())`, print
`This background host was stopped; it starts again with versionstead service start or after Windows restarts.`
to stderr and exit with code 0 without taking the lock. In `onShutdown`, when `stickyStop(...)`, `await
recordStop(dataDir, bootTime())` before `stop()` (a failed write is ignored). Signals (`SIGINT`/`SIGTERM`)
do not record a stop.

- [ ] **Step 4: Run the tests**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/stop-marker.test.mjs apps/server/test/server.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/stop-marker.ts apps/server/src/bin.ts apps/server/test/stop-marker.test.mjs
git commit -m "feat(server): a stopped Windows background host stays stopped until started or reboot"
```

### Task 3: `schtasks` actions in `runBackgroundHost`

**Files:**

- Modify: `apps/server/src/adapters/background-host.ts` (`HostContext`, path helpers, new `schtasks()`,
  `runBackgroundHost`)
- Test: `apps/server/test/background-host.test.mjs` (replace "Windows is pointed at its own boot-task script")

**Interfaces:**

- Consumes: Task 1 exports; Task 2 `clearStop`.
- Produces:
  - `HostContext` gains `domain?: string` (Windows `USERDOMAIN`), `systemRoot?: string` (default
    `C:\Windows`), and `tools.schtasks?` / `tools.conhost?` / `tools.whoami?` for tests.
  - `runBackgroundHost(action, context)` accepts `win32`; unsupported platforms throw
    `HostError("versionstead service supports Windows, macOS and Linux.")`.
  - Shared helpers (`requireBuild`, `installedHost`, `pinnedDataDir`, `absolute`) use `win32` path
    functions when `context.platform === "win32"`; `installedHost` gains a variant that takes the
    definition text (Windows reads `schtasks /Query /XML /TN <name>` stdout; a non-zero exit means not
    installed).

Behavior and exact owner-facing lines (Windows):

- `install`: read the user's SID with `%SystemRoot%\System32\whoami.exe /user /fo csv /nh` (as
  `createDataDirectory` in `runtime.ts` does), then refuse if `schtasks /Query /TN "Versionstead Monitoring (<SID>)"`
  exits 0 (listing every task could exceed the 256 KiB output bound):
  `An older Versionstead boot task is installed. Remove it once from an administrator PowerShell with: schtasks /Delete /TN "<that name>" /F. Then run versionstead service install again.`
  Otherwise `requireBuild`, `stopForInstall`, write the XML (`encodeTaskXml`) to a temp file, `/Create /XML
  <file> /TN <name> /F`, delete the temp file, `clearStop`, `/Run /TN <name>`, `afterStart(..., true)`, then
  `Versionstead sign-in task installed. It starts when you sign in and stops when you sign out.`
- `start`/`restart`: (`restart` first `tryStop`) `clearStop`, `/Run`, `afterStart(..., false)`, then
  `The sign-in task is running.`
- `stop`: `tryStop` (the coordinator records the stop itself), `/End /TN <name>`, then
  `Stopped. The sign-in task stays installed and starts again after Windows restarts, or with versionstead service start.`
- `status`: `Sign-in task: installed|not installed`, `Task Scheduler: <Status column of /Query /FO CSV /NH /TN <name>>`, then `readiness`.
- `uninstall`: `tryStop`, `/End`, `/Delete /TN <name> /F`, `clearStop`, then
  `Sign-in task removed. Evidence in the data directory is kept.`
- Not installed: as launchd/systemd (`Run install first.`; uninstall prints `The background host is not installed.`).

- [ ] **Step 1: Write the failing tests**

Model them on the existing launchd/systemd fixture tests with a stand-in runner that records calls and
answers `schtasks`:

- `"schtasks: install registers the task for this user, clears a stop and waits for the host"` — calls
  include `/Create /XML <tmp> /TN Versionstead coordinator (DESK-owner) /F` then `/Run`; the temp XML file
  is gone afterwards; `stopped.json` in the data directory is gone; output ends with the installed line.
- `"schtasks: install refuses while the old boot task exists"` — the stand-in `whoami` answers
  `"desk\owner","S-1-5-21-1"` and `/Query /TN Versionstead Monitoring (S-1-5-21-1)` exits 0; rejects with `/schtasks \/Delete \/TN "Versionstead Monitoring \(S-1-5-21-1\)" \/F/`; no `/Create` call.
- `"schtasks: running install twice replaces the task"` — second install calls `/Create ... /F` again and
  succeeds.
- `"schtasks: stop ends the task and leaves it installed; start clears the stop and runs it"`.
- `"schtasks: status and uninstall read the pinned data directory back from Task Scheduler"` — `/Query /XML`
  stdout is a `windowsTask(...)` string; a `--data-dir` that differs is refused with `/installed for a different data directory/`.
- `"schtasks: the desktop's own coordinator owning the data directory is reported"` — `ready()` returns
  `"other"`; install rejects with `/desktop's own coordinator/`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/background-host.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement `schtasks()` and route `win32` to it**

- [ ] **Step 4: Run the tests**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/background-host.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/adapters/background-host.ts apps/server/test/background-host.test.mjs
git commit -m "feat(server): versionstead service on Windows through a per-user sign-in task"
```

### Task 4: Putting the command on PATH

**Files:**

- Create: `apps/server/src/adapters/command-launcher.ts`
- Test: `apps/server/test/command-launcher.test.mjs`

**Interfaces:**

- Consumes: `runPowerShell` from `apps/server/src/runtime.ts`, `HostError` from Task 3's module.
- Produces:
  - `LAUNCHER_MARK = "versionstead launcher"` (a comment line in both launchers, used to recognize ours).
  - `posixLauncher(node: string, entry: string): string` →
    `#!/bin/sh\n# versionstead launcher\nexec '<node>' '<entry>' "$@"\n`; refuses `'` and control chars.
  - `windowsLauncher(node: string, entry: string): string` →
    `@echo off\r\nrem versionstead launcher\r\n"<node>" "<entry>" %*\r\n`; refuses `"`, `%`, control chars.
  - `launcherFolder(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean): string`.
  - `withPathEntry(value: string, folder: string): string` and `withoutPathEntry(value: string, folder: string): string`
    — `;`-separated, case-insensitive, ignore a trailing `\`, never duplicate, keep every other entry
    as written; a folder containing `;` throws `HostError`.
  - `installCommand(context: LauncherContext): Promise<void>` and `uninstallCommand(context: LauncherContext): Promise<void>`
    where `LauncherContext = { platform; home; env; node; entry; out(line: string): void; userPath?: { read(): Promise<string>; write(value: string): Promise<void> } }`.
    Windows uses `userPath` (default: PowerShell over `HKCU\Environment` `Path`, keeping `REG_EXPAND_SZ`,
    then `WM_SETTINGCHANGE`); macOS/Linux never touch shell files.

Owner-facing lines: `versionstead is installed at <folder>.`; when the folder is not on `PATH`
(macOS/Linux): `Add it to your PATH: export PATH="<folder>:$PATH"`; Windows: `Open a new terminal to use
versionstead.`; refusing a foreign file: `Another versionstead command is already at <folder>; it was left
unchanged.`; uninstall: `versionstead command removed.`

- [ ] **Step 1: Write the failing tests**

```js
test("launchers run the pinned Node with this checkout and are recognizably ours", () => {
  assert.equal(
    posixLauncher("/usr/bin/node", "/home/o/vs/scripts/versionstead.mjs"),
    "#!/bin/sh\n# versionstead launcher\nexec '/usr/bin/node' '/home/o/vs/scripts/versionstead.mjs' \"$@\"\n",
  );
  assert.equal(
    windowsLauncher(
      "C:\\Program Files\\nodejs\\node.exe",
      "D:\\My Code\\vs\\scripts\\versionstead.mjs",
    ),
    '@echo off\r\nrem versionstead launcher\r\n"C:\\Program Files\\nodejs\\node.exe" "D:\\My Code\\vs\\scripts\\versionstead.mjs" %*\r\n',
  );
  assert.throws(() => windowsLauncher("C:\\100%\\node.exe", "x"), HostError);
  assert.throws(() => posixLauncher("/it's/node", "x"), HostError);
});
test("PATH gains the folder once and loses only it", () => {
  const f = "C:\\Users\\o\\AppData\\Local\\Programs\\Versionstead\\bin";
  assert.equal(withPathEntry("C:\\a;%USERPROFILE%\\b", f), `C:\\a;%USERPROFILE%\\b;${f}`);
  assert.equal(withPathEntry(`C:\\a;${f.toLowerCase()}\\`, f), `C:\\a;${f.toLowerCase()}\\`);
  assert.equal(withoutPathEntry(`C:\\a;${f};C:\\b`, f), "C:\\a;C:\\b");
  assert.throws(() => withPathEntry("C:\\a", "C:\\x;y"), HostError);
});
test("launcher folder follows t3code's candidates", () => {
  assert.equal(
    launcherFolder("linux", "/h", {}, () => false),
    "/h/.local/bin",
  );
  assert.equal(
    launcherFolder("linux", "/h", {}, (p) => p === "/h/bin"),
    "/h/bin",
  );
  assert.equal(
    launcherFolder(
      "win32",
      "C:\\Users\\o",
      { LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local" },
      () => false,
    ),
    "C:\\Users\\o\\AppData\\Local\\Programs\\Versionstead\\bin",
  );
});
test("install twice keeps one launcher and one PATH entry; a foreign versionstead is left alone", async () => {
  /* temp home, fake userPath */
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/command-launcher.test.mjs`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `command-launcher.ts`** (`chmod 0o755` for the POSIX launcher).

- [ ] **Step 4: Run the tests**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/command-launcher.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/adapters/command-launcher.ts apps/server/test/command-launcher.test.mjs
git commit -m "feat(server): put the versionstead command on PATH without admin"
```

### Task 5: The `versionstead` entry point with `pair`, `status` and `access`

**Files:**

- Create: `scripts/versionstead.mjs`, `apps/server/src/cli.ts`
- Delete: `scripts/background-host.mjs`
- Test: `apps/server/test/cli.test.mjs`

**Interfaces:**

- Consumes: `runBackgroundHost`, `hostActions`, `HostError`, `runCommand` (Tasks 1–3); `installCommand`,
  `uninstallCommand` (Task 4); `readRuntime`, `resolveDataDir`; `decodeInvitation`,
  `decodeApplicationSnapshot`, `parsePairingInvitation` from `@versionstead/contracts/application`.
- Produces (in `cli.ts`):
  - `parseCommand(argv: string[]): { kind: "install" | "uninstall" | "pair" | "status" | "access" | "help" } | { kind: "service"; action: HostAction; linger: boolean; dataDir?: string } | { kind: "usage"; message: string }`.
  - `USAGE` — the help text listing every command.
  - `pairCommand(context: CliContext): Promise<number>` and `statusCommand(context: CliContext): Promise<number>`
    returning the exit code, with `CliContext = { dataDir: string; out(line: string): void; err(line: string): void; fetch?: typeof fetch; service?: () => Promise<void> }`.

Exact lines:

- No coordinator (both): `Versionstead is not running. Open the app or run versionstead service start.` (exit 1)
- `pair` success:
  `Pairing link, valid until <HH:MM> (5 minutes):` / `<link>` / `Paste it into Add environment → Remote link on the other PC.`
- `pair` with sharing off: the server's message, then
  `Turn on Network access in Settings › Connections first.` (exit 1)
- `status`: `Network access: on at <address>:<port>` or `Network access: off`;
  `Paired clients: <n> (<m> may start updates)`; `PCs this one reads: <k>`; then the service status
  lines (`context.service`).

`scripts/versionstead.mjs`: keep `background-host.mjs`'s guards (Node 24 with `node:sqlite`, built
`apps/server/dist`, absolute `--data-dir`, install pins `resolveDataDir()`), dispatch by `parseCommand`;
usage → stderr, exit 2. `access` runs `await import("../apps/server/src/access.ts")` (no build needed, so it
works under `pnpm dev`); the root `access` script in `package.json` stays `node apps/server/src/access.ts`.
`versionstead uninstall` runs `service uninstall` first when a service is installed, then `uninstallCommand`.

- [ ] **Step 1: Write the failing tests** — `parseCommand` for every command, `service` with
      `--linger`/`--data-dir`, and bad input → `usage`; `pairCommand`/`statusCommand` against a stand-in
      `fetch` and a temp data directory holding a `runtime.json` (via `writeRuntime`): success lines, the
      not-running line (no runtime), sharing off (`/api/application/invitation` answers 400 with the server
      message), and `assert.doesNotMatch(output, new RegExp(token))` for `status`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/cli.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement `cli.ts` and `scripts/versionstead.mjs`; delete `scripts/background-host.mjs`**

- [ ] **Step 4: Run the tests and the entry point**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/cli.test.mjs && node scripts/versionstead.mjs help && node scripts/versionstead.mjs bogus; echo $?`
Expected: PASS; help prints `USAGE`; `bogus` prints usage and exits `2`.

- [ ] **Step 5: Commit**

```bash
git add scripts/versionstead.mjs apps/server/src/cli.ts apps/server/test/cli.test.mjs
git rm scripts/background-host.mjs
git commit -m "feat: versionstead command with service, pair, status and access"
```

### Task 6: Remove the admin boot task and update the app's copy

**Files:**

- Delete: `scripts/windows-background.ps1`, `scripts/windows-background.test.ps1`, `docs/windows-background.md`
- Modify: `apps/web/src/monitoring-view.ts` (`backgroundSetup`, `hostLabel`, lifecycle advice, `posixSetup`),
  `apps/web/src/monitoring-view.test.ts`, `apps/desktop/src/coordinator.ts`
  (`backgroundRestartMessage`, `stopMonitoringDetail`), `apps/desktop/test/reliability.test.mjs`, and any
  other reference found by `git grep -n -E "windows-background|background-host\.mjs|Windows boot (task|host)"`
  outside `docs/` and `docs/superpowers/`.

Exact copy:

- `posixSetup` and the Windows command become `node scripts/versionstead.mjs service install`
  (Linux keeps ` --linger`).
- `backgroundSetup("win32")`: summary `Windows sign-in task setup`; intro
  `From the Versionstead project folder, after pnpm build, run this with Node.js 24:`; label
  `Copy Windows sign-in task setup command`; note
  `The task runs while you are signed in, without a window. Lock the screen instead of signing out to keep monitoring.`
- `hostLabel("boot-task", "win32")` → `Windows sign-in task`.
- Windows lifecycle advice → `Install the Windows sign-in task to start monitoring when you sign in.`
- `backgroundRestartMessage(platform)` for win32, darwin and linux →
  `Restart this coordinator with versionstead service restart.`
- `stopMonitoringDetail("boot-task", "win32")` →
  `The Windows sign-in task stays installed and starts again after Windows restarts, or with versionstead service start.`
- Any remaining Windows boot-task wording in `lifecycleRows`/`router.tsx`/`connections-settings.tsx`
  describes the sign-in task (runs while signed in).

- [ ] **Step 1: Update the tests to the copy above** (`monitoring-view.test.ts`, `reliability.test.mjs`).
- [ ] **Step 2: Run them; they fail.** Run: `pnpm test` — Expected: the updated assertions FAIL.
- [ ] **Step 3: Change the code and delete the three files.**
- [ ] **Step 4: Run** `pnpm check` — Expected: exit 0, and
      `git grep -n -E "windows-background|background-host\.mjs" -- ':!docs'` prints nothing.
- [ ] **Step 5: Commit**

```bash
git add -A apps scripts docs/windows-background.md
git commit -m "feat: Windows uses the per-user sign-in task; remove the admin boot task"
```

### Task 7: Windows CI smoke for the real task and launcher

**Files:**

- Modify: `.github/workflows/ci.yml`, `apps/server/test/background-host.test.mjs`,
  `apps/server/test/command-launcher.test.mjs`

**Interfaces:**

- Consumes: Tasks 3–4.

- [ ] **Step 1: Add opt-in real tests**, skipped unless `process.platform === "win32"` and
      `VERSIONSTEAD_SCHTASKS_SMOKE === "1"` (same pattern as the systemd smoke):
  - `"schtasks: install, status, stop, start and uninstall manage a real sign-in task"` on a `mkdtemp`
    data directory with the real `runCommand`. It asserts `/Create` succeeded, `taskDataDir` of
    `/Query /XML` equals the data directory, `status` prints `Sign-in task: installed`, and `uninstall`
    leaves `/Query /TN` failing. It then waits up to 45 s for `ready()`; if the coordinator never
    answers, it logs `Task registered; this runner gives InteractiveToken tasks no session, so start was not proven.`
    and passes on the task state alone.
  - `"launcher: install and uninstall round-trip on a real user PATH"`, using a `mkdtemp` home and a fake
    `LOCALAPPDATA`, with the real PowerShell `userPath`. It restores the original `Path` value in `finally`.
- [ ] **Step 2: Add the CI step** after `pnpm check` in the `os` job:

```yaml
- name: Windows sign-in task smoke
  if: runner.os == 'Windows'
  timeout-minutes: 5
  shell: bash
  run: VERSIONSTEAD_SCHTASKS_SMOKE=1 node --test apps/server/test/background-host.test.mjs apps/server/test/command-launcher.test.mjs
```

- [ ] **Step 3: Run** `node --test scripts/workflows.test.mjs && pnpm check` — Expected: PASS (the smoke
      tests are skipped locally).
- [ ] **Step 4: Commit**

```bash
git add .github/workflows/ci.yml apps/server/test/background-host.test.mjs apps/server/test/command-launcher.test.mjs
git commit -m "ci: smoke the real Windows sign-in task and launcher"
```

### Task 8: Documentation

**Files:**

- Modify: `docs/background-host.md` (becomes "Background service" for all three platforms), `README.md`,
  `docs/roadmap.md`, `docs/development.md`, `docs/security.md`, `docs/settings-and-connections.md`,
  `docs/architecture.md`, `CONTEXT.md`, `docs/monitoring-implementation.md`,
  `docs/package-manager-checks.md`, `docs/global-tool-updates.md`, `docs/design.md`

Content requirements:

- `docs/background-host.md`:
  - A command table:
    - `versionstead install`, `uninstall`;
    - `service install|start|stop|restart|status|uninstall` with `--linger` and `--data-dir`;
    - `pair`, `status`, `access`.
  - First-time use as `node scripts/versionstead.mjs install`.
  - The Windows section:
    - sign-in task, no window, restarts within a minute;
    - stops at sign-out, so lock the screen instead;
    - a stop lasts until `service start` or a Windows restart;
    - how to remove an old boot task once with admin (`schtasks /Delete /TN "Versionstead Monitoring (<SID>)" /F`).
  - Note that `update` arrives with releases.
- `README.md`: the platform table rows and links that named the Windows boot task.
- `docs/roadmap.md`:
  - the Phase 1 line "Monitoring starts at Windows boot and continues after closing Electron and signing
    out" changes to the signed-in model;
  - add follow-ups: DPAPI `CurrentUser` scope for Windows credentials, and `versionstead update` with
    releases.
- `docs/development.md`: `pnpm run access` stays; mention `versionstead access`, and that
  `node scripts/versionstead.mjs` replaces `scripts/background-host.mjs`.
- `docs/settings-and-connections.md`: Tailscale "Run unattended" and sign-out advice reflect sign-in-only
  Windows monitoring; mention `versionstead pair` beside Create pairing link.
- Other files: replace references to `windows-background.ps1`, `docs/windows-background.md` and
  `scripts/background-host.mjs`; leave dated historical sections.

- [ ] **Step 1: Edit the docs.**
- [ ] **Step 2: Verify** with
      `git grep -n -E "windows-background|background-host\.mjs|Windows boot (task|host)" -- ':!docs/superpowers'`.
      Expected: only dated historical lines, each left on purpose.
- [ ] **Step 3: Run** `pnpm fmt:check`. Expected: no format issues.
- [ ] **Step 4: Commit**

```bash
git add README.md CONTEXT.md docs
git commit -m "docs: one background service and the versionstead command on every platform"
```
