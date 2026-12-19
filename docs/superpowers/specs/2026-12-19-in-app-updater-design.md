# In-app updater for the Windows app

Status: draft for the owner's approval, 2026-12-19. It replaces release stage 2 (`versionstead update`) in [roadmap](../../roadmap.md) section 5.

## Intent

People who install Versionstead from the GitHub release should be able to update it from inside the app: see that a release is out, click to download it, then click to restart into it. They should not have to visit GitHub, find the asset, and run an installer by hand. The model is T3 Code's desktop updater (pingdotgg/t3code `apps/desktop/src/updates/DesktopUpdates.ts`), which uses `electron-updater` with a click to download and a click to install.

Success: on a PC with version N installed (N being the first release with this feature), publishing N+1 leads to the drawer offering **Download update**, then **Restart to install**, and the app coming back as N+1 with its data, settings, `versionstead` command and background service as they were.

## Goals

- The installed Windows app downloads a newer stable release with visible progress, on the user's click.
- Once downloaded, **Restart to install** closes the app, runs the release's NSIS installer silently in update mode, and starts the new version.
- The update is accepted only if its SHA-512 matches the release's `latest.yml`.
- Source checkouts and the browser UI keep today's behavior: the drawer says a release exists and, for a checkout, to pull and rebuild.

## Non-goals

