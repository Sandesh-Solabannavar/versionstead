# In-app updater Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The installed Windows app downloads a newer stable release on the user's click, with progress shown. A second click restarts it into the new version through the existing NSIS installer.

**Architecture:**

- `electron-updater` runs in the desktop main process, behind a small controller that owns the update state and is tested with a fake updater.
- The state crosses to the renderer over four new IPC channels and is decoded with a contracts schema.
- The update drawer in `router.tsx` renders it.
- The coordinator's existing release check keeps driving "available".

**Tech Stack:** Electron 44.5.1, `electron-updater` 6.8.11, effect `Schema` (contracts), React (web), `node:test`, electron-builder 26.18.0 NSIS.

**Spec:** `docs/superpowers/specs/2026-12-19-in-app-updater-design.md` (approved 2026-12-19). Read it first: its Constraints and "Calls made in writing" sections bind every task.

## Global Constraints

- The updater exists only when `app.isPackaged && process.platform === "win32"`. Everywhere else the bridge reports `{ status: "unsupported" }`.
- Updater settings: `autoDownload = false`, `autoInstallOnAppQuit = false`, `allowPrerelease = false`, `allowDowngrade = false`, and `logger = null`. Never call `setFeedURL`, and add no environment variable or setting that changes the feed.
- Install calls `quitAndInstall(true, true)` (silent, run the app afterwards), and only after the app's closing work has finished.
- Error and refusal text is fixed copy from this plan. A library error message or a path never reaches the state, the renderer or a log.
- Pin `electron-updater` exactly at `6.8.11` in `apps/desktop/package.json` `dependencies`.
- Exact copy:
  - Buttons: `Download update`, `Restart to install`, `Try again`, `View release`.
  - Error: `The update could not be downloaded. Try again, or download it from the release page.`
  - No installer found: `No installer for this PC was found in the latest release. Download it from the release page.`
  - Refusal while a tool update runs: `Wait for the This PC update to finish, then restart to install.`
  - Refusal before download: `Download the update first.`
  - Downloaded: `{version} is ready to install.` with the note `Versionstead closes, installs {version} and opens again. Your settings, data and background service are kept.`
- AGENTS.md applies: validate at process boundaries, use argument arrays, keep full paths out of logs, run `pnpm check` before claiming done, update the shipped-state docs, never weaken checks.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run pnpm as `corepack pnpm`, or with `/tmp/claude-1000/pnpmshim` on PATH. Node is at `$HOME/.nvm/versions/node/v24.22.2/bin`.

## Review Focus

1. **A download whose size is unknown**, where `total` is 0 or missing. The progress text shows a percentage without "of 0 MB" and never shows `NaN`. Covered in Task 1 and Task 3.
2. **The network drops mid-download.** The state becomes the fixed error, and **Try again** starts a new check and download from `error`. Covered in Task 1 and Task 2.
3. **Restart to install is clicked while a This PC tool update is running.** It returns the refusal, nothing quits, and the state stays `downloaded`. Covered in Task 2.
4. **The coordinator says a release is available but the library finds nothing newer.** The state is `current` and the drawer shows the no-installer text with **View release**. Covered in Task 2 and Task 3.
5. **A library error carries a local path**, for example `ENOENT C:\Users\x\AppData\...`. The state's message is the fixed error text. Covered in Task 2.

---

### Task 1: Update state contract and transitions

**Files:**

- Modify: `packages/contracts/src/desktop.ts`, to add the schema and decoders after `CommandItemState`.
- Create: `apps/desktop/src/app-update-state.ts`
- Test: `apps/desktop/test/app-update-state.test.mjs`

**Interfaces:**

