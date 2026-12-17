# T3 Code Comparison Improvements: Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the eight confirmed, overlapping improvements found by comparing Versionstead with `~/projects/t3code`: visible coordinator startup failures, isolated e2e data, renderer crash recovery, supported server imports, hardened CI, a typed desktop bridge, a smoke test outside `main.ts` that runs in CI, and searchable desktop-only settings.

**Architecture:** Each task is a small change inside the existing layers. Desktop changes stay in `apps/desktop/src`. The new types and channel names go in `packages/contracts/src/desktop.ts`. The new import paths are `exports` entries in `apps/server/package.json`. No new packages, services or dependencies.

**Tech Stack:** TypeScript 7, Node 24 `node:test`, Electron 44, Effect 4 (unchanged), pnpm 10.14, Vite+ (`vp`), GitHub Actions.

**Spec:** Merged findings from the three comparison reports (Opus 5.5, Astra 6.3, Gemini 4 Neon) in this session; repo rules in `AGENTS.md`, `CONTEXT.md`, `docs/architecture.md`, `docs/design.md`.

## Global Constraints

- Background scans must not install packages, restore dependencies, execute repository scripts, or upgrade software.
- Keep the coordinator loopback-only.
- Keep credentials, source content, lockfile contents and full local paths out of routine logs and owner-facing messages.
- Subprocesses: argument arrays, constrained executables, timeouts, bounded output.
- No new dependencies; no weakening of formatter, linter or TypeScript settings.
- Every task ends with `pnpm check` passing; desktop tasks also run `pnpm desktop:smoke`.
- The independent coordinator must keep running after the desktop quits (`detached: true`, `child.unref()`).
- `README.md` describes shipped state only; update it when a capability changes.

## Review Focus

- Coordinator exits immediately after spawn (lock held, bad data dir): the owner sees the real, path-free reason within seconds, not a 30 s generic timeout. (Task 1 test.)
- Coordinator crash output containing a stack trace with paths: the owner sees the generic message, never the raw line. (Task 1 test.)
- Renderer crashes repeatedly: the app stops reloading after 3 crashes in 60 s instead of looping forever; a clean exit never triggers a reload. (Task 3 test.)
- A channel added to `preload.cts` but not to `desktopChannels`, or the reverse: the build or test fails. (Task 6 test.)
- Browser (no desktop bridge) searching "login": no "Open Versionstead at login" result pointing to a row that does not exist. (Task 8 test.)

---

### Task 1: Report why the coordinator failed to start

**Files:**

- Modify: `apps/server/src/runtime.ts` (add `ownerSafeStartupMessage`)
- Modify: `apps/server/src/bin.ts:119-125` (use it instead of the inline regex)
- Modify: `apps/desktop/src/coordinator.ts:396-427` (spawn and wait loop)
- Test: `apps/desktop/test/coordinator.test.mjs`, `apps/server/test/server.test.mjs` (or the existing runtime test file)

**Interfaces:**

- Produces: `ownerSafeStartupMessage(message: string): boolean` exported from `@versionstead/server/runtime`. It is true only for the fixed, path-free prefixes now listed in `bin.ts`: `A coordinator already`, `Port must`, `Invalid `, `Data directory must`, `Web root must`, `The monitoring database `, `The coordinator lock file `, `Windows policy blocks`, `Windows could not restrict`.
- Produces: the startup log file `join(dataDir, "coordinator-start.log")`.

- [ ] **Step 1: Write the failing tests**

Server: `ownerSafeStartupMessage("A coordinator already owns this data directory") === true`; `ownerSafeStartupMessage("Error: ENOENT /home/x/y") === false`; `ownerSafeStartupMessage("") === false`.

Desktop, in `coordinator.test.mjs` (fresh temp `dataDir`, `VERSIONSTEAD_DATA_DIR` set before importing `../dist/coordinator.js`, as the existing test does): hold `acquireCoordinatorLock(dataDir)` with no `runtime.json`, then

```js
const started = performance.now();
await assert.rejects(
  desktop.ensureCoordinator(),
  (error) =>
    error instanceof desktop.StartupError && /A coordinator already owns/.test(error.message),
);
assert.ok(performance.now() - started < 10_000);
```

Release the lock in `finally`.