- Code signing and publisher verification. These are a later stage of their own (owner's decision, option A). The installer stays unsigned.
- Automatic download or install-on-quit. T3 Code turns both off too.
- Release channels (stable/nightly), administrator policies, mirror feeds, or a feed URL override of any kind.
- macOS and Linux updaters. Only the Windows installer exists.
- Recovery markers for an install that failed silently (T3 Code has these). If the installer fails, the old version stays installed and the user can run it again.
- A terminal `versionstead update` command.

## Anti-goals

These would make it a failure even if updates technically work:

- An update could install something other than the published release's installer, for example from a redirected feed, a downgrade, or a prerelease.
- Updating breaks the install: the data directory is lost, the `versionstead` command or a checkout's launcher is lost, or the background service is left stopped when it had been running.
- Routine logs contain full local paths.
- A This PC tool update in progress is cut off without the user knowing.

## Constraints

- The app is unsigned (owner's decision), so `electron-updater` skips the Windows publisher check: there is no `publisherName` in `app-update.yml`. Integrity rests on `latest.yml`'s SHA-512, fetched over HTTPS from the GitHub release. That is the same trust as downloading the installer by hand from the release page today.
- The release workflow already publishes `Versionstead-Setup-<v>.exe`, its `.blockmap`, `latest.yml` and `SHA256SUMS`. `scripts/dist-win.mjs` passes `publish: { provider: "github", owner, repo }`, so electron-builder also writes `resources/app-update.yml` into the installed app. No release-pipeline change is needed beyond confirming that file is there.
- `apps/desktop/build/installer.nsh` already handles update mode. `customCheckAppRunning` runs the hidden `__installer before` step: it quits the tray app with `--quit`, stops this install's coordinator and host, and saves launcher state. `customUnInstall` skips removal under `${isUpdated}`. `customInstall` runs `after`, which restores the launcher and restarts an owned host. `electron-updater` runs the NSIS installer with `--updated /S --force-run`, which is the mode those hooks were built for.
- The desktop app intercepts `before-quit` to close the project-action and global-tool-update runners and save window preferences, then quits again. The coordinator deliberately outlives the desktop app; the installer's `before` step stops it when it belongs to this install.
- The coordinator already checks GitHub for the latest stable release (`ApplicationService.checkUpdate`). It does so on a timer when `automaticAppUpdateChecks` is on, and when the drawer opens. That check feeds the sidebar badge and the update drawer in every build.
- AGENTS.md: validate data at process boundaries (desktop→renderer state goes through a contracts decoder), no full paths in logs, argument arrays, and a runnable regression check for non-trivial logic.

## Approaches

1. **`electron-updater` in the desktop main process (chosen by the owner).** The coordinator's existing check keeps driving "available". In the packaged app, Download asks `electron-updater` to check `latest.yml` and download, and Restart to install calls `quitAndInstall`. The cost is one new dependency, made by the same team as electron-builder, the installer builder we already use. It handles download, resume and differential download (blockmap), the SHA-512 check, the cache folder, and launching NSIS in update mode.
2. **Our own updater in the coordinator.** This was the old `versionstead update` idea: download, verify against `latest.yml`, then run the installer. It needs no new dependency and would work from a terminal. But it reimplements the most failure-prone parts (partial downloads, temp files, launching the installer, quitting the app first) as new, untested code. Rejected.
3. **The coordinator decides, the library only downloads.** `electron-updater` must run its own check before `downloadUpdate` anyway, so the coordinator's verdict would be wiring that decides nothing. Rejected.

## Design

### Desktop main process: `apps/desktop/src/app-updater.ts`

- Only in a packaged Windows build (`app.isPackaged && process.platform === "win32"`). Otherwise, no updater is created, and the bridge reports `unsupported`.
- Configure `autoUpdater` from `electron-updater`:
  - `autoDownload = false`, `autoInstallOnAppQuit = false`, `allowPrerelease = false`, `allowDowngrade = false`;
  - no `setFeedURL`: the feed is the `app-update.yml` the build bakes in;
  - `logger` set to a function that drops messages or reduces them to a fixed, path-free form.
- State, owned by main, with no timer of its own:
  - `idle`;
  - `checking`;
  - `downloading {version, percent, transferred, total}`;
  - `downloaded {version}`;
  - `installing`;
  - `error {message}`, where the message is fixed text and never includes a path or a raw library error;
  - `current`, when the library finds nothing newer than the running version.
- `download()`: `checkForUpdates()`. If it reports a newer version, `downloadUpdate()`, with `download-progress` events updating the state; `update-downloaded` sets `downloaded`. A second call while checking or downloading is ignored.
- If the library finds nothing newer than the running version, the state is `current`, even though the coordinator said a release is available (the two compare versions differently). The drawer then says "No installer for this PC was found in the latest release. Download it from the release page." and keeps **View release** and **Try again**. A release without `latest.yml` is different: with `allowPrerelease` false, electron-updater throws `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`, so the drawer shows the error state with **Try again** and **View release**.
- Main owns the state, so a download continues with the window closed or only the tray running. Reopening the drawer reads the current state with `appUpdate()` and then follows the pushes.
- The state starts at `idle` on every launch. After a failed or interrupted install, the drawer offers Download again. `electron-updater` reuses its cached installer only if that file's SHA-512 matches `latest.yml`; otherwise it downloads again, so a partial file is never installed.
- `install()`: allowed only in `downloaded`.
  - While a This PC tool update is running (`globalToolUpdateRunner` reports running), it returns a refusal message the drawer shows ("Wait for the This PC update to finish, then restart to install."), and the state stays `downloaded`. The button stays enabled, so the user can try again once the tool update has finished. Nothing extra is pushed when a tool update starts later; the guard runs at click time.
  - Otherwise it sets `installing` and runs the same closing work `before-quit` does first: close the project-action and global-tool-update runners, and save window preferences. Only then does it call `quitAndInstall(true, true)`, so the quit that follows is near-instant. The `before-quit` handler must let that quit through without repeating the work (for example, it sees `closingActions` already done).
  - Why: `electron-updater` starts the installer and then calls `app.quit()`. The installer's `before` step sends `--quit`, which is a no-op while the tray app holds the single-instance lock and is already quitting. Its leftovers step then waits up to 10 s (`Wait-Process -Timeout 10`) before force-stopping any process still running from the install folder. Doing the slow closing work before the installer starts keeps the app's exit well inside that window, so preferences are never cut off mid-save.
- Every state change is pushed to the window (same pattern as `onNotificationSummary`) and can be read on demand.
- The pure part is a reducer `nextUpdateState(state, event)` plus the guard `canInstall(state, toolUpdateRunning)`. It gets unit tests in `apps/desktop/test/`, which drive it with a fake updater emitter.

### Bridge and contracts

- `packages/contracts/src/desktop.ts`:
  - an `AppUpdateState` schema and decoder;
  - channels `versionstead:app-update`, `versionstead:app-update-download`, `versionstead:app-update-install` and `versionstead:app-update-state` (the push);
  - bridge methods `appUpdate()`, `downloadAppUpdate()`, `installAppUpdate()` and `onAppUpdate(listener)`.
- `preload.cts` exposes them with literal channel strings, as today. The renderer decodes every state it receives.

### Update drawer (`apps/web/src/router.tsx`, `UtilityControls`)

When the bridge reports a supported updater and the coordinator says a release is available:

```
Installed version: 0.4.0
Version 0.5.0 available
[ Download update ]  [ View release ↗ ]

→ while downloading
Downloading 0.5.0 — 42% (54 of 128 MB)
[■■■■■■■□□□□□□□□]

→ downloaded
0.5.0 is ready to install.
[ Restart to install ]
Versionstead closes, installs 0.5.0 and opens again. Your settings, data and
background service are kept.

→ error
The update could not be downloaded. Try again, or download it from the release page.
[ Try again ]  [ View release ↗ ]
```

- `updateInstructions` keeps its current text for a checkout. For a packaged app whose bridge reports `unsupported`, it keeps the current manual-download text.
- The progress bar is an accessible `progress` element (or the house equivalent) with a text percentage. The buttons are disabled while their action can't run.
- The sidebar badge is unchanged. It still comes from the coordinator's check.

### Packaging

- Add `electron-updater` to `apps/desktop` `dependencies`, pinned exactly. It must survive the `pnpm deploy --prod` stage, which the existing stage self-check (`help` runs, imports resolve) covers once `main.js` imports it.
- `scripts/installer-smoke.mjs` additionally asserts that the installed app has `resources/app-update.yml` naming this repository, with `provider: github`.

### Docs

- **README** install section: updating is done from the drawer, starting with the first release that has it. Installs from before that need one manual install.
- **roadmap**: section 5 stage 2 becomes the in-app updater; signing becomes the next stage.
- **`docs/background-host.md`**: replace the `versionstead update` line.
- **`docs/security.md`**: the desktop app now contacts `github.com` and GitHub's release-asset host to fetch `latest.yml` and the installer, only when the user clicks Download. Integrity is SHA-512 from `latest.yml`, with no publisher check while unsigned.
- **`docs/development.md`**: how the updater was verified.

## Verification

- Unit tests for the reducer and guard, the contracts decoder and the drawer's text helpers.
- `pnpm check`, then the Windows installer smoke in CI, including the `app-update.yml` assertion.
- End to end on a real PC, which CI cannot do without a feed override (an anti-goal):
  1. Release N, the first with the updater, and install it by hand.
  2. Release N+1.
  3. In N, Download, then Restart to install.
  4. Confirm the app comes back as N+1, and that the `versionstead` command, the background service and the settings are unchanged.
  5. Record the result in `docs/development.md`.

### Release feed facts the design relies on

- `scripts/dist-win.mjs` passes `publish: { provider: "github", owner, repo }` in the build config, with `publish: "never"` only for uploading. electron-builder writes `resources/app-update.yml` from that config. The new smoke assertion proves it on every installer build.
- With `allowPrerelease = false`, the GitHub provider resolves GitHub's latest release, which never includes a draft or a prerelease. The coordinator's check uses the same `releases/latest` API, so both see the same release.
- The first release with the updater is 0.4.0. Installs of 0.1.0 to 0.3.0 need one manual install of 0.4.0. The end-to-end check is 0.4.0 → 0.4.1.

## Left to the builder

- The exact module split inside `apps/desktop/src` and the name of the reducer.
- How the drawer gets the bridge state into React: a small hook next to the existing bridge uses.
- The precise fixed error texts, following the house style of plain, specific messages.
- Which `electron-updater` 6.x release to pin. Use the newest that supports Electron 44, checked against its changelog.

## Calls made in writing (not discussed with the owner)

- Download starts only on click, and the library checks only then. There is no second hourly poller, because the coordinator already polls.
- Install is refused while a This PC tool update runs. Project actions are closed as on any quit.
- There is no tray-menu entry for updates.
- The app relaunches after the install (`--force-run`), because the user asked for a restart.
- There is no feed override, not even for tests. End-to-end verification is the N to N+1 check on a real PC.
- Install runs the app's closing work before starting the installer, so the installer's 10 s wait is never what decides whether preferences are saved.
- A refused install (a tool update is running) is a message returned from the click, not a separate state.
- When the library finds no newer installer, the drawer points to the release page.
- State resets to `idle` on launch. The library's SHA-512 check covers any cached download.
- The first release with the updater is 0.4.0.
