# Update everything: design

Date: 2026-12-22. Status: approach and permission approved by the owner on 2026-12-22; the calls in the last section are still open to correction.

## Intent

The owner runs Versionstead on several paired PCs. T3 Code updates its app and tools on every connected machine from one button, and the owner wants the same here. Today a paired PC's global tools can be updated from another PC, one PC at a time, and Versionstead itself only on the PC in front of them.

## Goals

- One **Update everything** action in the Versionstead updates drawer covers this PC and every paired PC.
- Before it starts, each PC is listed with what will change (tools and versions, Versionstead's version) or why it is skipped.
- Each PC updates its tools first, then Versionstead. PCs run at the same time. This PC restarts last.
- Progress per PC, a clear reason when one fails, and Retry for the ones that failed.

## Non-goals

- Stable/Nightly tracks, downloads in advance, automatic or scheduled updates.
- Database backup and rollback. A failed install behaves as the in-app updater does today.
- Updating a `.deb`, a source checkout, or a PC whose desktop app is closed.
- Claude Code, Codex and Antigravity installed by their vendors. Update all and paired PCs already leave them out, because the update replaces a CLI that may be in use.

## Anti-goals

- A requester names the version, file or address another PC installs.
- A PC that never turned on **Allow updates** is updated.
- A failure is shown as success because a PC stopped answering.
- An older Versionstead on either side breaks pairing, evidence or tool updates.

## Constraints

- Only the paired endpoint faces the network. The host's desktop app long-polls its own coordinator over loopback (`RemoteUpdateBroker`, `runRemoteUpdates`).
- `AppUpdateController` already downloads, verifies (SHA-512) and installs from the feed built into the app, and refuses to install while a tool update runs.
- The host's coordinator restarts on the new version during the install, so the version it reports is the proof that the update worked.
- Each PC needs one manual update to the first release with this feature.

## Approaches

1. **Extend the existing remote-update channel, and run the sequence in the window (chosen).** One new delivery kind, one new route, and a small sequencer. The window stays alive when closed to the tray, with background throttling already off. Cost: reloading the window forgets the run; PCs that already started finish on their own.
2. **Run the sequence in the coordinator.** Survives a reload, but on this PC the coordinator restarts too, so it needs saved state, and it cannot start this PC's own updates, which live in the desktop app.
3. **Drive each PC over SSH, as T3 Code does for some hosts.** Not every PC is paired over SSH, and it would run remote commands, which Versionstead does not do.

## Design

**Permission.** The existing per-client **Allow updates** switch also covers Versionstead itself (owner's decision). PCs already allowed are not asked again. Its confirmation and the docs say so.

**Host.** `POST /updates/app` takes an empty body, so there is nothing for a requester to choose. It needs the permission, a running desktop app and no running tool update. The app shows "Versionstead is updating, started from <PC>", downloads from its own feed, then installs and reopens. `GET /updates` also returns the host's Versionstead version and its updater state.

**Requester.** The drawer lists every PC:

```
Update everything
  This PC          3 tools · Versionstead 0.4.14 → 0.4.15
  GamingPC         Versionstead 0.4.14 → 0.4.15     1 tool left out
  Laptop           Skipped: Open Versionstead on Laptop
[ Update 2 PCs ]
```

Tools with a warning (new install script, inside the release cooldown, deprecated) and tools the owner snoozed or ignored are left out and counted; they are still available on that PC's page. Each listed PC expands to its tool names and versions.

**Per PC.** Start tools, wait for the batch to finish, start the app update, wait for a newer version to be reported. A failed tool is reported but does not stop the app update, as in T3 Code.

- Success is only a reported version newer than the one before.
- The updater reporting `error`, `current` or a refusal is a failure with its text. `idle` after the update was accepted means it did not finish installing.
- An unreachable PC is expected during a restart. Ten minutes without any change is a failure.

**This PC.** Its tools and download run alongside the others. When all the others have succeeded, a 5-second countdown with **Later** restarts it. If any failed, nothing restarts by itself: the results stay and **Restart to install** is offered as today. In a browser, this PC is skipped.

## Calls made in writing

- The restart is automatic only after a clean run, so results are never lost and need not be saved across the restart, as T3 Code has to.
- App and tool requests have separate 10-second limits, so a PC with quick tool updates is not refused.
- A paired PC can see this PC's Versionstead version and updater state without the update permission. It already sees far more in the shared evidence.
- Two real PCs are the only full check. Automated tests cover the rest, and the docs must say which ran.