- [ ] **Step 2: Run them to verify they fail**

Run: `pnpm --filter @versionstead/server... build && pnpm --filter @versionstead/desktop build && node --test apps/desktop/test/coordinator.test.mjs`
Expected: FAIL. The desktop test either times out after 30 s or rejects with the generic "did not become ready" message.

- [ ] **Step 3: Implement**

- `runtime.ts`: add `ownerSafeStartupMessage` with the prefix list above. `bin.ts` calls it instead of its inline regex; the behavior is unchanged.
- `coordinator.ts`: before `spawn`, open `coordinator-start.log` for writing (`openSync(path, "w")`, mode `0o600`). Pass it as stderr: `stdio: ["ignore", "ignore", fd]`. Close the fd in the parent right after spawning. A file, not a pipe, so the detached coordinator never writes to a closed pipe after the desktop quits.
- Listen for the child's `exit` event alongside `error`. When it exits before it is ready: check `readyCoordinator()` once more (a competing session may have won the race). If that also fails, read at most the last 4 KiB of the log, take the last non-empty line, and throw `new StartupError(line)` if `ownerSafeStartupMessage(line)`. Otherwise throw the existing generic message.
- A real timeout keeps the existing generic message.
- Update the doc comment above `checkWindowsStartup` (coordinator.ts:125-130), which says the output is discarded.

- [ ] **Step 4: Run the tests to verify they pass**

Run the Step 2 command plus `pnpm --filter @versionstead/server test`.
Expected: PASS, and the desktop rejection arrives in under 10 s.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/runtime.ts apps/server/src/bin.ts apps/desktop/src/coordinator.ts apps/desktop/test/coordinator.test.mjs apps/server/test
git commit -m "fix(desktop): report why the coordinator exited before it was ready"
```

---

### Task 2: Keep e2e tests off the owner's real data directory

**Files:**

- Modify: `e2e.config.ts:31-42`

- [ ] **Step 1: Remove the default-directory fallback**

In `secrets.accessToken`, read the token only from `testDataDir`, then fall back to `process.env.VERSIONSTEAD_ACCESS_TOKEN`. Drop the `undefined` (default data dir) entry from the loop and the comment that mentions it. Keep `reuseExisting: true`: a reused dev server that runs on the real data directory then refuses the test token, so tests fail instead of scanning into real evidence. Add a one-line comment saying so.

- [ ] **Step 2: Verify**

Run: `pnpm fmt:check && pnpm lint`
Expected: PASS. Then, with no dev server running, `pnpm test:e2e` still starts `pnpm dev` with the test data directory and gets a token (manual check; e2e needs a model key).

- [ ] **Step 3: Commit**

```bash
git add e2e.config.ts
git commit -m "test(e2e): never read the default data directory's access token"
```

---

### Task 3: Recover the window after a renderer crash

**Files:**

- Modify: `apps/desktop/src/window.ts` (add the pure decision)
- Modify: `apps/desktop/src/main.ts` `createWindow` (around line 231)
- Test: `apps/desktop/test/window.test.mjs`

**Interfaces:**

- Produces: `rendererRecovery(reason: string, recentCrashes: readonly number[], now: number): "ignore" | "reload" | "recreate"` in `window.ts`. The `"clean-exit"` reason gives `"ignore"`. Fewer than 3 crashes in the last 60 000 ms gives `"reload"`, otherwise `"recreate"`.

- [ ] **Step 1: Write the failing test**

```js
assert.equal(rendererRecovery("clean-exit", [], 0), "ignore");
assert.equal(rendererRecovery("crashed", [], 100_000), "reload");
assert.equal(rendererRecovery("oom", [50_000, 60_000], 100_000), "reload");
assert.equal(rendererRecovery("crashed", [50_000, 60_000, 90_000], 100_000), "recreate");
assert.equal(rendererRecovery("crashed", [1_000, 2_000, 3_000], 100_000), "reload"); // older than 60 s
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm --filter @versionstead/desktop build && node --test apps/desktop/test/window.test.mjs`
Expected: FAIL. `rendererRecovery` is not exported.

- [ ] **Step 3: Implement**

Add `rendererRecovery` to `window.ts`. In `createWindow`, keep a module-level `rendererCrashes: number[]`. Handle `window.webContents.on("render-process-gone", (_event, details) => ...)`: ignore while `quitting`. On `"reload"`, record the time and call `window.webContents.reload()`. On `"recreate"`, clear the list and call `window.destroy()`; the existing `closed` handler sets `window = null`, and the next tray click recreates the window through `showWindow`. Log only `Renderer process ended: <reason>` with no paths.

- [ ] **Step 4: Run it to verify it passes**

Run the Step 2 command.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/window.ts apps/desktop/src/main.ts apps/desktop/test/window.test.mjs
git commit -m "fix(desktop): reload the window after a renderer crash, with a retry limit"
```