- Produces, in contracts (`@versionstead/contracts/desktop`):
  - `AppUpdateState`, a `Schema.Union` of structs tagged by `status`:
    - `{status:"unsupported"}`, `{status:"idle"}`, `{status:"checking"}`, `{status:"current"}`;
    - `{status:"downloading", version:string, percent:int 0–100, transferred:int ≥0, total:int ≥0}`;
    - `{status:"downloaded", version:string}`, `{status:"installing", version:string}`;
    - `{status:"error", message:string}`.
  - `type AppUpdateState`, `decodeAppUpdateState`.
  - `AppUpdateInstallResult = Struct({ state: AppUpdateState, refusal: NullOr(String) })` and `decodeAppUpdateInstallResult`.
- Produces, in `app-update-state.ts`:
  - `type UpdaterEvent`, one of:
    - `{type:"checking"}`, `{type:"not-available"}`, `{type:"available", version:string}`;
    - `{type:"progress", transferred:number, total:number}`;
    - `{type:"downloaded", version:string}`, `{type:"error"}`, `{type:"installing"}`.
  - `nextAppUpdateState(state: AppUpdateState, event: UpdaterEvent): AppUpdateState`
  - `installRefusal(state: AppUpdateState, toolUpdateActive: boolean): string | null`
- Produces, also in contracts, so the desktop and the web share one copy:
  - `APP_UPDATE_ERROR`, `NO_INSTALLER`, `WAIT_FOR_TOOL_UPDATE`, `DOWNLOAD_FIRST`, with the exact copy from Global Constraints.
  - `app-update-state.ts` imports them from contracts.

Transition rules (the tests pin them):

- `checking` → `{checking}`, from any state except `installing`.
- `not-available` → `{current}`.
- `available` → `{downloading, version, percent:0, transferred:0, total:0}`.
- `progress` applies only while `downloading`:
  - `percent = total > 0 ? clamp(floor(transferred*100/total), 0, 100) : 0`;
  - `transferred` and `total` are floored to non-negative integers;
  - in any other state it leaves the state unchanged.
- `downloaded` → `{downloaded, version}`.
- `error` → `{error, message: APP_UPDATE_ERROR}`, from any state including `installing`.
- `installing` → `{installing, version}`, only from `downloaded`; otherwise unchanged.
- `unsupported` never changes.

- [ ] **Step 1: Write the failing tests** in `apps/desktop/test/app-update-state.test.mjs`, importing from `../dist/app-update-state.js` and `@versionstead/contracts/desktop`. Name them by behavior:
  - "a check, a download with progress and a finished download read as one sequence". Start `{status:"idle"}`, then `checking`, `available 0.5.0`, `progress 54_000_000/128_000_000`, `downloaded 0.5.0`. Assert the progress step deep-equals `{status:"downloading", version:"0.5.0", percent:42, transferred:54000000, total:128000000}`, and the last step `{status:"downloaded", version:"0.5.0"}`.
  - "an unknown download size reads as 0 percent, never NaN". From downloading, apply `progress 5/0`, then `progress 5/NaN` (pass `Number.NaN`). Assert `percent === 0`, `total === 0`, and that every field is an integer.
  - "progress outside a download changes nothing". Progress from `idle`, `downloaded` and `current` returns the same object.
  - "an error from any state is the fixed message". From `downloading` and from `installing` the result equals `{status:"error", message: APP_UPDATE_ERROR}`. Then from `error`, `checking` gives `{status:"checking"}`, which is how Try again works.
  - "installing starts only from a finished download". `installing` from `downloaded 0.5.0` gives `{status:"installing", version:"0.5.0"}`. From `idle` it is unchanged.
  - "an unsupported updater never changes". Every event type returns `{status:"unsupported"}`.
  - "install is refused before a download and while a This PC update runs":
    - `installRefusal({status:"idle"}, false) === DOWNLOAD_FIRST`;
    - `installRefusal({status:"downloaded", version:"0.5.0"}, true) === WAIT_FOR_TOOL_UPDATE`;
    - `installRefusal({status:"downloaded", version:"0.5.0"}, false) === null`.
  - "every state the transitions produce decodes with the contract". Run each result above through `decodeAppUpdateState` without a throw. `decodeAppUpdateState({status:"downloading", version:"1", percent:101, transferred:0, total:0})` throws.
