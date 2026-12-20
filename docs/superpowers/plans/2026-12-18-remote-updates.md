# Remote Updates on Paired PCs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From a paired PC's page, start Update all / Update now for that PC's verified npm/Bun global-tool updates. The update runs in the other PC's desktop app, and only if that PC has allowed the requesting PC.

**Architecture:**

- The host's coordinator gets an in-memory `RemoteUpdateBroker`. Its desktop app holds a loopback long-poll (`GET /api/remote-updates/next`); the broker answers that poll when a paired client's `POST /updates` arrives on the existing pinned-TLS peer listener.
- The desktop app checks the items against its own snapshot and runs them through the existing `GlobalToolUpdateRunner.startAll`. It reports the start result and batch progress back over loopback.
- The requesting coordinator forwards its web UI's calls to the host through the existing `peerRequest`.

**Tech Stack:** TypeScript 7, Node 24 `node:test`, Effect 4 Schema, Electron 44, React 19.

**Spec:** `docs/superpowers/specs/2026-12-18-remote-updates-design.md` (approved 2026-12-18).

## Global Constraints

- Permission `canUpdate` is per authorized client, stored on the host, off by default; a stored client without the field reads as `false`.
- Only `GlobalToolUpdateRequest` items (`installationId`, `expectedVersion`, `targetVersion`) cross the network; 1-1000 per request.
- Timings:
  - long-poll hold 8 s (under the desktop's 10 s `coordinatorRequest` timeout);
  - app present while a poll is held or ended less than 5 s ago;
  - host waits 10 s for the app's answer;
  - one remote start per client per 10 s;
  - desktop progress check every 500 ms;
  - requester reads progress every 2 s while a batch runs, else every 30 s.
- No new network listener; the coordinator's admin API stays loopback-only; the desktop app never listens.
- Messages that cross machines are fixed owner-safe strings. The requester passes the host's `error` through `plainMessage(value, 300)` (`apps/server/src/adapters/lookups.ts:233`). No installer output, paths or credentials.
- Exact copy:
  - Not allowed: `"<host label> has not allowed updates from this PC."`
  - App absent: `"Versionstead's desktop app isn't running on <host label>, or nobody is signed in."`
  - Busy: `"Updates are already running on <host label>."`
  - Cooldown: `"Updates were started from this PC moments ago. Try again in a few seconds."`
  - Timeout: `"<host label> did not answer in time."`
  - Older host: `"Update Versionstead on <computer label> to start updates from here."`
  - App closed mid-run note: `"The desktop app on <host label> closed before the run finished."`
  - Host notification body: `"Updates started from <client label>"`
  - Host switch confirmation: `"<client label> will be able to install verified updates of this PC's npm and Bun global tools."`
- `<host label>` is `coordinator.snapshot().device.label` on the host.
- Every task ends with `pnpm check` (delete `apps/web/.vitest` first). Shipped-state docs change in Task 8.

## Review Focus

1. The host turns the permission off, or revokes the client, after the requester read `allowed: true` but before it clicks. Expected: 403 with the not-allowed copy, nothing runs. (Task 5 test.)
2. The host's desktop app quits during a remote batch. Expected: the requester stops showing it as running and sees the closed-mid-run note. (Task 2 test.)
3. Two paired clients: A's batch is running and B clicks Update all. Expected: B gets the busy copy and never sees A's batch. (Task 2 test.)
4. A peer sends a malformed or oversized `/updates` body (bad id, 1001 items, more than 512 KiB). Expected: a 400 and no delivery to the app. (Task 5 test.)
5. A host answers with a long or control-character `error`. Expected: the requester shows it cut to 300 plain characters. (Task 5 test.)

---

### Task 1: Contracts and the host's permission switch

**Files:**

- Modify: `packages/contracts/src/application.ts:66-71` (PairedClient), add `ChangeClientUpdates`
- Modify: `packages/contracts/src/global-tool-updates.ts` (append remote schemas)
- Modify: `apps/server/src/application.ts` (`changeClientUpdates`)
- Modify: `apps/server/src/server.ts:167-298` (one route)
- Modify: `apps/web/src/connections-settings.tsx:756-790` (Authorized clients rows)
- Test: `apps/server/test/application.test.mjs`, `apps/server/test/server.test.mjs`

**Interfaces:**

- Produces:
  - `PairedClient.canUpdate: Schema.optional(Schema.Boolean)`
  - `ChangeClientUpdates = Schema.Struct({ id: Schema.String, allowed: Schema.Boolean })`
  - In `global-tool-updates.ts`:
    - `RemoteUpdateDelivery = Struct({ start: NullOr(Struct({ requestId: uuid pattern /^[0-9a-f-]{36}$/, clientLabel: String max 100, items: Array(GlobalToolUpdateRequest) 1..1000 })), stop: Boolean })`, with `decodeRemoteUpdateDelivery`.
    - `RemoteUpdateResult = Struct({ requestId, ok: Boolean, message: String max 500 })`, with `decodeRemoteUpdateResult`.
    - `RemoteUpdateStatus = Struct({ allowed: Boolean, appRunning: Boolean, batch: NullOr(GlobalToolUpdateBatch) })`, with `decodeRemoteUpdateStatus`.
  - `ApplicationService.changeClientUpdates(id: string, allowed: boolean): ApplicationSnapshot`. It throws `InputError("This client is no longer paired.")` for an unknown id.
  - Route `PATCH /api/application/clients/updates` (body `ChangeClientUpdates`) → `ApplicationSnapshot`.

- [ ] **Step 1: Write the failing tests**

In `application.test.mjs`, add `"a paired client may start updates only after the owner allows it, and the choice survives a restart"`:

- Store a client record without `canUpdate` (as `acceptPair` writes today).
- Assert `app.snapshot().sharing.clients[0].canUpdate !== true`.
- Call `changeClientUpdates(id, true)`, reopen with `ApplicationService.create`, and assert `canUpdate === true`.
- Assert `changeClientUpdates("unknown", true)` rejects with `/no longer paired/`.

In `server.test.mjs`, add `"PATCH /api/application/clients/updates validates its body"`: `{ id: 1 }` → 400, `{ id: "x", allowed: "yes" }` → 400.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/contracts build && pnpm --filter @versionstead/server build && node --test --test-name-pattern="allows it|clients/updates" apps/server/test/application.test.mjs apps/server/test/server.test.mjs`
Expected: FAIL (`changeClientUpdates` is not a function; 404 route).

- [ ] **Step 3: Implement the schemas, the method (save after change, like `revokeClient`) and the route**

- [ ] **Step 4: Add the switch in Connections › Authorized clients**

Each client row gets a `Switch` labelled "Allow updates" beside Revoke.

- Turning it on opens a confirmation with the exact copy above and the buttons "Allow updates" and "Cancel".
- Turning it off applies at once.
- Both call `change("clients/updates", { id, allowed }, …, "PATCH", { key: actionKeys.client(id) })`.

- [ ] **Step 5: Run the tests to verify they pass, then `pnpm check`**

Expected: PASS.

- [ ] **Step 6: Commit** `feat: let a PC allow updates from a paired client`

### Task 2: RemoteUpdateBroker

**Files:**

- Create: `apps/server/src/remote-updates.ts`
- Test: `apps/server/test/remote-updates.test.mjs` (first line `// @ts-check`)

**Interfaces:**

- Consumes: Task 1 schemas.
- Produces:

```ts
export class RemoteUpdateRefused extends Error {
  constructor(
    readonly status: 403 | 409 | 429 | 504,
    message: string,
  );
}
export class RemoteUpdateBroker {
  constructor(
    timings?: Partial<{ holdMs: number; ackMs: number; presenceMs: number; cooldownMs: number }>,
    now?: () => number,
  );
  next(signal?: AbortSignal): Promise<RemoteUpdateDelivery | null>; // null after holdMs
  present(): boolean;
  start(
    client: { id: string; label: string },
    hostLabel: string,
    items: readonly GlobalToolUpdateRequest[],
  ): Promise<void>;
  result(result: RemoteUpdateResult): void; // unknown requestId is ignored
  progress(batch: GlobalToolUpdateBatch): void; // kept only while a remote batch is current
  read(
    clientId: string,
    hostLabel: string,
  ): { appRunning: boolean; batch: GlobalToolUpdateBatch | null };
  stop(clientId: string): void;
}
```

Defaults: `holdMs 8000, ackMs 10000, presenceMs 5000, cooldownMs 10000`.

`start` behaves as follows:

- Refuses 429 (cooldown copy) when the same client started less than `cooldownMs` ago.
- Refuses 409 (app-absent copy) when `!present()`.
- Refuses 409 (busy copy) when a remote batch is not finished or another start is awaiting its result.
- Otherwise it answers the held poll, or the next poll, with `{ start: { requestId: randomUUID(), clientLabel, items }, stop: false }` and waits up to `ackMs` for `result`:
  - `ok` → resolve, and record `{ clientId }` as the owner of the batch that the next `progress` reports;
  - not ok → `RemoteUpdateRefused(409, message)`;
  - timeout → 504 (timeout copy).

`read` returns `batch` only to the client that started it. When the app is not present and that batch is unfinished, it returns the batch with `status: "finished"`, `finishedAt` set, and `note` set to the closed-mid-run copy.

`stop` from the owning client delivers `{ start: null, stop: true }` to the held poll, or the next one.

A second `next` while one is held resolves the first with `null`.

- [ ] **Step 1: Write the failing tests** (use small timings, e.g. `{ holdMs: 50, ackMs: 50, presenceMs: 30, cooldownMs: 100 }`)
  - `"a start reaches the waiting app and resolves when the app accepts it"`: hold `next()`, call `start`, assert the delivery's items equal the request's, `result({ ok: true })`, and assert `start` resolves.
  - `"a start with no waiting app is refused at once with the app-absent message"`: status 409, exact copy.
  - `"the app's refusal and its silence come back as 409 and 504"`.
  - `"a second client is told updates are running and never sees the first client's batch"` (Review Focus 3).
  - `"a batch left unfinished when the app goes away reads as finished with the closed note"` (Review Focus 2): progress a running batch, let presence lapse, assert `read` shows `finished` and the note.
  - `"the same client is held back for the cooldown"`: 429.
  - `"stop from the owning client is delivered to the app; from another client it is ignored"`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/server build && node --test apps/server/test/remote-updates.test.mjs`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `apps/server/src/remote-updates.ts`**

- [ ] **Step 4: Run the tests to verify they pass, then `pnpm check`**

- [ ] **Step 5: Commit** `feat(server): broker remote update requests between paired clients and the desktop app`

### Task 3: Loopback routes the desktop app uses

**Files:**

- Modify: `apps/server/src/application.ts` (own a `readonly remoteUpdates = new RemoteUpdateBroker()`)
- Modify: `apps/server/src/server.ts:49-70` (`readJson(request, limit = 32 * 1024)`), and add routes beside `/api/global-tools/sources` (`:386`)
- Test: `apps/server/test/server.test.mjs`

**Interfaces:**

- Consumes: Task 2 broker.
- Produces (owner auth required, like every `/api/` route):
  - `GET /api/remote-updates/next` → 200 `RemoteUpdateDelivery`, or 204 with no body after the hold. The broker's `next` gets a signal aborted on `request.once("close")`.
  - `POST /api/remote-updates/result` (body `RemoteUpdateResult`) → `{ accepted: true }`.
  - `POST /api/remote-updates/progress` (body `GlobalToolUpdateBatch`, `readJson` limit `2 * 1024 * 1024`) → `{ accepted: true }`.

- [ ] **Step 1: Write the failing test** `"the desktop's remote-update routes need the owner token, hold for a delivery, and validate results"`:
  - Without auth → 401.
  - With auth, start `GET next` and `await app.remoteUpdates.start({ id: "c", label: "Laptop" }, "Desk", [item])` concurrently; assert the GET returns 200 with `start.clientLabel === "Laptop"`.
  - `POST result` with `{ requestId, ok: true, message: "" }` → 200, and `start` resolves.
  - `POST result` with `{}` → 400.
  - A `GET next` with nothing pending returns 204 after the default 8 s hold (give this test a 15 s timeout).

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @versionstead/server build && node --test --test-name-pattern="remote-update routes" apps/server/test/server.test.mjs`
Expected: FAIL (404).

- [ ] **Step 3: Implement the routes and the `readJson` limit parameter**

- [ ] **Step 4: Run the test to verify it passes, then `pnpm check`**

- [ ] **Step 5: Commit** `feat(server): loopback routes for the desktop app to receive remote updates`

### Task 4: The desktop app waits for and runs remote updates

**Files:**

- Create: `apps/desktop/src/remote-updates.ts`
- Modify: `apps/desktop/src/main.ts:760-770` (start after `pollNotifications`, not in smoke), and the quit path (`:520-530`: abort)
- Test: `apps/desktop/test/remote-updates.test.mjs` (`// @ts-check`)

**Interfaces:**

- Consumes:
  - Task 3 routes;
  - `currentUpdateItems` (`apps/desktop/src/global-tool-updates.ts:63`);
  - `GlobalToolUpdateRunner.startAll`, `stopAll` and `readBatch` (`:165`, `:235`, `:110`).
- Produces:

```ts
export async function runRemoteUpdates(options: {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  runner: Pick<GlobalToolUpdateRunner, "startAll" | "stopAll" | "readBatch">;
  snapshot: () => Promise<Pick<MonitoringSnapshot, "inventory" | "scanProgress"> | null>;
  notify: (clientLabel: string) => void;
  signal: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void>;
```

The loop repeats `GET /api/remote-updates/next` until `signal` aborts:

- **204:** loop again.
- **A start:**
  1. Run `startAll(currentUpdateItems(await snapshot(), items))`.
  2. Remember the batch id.
  3. POST `result` with `ok: true`, then `notify(clientLabel)`.
  4. Every 500 ms, POST `progress` when `readBatch()` (same id) changed, including the final finished state, then stop watching.
  5. On a thrown `Error`, POST `result` with `ok: false` and `message: error.message.slice(0, 500)`.
- **A stop:** call `stopAll()` only when `readBatch()?.id` is the remembered remote batch id.
- **A failed or non-OK request:** back off with `sleep` for 1 s, doubling to 10 s, and reset after a success.

In `main.ts`:

- `request` resolves `readyCoordinator()` and calls `coordinatorRequest(runtime, path, init)`.
- `snapshot` is `(await readyCoordinator())?.snapshot ?? null`.
- `notify` shows a native `Notification` with title `"Versionstead"` and the exact body copy.

- [ ] **Step 1: Write the failing tests** (a fake `request` that serves a scripted queue of responses, a stand-in runner, and `sleep` that records delays)
  - `"a delivered start runs through the runner, is acknowledged, notifies, and reports progress until finished"`.
  - `"a stale item is refused back to the coordinator with the runner's message and nothing starts"`: snapshot version differs; assert the result has `ok: false` and the message `"This update changed. Scan this PC and review the current version."`.
  - `"a stop stops only the batch this PC's remote request started"`.
  - `"a failing coordinator is retried with growing waits up to 10 s"`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/desktop... build && node --test apps/desktop/test/remote-updates.test.mjs`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `runRemoteUpdates` and wire it in `main.ts`**

- [ ] **Step 4: Run the tests to verify they pass, then `pnpm check`, then a desktop smoke**

Run `VERSIONSTEAD_SMOKE_SCREENSHOT_DIR=<dir> $S/smoke.sh <log>`. Expected: `"desktopSmoke":"passed"`. This uses the throwaway keyring and temporary HOME, never the owner's real keyring.

- [ ] **Step 5: Commit** `feat(desktop): run remote update requests from allowed paired PCs`

### Task 5: Peer routes on the host

**Files:**

- Modify: `apps/server/src/adapters/paired-computers.ts`:
  - `body(request, limit = 4096)` at `:183`;
  - `startPeerServer` options and routes at `:232-306`;
  - `peerRequest` path type and error handling at `:331-447`.
- Modify: `apps/server/src/application.ts:739-747` (pass `updates` to `startPeerServer`)
- Test: `apps/server/test/connections.test.mjs`

**Interfaces:**

- Consumes: Task 2 (`RemoteUpdateRefused`, broker), Task 1 (`canUpdate`).
- Produces:
  - `startPeerServer` option `updates: { start(client: string, items: readonly GlobalToolUpdateRequest[]): Promise<void>; read(client: string): RemoteUpdateStatus; stop(client: string): void }`.
  - Peer routes:
    - `POST /updates`: body limit `512 * 1024`, decoded with `decodeGlobalToolUpdateBatchRequest`. Returns 202 `{ accepted: true }`. A `RemoteUpdateRefused` replies `{ error: message }` with its status; any other failure keeps today's generic 400.
    - `GET /updates`: returns `RemoteUpdateStatus`.
    - `POST /updates/stop`: returns `{ accepted: true }`.
  - The application's `start` looks up the client record. When `canUpdate !== true` it throws `RemoteUpdateRefused(403, not-allowed copy)`; otherwise it calls `broker.start(...)` with the host label. `read` returns `{ allowed: canUpdate === true, ...broker.read(client, hostLabel) }`.
  - `peerRequest`:
    - paths add `"/updates" | "/updates/stop"`;
    - new option `notFound?: string`, used as the message on 404;
    - for those paths, any other non-2xx uses the response's JSON `error` through `plainMessage(error, 300)` when it is a string, else today's message.

- [ ] **Step 1: Write the failing tests** (real HTTPS, `startPeerServer` with stub `updates`, as `"a scan requested again within the peer's cooldown…"` at `connections.test.mjs:252` does)
  - `"the peer update routes pass the host's refusal and its reason to the requesting PC"`: a stub `start` throws `new RemoteUpdateRefused(403, "Desk has not allowed updates from this PC.")`; `peerRequest(..., "/updates", { body: { items: [item] } })` rejects with exactly that message (Review Focus 1).
  - `"a malformed or oversized update request never reaches the app"`: bad `installationId`, 1001 items, and a body over 512 KiB each give a rejection, and the stub `start` is never called (Review Focus 4).
  - `"a host's long or control-character error reaches the requester as plain text of at most 300 characters"`: the stub throws a refusal whose message has 400 characters including `\u0007` (Review Focus 5).
  - `"an older host's 404 reads as the notFound message"`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @versionstead/server build && node --test --test-name-pattern="update request|update routes|older host|control-character" apps/server/test/connections.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement the routes, the body limit parameter, the `peerRequest` changes and the application wiring**

- [ ] **Step 4: Run the tests to verify they pass, then `pnpm check`**

- [ ] **Step 5: Commit** `feat(server): paired clients a PC allows can request its global-tool updates`

### Task 6: The requesting coordinator, end to end

**Files:**

- Modify: `apps/server/src/application.ts` (three methods beside `scanComputer`, `:1004`)
- Modify: `apps/server/src/server.ts` (routes beside the `computers/(refresh|scan|…)` action at `:270`)
- Test: `apps/server/test/connections.test.mjs`

**Interfaces:**

- Consumes: Task 5 routes and the `peerRequest` options.
- Produces:
  - Three `ApplicationService` methods:
    - `startComputerUpdates(id: string, items: readonly GlobalToolUpdateRequest[]): Promise<void>`
    - `computerUpdates(id: string): Promise<RemoteUpdateStatus>`
    - `stopComputerUpdates(id: string): Promise<void>`

    Each gives "This PC is no longer connected." for an unknown id and "Enable this environment before updating it." when the environment is disabled. Each passes `notFound` with the older-host copy using the computer's label.

  - Routes, using a 36-character `[a-f0-9-]` id:
    - `GET /api/application/computers/:id/updates` → `RemoteUpdateStatus`;
    - `POST /api/application/computers/:id/updates` with body `GlobalToolUpdateBatchRequest` and a `readJson` limit of `512 * 1024` → `{ accepted: true }`;
    - `POST /api/application/computers/:id/updates/stop` → `{ accepted: true }`.
  - Refusals surface as `InputError`, so 400 with the message.

- [ ] **Step 1: Write the failing test**

Add `"an allowed paired PC's updates start from the requesting PC and its progress comes back"`. Use the `fixture`/`testCredentials` setup from `connections.test.mjs:163`.

1. Before allowing: `client.app.startComputerUpdates(id, [item])` rejects with `/has not allowed updates from this PC/`.
2. Then call `host.app.changeClientUpdates(clientId, true)`.
3. With no app waiting it rejects with `/desktop app isn't running/`.
4. Then run a stand-in app loop on `host.app.remoteUpdates`: `next()` → `result({ ok: true })` → `progress(batch)`.
5. The start resolves, and `client.app.computerUpdates(id)` returns `allowed: true` and that batch.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @versionstead/server build && node --test --test-name-pattern="allowed paired PC" apps/server/test/connections.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement the methods and routes**

- [ ] **Step 4: Run the test to verify it passes, then `pnpm check`**

- [ ] **Step 5: Commit** `feat(server): start and follow a paired PC's updates from this PC`

### Task 7: The paired PC's page offers Update all and Update now

**Files:**

- Modify: `apps/web/src/global-tool-updates.tsx`:
  - the `Updater` type (`:166`) gains `snapshot`;
  - `UpdateAllButton` (`:402`) and `UpdateAllProgress` (`:579`) read `updater.snapshot` instead of `useMonitoring()`.
- Create: `apps/web/src/remote-updates.ts` (pure `remoteUpdateHold`) and `apps/web/src/remote-updates.test.ts`
- Modify: `apps/web/src/global-tool-updates.tsx` (add `useRemoteGlobalToolUpdates`)
- Modify: `apps/web/src/settings.tsx:975-1180` (`ComputerPage`)
- Test: `apps/web/src/remote-updates.test.ts`, `apps/web/src/update-all.test.ts`

**Interfaces:**

- Consumes: Task 6 routes, through `send` (`apps/web/src/monitoring.tsx:36`).
- Produces:
  - `remoteUpdateHold(computer: ConnectedComputer, status: RemoteUpdateStatus | null, snapshot: MonitoringSnapshot | null): string | null` returns the first reason that applies:
    1. `computer.enabled === false` → `"Turn this environment on"`
    2. `computer.error` → `"Reconnect to this PC"`
    3. `status === null` → `"Wait for this PC's update status"`
    4. `!status.allowed` → `"Allow updates from this PC in Connections on <computer label>"`
    5. `!status.appRunning` → `"Open Versionstead on <computer label>"`
    6. otherwise `pcUpdateHold(true, snapshot)`
  - `useRemoteGlobalToolUpdates(computer: ConnectedComputer | undefined, snapshot: MonitoringSnapshot | null): Updater` has the same shape as `useGlobalToolUpdates`:
    - `desktop: true` and `runs: []`;
    - `start(item)` sends a one-item `startAll`;
    - `blocked` from `remoteUpdateHold`;
    - polls status every 2 s while `globalToolUpdateBatchActive(batch)`, else every 30 s.
  - In `ComputerPage`, call the hook before any early return. Then:
    - render `UpdateAllButton` in the Global tools heading and `UpdateAllProgress` below it;
    - render `GlobalToolUpdateButton` in each installation row.

- [ ] **Step 1: Write the failing tests**
  - `remote-updates.test.ts`: `"a paired PC's update button says why it is inactive, in order"` covers each reason in the order above.
  - `update-all.test.ts`: `"a paired PC's snoozed or ignored update opens unticked under its group, without the rule's reason"`. A remote snapshot has a finding with `ruleId` and no `findingRules`; assert `held === "Snoozed or ignored"`, the group title, and that the item is not in `initialSelection`.

- [ ] **Step 2: Run to verify they fail**

Run: `node --test apps/web/src/remote-updates.test.ts apps/web/src/update-all.test.ts`
Expected: FAIL (module not found). The snoozed test may already pass, which confirms the existing behavior; keep it as a guard.

- [ ] **Step 3: Implement `remoteUpdateHold`, the hook, the `Updater.snapshot` change and the page**

- [ ] **Step 4: Run the tests, `pnpm check`, and `pnpm test:browser`**

Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): start and follow a paired PC's updates from its page`

### Task 8: Docs

**Files:**

- Modify: `docs/settings-and-connections.md:47-50`. Step 6's "Pairing grants no … installation access" becomes the permission, and a new step describes the switch and Update all from a paired PC's page.
- Modify: `docs/global-tool-updates.md:3`. "Browser clients and paired environments cannot launch package updates" now says paired PCs can, when allowed, run in the other PC's desktop app.
- Modify: `docs/security.md`, in the paired-PC section: the new permission, what crosses the network, and that the admin API stays loopback.
- Modify: `README.md:56-66`, platform table and notes. Remote updates are automated-tested between isolated coordinators only and unverified between two real PCs.
- Modify: `docs/roadmap.md`, milestone 3 status line.

- [ ] **Step 1: Edit the docs; `pnpm check` (format)**
- [ ] **Step 2: Commit** `docs: remote updates on paired PCs`
