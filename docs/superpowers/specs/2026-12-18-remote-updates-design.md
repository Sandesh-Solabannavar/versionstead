# Remote updates on paired PCs: design

Date: 2026-12-18. Status: draft for the owner's approval.

## Intent

The owner keeps several PCs paired in Versionstead (LAN or Tailscale). From the PC they are sitting at, they can already see each paired PC's verified npm/Bun global-tool updates and ask it to scan. They want to start those updates from here too, the way T3 Code's "Update everything" sends `server.updateProvider` to each machine, instead of walking over to the other PC. The other PC is usually signed in, with the desktop app running.

## Goals

- From a paired PC's page, start **Update all (N)** and **Update now** for that PC's verified global-tool updates, watch progress, and see the summary.
- The PC being updated decides whether a given client may do this, and can withdraw it at any time.
- The update runs on the other PC exactly as a local Update all does: same runner, same re-checks against its own latest scan, same exact-version verification, same rescan afterwards.
- When it cannot run, the requester is told why at once.

## Non-goals

- Project dependency upgrades, Homebrew/native/pnpm updaters, installing new tools, or any other command.
- Running while nobody is signed in on the other PC, or queuing a request for later.
- Updating many PCs from one button (one PC at a time; a combined view can come later).
- Automatic or scheduled updates.

## Anti-goals (a failure even if it works)

- A paired client that was never explicitly allowed can install anything.
- The background monitor (which may be a Windows LocalService boot host) runs an installer, or the desktop app listens on the network.
- A stale confirmation installs a version the owner did not see.
- Installer output, local paths, or credentials leave the other PC.

## Constraints from the current code

- Updates run only in the Electron main process: `GlobalToolUpdateRunner` (`apps/desktop/src/global-tool-updates.ts`), started over IPC (`main.ts:603-636`). Requests are `GlobalToolUpdateRequest` items (`installationId`, `expectedVersion`, `targetVersion`), checked by `currentUpdateItems` against the coordinator's current snapshot; one stale item refuses the whole batch.
- The paired endpoint (`apps/server/src/adapters/paired-computers.ts:232-306`) is the only network-facing listener: pinned TLS, bearer token per client, routes `/pair`, `/evidence`, `/scan` (one per 10 s per client), `/revoke`, 4 KiB bodies, 15 s request timeout. The administrative coordinator stays loopback-only.
- Authorized clients are stored as `{ id, label, deviceId, createdAt }` with token hashes (`application.ts:828-851`).
- The desktop app polls its coordinator every 30 s over loopback (`main.ts:767`).
- Shared evidence omits the snooze/ignore rules and their reasons but keeps each finding's `ruleId` (`paired-computers.ts:131-133`), and the Update all dialog already lists an update with a `ruleId` but no local rule under "Snoozed or ignored", unticked (`apps/web/src/update-all.ts:47-54`). Newer finding fields (install script, deprecated, release age) are shared only with peers that declare the current feature marker.
- Docs promise that pairing grants no installation access (`docs/settings-and-connections.md`, `docs/global-tool-updates.md`); both change with this work.

## Approaches

The open question was how a request that reaches the other PC's background monitor gets to its desktop app.

