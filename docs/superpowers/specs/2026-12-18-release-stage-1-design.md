# Release stage 1: a Windows installer anyone can use

Status: approach A approved (electron-builder, NSIS); design written 2026-12-18 for owner review.

## Intent

Versionstead runs only from a checkout today: clone the repo, install Node 24 and pnpm, `pnpm build`,
`pnpm desktop`. The owner wants other people, not only themself, to use it. Stage 1 makes the first
real release: a Windows installer, built by CI and attached to a **draft** GitHub release that the owner
tests and publishes. It follows how t3code ships its desktop app (electron-builder NSIS installer, the
app's backend on Electron's own Node, a command on PATH pointing at the installed app). Stage 2 adds
`versionstead update` on top of the same release files.

## Goals

1. A person who has never seen the repo downloads `Versionstead-Setup-<version>.exe` from a GitHub
   release, runs it without admin rights, and gets a working Versionstead: Start menu entry, tray app,
   coordinator, the web UI — with no Node, pnpm or Git installed.
2. On a fresh install's first launch the app puts `versionstead` on PATH (per-user, as
   `versionstead install` does today). Removing it in Settings sticks across launches.
3. Background monitoring stays opt-in: Settings › Background service shows `versionstead service
   install` with a Copy button; the sign-in task it creates runs the coordinator from the installed app.
4. Uninstalling from "Apps & features" also removes the sign-in task and the PATH entry, and keeps the
   monitoring data (as `versionstead uninstall` does today).
5. Installing a newer version over an older one keeps the sign-in task, the command and the data, and
   leaves the background host running again if it was running before.
6. The owner pushes a tag `v<version>`; CI builds, smoke-tests and attaches the installer (and its
   SHA-256) to a draft release with generated notes. The owner publishes by hand.

## Non-goals (this stage)

- macOS and Linux installers.
- Code signing. The installer is unsigned; SmartScreen shows "Windows protected your PC" and the person
  clicks _More info → Run anyway_. The release notes say so.
- Self-update and `versionstead update` (stage 2). Stage 1 must not block it: electron-builder's
  `latest.yml` is produced and attached to the release so stage 2 can read it.
