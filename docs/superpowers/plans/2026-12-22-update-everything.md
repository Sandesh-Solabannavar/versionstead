# Update everything Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One action updates global tools and Versionstead itself on this PC and every paired PC.

**Architecture:** A second delivery kind travels the existing remote-update path (peer route, `RemoteUpdateBroker`, desktop long poll) and drives the host's `AppUpdateController`. A pure sequencer in the web app runs each PC and is shown in the update drawer.

**Tech Stack:** effect `Schema` contracts, Node 24 coordinator, Electron with `electron-updater` 6.8.11, React, `node:test`, Vitest browser tests. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-22-update-everything-design.md`

## Global Constraints

- The request to update an app carries no version, URL or path. The host uses its own built-in feed.
- `canUpdate` is checked on the host for every start. Keep that field and its default (off).
- New wire fields are `Schema.optional`: PCs on 0.4.14 must keep decoding both ways.
- Refusals and errors that reach another PC are fixed text without paths.
- No new network listener. Desktop-only routes require `authenticateBearer`, as `/api/remote-updates/next` does.
- Exact copy: `Update everything`; `Update {n} PCs` (`Update 1 PC`); `Later`; `Retry failed`; `Restarting in {n}s`.
- Before each commit run `pnpm fmt:check`, `pnpm lint`, `pnpm build`, then in parallel `pnpm -r typecheck` and the affected suites. Split the server suite: from `apps/server`, `node --test --test-shard=1/3 test/*.test.ts` and the same for `2/3` and `3/3`.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. **A paired PC on 0.4.14.** It returns no `app` and answers 404 to the new route. Its tools still update, and its row says to update Versionstead there once. (Tasks 2 and 4)
2. **A PC goes offline mid-restart and returns on the old version.** The row fails; it never shows done. (Task 4)
3. **An error or refusal left from an earlier run.** Retry must not fail at once on the old report. (Tasks 1 and 4)
4. **The owner is already downloading, or has downloaded, the update on that PC.** The remote request continues from there and installs. (Task 3)
5. **Another PC fails while this PC is ready to restart.** This PC does not restart by itself. (Task 5)

---

### Task 1: Contracts and broker

**Files:**

- Modify: `packages/contracts/src/global-tool-updates.ts`, `apps/server/src/remote-updates.ts`
- Test: `apps/server/test/remote-updates.test.ts`

**Interfaces:**

- Consumes: `AppUpdateState` from `@versionstead/contracts/desktop`.
- Produces:
  - `RemoteAppUpdate = { state: AppUpdateState; refusal: string | null }` (refusal at most 500 characters) and `decodeRemoteAppUpdate`.
  - `RemoteUpdateDelivery.app?: { requestId: string; clientLabel: string } | null`, with the limits `start` uses.
  - `RemoteUpdateStatus.app?: { version: string; update: RemoteAppUpdate | null }`.
  - `RemoteUpdateBroker.startApp(client: { id: string; label: string }, hostLabel: string): Promise<void>`, `.reportApp(report: RemoteAppUpdate): void`, `.appUpdate: RemoteAppUpdate | null`.

- [ ] **Step 1: Write failing tests**, using the file's `setup`, `alice`, `host`, `items`, `accepted` and `refused` helpers:
  - `"an app update reaches the waiting app and does not count as a tool batch"`: the delivery is `{ start: null, stop: false, app: { requestId, clientLabel: alice.label } }`; after an ok result `startApp` resolves and `broker.read(alice.id, host)` deep-equals `{ appRunning: true, batch: null }`.
  - `"an app update is refused while a tool batch runs or the app is absent"`: `refused(409, busy)` and `refused(409, absent)`.
  - `"an app update may follow a tool start at once, but not another app update"`: after a finished batch and with the clock unmoved, `startApp` is accepted; a second one rejects with `refused(429, cooldown)`.
  - `"accepting an app update clears the last report"`: `reportApp({ state: { status: "error", message: "x" }, refusal: null })`, an accepted `startApp`, then `broker.appUpdate === null`.
  - `"a status and a delivery without app still decode"`: `decodeRemoteUpdateStatus({ allowed: true, appRunning: true, batch: null })` and `decodeRemoteUpdateDelivery({ start: null, stop: false })` do not throw.
- [ ] **Step 2: Build and run** `pnpm build`, then from `apps/server` `node --test test/remote-updates.test.ts`. Expected: FAIL, `startApp` is not a function.
- [ ] **Step 3: Implement.** Share the presence, busy, cooldown, delivery and timeout code of `start` in one private method that takes the delivery and a cooldown key: `client.id` for tools, `app:${client.id}` for the app. `#awaiting` records which kind it is, so `result()` sets `#owner` and `#accepted` only for tools and clears the app report only for the app.
- [ ] **Step 4: Run the same test.** Expected: PASS, existing tests included.
- [ ] **Step 5: Commit** `feat: carry an app update over the remote-update channel`.

### Task 2: Routes on both coordinators

**Files:**

- Modify: `apps/server/src/adapters/paired-computers.ts`, `apps/server/src/application.ts`, `apps/server/src/server.ts`
- Test: `apps/server/test/connections.test.ts`, `apps/server/test/server.test.ts`

**Interfaces:**

- Consumes: Task 1.
- Produces:
  - Peer `POST /updates/app`, body `{}`, answers 202 `{ accepted: true }`; `startPeerServer` option `updates.startApp(client: string): Promise<void>`.
  - Loopback, desktop only: `POST /api/remote-updates/app` with a `RemoteAppUpdate`.
  - Loopback: `POST /api/application/computers/:id/updates/app`, body `{}`; `ApplicationService.startComputerAppUpdate(id: string): Promise<void>`.
  - `GET /updates` includes `app: { version: this.update.currentVersion, update: this.remoteUpdates.appUpdate }`.

- [ ] **Step 1: Write failing tests:**
  - `connections.test.ts`, extending the two-coordinator test at line 388: before permission, `startComputerAppUpdate` rejects matching `/has not allowed updates from this PC/`; after it, the host's held poll receives `app`, and once the host reports `{ state: { status: "downloaded", version: "9.9.9" }, refusal: null }` the requester's `computerUpdates` returns that report and the host's version.
  - `connections.test.ts`, extending the older-host test at line 679 with `["/updates/app", {}]`: message `Update Versionstead on Desk to start updates from here.`
  - `connections.test.ts`: a `RemoteUpdateRefused` thrown by `updates.startApp` reaches the requester with its own message.
  - `server.test.ts`: `POST /api/remote-updates/app` with a browser session answers 403, and with the bearer and `{ state: { status: "nope" }, refusal: null }` answers 400.
- [ ] **Step 2: Run both files.** Expected: FAIL on the new cases only.
- [ ] **Step 3: Implement.** Call `checkAllowed` before reading the body, as `/updates` does. Add `/updates/app` to the paths whose `hostError` text is passed on, and to the requester's route pattern.
- [ ] **Step 4: Run the three server shards in parallel.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: let an allowed paired PC start an app update`.

### Task 3: The host's desktop app

**Files:**

- Modify: `apps/desktop/src/remote-updates.ts`, `apps/desktop/src/main.ts`
- Test: `apps/desktop/test/remote-updates.test.ts`

**Interfaces:**

- Consumes: `delivery.app`, `POST /api/remote-updates/app`.
- Produces: `runRemoteUpdates` options gain `app: Pick<AppUpdateController, "read" | "download" | "install">`; `runner` also picks `active`; `notify` becomes `(clientLabel: string, kind: "tools" | "app") => void`.

- [ ] **Step 1: Write failing tests** with the file's `harness`, which must also accept `/api/remote-updates/app` and record its bodies:
  - `"a delivered app update downloads, then installs"`: the result is ok, notify gets `("Laptop", "app")`, and the fake sees `download` then `install`, once each.
  - `"an app update continues a download already running or finished"`: a fake whose `download()` returns `downloading` and whose `read()` later returns `downloaded` is installed once; so is one already `downloaded`.
  - `"an app update is refused when it cannot run"`: `unsupported` gives `This copy of Versionstead cannot update itself. Update it on that PC.`; `runner.active` gives `WAIT_FOR_TOOL_UPDATE`; neither calls `download`.
  - `"a failed download is reported and not installed"`: the last report has state `error`; `install` is not called.
  - `"an install refusal is reported"`: `install()` returning a refusal appears as `refusal` in the last report.
  - `"the updater's state is reported at start and again after the coordinator was lost"`: one report before the first poll, no repeat while unchanged, and one more after a failed poll.
- [ ] **Step 2: Build and run** from `apps/desktop` `node --test test/remote-updates.test.ts`. Expected: FAIL on the new tests.
- [ ] **Step 3: Implement.** For an accepted app update, call `download()` before posting the result, so the first report is never the old state. Then report on each change every 500 ms until the state is neither `checking` nor `downloading`, and call `install()` when it is `downloaded`. Do this outside the poll loop, as the batch watcher does. Reports go only when changed; a failed poll or report forgets the last one sent.
- [ ] **Step 4: Wire `main.ts`:** pass `appUpdates`, and use the body `Versionstead is updating, started from ${clientLabel}` for `"app"`.
- [ ] **Step 5: Run the desktop suite.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(desktop): run an app update a paired PC asked for`.

### Task 4: Plan and sequence in the web app

**Files:**

- Create: `apps/web/src/update-everything.ts`, `apps/web/src/update-everything.test.ts`

**Interfaces:**

- Consumes: `remoteUpdateHold`, `pcUpdateHold`, `updateAllEntries`, `updateKind`, `RemoteUpdateStatus`.
- Produces:

```ts
export type PcPlan = {
  id: string;
  label: string;
  local: boolean;
  tools: Installation[];
  /** Updates with a warning, or held by the owner. */
  leftOut: number;
  /** The running version, and the release it moves to; `to` is null when there is none to install. */
  app: { from: string | null; to: string | null; note: string | null };
  /** Why nothing runs on this PC, or null. */
  skipped: string | null;
};
export type PcStage =
  | "waiting"
  | "tools"
  | "downloading"
  | "restarting"
  | "ready"
  | "done"
  | "failed";