- **A. Mailbox picked up on the app's 30 s check-in.** Least code, but an update starts up to 30 s late, and "the app isn't running" is a guess from the last check-in time.
- **B. The app holds a waiting (long-poll) loopback request that the monitor answers when an update request arrives.** Chosen by the owner. Starts within a second, and "the app is running" is exact (a request is held or was held moments ago), so a closed app is reported at once. Everything stays on loopback; the monitor remains the only network-facing piece.
- Ruled out: the monitor running updates itself (a Windows LocalService host cannot reach the owner's global tools, and the docs promise background work never installs); the desktop app opening its own network listener (a second TLS endpoint duplicating pairing, pinning and revocation).

## Design

### 1. Permission, set on the PC being updated

- Each authorized client gains `canUpdate: boolean`, stored with the client record. It defaults to `false`, including for existing records (decode a missing field as `false`).
- Connections › Authorized clients shows a switch per client: "Allow updates from this PC". Turning it on asks for confirmation ("<label> will be able to install verified updates of this PC's npm and Bun global tools."). Turning it off takes effect for the next request; it does not stop a run already started (the owner can Stop it locally).
- Revoking the client removes the permission with the record.
- The switch changes through a new loopback admin route on the host's coordinator (validated input, same auth as other settings).

### 2. The host's desktop app: waiting for requests

- New loopback coordinator route `GET /api/remote-updates/next` (coordinator auth token, like the desktop's other calls). The coordinator holds it for up to 25 s, then answers 204; the desktop calls again at once. On error, the desktop retries with a short backoff (1 s, up to 10 s).
- The app is "present" while a `next` request is held, or one ended less than 5 s ago (the gap between calls). Only one held request at a time; a second one replaces the first.
- When a remote request arrives and the app is present, the coordinator answers the held request with `{ requestId, clientLabel, items: GlobalToolUpdateRequest[] }`.
- The desktop resolves each item against its coordinator snapshot with `currentUpdateItems` and calls `runner.startAll(items)`. It reports the outcome with `POST /api/remote-updates/result { requestId, ok, message }`; `message` is the runner's existing owner-safe error text when it refused.
- While a remote-started batch is not finished, the desktop posts `runner.readBatch()` to `POST /api/remote-updates/progress` whenever it changes (checked every 500 ms), plus once when it finishes. The coordinator keeps only the latest batch and the id of the client that started it, in memory.
- The host shows a desktop notification, "Updates started from <label>", and the run appears in its own Update all progress panel as usual, where the owner can Stop it.

### 3. Paired endpoint routes (host)

All require a valid client token, as today.

- `POST /updates` with `{ items }` (1-1000 `GlobalToolUpdateRequest`, body limit raised for this route only to fit 1000 items, about 150 KiB):
  - 403 "This PC has not allowed updates from yours." when `canUpdate` is false.
  - 429 when the same client started one less than 10 s ago.
  - 409 with a reason when the app is not present ("Versionstead's desktop app isn't running on <host label>, or nobody is signed in."), or when a batch is already running.
  - Otherwise hands the request to the waiting app and waits up to 10 s for its result: 202 on start, 409 with the runner's message on refusal, 504 "<host label> did not answer in time." on timeout.
- `GET /updates`: `{ allowed, appRunning, batch }`. `batch` is the latest batch only if this client started it (else null), so one client never sees another's run. `appRunning` lets the requester disable the button with a reason before clicking.
- `POST /updates/stop`: stops the batch if this client started it (the app picks this up on its next `next` call, which the coordinator answers with `{ stop: true }` at once).

### 4. The requesting PC

- Its coordinator gains loopback admin routes that forward to the paired PC through the existing pinned `peer()` call: `POST /api/computers/:id/updates`, `GET /api/computers/:id/updates`, `POST /api/computers/:id/updates/stop`. A 404 from the host means an older build: "Update Versionstead on <label> to start updates from here."
- `ComputerPage` shows `UpdateAllButton` and per-row Update now for that PC's installations, using a remote updater with the same interface as `useGlobalToolUpdates` (`start`, `startAll`, `stop`, `batch`). Update now sends a one-item batch.
- The confirmation is the same dialog as This PC's, built from the remote evidence. Updates the other PC's owner snoozed or ignored appear under "Snoozed or ignored", unticked, without their reasons (only `ruleId` is shared). The host does not refuse them if ticked, matching local Update all, where the owner may tick a held update (builder's call, recorded here). Warnings (install script, cooldown, deprecated) appear when the host shares those fields.
- The button is disabled with its reason when `allowed` is false, `appRunning` is false, the PC is unreachable or paused, a scan of that PC is running, or its last update check failed.
- While a batch runs, progress is read every 2 s; otherwise `GET /updates` is read with the normal 30 s evidence refresh. The host's closing rescan reaches the requester through the normal evidence refresh.
- Works from the desktop app or a browser on the requesting PC, since nothing installs locally.

### 5. Safety summary

- Only `GlobalToolUpdateRequest` items cross the network; the host re-resolves and re-verifies everything locally, so a requester cannot name a package, version, path or command the host's latest scan does not show as a verified public-registry update.
- No new listener; the desktop app stays off the network.
- Sanitized messages only; installer output stays on the host, as today.
- The permission is per client, off by default, revocable, and visible on the host.

## Checks

- Server: peer route tests for permission off, rate limit, app absent, batch running, start, refusal passthrough, timeout, stop, and another client's batch staying hidden; client records without `canUpdate` decode as false.
- Desktop: the waiting loop delivers a request to a stand-in runner, reports results and progress, and reconnects after errors.
- Web: the remote updater's disabled reasons, and remote evidence with a `ruleId` opening unticked under "Snoozed or ignored".
- Two isolated coordinators, as the existing paired-PC tests do: a request travels end to end to a stand-in installer.
- Docs: `settings-and-connections.md`, `global-tool-updates.md`, `security.md`, README platform table (remote updates unverified on real hardware until the owner tries two machines).

## Left to the builder

- Exact names of routes, types and components, following existing patterns.
- How the requester's confirmation dialog is shared with This PC's (prefer passing an updater over copying the dialog).
