# Phase 2 and Review Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the six minor findings from the Phase 1 review and ship Phase 2 of the t3code comparison, as two pull requests.

**Architecture:** Part A (PR A, branch `t3/phase2-followups`) is server, desktop and CI work with no visual change. Part B (PR B, branch `t3/phase2-ui-tests`, cut from `main` after PR A merges) holds the visual and test-tooling changes. Both parts keep the existing layers: contracts for shared types, server adapters for process and OS work (exported through `@versionstead/server/*`), and web components for styling.

**Tech Stack:** TypeScript 7, Node 24 `node:test`, Electron 44, Effect 4, React 19, Tailwind 4 with CVA, Vite+ 1.0 (bundles Vitest 5.0.1 and `@vitest/browser`), Playwright, GitHub Actions.

**Spec:** The Phase 1 plan's Phase 2 list and the review's deferred minors (`docs/superpowers/plans/2026-12-17-t3code-comparison-improvements.md`, PR #4 description), plus the owner's decisions of 2026-12-17:

- Buttons and badges adopt the component (CVA) look, signed off with before/after screenshots.
- Server and desktop tests are typechecked in place, ratcheted per file.
- Palette tests use a browser test runner.
- The work ships as two PRs.

## Global Constraints

- No background scan installs, restores, runs scripts or upgrades; coordinator stays loopback-only.
- No full local paths, credentials or source content in routine logs or owner-facing messages.
- Subprocesses: argument arrays, constrained executables, timeouts, bounded output.
- Do not weaken formatter, linter or TypeScript settings for source files. The relaxed settings apply only to `test/tsconfig.json`.
- New dependencies only in Task B1 (`@vitest/browser-playwright` and `playwright`, dev-only, versions matched to the bundled Vitest 5.0.1).
- Every task ends with `pnpm check`. Desktop or startup changes also run `pnpm desktop:smoke`: locally under `xvfb-run -a` inside `dbus-run-session` with a throwaway unlocked keyring, with `HOME` set to a temporary folder.
- Shipped-state docs (`README.md`, `docs/*.md`) change in the same task as the capability.

## Review Focus

- A coordinator stopped mid-install by Stop or Quit: npm/Bun get SIGTERM and a grace period before SIGKILL, never an immediate SIGKILL that can leave a half-written global package. (Task A6 test.)
- A v1 database migrated to v2: a backup of the v1 file exists before any table changes, and a failed migration leaves the original intact. (Task A5 test.)
- A damaged `monitoring.sqlite` (random bytes): the owner sees "The monitoring database is damaged…", never a SQLite message with a path. (Task A5 test.)
- A badge or quiet button in the new component look: text still reaches 4.5:1 on its background in both themes. (Task B4 test.)
- A command palette result removed by a live refresh while highlighted: Enter does nothing stale, and `aria-activedescendant` names a live option or nothing. (Task B2 test.)

---

## Part A: PR A (`t3/phase2-followups`)

### Task A1: Tell the owner when a crashing window is closed

**Files:**

- Modify: `apps/desktop/src/main.ts` (`render-process-gone` handler, the `recreate` branch)

- [ ] **Step 1: Implement**

In the `recreate` branch, after `window.destroy()`, call `void dialog.showMessageBox({ type: "warning", title: "Versionstead", message: "The Versionstead window stopped working and was closed.", detail: "Open it again from the tray icon. Monitoring keeps running." })`. Use the async API: a modal `showErrorBox` would block the main process.

- [ ] **Step 2: Verify**

Run: `pnpm check`
Expected: PASS. The `rendererRecovery` tests are unchanged.

- [ ] **Step 3: Commit** `fix(desktop): tell the owner when a repeatedly crashing window is closed`

### Task A2: CI and test-file tidy-ups

**Files:**

- Modify: `.github/workflows/ci.yml`
- Modify: `apps/desktop/test/bridge.test.mjs`
- Modify: `apps/server/test/server.test.mjs` (move the `ownerSafeStartupMessage` test below the imports; Task A4 rewrites it)

- [ ] **Step 1: Write the failing test**

In `bridge.test.mjs`, add `"main registers a handler or sender for every channel"`. For each key of `desktopChannels`, assert that `dist/main.js` contains `desktopChannels.${key}`.

- [ ] **Step 2: Run it**

Run: `pnpm --filter @versionstead/desktop... build && node --test apps/desktop/test/bridge.test.mjs`
Expected: PASS. This test guards a future gap; it is not a regression. Temporarily rename one `desktopChannels.loginItem` use in `main.ts` to a literal, rebuild, confirm the test FAILS, then revert.

- [ ] **Step 3: Edit CI**

- In "Linux desktop smoke", run `sudo apt-get update` before the xvfb install.
- Give the systemd smoke step `id: systemd`, and change the journal step to `if: failure() && steps.systemd.outcome == 'failure'`.

- [ ] **Step 4: Verify and commit**

Run: `pnpm check` and `python3 -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml'))"`
Expected: PASS.

Commit: `ci: refresh apt before the desktop smoke and scope the journal dump; test bridge handlers`

### Task A3: Small runtime fixes

**Files:**

- Modify: `apps/web/src/components/ui/menu.tsx`, `apps/web/src/components/ui/tooltip.tsx`
- Modify: `apps/server/src/server.ts` (web file responses), `apps/server/src/web-files.ts` if the header lives there
- Test: `apps/server/test/server.test.mjs`, `apps/server/test/monitoring.test.mjs`, `apps/server/test/notification-policy.test.mjs`

- [ ] **Step 1: Portals inside dialogs**

`MenuPrimitive.Portal` and `TooltipPrimitive.Portal` take `container={useContext(DialogPortalContainer)}`, exactly as `select.tsx:49-51` does. A menu or tooltip opened inside a native `<dialog>` then renders in the dialog's top layer instead of under it. `sheet.tsx` is unchanged: a sheet is itself a top-level dialog.

- [ ] **Step 2: Write the failing caching test**

`"built /assets files are cached as immutable; pages and the API are not"`. Start the server with a temp `webRoot` containing `index.html` and `assets/app-abc123.js`. Assert:

- `GET /assets/app-abc123.js` returns `Cache-Control: public, max-age=31536000, immutable`.
- `GET /` and `GET /api/monitoring` return `Cache-Control: no-store`.

Run it. Expected: FAIL (`no-store` everywhere).

- [ ] **Step 3: Implement**

Only for static responses whose path starts with `/assets/`, override `Cache-Control` with the immutable value. Vite content-hashes every file there. Keep all other headers, including the CSP. The desktop protocol handler (`main.ts`) reads files directly and is unchanged.

- [ ] **Step 4: Progress body shape test**

`"live progress carries only progress fields, never inventory or findings"`: `Object.keys(coordinator.progressSnapshot()).sort()` deepEquals `["notificationNextAt","notificationSummary","revision","scanProgress","settings"]`. It passes today; it guards against growth.

- [ ] **Step 5: Replace waits that expect something to appear with polling**

`server.test.mjs:398`: replace the 2,100 ms sleep with polling `/api/monitoring` every 25 ms until `notificationSummary` is non-null, with a 5 s deadline that fails the test. Keep `notification-policy.test.mjs:308` and the two `monitoring.test.mjs` waits: they assert that nothing happened, so time must pass. Add a one-line comment saying so.

- [ ] **Step 6: Verify and commit**

Run: `pnpm check`
Expected: PASS.

Commit: `fix: keep menus and tooltips inside dialogs, cache hashed assets, poll instead of sleeping`

### Task A4: Typed startup failures instead of a message allow-list

**Files:**

- Modify: `apps/server/src/runtime.ts` (replace `ownerSafeStartupMessage`)
- Modify: every throw site of an owner-facing startup message: `bin.ts` argument checks, `runtime.ts` (lock, lock file, Windows policy, data folder), `storage.ts`, and `monitoring.ts:280`
- Modify: `apps/server/src/bin.ts:119-125`, `apps/desktop/src/coordinator.ts` (`startupReason`, lock-conflict check)
- Test: `apps/server/test/server.test.mjs`, `apps/desktop/test/coordinator-startup.test.mjs`

**Interfaces:**

- Produces: `class StartupFailure extends Error` in `runtime.ts`, for a fixed, path-free message the owner may see as is.
- Produces: `export const startupFailurePrefix = "Versionstead could not start: "`. `bin.ts` prints `${startupFailurePrefix}${error.message}` for a `StartupFailure`, and the existing generic line otherwise.
- Produces: `startupFailureReason(line: string): string | null`, which returns the text after the prefix, or null.
- Removes: `ownerSafeStartupMessage`.

- [ ] **Step 1: Write the failing tests**

Server:

- `startupFailureReason("Versionstead could not start: A coordinator already owns this data directory")` returns `"A coordinator already owns this data directory"`.
- `startupFailureReason("    at main (/home/x/bin.js:1:1)")` and `startupFailureReason("Invalid project path /home/x")` both return `null`.
- The existing table at `server.test.mjs:~665` (spawned coordinator, `PRAGMA user_version=9`) expects stderr's last line to be `"Versionstead could not start: The monitoring database needs a newer Versionstead version."`.

Desktop: `coordinator-startup.test.mjs` keeps its exact-message assertion. It passes unchanged once the desktop strips the prefix.

- [ ] **Step 2: Run them**

Run: `pnpm --filter @versionstead/server... build && node --test apps/server/test/server.test.mjs`
Expected: FAIL (`startupFailureReason` is missing; the stderr text differs).

- [ ] **Step 3: Implement**

- Each listed throw site throws `new StartupFailure(sameMessage)`. Messages stay byte-identical, so their own tests still match. Check each message's callers first: a site also reached after startup keeps working, because `StartupFailure` is still an `Error`.
- `bin.ts` prints by `instanceof`, not by prefix. Its boot-task lock-conflict check becomes `error instanceof StartupFailure && error.message.startsWith("A coordinator already")`.
- The desktop's `startupReason` returns `startupFailureReason(lastLine)`.

- [ ] **Step 4: Run all tests**

Run: `pnpm check`, then the desktop smoke.
Expected: PASS.

- [ ] **Step 5: Commit** `refactor(server): mark owner-safe startup failures by type, not message text`

### Task A5: SQLite backup before migrating, and a damaged-database message

**Files:**

- Modify: `apps/server/src/storage.ts:84-118`
- Test: `apps/server/test/monitoring.test.mjs`

**Interfaces:**

- Consumes: `StartupFailure` from Task A4.
- Produces: backup file `join(dataDir, "monitoring.v1-backup.sqlite")`, written once before the v1→v2 migration.

- [ ] **Step 1: Write the failing tests**

- `"a version 1 database is backed up before it is migrated"`: build a v1 fixture the way the existing v1 migration test does. Open it with `MonitoringStorage`. Assert the backup file exists, its `PRAGMA user_version` is 1, and it still has `monitoring_state`. The live database is at version 2.
- `"a damaged database reports a fixed message"`: write 4 KiB of random bytes to `monitoring.sqlite`. Assert `new MonitoringStorage(dataDir)` throws a `StartupFailure` with message `"The monitoring database is damaged. Restore it from a backup or move it aside to start fresh."`.

- [ ] **Step 2: Run them**

Run: `pnpm --filter @versionstead/server build && node --test --test-name-pattern="backed up|damaged" apps/server/test/monitoring.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement**

- Before the migration transaction, when `version === 1` and the backup file does not exist, run `this.database.exec("VACUUM INTO '<escaped path>'")`. Escape `'` as `''`; the path comes from `dataDir`, never from project metadata.
- Wrap the open and the first pragma in a `try`. An error whose `errcode` is `26` (`SQLITE_NOTADB`) or `11` (`SQLITE_CORRUPT`) becomes the `StartupFailure` above. Add `"The monitoring database is damaged"` coverage to the `bin.ts` test table.
- No WAL pragma changes: nothing measured asks for them.

- [ ] **Step 4: Verify, document and commit**

Run: `pnpm check`
Expected: PASS.

Add one sentence to `docs/architecture.md` where the data folder is described (or `docs/security.md`, whichever lists data-folder files). It names `monitoring.v1-backup.sqlite` and `coordinator-start.log`: what each is, that both are owner-only, and that the log is truncated at each coordinator start and holds only startup output (a fatal crash's stack trace can include local paths).

Commit: `feat(server): back up a v1 database before migrating and name a damaged one`

### Task A6: One process-tree stop for package updates and project commands

**Files:**

- Create: `apps/server/src/adapters/process-tree.ts`
- Modify: `apps/server/package.json` (export `./adapters/process-tree`)
- Modify: `apps/server/src/adapters/global-tool-updates.ts:176-201`
- Modify: `apps/desktop/src/project-actions.ts:181-236`
- Test: create `apps/server/test/process-tree.test.mjs`; existing `global-tool-updates` and `project-actions` suites

**Interfaces:**

- Produces: `stopProcessTree(child: ChildProcess, exited: Promise<void>, graceMs: number, systemRoot = process.env.SystemRoot): Promise<void>`.
  - On Windows (an absolute `systemRoot`): `taskkill /PID <pid> /T /F` with a 5 s timeout, then `child.kill()`.
  - Elsewhere: SIGTERM to the group, SIGKILL after `graceMs`, destroy stdout/stderr after `2 × graceMs`, await `exited`, then poll with signal 0 until the group is gone or `2 × graceMs` has passed.
  - With no pid: `child.kill()`.
  - This is the `project-actions.ts` algorithm, moved.

- [ ] **Step 1: Write the failing test (POSIX only; skipped on win32)**

`"a process group that ignores SIGTERM is killed after the grace period"`. Spawn `process.execPath -e "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"` with `detached: true`. Build `exited` from `child.once("exit")`. Call `stopProcessTree(child, exited, 200)`. It must resolve within 2 s, with the group gone (`process.kill(-pid, 0)` throws ESRCH).

- [ ] **Step 2: Run it**

Run: `node --test apps/server/test/process-tree.test.mjs`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement and adopt**

- Move the algorithm. `project-actions.ts` calls it with its `done` promise and `this.graceMs`.
- `global-tool-updates.ts` calls it with its own exit promise and a 5,000 ms grace. Npm and Bun now get SIGTERM first; the old code sent SIGKILL at once.
- Keep each caller's failure message and state handling exactly.

- [ ] **Step 4: Verify and commit**

Run: `pnpm check`, then the desktop smoke.
Expected: PASS. Existing stop and quit tests in both suites pass unchanged.

Commit: `refactor: one process-tree stop with a grace period for updates and project commands`

**After Part A:** push `t3/phase2-followups`, open PR A, and wait for green CI.

---

## Part B: PR B (`t3/phase2-ui-tests`, from `main` after PR A merges)

### Task B1: Browser test runner for the web app

**Files:**

- Modify: `apps/web/package.json` (devDependencies and a `test:browser` script)
- Create: `apps/web/vitest.browser.config.ts`
- Modify: root `package.json` (`test:browser` script), `.github/workflows/ci.yml` (Linux step)
- Modify: `docs/development.md` (the new command)

- [ ] **Step 1: Pin versions**

Run: `corepack pnpm view @vitest/browser-playwright@5.0.1 peerDependencies`
Pin `@vitest/browser-playwright` to exactly `5.0.1`, matching Vite+'s bundled Vitest, and pin `playwright` to the newest version that peer range allows. Install with `pnpm add -D --filter @versionstead/web`.

- [ ] **Step 2: Configure**

`vitest.browser.config.ts` uses the `playwright()` provider, `instances: [{ browser: "chromium" }]`, `headless: true`, `include: ["src/**/*.browser.test.tsx"]`, and the same React and Tailwind plugins as `vite.config.ts`.

- Web script: `"test:browser": "vp test --config vitest.browser.config.ts --run"`. Use `vitest run --config …` if `vp test` does not accept `--config`; check with `vp test --help`.
- Root script: `"test:browser": "pnpm --filter @versionstead/web test:browser"`.
- It stays out of `pnpm check`: local machines may lack Chromium. CI runs it.

- [ ] **Step 3: CI**

Add a Linux step after `pnpm check`: `pnpm --filter @versionstead/web exec playwright install --with-deps chromium`, then `pnpm test:browser`.

- [ ] **Step 4: Smoke test the runner**

Add `apps/web/src/components/ui/button.browser.test.tsx`, `"a Button renders a native button of type button"`. Render `<Button>Save</Button>` and assert `getByRole("button", { name: "Save" })` has `type="button"`.

Run: `pnpm test:browser`
Expected: PASS. Run `playwright install chromium` locally first.

- [ ] **Step 5: Commit** `test(web): add a Vitest browser runner for rendered component tests`

### Task B2: Rendered command palette tests

**Files:**

- Create: `apps/web/src/command-palette.browser.test.tsx`
- Modify: `apps/web/src/command-palette.tsx` only if a test exposes a bug

- [ ] **Step 1: Write the tests**

Render the palette with the providers it needs (read `command-palette.tsx` and its callers for the context it uses) and a fixed snapshot. Assertions:

1. Typing "scan" then Shift+Home selects the input text (`selectionStart === 0`, `selectionEnd === 4`), and no option action runs.
2. Enter during IME composition (`compositionstart`, keydown Enter with `isComposing: true`, `compositionend`) runs no action.
3. Highlight the second result, then re-render with a snapshot that removes it. `aria-activedescendant` is either absent or names an element present in the listbox, and Enter does not run the removed item's action.
4. A `Menu` and a `Tooltip` opened in a centered `Dialog` lie fully inside the viewport and are the top element at their centers (`elementFromPoint`; for the tooltip, which ignores the pointer, check its bounding box instead). This guards the dialog `overflow: visible` and flex-column rules added after a by-eye check on 2026-12-18.

- [ ] **Step 2: Run them**

Run: `pnpm test:browser`
Expected: PASS, or a FAIL that shows a real bug. Fix the bug in `command-palette.tsx` (keyboard policy stays in the component) and rerun to PASS.

- [ ] **Step 3: Commit** `test(web): cover palette keyboard editing, IME Enter and live result removal`

### Task B3: Startup theme test

**Files:**

- Create: `apps/web/src/theme-boot.browser.test.tsx`

- [ ] **Step 1: Write the tests**

For each saved state (light, dark, system with the browser's color scheme emulated light, and invalid JSON in storage), seed `localStorage` with the keys `applySavedAppearance` reads (see `theme.tsx`) and call `applySavedAppearance()`. Assert the root element's mode class or attribute and `getComputedStyle(document.documentElement).backgroundColor` equal what the settled `Theme` provider renders for the same state. Invalid storage falls back to the default theme.

- [ ] **Step 2: Run and commit**

Run: `pnpm test:browser`
Expected: PASS.

Commit: `test(web): the saved appearance applies before the first render`

### Task B4: Buttons and badges take the component look

**Files:**

- Modify: `apps/web/src/index.css:1368-1455` (delete `.button*` and `.badge*` rules, including `.notice.warning .button.ghost`)
- Modify: `apps/web/src/ui.tsx:72-122` (drop the `"button"`/`"badge"` and variant/tone class names; keep the variant aliases)
- Modify: `apps/web/src/pages.tsx:1236` (raw `className="button outline"` becomes `buttonVariants({ variant: "outline" })`, or the `Button` component)
- Modify: `apps/web/src/components/ui/button.tsx` (coarse-pointer sizes)
- Modify: `apps/web/src/contrast.test.ts` (badge and ghost tests read the variant tokens)

- [ ] **Step 1: Capture "before"**

Run the desktop smoke with `VERSIONSTEAD_SMOKE_SCREENSHOT_DIR=<scratch>/before`, inside the same Xvfb and keyring wrapper. Keep the screenshots.

- [ ] **Step 2: Rewrite the contrast tests first**

- Badge tones: text `var(--<tone>)` (`--color-<tone>-foreground`) on `color-mix(in srgb, var(--<tone>) 8%, var(--background))` in light, and 16% in dark, reach 4.5:1. Success stays green, info stays blue, and their backgrounds differ.
- Ghost button: `var(--foreground)` on the warning notice background reaches 4.5:1.
- Remove the `.badge.*` and `.button.ghost` declaration reads.

Run: `node --test apps/web/src/contrast.test.ts`
Expected: PASS or FAIL. Record which tones fail. A failing tone is fixed in `badge.tsx` (stronger tint or foreground token), never by lowering the threshold.

- [ ] **Step 3: Delete the old styling**

Delete the CSS rules and wrapper class names, and fix `pages.tsx:1236`. Add coarse-pointer sizes to `buttonVariants`: `pointer-coarse:min-h-10` on `default`, `sm` and `compact`, and `pointer-coarse:size-10` on `icon`. Mouse density is unchanged.

Run: `grep -rn "\"button \|className=\"button\|\.button\b\|\.badge\b" apps/web/src --include=*.tsx --include=*.css`
Expected: no styling hits (`querySelector("button")` and similar DOM queries are fine).

- [ ] **Step 4: Verify**

Run: `pnpm check` and `pnpm test:browser`
Expected: PASS. Then run the desktop smoke with `VERSIONSTEAD_SMOKE_SCREENSHOT_DIR=<scratch>/after`.
Expected: PASS.

- [ ] **Step 5: Owner sign-off**

Show before/after pairs for the main views (Needs attention, This PC, Projects, Settings General and Appearance, an open dialog) and ask the owner to approve the new look. Do not commit until they approve. If they reject a specific element, adjust its variant and capture again.

- [ ] **Step 6: Commit** `feat(web): buttons and badges take their component styling, one source`

### Task B5: Native `title` tooltips on controls become accessible tooltips

**Files:**

- Modify: files where a native `title` attribute sits on an interactive element (start with `grep -rn " title=" apps/web/src --include=*.tsx`, then keep only those on `<button>`, `<Button>`, links and inputs; component `title` props are out of scope)

- [ ] **Step 1: Convert**

Wrap each interactive element that carries a native `title` in the house `Tooltip`/`TooltipTrigger`/`TooltipPopup` (as `global-tool-updates.tsx` does), and delete the `title`. Icon-only controls keep or gain an `aria-label`: a tooltip is not an accessible name. Leave `title` on non-interactive truncated text.

- [ ] **Step 2: Test**

Add one rendered test to the Task B1 setup: `"an icon button shows its tooltip on keyboard focus"`. Focus a converted icon button and assert the tooltip text becomes visible. Native `title` never shows on focus, so the test would fail on the old markup.

- [ ] **Step 3: Verify and commit**

Run: `pnpm check` and `pnpm test:browser`
Expected: PASS.

Commit: `fix(web): show control hints as keyboard-reachable tooltips`

### Task B6: Typecheck server and desktop tests, ratcheted per file

**Files:**

- Create: `apps/server/test/tsconfig.json`, `apps/desktop/test/tsconfig.json`
- Modify: `apps/server/package.json`, `apps/desktop/package.json` (`typecheck` scripts)
- Modify: test files that pass, or that pass after small fixes (add `// @ts-check` at line 1)

- [ ] **Step 1: Config**

Each `test/tsconfig.json` extends the base, with `allowJs: true`, `checkJs: false`, `noEmit: true`, `types: ["node"]`, `strict: false`, `noUncheckedIndexedAccess: false`, `exactOptionalPropertyTypes: false` and `include: ["./*.mjs"]`. A file is checked only when it starts with `// @ts-check`.

Desktop imports `../dist/*.js`, which has no `.d.ts`. Set `"declaration": true` in `apps/desktop/tsconfig.json` so tests check against declarations rather than emitted JS.

Each app's `typecheck` script appends `&& tsc -p test/tsconfig.json`.

- [ ] **Step 2: Opt files in**

For each test file: add `// @ts-check` and run `tsc -p test/tsconfig.json`.

- Zero errors: keep it.
- Up to about 10 errors, each a real fix or a one-line JSDoc cast (`/** @type {const} */` on a fixture literal): fix and keep.
- Otherwise remove the line. That file stays unchecked and is listed in the PR description.

All desktop test files are expected to opt in (13 errors in total today).

- [ ] **Step 3: Verify and commit**

Run: `pnpm check`
Expected: PASS. Then temporarily misspell an imported name in one checked file; `pnpm typecheck` must FAIL. Revert.

Commit: `test: typecheck the server and desktop tests that pass, one file at a time`

**After Part B:** push `t3/phase2-ui-tests` and open PR B. The PR description includes the screenshots and the list of unchecked test files.
