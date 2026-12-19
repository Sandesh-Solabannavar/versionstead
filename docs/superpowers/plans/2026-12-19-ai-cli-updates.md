# AI Coding CLI Updates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** This PC lists Claude Code, Codex and Antigravity installed by their vendors' installers, says when a newer version exists, and updates one when the owner clicks **Update now**.

**Architecture:**

- A new read-only adapter, `vendor-tools.ts`, finds the three CLIs, reads their versions and asks each vendor's feed for the latest.
- The PC scan adds its rows to the existing inventory, so findings, notifications and the table come from existing code.
- The existing desktop update runner gets a vendor branch that runs `<cli> update` without a time limit.

**Tech Stack:** TypeScript, Node 24, effect `Schema` (contracts), React (web), Electron, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-19-ai-cli-updates-design.md` (approved 2026-12-19). Read it first.

## Global Constraints

- Nothing updates without a click on **Update now**. Update all, paired PCs and scans never start a vendor update.
- `vendor-tools.ts` only reads. Code that runs an update lives in `global-tool-updates.ts`, which scans never import.
- Vendor rows have `vendor` set and no `manager` or `packageId`. `origin` is absent for a proven vendor install and `"unknown"` for another copy. Only a proven install may have `updateStatus` `"available"` or `"current"`.
- Hosts contacted, each only when that tool's proven install is found: `downloads.claude.ai`, `releases.openai.com`, `antigravity-cli-auto-updater-974169037036.us-central1.run.app`. Use `readSource` with `limit: 1024 * 1024`. Send nothing but a plain GET.
- Version probe: `--version`, 15-second limit, 4096 bytes of output, empty folder, no shell, with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `DISABLE_AUTOUPDATER=1` set.
- A vendor update has no time limit, and quitting Versionstead does not stop it.
- Names: `Claude Code`, `Codex`, `Antigravity`. Sources: `Claude installer`, `Codex installer`, `Antigravity installer`, and `Other install` for another copy. Commands: `claude update`, `codex update`, `agy update`.
- Error text is fixed copy from this plan. Paths and CLI output never reach the state, the renderer or a log.
- No test runs a real `claude`, `codex` or `agy`, or contacts a real feed. Use temporary homes, stand-in files and injected `run` and `fetcher`.
- Never run a real vendor update on this machine.
- AGENTS.md applies: argument arrays, validation at boundaries, `pnpm check` before claiming done, honest shipped-state docs.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Put `/tmp/claude-1000/pnpmshim` and `$HOME/.nvm/versions/node/v24.22.2/bin` first on PATH. Server and desktop tests read `dist`, so build first: `pnpm --filter @versionstead/desktop... build`.

## Review Focus

1. **The CLI updated itself between the scan and the click.** The update is refused with the scan-again message, and the rescan that follows shows the new version. Task 3.
2. **The vendor's command exits 0 without changing anything,** as when an administrator pins a version. The row reports a failure, never "updated". Task 3.
3. **A scan runs while the CLI is being replaced,** so `--version` fails. The previous row stays, unverified; it does not vanish or read as current. Tasks 1 and 2.
4. **The home folder is reached through a symlink, or has spaces in its name.** The install is still recognised as the vendor's. Task 1.
5. **The same CLI is installed twice, by npm and by the vendor.** Each copy has one row with its own updater, and neither is listed twice. Task 1.

---

### Task 1: Find the three CLIs and check their versions

**Files:**

- Modify: `packages/contracts/src/monitoring.ts` (beside `Installation`, line 39)
- Modify: `apps/server/src/adapters/tool-paths.ts` (`ToolRunner`, `runBounded`, lines 25–46)
- Create: `apps/server/src/adapters/vendor-tools.ts`
- Test: `apps/server/test/vendor-tools.test.mjs`

**Interfaces:**

- Produces, in contracts:
  - `VendorTool = Schema.Literals(["claude", "codex", "antigravity"])` and its type
  - `vendorTools: Record<VendorTool, { name: string; source: string; command: string }>`, with the Global Constraints copy
  - `Installation.vendor: Schema.optional(VendorTool)`
- Produces, in `tool-paths.ts`: `ToolRunner = (file: string, args: string[], options?: { timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<string>`. Defaults stay 5000 ms and no extra environment.
- Produces, in `vendor-tools.ts`:
  - `type VendorHost = { platform: NodeJS.Platform; arch: string; env: NodeJS.ProcessEnv; home: string; directories: readonly string[]; run: ToolRunner; fetcher: typeof fetch }`
  - `vendorHost(overrides?: Partial<VendorHost>): VendorHost`, defaulting to this process
  - `vendorLocation(tool: VendorTool, host: VendorHost): { executable: string; codexHome: string | null } | null`, null when a needed variable is missing
  - `readVendorInstallation(tool: VendorTool, host: VendorHost): Promise<Installation | null>`: the proven install with `updateStatus: "unknown"`, or null when there is none; rejects when it is there but its version cannot be read
  - `latestVendorVersion(tool: VendorTool, host: VendorHost, signal?: AbortSignal): Promise<string>`
  - `inspectVendorTools(listed: readonly Installation[], signal?: AbortSignal, host?: VendorHost): Promise<VendorResult>`, with `type VendorResult = { installations: Installation[]; unreadRoots: string[]; coverage: string[]; errors: string[] }`

- [ ] **Step 1: Write the failing location and shape tests**

Location strings, for injected platforms (homes `/home/o` and `C:\Users\o`):

| Case                             | `executable`                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| claude, linux and darwin         | `/home/o/.local/bin/claude`                                                          |
| claude, win32                    | `C:\Users\o\.local\bin\claude.exe`                                                   |
| codex, linux                     | `/home/o/.codex/packages/standalone/current/bin/codex`, `codexHome` `/home/o/.codex` |
| codex, win32, `CODEX_HOME=D:\cx` | `D:\cx\packages\standalone\current\bin\codex.exe`, `codexHome` `D:\cx`               |
| antigravity, linux               | `/home/o/.local/bin/agy`                                                             |
| antigravity, win32               | `%LOCALAPPDATA%\agy\bin\agy.exe`; null when `LOCALAPPDATA` is unset                  |

Use a relative `CODEX_HOME` too: it is ignored in favour of `~/.codex`.

Shape tests use a temporary home on the real platform:

- Claude on POSIX is proven when the launcher is a symlink whose real path is inside `<$XDG_DATA_HOME or ~/.local/share>/claude/versions`. A regular file there returns null. On Windows a regular file is proven.
- Codex is proven when the real path is inside `<codexHome>/packages/standalone`. Create `current` with `symlink(target, path, "junction")` so Windows CI can.
- Antigravity is proven when the location is a regular file, not a symlink.
- Repeat the Claude or Codex case with a home named `owner home` that is reached through a symlink (a junction on Windows): still proven.
- `id` is 32 hex characters and changes with the version; `rootId` does not.
- `run` gets `["--version"]`, `timeout: 15000` and both self-update switches.

- [ ] **Step 2: Write the failing version and feed tests**

```js
for (const [output, version] of [
  ["2.1.353 (Claude Code)\n", "2.1.353"],
  ["codex-cli 0.179.0\n", "0.179.0"],
  ["1.6.1\n", "1.6.1"],
])
  // readVendorInstallation resolves with this version
```

- `"no version here"` and a rejected `run` both reject `readVendorInstallation`.
- Claude requests `https://downloads.claude.ai/claude-code-releases/latest`. With `{"autoUpdatesChannel":"stable"}` in `$CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`) it requests `/stable`. Malformed JSON, or any other channel value, means `latest`.
- Codex requests `https://releases.openai.com/codex/channels/latest`; `{"assets":[],"tag_name":"rust-v0.179.0"}` gives `0.179.0`.
- Antigravity on linux/x64 requests `<base>/manifests/linux_amd64.json`, on win32/arm64 `windows_arm64.json`; `{"version":"1.6.1"}` gives `1.6.1`.
- An HTML page, `2.1.353-beta.1`, a missing field and a body over 1 MiB each reject.

- [ ] **Step 3: Write the failing `inspectVendorTools` tests**

- Installed `2.1.340`, feed `2.1.353`: `availableVersion: "2.1.353"`, `updateStatus: "available"`, `updateCheckedAt` set, `vendor: "claude"`, `name: "Claude Code"`, `source: "Claude installer"`, `channel: "Stable"`, `scope: "user"`, and no `manager`, `packageId` or `origin` key.
- Installed newer than or equal to the feed: `updateStatus: "current"`, `availableVersion: null`.
- Installed prerelease: `channel: "Prerelease"`, `updateStatus: "unknown"`, no feed request.
- Feed fails: the row stays with `updateStatus: "unknown"`, and `errors` has `Claude Code: the latest version could not be checked.`
- `--version` fails: no row, its `rootId` is in `unreadRoots`, and `errors` has `Claude Code: the installed version could not be read.`
- Nothing installed: all four lists are empty and nothing is requested.
- Another copy, a file in an injected directory: `source: "Other install"`, `origin: "unknown"`, `updateStatus: "unknown"`, no feed request, and a coverage line `Claude Code: another copy is listed but not checked or updated.`
- A `~/.local/bin/codex` that links to the proven Codex is not listed again.
- With `listed` holding an npm `@openai/codex` row, a `codex` whose real path contains `node_modules` is not listed. With `listed` empty it is, as `Other install`.
- A path `miseShim` recognises is never passed to `run`; coverage has `Codex: a mise shim was found and not run.`

- [ ] **Step 4: Run the tests to see them fail**

Run: `pnpm --filter @versionstead/desktop... build && node --test apps/server/test/vendor-tools.test.mjs`
Expected: FAIL, `vendor-tools.js` not found.

- [ ] **Step 5: Implement the contract and `ToolRunner` changes, then `vendor-tools.ts`**

- Use `win32` or `posix` from `node:path` by `host.platform`, as `toolDirectories` does. Compare real paths on both sides.
- `rootId = identity("vendor-tool", tool, executable)`; `id = identity("vendor-tool", tool, executable, version)`.
- Version: the first `\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?` in the output that passes `semver.valid`. A feed version must match `^\d+\.\d+\.\d+$` in full.
- Claude's channel: the owner's settings, then `managed-settings.json` overriding them, from `/etc/claude-code`, `/Library/Application Support/ClaudeCode` or `%ProgramFiles%\ClaudeCode`. Read with `readSelectedFile`, limit 256 KiB; any failure counts as no value. Add `// shortcut: managed-settings.d drop-ins are not read, add them if a managed PC shows a wrong latest version`.
- Other copies: search `host.directories`, plus `%LOCALAPPDATA%\Microsoft\WinGet\Links` on Windows, for `claude`, `codex` or `agy` (`.exe` on Windows). List only the first that is left after the exclusions.
- Check the three tools at the same time. An aborted `signal` rejects with `InputError("The global tool scan was interrupted.")`, as in `inventory.ts`; every other failure goes into `errors`.

- [ ] **Step 6: Run the tests to see them pass**

Run the Step 4 command. Expected: PASS.

- [ ] **Step 7: Check against this machine, read-only**

Run from the repository root:

```bash
node -e 'import("./apps/server/dist/adapters/vendor-tools.js").then(async (m) => console.log((await m.inspectVendorTools([])).installations.map((i) => [i.name, i.version, i.source, i.updateStatus, i.availableVersion])))'
```

Expected: Claude Code, Codex and Antigravity, each from its vendor's installer and `current` or `available`. Put the output in the report.

- [ ] **Step 8: Commit**

```bash
git add packages/contracts/src/monitoring.ts apps/server/src/adapters/tool-paths.ts apps/server/src/adapters/vendor-tools.ts apps/server/test/vendor-tools.test.mjs
git commit -m "feat(server): find vendor-installed AI CLIs and check their latest versions"
```

---

### Task 2: Add them to the PC scan and its findings

**Files:**

- Modify: `apps/server/src/adapters/inventory.ts` (`InventoryResult` line 50, `inspectInventory` line 667)
- Modify: `apps/server/src/monitoring.ts` (PC scan merge and findings, lines 1124–1235)
- Test: `apps/server/test/inventory.test.mjs`, `apps/server/test/monitoring.test.mjs`, `apps/server/test/paired-evidence.test.mjs`

**Interfaces:**

- Consumes: `inspectVendorTools`, `VendorResult`.
- Produces: `InventoryResult.unreadVendorRoots?: string[]`; `inspectInventory(…, cache?, vendors: typeof inspectVendorTools = inspectVendorTools)`.

- [ ] **Step 1: Write the failing inventory tests**

Call `inspectInventory` in `"background"` mode with a `not-installed` npm and Bun source as `previous`, and a stand-in `vendors`:

- Its rows, coverage and errors are appended; `unreadVendorRoots` is passed on; it receives the npm and Bun rows as `listed`.
- npm and Bun `complete`, with a vendor error: `inventoryChecks` and `updateChecks` become `partial`.
- npm and Bun `failed` or `unsupported`, with a checked vendor row: that status becomes `partial`. With no vendor row it is unchanged.

- [ ] **Step 2: Write the failing monitoring tests**

Follow "global tool findings preserve failed roots…" (line 1230), with an injected `inventoryLookup`:

- A vendor row that is `available` gives one `update` finding with `packageName: null`, `name: "Claude Code"`, `source: "Claude installer"` and the description `A newer release is available from the vendor.` No release-facts request is made for it.
- Next scan: the row is gone and its `rootId` is in `unreadVendorRoots`. The previous row stays with `updateStatus: "unknown"`, and the finding stays.
- Next scan: the row is gone and not unread. The row and its finding are removed.
- Same id, `updateStatus: "unknown"` because the feed failed: the previous `availableVersion` and `updateCheckedAt` are kept.

- [ ] **Step 3: Write the failing compatibility test**

In `paired-evidence.test.mjs`: evidence containing a vendor row decodes with `decodeRemoteEvidence` and keeps `vendor`. It also decodes through an `Installation` schema built without the `vendor` field, which drops the field and keeps the row.

- [ ] **Step 4: Run the tests to see them fail**

Run: `pnpm --filter @versionstead/desktop... build && node --test apps/server/test/inventory.test.mjs apps/server/test/monitoring.test.mjs apps/server/test/paired-evidence.test.mjs`
Expected: the new tests FAIL.

- [ ] **Step 5: Implement**

In `monitoring.ts`, extend the existing merge and the existing finding loop; do not add a second one. A vendor row skips the deprecation finding and is never added to `publicUpdates`.

- [ ] **Step 6: Run the tests to see them pass, then commit**

```bash
git add apps/server/src/adapters/inventory.ts apps/server/src/monitoring.ts apps/server/test
git commit -m "feat(server): include vendor-installed AI CLIs in PC scans"
```

---

### Task 3: Update one from the desktop app

**Files:**

- Modify: `packages/contracts/src/global-tool-updates.ts` (`GlobalToolUpdateRun.manager`, line 21)
- Modify: `apps/server/src/adapters/global-tool-updates.ts`
- Modify: `apps/desktop/src/global-tool-updates.ts`
- Test: `apps/server/test/global-tool-updates.test.mjs`, `apps/desktop/test/global-tool-updates.test.mjs`

**Interfaces:**

- Consumes: `readVendorInstallation`, `vendorLocation`, `vendorHost`, `vendorTools`.
- Produces:
  - `GlobalToolUpdateRun.manager` accepts `"npm" | "bun" | "vendor"`. A vendor run's `packageId` is the tool's key, such as `"claude"`. `GlobalToolUpdateBatchItem` does not change.
  - `GlobalToolUpdatePlan.source: GlobalToolSource | null`, null for a vendor plan.
  - `resolveGlobalToolUpdate` takes `options.vendor?: VendorHost`; `verifyGlobalToolUpdate(plan, item, host?: VendorHost)`.

- [ ] **Step 1: Write the failing adapter tests**

Resolve:

- The plan has the location's absolute `executable`, `args: ["update"]`, `command: "claude update"` and `source: null`. npm and Bun discovery is not called.
- A Codex plan's environment has `CODEX_HOME` set to the owning home. An Antigravity plan's environment has no `AGY_CLI_DISABLE_AUTO_UPDATE` in any letter case, even when the process has one.
- A different version now, or no proven install now, rejects with `This installation or its source changed. Scan this PC before updating.`
- `item.updateStatus` other than `"available"` rejects.
- A read-only folder (skip on Windows and as root) rejects with `Claude Code's folder is not writable. Run "claude update" in an authorized terminal, then scan this PC.`

Execute, with `process.execPath` standing in for the updater:

- Exit 0 resolves; exit 3 rejects with `The updater exited with code 3. Run "claude update" in a terminal to see why, then scan this PC.`
- With `timeoutMs` 50, an updater that takes 500 ms still resolves.
- Aborting rejects within a second with `Versionstead closed while the updater was running. Scan this PC to see the result.`, and the updater still writes its marker file afterwards.
- A separate Node process that calls `executeGlobalToolUpdate` and then exits does not stop the updater: the marker file appears. This one matters on Windows, where a child that is not detached dies with its parent.

Verify:

- The version shown, and a newer one, both resolve.
- The old version rejects with `The updater finished, but Claude Code is still 2.1.340. Run "claude update" in a terminal to see why, then scan this PC.`
- An unreadable version rejects with `The updater finished, but the installed version could not be read. Scan this PC.`

- [ ] **Step 2: Write the failing runner tests**

- `start` with a vendor item runs resolve, execute, verify and refresh. Its messages are `Updating Claude Code…`, then `Claude Code updated.`
- `startAll` with a vendor item throws `A package has no verified update. Scan this PC again.`, and nothing runs. This is also the path a paired PC's request takes.
- While a vendor update runs, `active` is true, and an npm update in another root can still start.

- [ ] **Step 3: Run the tests to see them fail**

Run: `pnpm --filter @versionstead/desktop... build && node --test apps/server/test/global-tool-updates.test.mjs apps/desktop/test/global-tool-updates.test.mjs`
Expected: the new tests FAIL.

- [ ] **Step 4: Implement**

- Branch on `item.vendor` at the top of resolve and verify, and on `plan.source === null` in execute. Reuse the existing sanitized environment.
- Spawn the vendor updater with `detached: true` on every platform, `stdio: "ignore"`, `windowsHide: true` and no shell. On abort, `unref()` it and reject. Comment why: Node ends children that are not detached when it exits on Windows, and a half-finished update can leave the CLI broken.
- Writable means the launcher's folder and the launcher file. Only `EACCES`, `EPERM` and `EROFS` refuse, because a running program can report `ETXTBSY`.

- [ ] **Step 5: Run the tests to see them pass, then commit**

```bash
git add packages/contracts/src/global-tool-updates.ts apps/server/src/adapters/global-tool-updates.ts apps/desktop/src/global-tool-updates.ts apps/server/test/global-tool-updates.test.mjs apps/desktop/test/global-tool-updates.test.mjs
git commit -m "feat(desktop): update vendor-installed AI CLIs with their own updater"
```

---

### Task 4: Show them on This PC

**Files:**

- Modify: `apps/web/src/upgrade-commands.ts` (`globalUpgradeCommand`, line 245)
- Modify: `apps/web/src/monitoring-view.ts` (lines 313, 673, `filterInstallations` 959, `pcUpdateState` 980, 1075)
- Modify: `apps/web/src/global-tool-updates.tsx` (the two hooks, `GlobalToolUpdateButton`, `GlobalToolUpdateDetails`)
- Modify: `apps/web/src/pages.tsx` (lines 1383, 1616–1870, 3254), `apps/web/src/settings.tsx` (285, 1257), `apps/web/src/exports.ts` (134)
- Modify: `apps/desktop/src/smoke.ts` (line 238)
- Test: `apps/web/src/upgrade-commands.test.ts`, `monitoring-view.test.ts`, `update-all.test.ts`, and `exports.test.ts` for the changed label

**Interfaces:**

- Consumes: `vendorTools`, `Installation.vendor`.
- Produces:
  - `globalUpgradeCommand` accepts `vendor` and `updateStatus`.
  - `canUpdateInstallation(item: Installation, remote: boolean): boolean` in `monitoring-view.ts`.
  - Both updater hooks return `remote: boolean`: false for This PC, true for a paired PC.

- [ ] **Step 1: Write the failing tests**

- `globalUpgradeCommand` with `vendor: "claude"`, `updateStatus: "available"` and version `2.1.353` gives `claude update`. With `origin: "unknown"` or `updateStatus: "unknown"` it gives null.
- `filterInstallations` with source `vendor` returns only vendor rows; `npm` and `bun` return none of them; searching `claude` finds one.
- `canUpdateInstallation`: an available npm `registry` row is true for both values of `remote`. An available vendor row is true only when `remote` is false. Another copy is false.
- `updatableInstallations` leaves out an available vendor row.
- The finding's "how to update" option for a vendor update has `where: "Claude installer"` and `command: "claude update"`.
- `pcUpdateState` with both managers `not-installed` and one vendor row does not return `No npm or Bun installation detected`.

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test apps/web/src/*.test.ts`
Expected: the new tests FAIL.

- [ ] **Step 3: Implement**

- The button and details use `canUpdateInstallation(item, updater.remote)` in place of their own `origin === "registry"` tests.
- Tooltip for a vendor row: `Runs "claude update", which installs the newest release.` The details note in the desktop: `Updates run only when you launch them. Claude Code's own updater installs the newest release, which may be newer than the one shown. Quitting Versionstead does not stop it.`
- The drawer for another copy: `This copy was not installed by the vendor's installer. Update it the way you installed it.`
- Manager filter: `All sources`, `npm`, `Bun`, `AI tools` (value `vendor`). Update the label in `smoke.ts` too.
- Rows with no manager show `source` alone, never `undefined`, on This PC and on a paired PC's page.
- An unverified row's update cell stays blank; the desktop smoke checks this.
- Correct every line that says This PC covers only npm and Bun. Page description: `Globally installed npm and Bun tools and AI coding CLIs, their installed versions, and available updates.` Group and export label: `Global tools`. Leave text about npm and Bun detection, version drift and paired-PC permission as it is, since it is still true.

- [ ] **Step 4: Run the checks**

Run at the same time: `node --test apps/web/src/*.test.ts`, `pnpm typecheck` and `pnpm test:browser`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src apps/desktop/src/smoke.ts
git commit -m "feat(web): show AI coding CLIs on This PC with Update now"
```

---

### Task 5: Docs and the full check

**Files:**

- Modify: `docs/global-tool-updates.md`, `docs/security.md`, `docs/architecture.md` (lines 9, 71), `docs/design.md` (76), `docs/roadmap.md` (20, 43), `README.md` (feature table, lines 63–97), `CONTEXT.md` (9, 13)

- [ ] **Step 1: Update the docs**

- `global-tool-updates.md`: a section "AI coding CLIs" with the spec's table of locations, feeds and commands; what counts as a vendor install; why there is no time limit; why Update all and paired PCs leave them out; what happens on quit.
- `security.md`: the three hosts and when each is contacted; that a PC scan runs these CLIs with `--version`; that one settings field is read from Claude's settings; that the vendor's updater runs with the owner's rights and its own download checks.
- README and roadmap: the capability is implemented. Verified: detection and checks on one Linux machine, if Task 1 Step 7 showed that. Unverified: every real update, and everything on Windows and macOS.
- Replace statements that are now false, such as "native … updaters are not used" in `global-tool-updates.md`.

- [ ] **Step 2: Run the full check**

Run: `pnpm check`
Expected: exit 0. Record the pass and skip counts in the report.

- [ ] **Step 3: Commit**

```bash
git add docs README.md CONTEXT.md
git commit -m "docs: AI coding CLI detection and updates"
```

## After the plan

The owner runs one real update per tool on Windows, from a build that includes this branch. Record the result in `docs/development.md`, and only then change "unverified" in the README.
