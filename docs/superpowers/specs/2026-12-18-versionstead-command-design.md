# A `versionstead` command and one background service for every platform

Status: approved approach (option C, old Windows boot task removed) — 2026-12-18.

## Intent

The owner wants Versionstead's background monitoring to work the way t3code's background service
does:

- the **same commands on Windows, macOS and Linux**;
- **no administrator rights or sudo**, ever, for the normal path.

t3code ships a `t3` command (`t3 install` puts it on PATH; `t3 service install|status|restart|uninstall`
manages a per-user service; `t3 uninstall` removes both). Versionstead should match that as closely as a
source checkout allows.

Today macOS and Linux already have per-user hosts (a LaunchAgent and a `systemd --user` service,
`scripts/background-host.mjs` → `apps/server/src/adapters/background-host.ts`). Windows instead has an
administrator PowerShell script, `scripts/windows-background.ps1`, that registers a boot-time Scheduled
Task under LocalService. The owner chose to **remove that script** and give Windows a t3code-style
sign-in task.

## Goals

1. A `versionstead` command on PATH, installed without admin/sudo, from the source checkout.
2. `versionstead service install|start|stop|restart|status|uninstall` on all three platforms, with the
   same meaning everywhere. macOS and Linux keep their current behavior; `--linger` and
   `--data-dir ABSOLUTE` keep working.
3. Windows gets a per-user Task Scheduler task modeled on t3code's (`renderBootServiceTask`,
   `apps/server/src/cloud/bootService.ts` in t3code):
   - registered for the current user, `LogonType` `InteractiveToken`, `RunLevel` `LeastPrivilege`;
   - starts at the user's sign-in (`LogonTrigger` for that user);
   - restarts after a crash through a repeating `TimeTrigger` (every minute) with
     `MultipleInstancesPolicy` `IgnoreNew` — t3code's workaround because `conhost` hides the exit code,
     so Task Scheduler's restart-on-failure never fires;
   - runs windowless through `%SystemRoot%\System32\conhost.exe --headless`;
   - no execution-time limit, not stopped on battery;
   - registered with `schtasks.exe /Create /XML <file> /TN <name> /F`, the XML written as UTF-16LE with
     a BOM;
   - runs the coordinator exactly as the other hosts do: the pinned Node 24, this checkout's
     `apps/server/dist/bin.js`, `--mode background --host boot-task`, the pinned data directory and the
     built web root (`coordinatorArguments`).
4. `versionstead uninstall` removes the service (if installed) and the command; evidence in the data
   directory is kept.