---

### Task 4: Import server code through package exports, not `server/dist`

**Files:**

- Modify: `apps/server/package.json` `exports`
- Modify: `apps/desktop/src/coordinator.ts:25-30`, `global-tool-updates.ts:13-14`, `login-item.ts:7`, `project-actions.ts:10`, `main.ts:37`
- Modify: `apps/desktop/scripts/smoke-test.mjs:12-17`

**Interfaces:**

- Produces these subpaths, each with `types` → `./dist/<path>.d.ts` and `default` → `./dist/<path>.js`, in the format of the existing `./runtime` entry: `./adapters/inventory`, `./adapters/tool-paths`, `./adapters/background-host`, `./adapters/global-tool-updates`, `./adapters/projects`, `./web-files`.

- [ ] **Step 1: Add the six exports and rewrite the imports**

Each `../../server/dist/<path>.js` import becomes `@versionstead/server/<path>`. Keep `new URL("../../server/dist/bin.js", import.meta.url)` in `coordinator.ts:367`: that is the path of the executable to spawn, not an import. Tests under `apps/desktop/test` may keep importing internal modules such as `monitoring.js`.

- [ ] **Step 2: Verify**

Run: `grep -rn "server/dist" apps/desktop/src apps/desktop/scripts`
Expected: only `coordinator.ts` (the `bin.js` URL).
Run: `pnpm check`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add apps/server/package.json apps/desktop/src apps/desktop/scripts/smoke-test.mjs
git commit -m "refactor(desktop): import server adapters through package exports"
```

---

### Task 5: Pin CI actions, cancel outdated pull-request runs, keep pins updated

**Files:**

- Modify: `.github/workflows/ci.yml`
- Create: `.github/dependabot.yml`

- [ ] **Step 1: Resolve the current tags to commit SHAs**

Run: `git ls-remote https://github.com/actions/checkout 'refs/tags/v7*'` (likewise `actions/setup-node`, `pnpm/action-setup` with `v6*`). Take the newest full release tag (e.g. `v7.x.y`) and its commit (the `^{}` line when the tag is annotated).

- [ ] **Step 2: Edit the workflow**

Replace each `uses: owner/repo@vN` with `uses: owner/repo@<40-char sha> # vN.x.y`. Add at the top level:

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

Create `.github/dependabot.yml`: `version: 2`, one `package-ecosystem: github-actions` entry, `directory: /`, weekly schedule.

- [ ] **Step 3: Verify**

Run: `pnpm fmt:check`
Expected: PASS. After pushing, two quick pushes to one pull request cancel the older run, and `main` runs still finish independently.

- [ ] **Step 4: Commit**

```bash
git add .github/workflows/ci.yml .github/dependabot.yml
git commit -m "ci: pin actions to commit SHAs and cancel superseded PR runs"
```

---

### Task 6: Define the desktop bridge once in contracts

**Files:**