- Nightly, preview or other channels. One stable train from tags.
- A command-line-only build (t3code's SEA archive).
- Machine-wide (all users) installs.

## Anti-goals

- Anything that needs admin or elevation at install, first launch, upgrade or uninstall.
- An uninstall or upgrade that leaves a sign-in task pointing at a missing or old executable, or that
  deletes the owner's monitoring data.
- Breaking the checkout workflow (`pnpm desktop`, `node scripts/versionstead.mjs`, CI) that development
  and the existing docs rely on.
- Claiming in README that the installer works on hardware before it has been run on a real PC.

## Constraints

- Repository rules (AGENTS.md): argument arrays and fixed executables for subprocesses, no paths or
  secrets in routine logs, validate at boundaries, no new runtime dependencies without need, don't
  weaken checks, keep README as shipped state.
- Verified: Electron 44.5.1 (pinned) runs Node 24.21.0 under `ELECTRON_RUN_AS_NODE=1`, and `node:sqlite`
  opens a database there. The coordinator's Node 24 requirement is met by the app itself.
- `scripts/workflows.test.mjs` refuses any `write` permission in workflows. Creating a release needs
  `contents: write`. The guard changes to allow exactly `contents: write` on the release job of the
  release workflow and nothing else; every other rule (pinned actions, `persist-credentials: false`,
  timeouts, no `pull_request_target`) applies to the new workflow unchanged.
- Per-user install location: electron-builder's per-user NSIS default
  (`%LOCALAPPDATA%\Programs\<name>`), never Program Files.
- The data directory is unchanged (`resolveDataDir()`), so a checkout and an installed copy see the same
  data; the existing coordinator lock keeps one writer.

## Approaches considered

- **A. electron-builder with an NSIS installer (chosen).** One config gives a per-user Setup `.exe`,
  an "Apps & features" entry, an uninstall hook, and the `latest.yml` stage 2's updater reads. Costs one
  build-time dependency and a staging step, because electron-builder does not package pnpm workspace
  symlinks; t3code stages the same way.
- **B. Electron Forge with Squirrel.Windows.** Per-user with a built-in updater, but no installer
  wizard, uninstall cleanup through Squirrel startup events, and an update format unlike t3code's.
- **C. A zip plus a PowerShell install script.** No packaging dependency, but shortcuts, the
  "Apps & features" entry and the uninstaller would all be hand-written, and it looks less trustworthy
  to strangers.

## Design

### 1. Packaged layout

A build script stages a self-contained folder that mirrors the repository layout the code already
expects, so relative paths keep working:

```
<stage>/
  package.json            name, version, main -> apps/desktop/dist/main.js
  scripts/versionstead.mjs
  apps/desktop/dist/…     Electron main, preload
  apps/server/dist/…      coordinator (bin.js) and adapters
  apps/web/dist/…         built web UI
  packages/contracts/dist/…
  node_modules/…          production dependencies only, real folders (no workspace symlinks)
```

`apps/server/src/bin.ts` (`../../web/dist/`), `apps/desktop/src/coordinator.ts`
(`../../server/dist/bin.js`) and `background-host.ts` (`<workspace>/apps/server/dist/bin.js`,
`<workspace>/apps/web/dist`) then resolve inside the installed app unchanged. The coordinator, its
worker threads and the web files are read as ordinary files, not from an asar archive (worker threads
and `node:sqlite` are not to depend on asar support); whether the rest is asar-packed is the builder's
call.

### 2. Running on Electron's Node

One notion, used everywhere a coordinator or the command is started: a **runtime** is either a plain
Node 24 executable (checkout) or the installed Electron executable plus `ELECTRON_RUN_AS_NODE=1`
(packaged). Detection: `app.isPackaged` in the Electron main process; `process.versions.electron` in a
process already running as Node.

- **Desktop → coordinator** (`apps/desktop/src/coordinator.ts`): when packaged, skip the Node search
  (`nodeExecutable()`) and spawn `process.execPath` with `ELECTRON_RUN_AS_NODE=1` in the child's
  environment. Unpackaged behavior is unchanged.
- **The `versionstead` command** (`command-launcher.ts`): the Windows `.cmd` launcher gains
  `set "ELECTRON_RUN_AS_NODE=1"` when its executable is Electron, then runs
  `"<Versionstead.exe>" "<install>\scripts\versionstead.mjs" %*` as today. The existing refusals (`"`,
  `%`, control characters) apply to both paths.
- **The sign-in task** (`background-host.ts`, `schtasks`): Task Scheduler cannot set environment
  variables, so for an Electron runtime the action runs the coordinator through a small fixed launcher
  file the installed app ships (for example `<install>\resources\coordinator.cmd`, which sets
  `ELECTRON_RUN_AS_NODE=1` and runs the installed exe on `bin.js` with the task's arguments), still under
  `conhost.exe --headless`. The task XML keeps pinning the data directory, so `taskDataDir` and every
  later action work as today. The plain-Node action is unchanged.
- **`scripts/versionstead.mjs`**: its Node 24 + `node:sqlite` and built-files guards accept the
  Electron runtime (24.21 satisfies them); `install` and `service install` pass the right runtime to
  `installCommand`/`runBackgroundHost`.

### 3. First launch and Settings

- **Command on PATH** (installed app only; a checkout keeps `node scripts/versionstead.mjs install`):
  the desktop keeps one setting, _command wanted_ (default on for a fresh install — no launcher present
  and no desktop settings yet, t3code's rule — off once removed in Settings). On every launch, if the
  command is wanted and the launcher is missing or not ours for this install, the app runs the same
  `installCommand` the CLI uses. Settings shows whether it is installed, with Install/Remove; Remove
  turns the setting off, so removal sticks.
- _Why on every launch (builder-check finding):_ the launcher folder `launcherFolder()` returns,
  `%LOCALAPPDATA%\Programs\Versionstead\bin`, sits inside electron-builder's per-user install folder
  `%LOCALAPPDATA%\Programs\Versionstead`, which an upgrade's old uninstaller deletes. The folder stays
  where it is (it is already on existing users' PATH); the app writes the launcher back on its next
  launch, and the installer launches the app when it finishes.
- **Background service**: Settings › Background service shows `versionstead service install` (and the
  matching restart/stop advice) when the coordinator runs from an installed app, and keeps showing
  `node scripts/versionstead.mjs service install` for a checkout. The coordinator reports which it is
  (packaged or checkout) in its runtime/status so the web UI picks the right text.

### 4. Uninstall and upgrade (NSIS hooks)

Both hooks act only on what belongs to **this install**: a sign-in task whose action runs this install's
executable or coordinator launcher, a `versionstead` launcher whose target is this install, and a
coordinator whose runtime executable is this install. A task, launcher or coordinator that belongs to a
checkout (the owner's development setup shares the task name, launcher folder and data directory) is
left alone. This extends the existing rule that uninstall removes only what carries our mark.

- **Uninstall** (from "Apps & features"): before files are removed, the uninstaller runs the installed
  copy's `versionstead uninstall` (service first, best-effort, then the launcher and PATH entry), with
  `ELECTRON_RUN_AS_NODE=1`, hidden, with a time limit. Data stays. It must not run during an upgrade
  (electron-builder's NSIS `${isUpdated}`).
- **Upgrade** (a newer Setup over an installed copy): up to three processes hold `Versionstead.exe`
  open — the tray app, the background host from the sign-in task, and the session coordinator the tray
  starts detached (it outlives the tray by design). The sign-in task would also restart a killed host
  within a minute. Before replacing files the installer:
  1. stops the background host as `versionstead service stop` does (the stop marker keeps the minute
     trigger from restarting it), remembering whether it was running;
  2. asks any coordinator of this install serving the data directory to shut down gracefully through
     its authenticated `/api/shutdown` (the same request the desktop uses for a restart), and waits for
     it to exit, so no SQLite write is cut off;
  3. closes the tray app.
     Only a process that has not exited by the deadline is killed. After the new files are in place it runs
     `versionstead service start` if the host had been running, and launches the app. Steps 1–2 run through
     the installed copy's `scripts/versionstead.mjs` as one internal action used by the hooks; no new public
     command is added. The task's path does not change between versions (same install folder), so the task
     is kept.
- **Uninstall** runs the same steps 2–3 before removing files, so the session coordinator is not left
  running from deleted files.

### 5. Release workflow

New `.github/workflows/release.yml`:

- **Trigger**: push of a tag `v*.*.*`, plus `workflow_dispatch` for a dry run that builds and
  smoke-tests without creating a release.
- **Version check**: the tag must equal `v` + the desktop package version; otherwise fail before
  building.
- **Build job** (`windows-latest`): install, `pnpm check`, stage, electron-builder (`--win nsis
  --publish never`), producing `Versionstead-Setup-<version>.exe`, its `.blockmap`, and `latest.yml`.
- **Installer smoke** (same runner, before upload): silent per-user install (`/S`), then:
  the installed `versionstead.cmd help` works in a new process; the installed coordinator starts on a
  throwaway data directory and answers its status endpoint; `versionstead service install` and
  `uninstall` with `--data-dir` on a throwaway directory (reuse the existing smoke's tolerance for a
  runner without an interactive session); silent uninstall removes the app, the command and the task.
- **Release job**: `contents: write` only here; creates a **draft** release for the tag with GitHub's
  generated notes plus a fixed section (unsigned-installer SmartScreen note, SHA-256 of the installer),
  and attaches the `.exe`, `.blockmap`, `latest.yml` and a `SHA256SUMS` file. Never publishes.

### 6. Development and docs

- `pnpm dist:win` (or similar) builds the installer locally on Windows the same way CI does.
- Docs: README gains an Install section (download, SmartScreen note, what it installs, how to remove)
  marked unverified on hardware until an owner run; `docs/background-host.md` and `docs/development.md`
  describe the packaged runtime and the release steps; roadmap records stage 1 and points to stage 2.

## Decided by the owner

- Other people, not only the owner, must be able to install and use it.
- Windows only for now.
- The installed experience in Goals 1–6 and the non-goals above (unsigned, no channels, no self-update
  in this stage, opt-in background service, uninstall cleans up and keeps data, draft release published by
  hand).
- Approach A: electron-builder with NSIS.

## Calls made while writing (owner to check)

- Hooks touch only what belongs to this install (§4), so uninstalling the app never removes a checkout's
  sign-in task or command.
- The installer shuts coordinators down gracefully through `/api/shutdown` before replacing files, and
  kills only what does not exit (§4); no new public command.
- The command-on-PATH button and the first-launch install exist only in the installed app (§3).
- The launcher folder stays inside the install folder; the app rewrites the launcher on launch when it is
  wanted, which covers upgrades (§3).
- The coordinator and web files are not read from an asar archive (§1).

## Left to the builder

- electron-builder configuration details (app id, product name, icons from the existing logo, one-click
  vs. assisted per-user installer, asar layout within the constraint above, file filters).
- How the stage is assembled (`pnpm deploy` or an equivalent), as long as `node_modules` holds real
  production dependencies and the layout in §1 holds.
- The exact NSIS hook mechanics (`customInit`, `customUnInstall`, `${isUpdated}`), the coordinator
  launcher file's name and location, and how the desktop records the first-launch marker.
- Release-note wording beyond the required SmartScreen and SHA-256 section.