- [ ] **Step 2: Run to verify they fail.** `corepack pnpm --filter @versionstead/contracts build && corepack pnpm --filter @versionstead/desktop build && corepack pnpm --filter @versionstead/desktop test`. Expected: FAIL, cannot find `dist/app-update-state.js`.
- [ ] **Step 3: Implement** the contract schemas, then `app-update-state.ts`, as specified above. Use the repo's Schema idioms: `Schema.Union([...])` and `Schema.Literal(...)` as in `project-settings.ts`, and the `Schema.Int.check(Schema.isBetween(...))` integer bounds used in `desktop.ts`.
- [ ] **Step 4: Run to verify they pass** with the same command. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(desktop): app update state and transitions`.

### Task 2: Updater controller, IPC, preload and packaging

**Files:**

- Create: `apps/desktop/src/app-updater.ts`
- Modify:
  - `packages/contracts/src/desktop.ts`: channels and bridge methods;
  - `apps/desktop/src/preload.cts`;
  - `apps/desktop/src/main.ts`: the `before-quit` handler (around lines 556–576), the IPC registration next to `commandItem` (around line 656), and the push next to `notificationSummary` (around line 494);
  - `apps/desktop/package.json`, `pnpm-lock.yaml`, `scripts/dist-win.mjs` (the stage-check existence list).
- Test: `apps/desktop/test/app-updater.test.mjs`. The existing `apps/desktop/test/bridge.test.mjs` must keep passing.

**Interfaces:**

- Consumes from Task 1: `AppUpdateState`, `decodeAppUpdateState`, `AppUpdateInstallResult`, `nextAppUpdateState`, `installRefusal`.
- Produces:
  - `desktopChannels.appUpdate: "versionstead:app-update"`;
  - `appUpdateDownload: "versionstead:app-update-download"`;
  - `appUpdateInstall: "versionstead:app-update-install"`;
  - `appUpdateState: "versionstead:app-update-state"`, the push from main to renderer.
  - `DesktopBridge` gains optional:
    - `appUpdate?: () => Promise<unknown>`;
    - `downloadAppUpdate?: () => Promise<unknown>`;
    - `installAppUpdate?: () => Promise<unknown>`;
    - `onAppUpdate?: (listener: (state: unknown) => void) => () => void`.
  - In `app-updater.ts`:
    - `interface Updater { on(event: "checking-for-update"|"update-available"|"update-not-available"|"download-progress"|"update-downloaded"|"error", listener: (info?: any) => void): unknown; checkForUpdates(): Promise<{ isUpdateAvailable: boolean } | null>; downloadUpdate(): Promise<unknown>; quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void }`.
    - `class AppUpdateController`, with:
      - `constructor(deps: { updater: Updater | null; toolUpdateActive: () => boolean; closeActions: () => Promise<void>; publish: (state: AppUpdateState) => void })`;
      - `read(): AppUpdateState`;
      - `download(): Promise<AppUpdateState>`;
      - `install(): Promise<AppUpdateInstallResult>`.
    - `createUpdater(): Promise<Updater | null>`.

Behavior:

- The controller subscribes to the six updater events and maps them to Task 1's `UpdaterEvent`:
  - `update-available` and `update-downloaded` carry `info.version`;
  - `download-progress` carries `{transferred, total}`;
  - `error` ignores its argument.
- Every change calls `publish`.
- With `updater === null`, the state is `unsupported`, and `download` and `install` return without side effects; `install` refuses with `DOWNLOAD_FIRST`.
- `download()`:
  - It is ignored, returning the current state, while `checking`, `downloading`, `downloaded` or `installing`.
  - Otherwise it awaits `checkForUpdates()`. A `null` result or `isUpdateAvailable === false` gives `current`. A newer version calls `downloadUpdate()`.
  - Any rejection gives `error`. It never rethrows to the IPC caller.
- `install()`:
  - The refusal from `installRefusal(state, toolUpdateActive())` is returned with the unchanged state.
  - Otherwise: set `installing`, await `closeActions()`, then call `quitAndInstall(true, true)` once.
  - If `closeActions` rejects: `error`, and no `quitAndInstall`.
- `createUpdater()` returns `null` unless packaged on win32. Otherwise it does `const { autoUpdater } = await import("electron-updater")` and applies the Global Constraints settings. This dynamic import keeps `node --test` from loading Electron.
- `main.ts`:
  - Extract the `before-quit` closing work into `closeActions(): Promise<void>`. It must be idempotent: it memoizes its promise and sets `closingActions`.
  - `before-quit` prevents the quit and runs `closeActions().then(() => app.quit())` until that promise has settled, then lets the quit through as today.
  - Create the controller after `app.whenReady`. The deps are:
    - `toolUpdateActive: () => globalToolUpdateRunner.active`;
    - `publish: (state) => window?.webContents.send(desktopChannels.appUpdateState, state)`.
  - Register the three handlers with `assertActionSender(event)`, as the `commandItem` handlers do.

- [ ] **Step 1: Write the failing tests** in `apps/desktop/test/app-updater.test.mjs`. Use a fake updater built on `node:events` `EventEmitter`, whose `checkForUpdates`, `downloadUpdate` and `quitAndInstall` record their calls and resolve as each test configures:
  - "a download checks once, follows progress and ends downloaded". `checkForUpdates` resolves `{isUpdateAvailable:true}`, and `downloadUpdate` emits `update-available {version:"0.5.0"}`, `download-progress {transferred:50,total:100}` and `update-downloaded {version:"0.5.0"}`. Assert:
    - the published states end with `{status:"downloaded", version:"0.5.0"}`;
    - one of them has `percent:50`;
    - `checkForUpdates` was called once.
  - "a second click while downloading starts nothing". Start a download whose `downloadUpdate` stays pending, call `download()` again, and assert `checkForUpdates` was called once.
  - "nothing newer reads as current". `checkForUpdates` resolves `{isUpdateAvailable:false}`; then, in a fresh controller, it resolves `null`. Both give `{status:"current"}`, and `downloadUpdate` is never called.
  - "a failed check or download is the fixed error, without the library's text":
    - `checkForUpdates` rejects with `new Error("ENOENT C:\\Users\\x\\AppData\\Local\\versionstead-updater")`;
    - in another case, `downloadUpdate` rejects the same way;
    - in a third, the fake emits `error`.
    - Assert `read()` deep-equals `{status:"error", message: APP_UPDATE_ERROR}`, and that no published state's JSON contains `Users`.
  - "Try again after an error checks again". After the failed check, configure success and call `download()` again. Assert `checkForUpdates` was called twice and the state ends `downloaded`.
  - "install waits for a This PC update". With `toolUpdateActive: () => true`, `install()` resolves `{state:{status:"downloaded", version:"0.5.0"}, refusal: WAIT_FOR_TOOL_UPDATE}`, and neither `closeActions` nor `quitAndInstall` was called.
  - "install closes the app's work first, then installs silently and relaunches". Record call order. `closeActions` resolves after a tick. Assert the order is `["closeActions", "quitAndInstall"]`, that `quitAndInstall` received `(true, true)`, and that the state is `{status:"installing", version:"0.5.0"}`. A second `install()` does not call `quitAndInstall` again.
  - "an install before a download is refused". From `idle`, the refusal is `DOWNLOAD_FIRST`.
  - "a build without the updater reports unsupported and does nothing". With `updater: null`, `read()` is `{status:"unsupported"}`, and `download()` and `install()` call nothing.
  - "the state survives with no window". Use `publish` as a no-op; after a download, `read()` still returns `downloaded`.
- [ ] **Step 2: Run to verify they fail**: `corepack pnpm --filter @versionstead/desktop build && corepack pnpm --filter @versionstead/desktop test`. Expected: FAIL, cannot find `dist/app-updater.js`.
- [ ] **Step 3: Add the dependency.** Add `"electron-updater": "6.8.11"` to `apps/desktop/package.json` `dependencies` and run `corepack pnpm install`. Add `"node_modules/electron-updater/package.json"` to the stage check's existence list in `scripts/dist-win.mjs`. Don't add it to the import check: it loads Electron.
- [ ] **Step 4: Implement** `app-updater.ts`, the contracts channels and bridge methods, the `preload.cts` methods with literal channel strings, and the `main.ts` wiring as specified. `onAppUpdate` follows `onNotificationSummary`'s listener and remover pattern.
- [ ] **Step 5: Run to verify they pass.** Run the same desktop test command, then `corepack pnpm dist:win --stage-only` with Node 24 on PATH (bare `node scripts/dist-win.mjs --stage-only` also works off Windows). Expected: all desktop tests PASS, including `bridge.test.mjs`, and the output ends `Stage check passed.`
- [ ] **Step 6: Commit** with `feat(desktop): download and install app updates with electron-updater`.

### Task 3: Update drawer

**Files:**

- Modify:
  - `apps/web/src/monitoring-view.ts`, next to `updateInstructions`;
  - `apps/web/src/router.tsx` (`UtilityControls`, around lines 713–830);
  - `apps/web/src/index.css`, next to `.release-notes`.
- Test: `apps/web/src/monitoring-view.test.ts`

**Interfaces:**

- Consumes: `AppUpdateState`, `decodeAppUpdateState`, `decodeAppUpdateInstallResult` and `NO_INSTALLER` from contracts, and the `DesktopBridge` methods from Task 2.
- Produces:
  - `appUpdateProgress(state: Extract<AppUpdateState, {status:"downloading"}>): string`;
  - `appUpdateReadyNote(version: string): string`.

Copy rules:

- `appUpdateProgress` returns `Downloading 0.5.0 — 42% (54 of 128 MB)`, with MB = bytes / 1,000,000, rounded. When `total === 0` it returns `Downloading 0.5.0 — 0%`.
- `appUpdateReadyNote("0.5.0")` returns the downloaded note from Global Constraints.

Drawer behavior in `UtilityControls`:

- Read the bridge state:
  - on open, with `appUpdate()`;
  - after that, through `onAppUpdate`, unsubscribing on close;
  - decode every value; a decode failure counts as `unsupported`.
- When the state is `unsupported`, or there is no bridge, keep today's drawer exactly, including `updateInstructions`.
- Otherwise, in place of the `updateInstructions` paragraph:
  - `idle` while the coordinator says available: **Download update**.
  - `checking`: the button is disabled and labeled **Download update**.
  - `downloading`: the progress text and a native `<progress max={100} value={percent}>` labeled by that text.
  - `downloaded`: the `{version} is ready to install.` text, **Restart to install**, and the ready note.
  - `installing`: the button is disabled and reads `Installing {version}…`.
  - `current`: `NO_INSTALLER`.
  - `error`: `state.message` with `role="alert"` and **Try again**, which calls `downloadAppUpdate`.
  - **View release** stays wherever `update.releaseUrl` exists, as today.
- A refusal from `installAppUpdate` shows as an `error-text` paragraph with `role="alert"` under the button, and clears on the next state change.

- [ ] **Step 1: Write the failing test** "the update drawer's download and ready text" in `monitoring-view.test.ts`:
  - `appUpdateProgress({status:"downloading", version:"0.5.0", percent:42, transferred:54_000_000, total:128_000_000}) === "Downloading 0.5.0 — 42% (54 of 128 MB)"`;
  - `appUpdateProgress({status:"downloading", version:"0.5.0", percent:0, transferred:5, total:0}) === "Downloading 0.5.0 — 0%"`;
  - `appUpdateReadyNote("0.5.0") === "Versionstead closes, installs 0.5.0 and opens again. Your settings, data and background service are kept."`.
- [ ] **Step 2: Run to verify it fails**: `node --test apps/web/src/monitoring-view.test.ts`. Expected: FAIL, the export is missing.
- [ ] **Step 3: Implement** the two helpers, then the drawer behavior above. Use the house `Button` and the existing `row-actions` and `muted` classes. Style the `progress` element with semantic theme tokens only: a full-width bar using `accent-color: var(--primary)` or the token the theme uses for primary actions; check `index.css`.
- [ ] **Step 4: Run to verify it passes**, then run `corepack pnpm --filter @versionstead/web typecheck` and `corepack pnpm --filter @versionstead/web test:browser`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(web): download and restart-to-install in the update drawer`.