- Modify: `packages/contracts/src/desktop.ts`
- Modify: `apps/desktop/src/preload.cts`
- Modify: `apps/desktop/src/main.ts` (every `ipcMain.handle`, line 435's `webContents.send`)
- Modify: `apps/web/src/pages.tsx:548-574`
- Test: create `apps/desktop/test/bridge.test.mjs`

**Interfaces:**

- Produces, in `@versionstead/contracts/desktop`:
  - `desktopChannels`: an `as const` object holding all 15 channel strings now in `preload.cts`. The keys are `notificationSummary`, `windowTheme`, `selectProjectDirectory`, `runProjectAction`, `projectActionStatus`, `projectActionStop`, `projectActionShell`, `loginItem`, `loginItemSet`, `globalToolUpdateStart`, `globalToolUpdateCommand`, `globalToolUpdateStatus`, `globalToolUpdateAll`, `globalToolUpdateStop` and `globalToolUpdateBatch`, each mapped to its existing `versionstead:…` string.
  - `interface DesktopBridge`: exactly the members of the `window.versionstead` type now declared in `pages.tsx:550-572`, with the same optional markers.

- [ ] **Step 1: Write the failing test**

`bridge.test.mjs`: read `apps/desktop/dist/preload.cjs` and `dist/main.js` as text. Collect `/"versionstead:[a-z-]+"/g` from the preload and compare the sorted set with `Object.values(desktopChannels)` sorted (`assert.deepEqual`). Assert that `main.js` has no match for `/["'`]versionstead:[a-z]/`, so every handler uses `desktopChannels`; `"versionstead:"`protocol checks and`versionstead://` URLs do not match.

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm --filter @versionstead/desktop... build && node --test apps/desktop/test/bridge.test.mjs`
Expected: FAIL. `desktopChannels` is not exported.

- [ ] **Step 3: Implement**

- Add `desktopChannels` and `DesktopBridge` to `desktop.ts`.
- In `preload.cts`, add `import type { DesktopBridge } from "@versionstead/contracts/desktop";` (type-only; a sandboxed preload cannot load workspace modules at runtime). Assign the object to a `const` with `satisfies DesktopBridge` before `exposeInMainWorld`. Keep the channel strings as literals here; the test keeps them equal to the contract.
- In `main.ts`, every handler and the `send` use `desktopChannels.<key>`. The two `for (const operation of [...])` loops become explicit `[operation, channel]` pairs.
- In `pages.tsx`, the `declare global` becomes `interface Window { versionstead?: DesktopBridge }` with a type import.
- Replies stay `unknown` and are still decoded where they are used.

- [ ] **Step 4: Run it to verify it passes**

Run the Step 2 command, then `pnpm check`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/contracts/src/desktop.ts apps/desktop/src/preload.cts apps/desktop/src/main.ts apps/web/src/pages.tsx apps/desktop/test/bridge.test.mjs
git commit -m "refactor(desktop): define the preload bridge and its channels in contracts"
```

---

### Task 7: Move the smoke test out of `main.ts` and run it in Linux CI

**Files:**

- Create: `apps/desktop/src/smoke.ts`
- Modify: `apps/desktop/src/main.ts:469-2345` (remove `runSmoke`), `main.ts` startup (`if (smoke) await runSmoke()`)
- Modify: `.github/workflows/ci.yml`

**Interfaces:**

- Consumes: the `desktopChannels` names from Task 6, if the moved code references channels.
- Produces: `export async function runSmoke(context: SmokeContext): Promise<void>` in `smoke.ts`. `SmokeContext` gives getters for the mutable `main.ts` state (`window()`, `tray()`, `runtime()`, `started()`) and direct references for the rest of what `runSmoke` reads today: `requestedFiles`, `notifications`, `projectActionRunner`, `globalToolUpdateRunner`, `captureWindowPreferences`, `persistWindowPreferences`, `loginContext`, `showWindow`, `trayIcon`. `tsc` reports anything missed.

- [ ] **Step 1: Move the function**

Cut `runSmoke` into `smoke.ts` unchanged, except that reads of `main.ts` state go through `context`. In `main.ts`, replace the call with `await (await import("./smoke.js")).runSmoke({...})`, so normal launches never load the smoke code.

- [ ] **Step 2: Verify locally**

Run: `pnpm build && pnpm desktop:smoke` (on a headless Linux machine, `xvfb-run -a pnpm desktop:smoke`).
Expected: the same pass output as before the move. `wc -l apps/desktop/src/main.ts` is under 800.

- [ ] **Step 3: Add the CI step**

After `pnpm check`, add a Linux-only step: `xvfb-run -a pnpm desktop:smoke`. If the smoke needs Bun for the PC scan section, first add a SHA-pinned `oven-sh/setup-bun` step (same pinning rule as Task 5). Live npm and Bun update fixtures stay opt-in (`VERSIONSTEAD_SMOKE_VERIFY_GLOBAL_UPDATES` unset).