export type PcDeps = {
  read(): Promise<RemoteUpdateStatus>;
  startTools(items: readonly Installation[]): Promise<void>;
  startApp(): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  onStage(stage: PcStage): void;
};
export function planPc(input: {
  id: string;
  label: string;
  local: boolean;
  hold: string | null;
  snapshot: MonitoringSnapshot | null;
  status: RemoteUpdateStatus | null;
  latestVersion: string | null;
  now: number;
}): PcPlan;
/** Never rejects. `failure` is null on success; a local plan ends at "ready", before its restart. */
export function updatePc(plan: PcPlan, deps: PcDeps): Promise<{ failure: string | null }>;
```

- [ ] **Step 1: Write failing tests for `planPc`:**
  - A `hold` is returned as `skipped`, with no tools.
  - Tools with a warning or a rule are counted in `leftOut` and absent from `tools`; an unknown release age is kept.
  - A failed PC scan gives no tools but still plans the app update.
  - `status.app` missing: `to` is null and `note` is `Update Versionstead on {label} once to update it from here.`
  - Updater state `unsupported`: `to` is null and `note` is `Versionstead on {label} is updated by hand.`
  - Same version as `latestVersion` and no tools: `skipped` is `Up to date`.
- [ ] **Step 2: Write failing tests for `updatePc`,** with a scripted `read` and a clock that `sleep` advances:
  - Tools finish, then the app reports `downloading`, two reads throw, then a newer version: stages are `tools`, `downloading`, `restarting`, `done`; failure is null.
  - `startApp` is not called before the batch is `finished`.
  - One failed tool: the app update still runs, and failure is `1 tool could not be updated.`
  - Back on the old version with state `idle`: failure is `Versionstead did not finish installing.`
  - State `error` gives its message, a `refusal` gives its text, and `current` gives `NO_INSTALLER`.
  - `update: null` right after acceptance is waited on, not a failure.
  - Reads throw for ten minutes: failure is `{label} did not come back within 10 minutes.` The same silence during tools gives `{label} stopped answering.` Changing `percent` resets the clock.
  - A rejected `startTools` or `startApp` gives that error's message.
  - A local plan ends at `ready` when the state is `downloaded`.
- [ ] **Step 3: Run** `node --test apps/web/src/update-everything.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 4: Implement.** Poll every 2 seconds. "Change" means the JSON of the last successful status differs. Show `restarting` from `downloaded` or `installing`, or when a read throws after the download began.
- [ ] **Step 5: Run the test.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(web): plan and run an update across PCs`.

### Task 5: The drawer and the permission text

**Files:**

- Create: `apps/web/src/update-everything-panel.tsx`, `apps/web/src/update-everything-panel.browser.test.tsx`
- Modify: `apps/web/src/router.tsx` (`UtilityControls`), `apps/web/src/update-drawer.tsx`, `apps/web/src/connections-settings.tsx:829`

**Interfaces:**

- Consumes: Task 4; `useApplication()` for `snapshot.computers` and `computerEvidence`; the desktop bridge for this PC.
- Produces: `useUpdateEverything()`, called in `UtilityControls` so a run outlives the drawer and page changes, and `<UpdateEverythingPanel run={...} />`, a child of `UpdateDrawer`.

- [ ] **Step 1: Write failing browser tests:**
  - With no paired PC, the panel is not shown.
  - Rows show tools and versions, the left-out count and the skip reason; the button counts only PCs that will run (`Update 2 PCs`).
  - All remote PCs done and this PC `ready`: `Restarting in 5s` appears, `Later` cancels it and `installAppUpdate` is not called; without `Later` it is called once.
  - One remote PC failed: no countdown, its reason is shown, and `Retry failed` runs only that PC.
  - Without a desktop bridge, this PC reads `Open the desktop app to update this PC`.
- [ ] **Step 2: Run** `pnpm test:browser`. Expected: FAIL on the new file.
- [ ] **Step 3: Implement.** Read each enabled PC's status when the drawer opens. Build this PC's `PcDeps` from the bridge (`updateAllGlobalTools`, `globalToolUpdateBatch`, `downloadAppUpdate`, `appUpdate`), so `updatePc` is the only sequencer. After a remote PC settles, call the existing `computers/refresh`. Use the existing `Button`, `Collapsible` and `Badge`, announce stage changes through the live region, and disable the drawer's own update button while a run is active.
- [ ] **Step 4: Change the permission text** to `{label} will be able to install verified updates of this PC's npm and Bun global tools, and to update and restart Versionstead on this PC.`
- [ ] **Step 5: Run** `pnpm test:browser` and the web unit tests. Expected: PASS.
- [ ] **Step 6: Commit** `feat(web): Update everything in the updates drawer`.

### Task 6: Documentation and the real check

**Files:**

- Modify: `README.md:91`, `CONTEXT.md:13`, `docs/settings-and-connections.md` (step 7), `docs/security.md` (paired-PC and Download update paragraphs), `docs/architecture.md:130`, `docs/global-tool-updates.md`, `docs/roadmap.md` (section 5), `docs/development.md`

- [ ] **Step 1: Update the shipped state.** Say that Allow updates now covers Versionstead itself, including for PCs allowed earlier; name the new routes; say the host picks its own release; list what is skipped; state that it is not verified between real PCs.
- [ ] **Step 2: Run every part of `pnpm check`** and `pnpm test:browser`. Expected: all exit 0.
- [ ] **Step 3: Run `pnpm desktop:smoke`** with isolated data. Expected: exit 0. If it cannot run here, record why.
- [ ] **Step 4: Commit** `docs: Update everything across paired PCs`.
- [ ] **Step 5: With the owner, after two releases:** update every PC by hand to the first release that has this, publish the next one, run Update everything, and record the result per PC in `docs/development.md`.