### Task 4: Installer smoke, workflow paths and docs

**Files:**

- Modify:
  - `scripts/installer-smoke.mjs`: the `silent install` step;
  - `.github/workflows/release.yml`: `pull_request.paths`;
  - `README.md`: the Install (Windows) bullet starting `- Updating means running a newer installer.`;
  - `docs/roadmap.md`: section 5, the lines on stage 2 and the follow-up line 27;
  - `docs/background-host.md`: line 22;
  - `docs/security.md`: a paragraph after the paragraph on release checks around line 60;
  - `docs/development.md`: line 134 and the Windows installer section.

**Interfaces:**

- Consumes the behavior from Tasks 2 and 3, as the docs describe it.

- [ ] **Step 1: Add the smoke assertion.** In `silent install`, read `join(install, "resources", "app-update.yml")`. `check` that it exists and contains the line `provider: github`. When `GITHUB_REPOSITORY` is set (`owner/repo`), also check for the lines `owner: <owner>` and `repo: <repo>`. Failure messages name the file relative to the install folder, never a full path.
- [ ] **Step 2: Workflow paths.** Add `apps/desktop/src/app-updater.ts` and `apps/desktop/src/app-update-state.ts` to `pull_request.paths` in `release.yml`. `scripts/workflows.test.mjs` must keep passing.
- [ ] **Step 3: Docs.** State only what is built, and say what is unverified.
  - **README:** updating is done in the app, from the update drawer (Download update, then Restart to install), starting with the first release that includes it; installs from before that need one manual install of that release. The installer is unsigned, so an update is trusted on the SHA-512 in the release's `latest.yml`.
  - **roadmap:** section 5 stage 2 becomes the in-app updater: built, verified only by unit tests and the installer smoke until an N → N+1 update has run on a real PC. Stage 3 becomes signing.
  - **background-host:** replace the `versionstead update` sentence: update from the app's update drawer, or run a newer installer.
  - **security:** when the user clicks Download update, the installed Windows app contacts `github.com` and GitHub's release-asset download host. It reads `latest.yml` and downloads the installer, accepting it only when its SHA-512 matches. With the app unsigned there is no publisher check, and nothing is fetched or installed without a click.
  - **development:** replace "installer download/apply (`versionstead update`)" with the in-app updater, and add how it was verified (unit tests, installer smoke `app-update.yml` check) and that the N → N+1 check is pending.
- [ ] **Step 4: Run the full gate**: `corepack pnpm check`. Expected: exit 0.
- [ ] **Step 5: Commit** with `docs, ci: the in-app updater; smoke checks app-update.yml`.

## After the tasks

- Open the PR. The Windows installer job runs, because `apps/desktop/package.json` and the new source files are in its paths, and must pass, including the new `app-update.yml` check.
- End-to-end, owner's PC, after merging:
  1. Release 0.4.0 and install it by hand.
  2. Release 0.4.1.
  3. In 0.4.0, choose Download update, then Restart to install.
  4. Confirm the app comes back as 0.4.1, and that the `versionstead` command, the background service and the settings are unchanged.
  5. Record the result in `docs/development.md`.