- [ ] **Step 4: Verify in CI**

Push the branch.
Expected: the Linux job runs the desktop smoke and passes. If the tray or notifications cannot start under xvfb, report the exact failing check instead of disabling it.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/smoke.ts apps/desktop/src/main.ts .github/workflows/ci.yml
git commit -m "refactor(desktop): load the smoke test from its own module and run it in Linux CI"
```

---

### Task 8: Make desktop-only settings findable in search and the palette

**Files:**

- Modify: `apps/web/src/settings-navigation.ts`
- Modify: `apps/web/src/palette-items.ts:31,58`
- Modify: `apps/web/src/router.tsx:563`, wherever `paletteItems` is called from the palette component
- Modify: `apps/web/src/settings.tsx:131-135` (drop `searchable={false}` on the login row)
- Test: `apps/web/src/settings-navigation.test.ts`, `apps/web/src/palette-items.test.ts`

**Interfaces:**

- Produces: `searchSettings(query: string, desktop = false)` and `paletteItems(snapshot, query, connected, desktop = false)`. Desktop-only rows (`"Open Versionstead at login"` under `/settings/general`) are included only when `desktop` is true. Row keyword for it: `"startup login autostart"`.
- Callers pass `desktop = Boolean(window.versionstead?.loginItem && window.versionstead.setLoginItem)`, the same condition `LoginItemRow` renders under.

- [ ] **Step 1: Write the failing tests**

```ts
assert.equal(searchSettings("startup", true)[0]?.target, "setting-open-versionstead-at-login");
assert.equal(
  searchSettings("open at login", true)[0]?.target,
  "setting-open-versionstead-at-login",
);
assert.deepEqual(
  searchSettings("startup").map((s) => s.target),
  [],
);
assert.ok(
  paletteItems(snapshot, "login", true, true).some((i) => i.label === "Open Versionstead at login"),
);
assert.ok(
  !paletteItems(snapshot, "login", true).some((i) => i.label === "Open Versionstead at login"),
);
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test apps/web/src/settings-navigation.test.ts apps/web/src/palette-items.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Add a `desktopEntries` list beside `entries` with the same shape, plus the row keyword. `searchSettings` filters desktop entries out unless `desktop`. Thread the flag through `paletteItems` and both callers. Remove `searchable={false}` from the login `SettingRow` so it carries the target id.

- [ ] **Step 4: Run them to verify they pass**

Run the Step 2 command, then `pnpm check`.
Expected: PASS. In the desktop app, typing "startup" in settings search focuses the login switch (checked by `pnpm desktop:smoke`, or by hand).

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/settings-navigation.ts apps/web/src/settings-navigation.test.ts apps/web/src/palette-items.ts apps/web/src/palette-items.test.ts apps/web/src/router.tsx apps/web/src/settings.tsx
git commit -m "feat(web): find desktop-only settings in search and the command palette"
```

---

## Phase 2 (separate plans, after Phase 1 merges)

Each needs its own design decision first, so none is scheduled here:

1. **One styling source for Button and Badge.** The unlayered `.button` and `.badge` rules (`index.css:1368-1455`) override the CVA variants. Moving their values into the variants keeps today's look; deleting them adopts the CVA look. Either choice needs screenshots, and `contrast.test.ts` reads `.badge.*` and must follow.
2. **Typecheck the server and desktop tests.** Convert `*.test.mjs` to `.test.ts` run from source, and replace real-time sleeps with `mock.timers`.
3. **One subprocess helper.** Unify the ~10 spawn sites and the two process-tree stop routines; decide graceful-then-kill as the single policy.
4. **Rendered command-palette tests.** Cover keyboard editing, IME Enter, and live result removal; needs a browser test runner decision (no new framework without one).
5. **SQLite.** Back up before migrating, review WAL pragmas, and add a typed corrupt-database error.
6. **Typed owner-safe errors.** Replace message-prefix matching (`ownerSafeStartupMessage`, from Task 1) with error types.
7. **Small items.** Touch targets on compact buttons, a startup theme test, an idle polling transfer budget, the `DialogPortalContainer` fix in menu, tooltip and sheet, `title=` → tooltip, and immutable caching for `/assets/*`.