5. t3code's everyday commands that Versionstead can already back (added by the owner after the first
   draft):
   - `versionstead pair` prints a one-time pairing link for another PC, like `t3 pair`;
   - `versionstead status` shows how other PCs reach this one and whether the service runs, like
     `t3 status`;
   - `versionstead access` prints the browser access code (today's `pnpm run access`).
6. The Windows boot task, its script, its test and its document are removed, and everything that
   points at them says the new thing.

## Non-goals

- `versionstead update`. The owner chose to add it **with the release work**, so it downloads published
  releases and moves the service to them the way `t3 update` does, instead of updating a source
  checkout now.
- t3code's other commands (`doctor`, `serve`, `connect`, `thread`, `workflow`, `theme`, `policy`, …).
  Versionstead has nothing behind them yet. Turning on Network access from the command line (like
  `t3 up --lan`) also stays in the app: it involves address, port and firewall choices.
- Monitoring on Windows after sign-out. Like t3code, the Windows task runs only while the user is signed
  in; the documented advice is to lock the screen instead of signing out.
- Packaging/installers/releases (parked by the owner).
- Changing how Windows credentials are encrypted. They use DPAPI `LocalMachine` scope
  (`apps/server/src/runtime.ts`, `protection: "dpapi-machine"`) so LocalService could read them. Moving to
  `CurrentUser` scope is now possible but needs re-encryption of saved credentials; record it as a
  follow-up in the roadmap, do not do it here.
- Editing shell startup files on macOS/Linux.

## Anti-goals

- Anything that needs admin or sudo on the normal path (`loginctl enable-linger` via `--linger` stays
  optional and is run without sudo, as today).
- A visible console window on Windows.
- A tray **Stop monitoring** or `versionstead service stop` that the one-minute restart silently undoes.
- Two ways to do the same thing: `scripts/background-host.mjs` is replaced, not kept beside the new
  command.

## Constraints

- Every repository rule in `AGENTS.md`: argument arrays and constrained executables for subprocesses,
  timeouts, bounded output, validated paths; never interpolate paths into shell strings; no full paths
  or credentials in routine logs; `pnpm check` passes; shipped-state docs updated; no weakened checks.
- Paths written into the task XML, the launcher files and PATH must be validated; characters that
  cannot be represented safely are refused with a message (the existing LaunchAgent/systemd code
  already refuses such characters — follow it).
- The coordinator's single-owner data-directory lock is unchanged. When the desktop's own coordinator
  already owns the data directory, the host exits cleanly (existing behavior); on Windows the
  one-minute trigger retrying that is acceptable.
- Node 24 is required. The launcher and the service pin the Node 24 executable that ran
  `versionstead install` / `versionstead service install`, as today.

## Approaches considered

- **A. Windows sign-in task added to the existing script, admin boot task kept as an optional extra.**
  Same commands, no admin on the normal path, keeps after-sign-out monitoring on Windows. Not chosen:
  the owner wants t3code's model, which has no after-sign-out mode.
- **B. Same as A but remove the admin boot task.** Closer to t3code, still run as
  `node scripts/background-host.mjs`.
- **C. A real `versionstead` command on PATH, like `t3`, plus B. Chosen** by the owner: "as close as
  possible to t3code", with the boot task removed.

## The design

### The command

- `scripts/versionstead.mjs` is the entry point and replaces `scripts/background-host.mjs`. It parses:
  - `versionstead install` / `versionstead uninstall`
  - `versionstead service <install|start|stop|restart|status|uninstall> [--linger] [--data-dir ABSOLUTE]`
  - `versionstead pair`, `versionstead status`, `versionstead access` (below)
  - `versionstead help` (and usage on bad input, exit code 2).
- Before the command is on PATH it is run as `node scripts/versionstead.mjs …` from the checkout. The
  Settings › Background service setup command shows that form (it works whether or not
  `versionstead install` has run).
- `versionstead install` writes a launcher that runs the pinned Node 24 with this checkout's
  `scripts/versionstead.mjs`, passing all arguments through:
  - **macOS/Linux:** a small executable `sh` script named `versionstead` in `~/.local/bin`, or `~/bin`
    when that exists and `~/.local/bin` does not (t3code's candidates). It refuses to overwrite a
    `versionstead` it did not write. If the folder is not on PATH it prints the one line to add.
  - **Windows:** `versionstead.cmd` in `%LOCALAPPDATA%\Programs\Versionstead\bin` (never inside the data
    directory), and that folder appended to the user's PATH in `HKCU\Environment` without admin,
    preserving the existing value's type (`REG_EXPAND_SZ`) and broadcasting `WM_SETTINGCHANGE`, as
    t3code does. A folder containing `;` is refused.
- `versionstead uninstall` runs `service uninstall` when a service is installed, then removes the
  launcher and the PATH entry it added.
- Rebuilding needs no reinstall; moving the checkout or the Node executable does (say so in the docs).

### `pair`, `status` and `access`

All three talk to the running coordinator found through `readRuntime(resolveDataDir())`, over its
loopback admin API with the runtime's bearer token, exactly as the desktop and `apps/server/src/access.ts`
do. If no coordinator is running they say to start Versionstead (or `versionstead service start`) and
exit 1. Responses are decoded with the existing contracts schemas.

- **`pair`**: `POST /api/application/invitation` with `{}`. On success print the pairing link
  (`parsePairingInvitation(invitation).url`, the same `https://<address>:<port>/#pair=<code>` link the
  app's Create pairing link shows), when it expires (five minutes), and one line saying to paste it into
  Add environment → Remote link on the other PC. If sharing is off, the server's existing message
  ("Enable HTTPS sharing on this PC first.") is shown with how to turn on Network access in the app.
  This explicit owner command, like `access`, is an allowed place to print a one-time secret; it is
  never logged.
- **`status`**: `GET /api/application`. Print:
  - Network access: on with `address:port`, or off;
  - paired clients (count), and how many may start updates;
  - paired PCs this one reads (count);
  - the background service lines from `versionstead service status`.
    No tokens, codes or full paths are printed.
- **`access`**: the behavior of `apps/server/src/access.ts` (origin, or `devOrigin` under `pnpm dev`,
  plus the session access code). `pnpm run access` keeps working by running the same code, so the
  development docs stay valid; it must work under `pnpm dev`, where `apps/server/dist` may not be
  built.

### The Windows service

- Lives in `apps/server/src/adapters/background-host.ts` beside `launchd()` and `systemd()`, using the
  same `HostContext`, `CommandRunner`, `CoordinatorControl`, `installPaths`, `stopForInstall`,
  `afterStart`, `readiness`, `pinnedDataDir` and `HostError`. `runBackgroundHost` accepts `win32`.
- The task name includes the user so two accounts on one PC never collide (t3code:
  `t3code-<domain>-<user>`); the builder picks the exact form.
- The installed task is read back (`schtasks /Query /XML /TN <name>`) to recover the pinned data
  directory, as `agentDataDir`/`unitDataDir` do for the other platforms.
- _(Controller's call after the builder check:)_ the Windows task uses native Windows paths
  (backslashes, `path.win32`) for Node, `bin.js`, the data directory and the web root.
  `coordinatorArguments` (or a Windows sibling) takes the path flavor rather than always using
  `posix`; the read-back compares in the same flavor.
- **Stop must stick.** `service stop` and the tray's Stop monitoring end the coordinator cleanly; the
  minute trigger must not bring it back. It stays stopped until `service start`/`restart`/`install`, or
  until Windows next starts. On macOS/Linux behavior is unchanged. _(Controller's call after the
  builder check:)_
  - The **background-mode coordinator itself records the stop** whenever it shuts down on request
    (`/api/shutdown`), as a marker in the data directory that names the current Windows boot. No new
    flag on `/api/shutdown`; every requested shutdown of a background host counts.
  - On startup in background mode on Windows, the coordinator exits cleanly at once when a marker for
    the current boot exists. A marker from an earlier boot is ignored and removed.
  - The **CLI clears the marker** before it runs the task in `service start`, `restart` and `install`,
    and removes it in `service uninstall`. So `restart` (stop, clear, run) and `install`
    (`stopForInstall`, clear, register, run) are not blocked by their own stop.
  - The tray's **Start monitoring is unchanged**: it starts a session coordinator, exactly as it does
    on macOS/Linux when a host is installed. It does not touch the marker; the sign-in task resumes at
    the next boot or the next `service start`.
- `status` reports installed/not installed, the task state from Task Scheduler, and the existing
  readiness lines.
- If the old LocalService task (`Versionstead Monitoring (<SID>)`) is visible to the user, `service
  install` stops before changing anything and prints the one-time administrator command that removes
  it. If it is not visible, the existing "another coordinator owns the data directory" message covers
  the conflict.

### What changes elsewhere

- **Removed:** `scripts/windows-background.ps1`, `scripts/windows-background.test.ps1`,
  `docs/windows-background.md`, `scripts/background-host.mjs`.
- **Web (`apps/web/src/monitoring-view.ts`):** `backgroundSetup("win32")` shows the new command (no
  administrator PowerShell); `hostLabel("boot-task", "win32")` names the sign-in task; the lifecycle
  advice for Windows no longer mentions access after sign-out; matching tests in
  `monitoring-view.test.ts`. Any other Windows boot-task copy (`connections-settings.tsx`,
  `router.tsx`) follows.
- **Server/desktop messages** that name `scripts/windows-background.ps1` or
  `node scripts/background-host.mjs` (for example `backgroundRestartMessage`, the "On Windows use …"
  error in `runBackgroundHost`) name `versionstead service …` instead.
- **Docs:** `docs/background-host.md` becomes the one "Background service" document for all three
  platforms with the command table, the Windows section (sign-in only, lock instead of sign out, how to
  remove an old boot task once with admin), and verification notes. Update README (platform table and
  links), `docs/roadmap.md` (the Phase 1 goal "Monitoring starts at Windows boot and continues after …
  signing out" changes to the signed-in model; add the DPAPI follow-up), `docs/development.md`,
  `docs/security.md`, `docs/settings-and-connections.md` (Tailscale "Run unattended" only matters while
  signed in now), `docs/architecture.md`, `CONTEXT.md`, `docs/monitoring-implementation.md`,
  `docs/package-manager-checks.md`, `docs/global-tool-updates.md`, `docs/design.md`. Historical dated
  sections stay as written.

## Verification

- Unit tests (node:test, beside the existing `apps/server/test/background-host.test.mjs`):
  - generated task XML: escaping, argument quoting, triggers, principal, settings, UTF-16LE with BOM;
  - every Windows action's command sequence against a stand-in `schtasks`, as the launchd/systemd
    tests do with stand-in `launchctl`/`systemctl`;
  - stop sticks across the minute trigger;
  - launcher contents for `sh` and `.cmd`, refused characters, not overwriting a foreign
    `versionstead`;
  - the PATH edit as a pure function (append once, idempotent, removal removes only our entry, `;`
    refused);
  - CLI parsing and usage errors;
  - `pair`, `status` and `access` against a stand-in coordinator (or a real one on a temporary data
    directory, as `apps/server/test` does): output lines, the "not running" and "sharing off" messages,
    and that no token appears in `status` output.
- CI: a Windows step on `windows-latest`, like the existing Linux systemd smoke, that runs the real
  `versionstead service install`, `status`, `stop`, `start`, `uninstall` against an isolated data
  directory, plus `versionstead install`/`uninstall` for the launcher, with step time limits.
  _(Controller's call after the builder check:)_ CI must prove registration, the XML read-back and
  pinned data directory, `status`, the launcher and PATH round trip, and a clean `uninstall`. It must
  also try to reach a ready coordinator after `/Run`. If the runner's account has no interactive
  session in which an `InteractiveToken` task can start, the step asserts the task state instead and
  says so in its output; reaching "ready" is then proven only by the real run on ISandeshSol below.
  `scripts/workflows.test.mjs` keeps passing (every job and the new step keep time limits).
- A real run on the owner's Windows PC (ISandeshSol) after merge-ready: install the command and the
  service as the signed-in user, sign out and back in, confirm the coordinator starts windowless,
  Stop monitoring sticks, uninstall leaves no task and no PATH entry.

## Left to the builder

- Exact task name format, launcher file contents, and how the stop is made to stick.
- Whether the PATH edit on Windows goes through PowerShell (.NET Registry API) or `reg.exe`, provided
  the value type is preserved and no admin is needed.
- Internal structure of `scripts/versionstead.mjs` (it may import compiled helpers from
  `apps/server/dist`, as `background-host.mjs` does today).
