# First monitoring implementation

This accepted plan develops [roadmap milestone 1](roadmap.md) using the boundaries in [architecture](architecture.md). npm/Bun global-tool detection and stable public version checks, npm package-lock v1 to v3, pnpm 5.3, 5.4, 6.0 and 9.0, and Bun text v0 to v3 project scans, public npm/OSV checks, SQLite evidence, input fingerprints, scheduling, live progress, grouped notifications, and the Electron tray client are implemented. Windows registry/WinGet scanning has been replaced. Windows now uses a per-user sign-in task set up by `versionstead service install` (no elevation, runs as the owner, stops at sign-out); its sign-in start, restart, and stop behavior is unverified on real hardware. Read [development verification](development.md) and the [background service](background-host.md) for the shipped limits.

The original requirement was **monitoring continues after the window closes and after Windows sign-out, and starts at Windows boot**; the shipped Windows host narrows it to start at sign-in and stop at sign-out (see the [background service](background-host.md)). An Electron tray process or a login item alone cannot meet it. The PC must still be awake and powered on.

## Ownership and process boundaries

Move the existing coordinator into one independent headless process. Windows owns its lifetime; Electron and the browser attach to it. Keep scanning, scheduling, SQLite, and notification decisions in `apps/server`; keep rendering in `apps/web`, desktop integrations in `apps/desktop`, and boundary schemas in `packages/contracts`. Use one local collector inside the coordinator initially.

```mermaid
flowchart LR
  Boot[Windows boot host] --> Coordinator[Headless coordinator and local collector]
  Coordinator --> Sources[PC inventory and selected project files]
  Coordinator <--> DB[(SQLite evidence, schedules, notification state)]
  UI[Desktop or browser] <-->|Validated local API| Coordinator
  Session[User-session tray and notifier] <-->|Pending notifications and receipts| Coordinator
  Session --> Toast[Windows notification when user is signed in]
```

UI close/sign-out disconnects the client and notifier; it does not stop the coordinator. Explicitly stopping background monitoring stops it. Findings detected while signed out remain pending for the notifier after the owner returns.

Adopt these patterns:

- Separate execution owner and client; thin transports invoke focused services.
- A real readiness check, owned-process cleanup, and bounded restart backoff.
- Server-owned SQLite with migrations, foreign keys, WAL, and bounded busy waits.
- Changed findings have stable identities; presentation links back to the affected item.

A desktop-owned backend cannot supply the Windows host needed here: a Linux/macOS-only service dispatcher, a desktop lifecycle that quits after the last Windows window closes, or a finalizer that stops owned backends would all end monitoring. Reuse the boundaries, not that ownership rule. Event sourcing, remote enrollment, and a staged runtime updater are unnecessary for this increment.

The current interface uses source-owned shadcn/Base UI buttons, badges, collapsibles, sheets, and tables; their MIT notices are in [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md). The approved layout uses a 205 px sidebar, a 44 px brand bar, a 52 px page header with the native system font, and Versionstead's green accent. In the disconnected scenario, connection health and evidence freshness are separate, and previous evidence stays readable.

## Resolve Windows hosting before registering anything

Prefer a native boot-triggered Task Scheduler host running noninteractively if it passes the required lifecycle and access checks. If Windows Service Control Manager integration is required, use a verified service-compatible host around the coordinator. Choose one; do not build both. A plain `node.exe` command is not automatically SCM-compatible: Windows expects a service process to connect through [StartServiceCtrlDispatcher](https://learn.microsoft.com/en-us/windows/win32/api/winsvc/nf-winsvc-startservicectrldispatchera).

The implemented host/account choice began as a credentialless LocalService boot task and is now a per-user sign-in task run as the owner, which avoids elevation and the owner-versus-service-account access gap. Its installer uses explicit executable/data paths, one process instance, bounded failure restart, graceful stop, and authenticated readiness/access probes. A real sign-in start, screen lock, and restart run must still prove the lifecycle. Task Scheduler's [boot trigger](https://learn.microsoft.com/en-us/windows/win32/taskschd/boot-trigger-example--scripting-) and [security contexts](https://learn.microsoft.com/en-us/windows/win32/taskschd/security-contexts-for-running-tasks) describe that boundary; [S4U logon](https://learn.microsoft.com/en-us/windows/win32/api/taskschd/ne-taskschd-task_logon_type) excludes network and encrypted-file access and is not used.

Do not default to LocalSystem to avoid access work. Scope filesystem permissions to selected roots and the application's data directory. Capture npm/Bun availability, global locations, and public/private routing in the owner session. The host runs as the owner without elevated installation, but in background mode it reads only the saved owner locations (saved by `versionstead service install` and re-sent when the desktop attaches); scans still never execute owner-installed packages. Owner-session manager detection and background metadata freshness remain separate facts. Reconfigure after changing manager locations or routing; inaccessible or unknown sources preserve evidence. User credentials belong to Windows-managed storage if future sources need them, never application settings or logs.

A true service cannot display notifications directly from session 0. The implemented notifier runs in Electron's user session, following [Microsoft's service/UI guidance](https://learn.microsoft.com/en-us/windows/win32/services/interactive-services). Loopback binding does not authenticate a caller. Selected-root mutations and monitoring data require the owner capability; the runtime descriptor uses Windows DPAPI and filesystem ACLs. Request/response validation, strict host/origin policy, body limits, and constrained paths protect that boundary. External credentials and LAN access are not implemented.

## Three vertical increments

### 1. Independent coordinator and durable state

- Extract desktop's in-process server startup into the headless coordinator entry point. Desktop discovers and attaches to the existing instance; an already-open disconnected UI preserves in-memory evidence with its age. Current cold launch requires a ready coordinator and shows an actionable startup error if Node/access prevents it.
- Add SQLite migrations for selected roots, current evidence, scan attempts, and background settings. Make the coordinator the single writer. Mark interrupted attempts honestly without replacing the last successful snapshot.
- Add the selected Windows boot host with install, status, start, stop, restart, and remove-startup operations. Removing startup registration preserves evidence. UI close and notification-helper exit never invoke coordinator shutdown.
- Report process health separately from scheduling: starting/running/recovering/stopped/failed versus active/paused, plus last successful scan and next due scan. Readiness means persistence and API initialization succeeded.

**Done:** a focused lifecycle check starts the coordinator in isolated state, attaches and closes a client, verifies the coordinator still responds, restarts it, and verifies retained state. On Windows, record a boot-before-login and sign-out smoke run in which the coordinator writes timestamped evidence while no user session is active. Repeated UI launches must not create another coordinator or writer. Test deliberate stop separately from crash recovery.

### 2. Read-only PC and selected-project evidence

- Detect npm/Bun independently and read actual top-level global package manifests. Preserve manager/root/alias/package identity and installed version; compare supported stable public npm releases. Missing managers are skipped; private/local/unknown sources and unsupported channels remain unverified. No Windows registry or WinGet inventory is collected.
- Let the owner select local directories and choose **maintained by me** or **watch only**. Validate and authorize paths server-side; scan only selected roots. Use constrained executable/argument arrays, timeouts, and bounded output for required inventory commands.
- Support `package.json` with `package-lock.json` and pnpm version 9 `pnpm-lock.yaml`, including selected workspace importers. Preserve requested ranges and resolved identities separately. Report unsupported lockfile versions, pnpm YAML features that pnpm never writes (anchors, aliases, collection keys), missing inputs, Git/local/private origins, and unresolved dependencies as coverage limitations.
- Store each attempt's input identity, start/end times, outcome, coverage, and sanitized errors. Supported format versions are explicit in coverage; separately versioned adapter releases remain a future provenance extension. Distinguish update candidates and advisory results from collected inventory; offline or unavailable lookups remain unknown. Add compatible/latest update and provider-listed fixed-boundary findings only where verified ecosystem rules and source evidence support them.
- Render the PC inventory and selected projects from actual persisted records. Missing or failed scans keep prior evidence visible with its original successful timestamp.

**Done:** existing Node test tooling covers npm, pnpm, and Bun workspace fixtures, missing/malformed/unsupported lockfiles, inaccessible roots, offline sources, failed rescans, and restart persistence. A fixture with a repository script that would create a marker proves scans do not run it; inventory scanning must not invoke install, repair, restore, or upgrade commands. Verify the owner PC and Versionstead's own project, stating exactly which sources were inspected.

### 3. Scheduling and notifications across sign-out

- Persist intervals, pause state, next due work, finding fingerprints, and notification decisions. Use one bounded queue, coalesce duplicate requests, and avoid simultaneous scans of a subject. Reconcile overdue work after restart/resume without replaying every missed interval.
- Keep unchanged findings quiet. Create pending events for newly actionable evidence; retain them while signed out and present one grouped count summary after the scan cycle settles, sooner for a critical or high advisory and after at most five minutes of a busy queue. A persisted five-minute cooldown merges closely spaced discoveries. Failed scans do not clear previous evidence or imply safety; successfully refreshed identities replace their prior findings independently of failed identities.
- When Electron runs in the signed-in session, the tray/notifier attaches, presents eligible pending notifications, and records presentation outcomes. Settings › General › Open Versionstead at login can start the tray app hidden at sign-in; it is off until the owner turns it on. While a background host is connected, that switch is off and no notification address is set, nothing would announce a finding: the switch's row and Background service's Notifications section then say so in the desktop app, the latter with a link to General settings. The note is the page's reading of three facts (the host, the login entry the OS reports, the address), not something the monitor checks. A blocked notification remains distinguishable from a finding acknowledged by the owner. Do not claim exactly-once OS delivery across a crash between presentation and its receipt.
- Add scan-now, pause/resume, diagnostics, and startup controls to Background monitoring. Keep stopping the process separate from pausing its schedule. Native summaries open the matching Needs attention filter. First PC collection waits for Scan this PC; subsequent scans follow the schedule. Progress displays actual queued targets, stages, and counts, with indeterminate bars for unknown totals.

**Done:** deterministic checks cover unchanged-rescan deduplication, paused scheduling, overdue work, interruption, and persisted pending notifications. A Windows smoke run creates a finding during sign-out, presents it after sign-in, and verifies that an unchanged rescan creates no new notification. Check offline and denied-notification states in the UI.

For each increment run its focused regression checks, `pnpm check`, and `pnpm desktop:smoke`; build after process-startup changes. Before claiming background support, record the chosen host/account, boot/sign-out evidence, covered inventory sources, and remaining access limitations in verification documentation.

## Accepted prototype and production views

The four workflows are implemented as **Needs attention**, **This PC**, **Projects**, and **Background service** in the production React app. The throwaway HTML prototype was removed after its layout and interactions were absorbed. Run `pnpm desktop`, or use `pnpm dev` plus `pnpm run access` for browser review with real coordinator data.

The October 3 shadcn design revision is also implemented in production: Needs attention groups findings by PC/project, Projects defaults to folders needing attention, and All projects/All dependencies retain inventory access. Multiple groups can remain expanded, source evidence opens in a side sheet, and theme controls have separated hit targets. Grouping is a pure presentation layer over the existing validated snapshot; scans, persistence, tray ownership, and notification summaries retain their established boundaries. The December 22 revision replaced those groups with split views, put version drift in a table with a column per project, and gave Background service a scan timeline, over the same snapshot and APIs; see [Design and interaction](design.md).

Prototype verification on October 2, 2026 covered all 12 example screen/scenario combinations, light/dark appearance, keyboard switching, and contained tables at 390 px. Those historical checks did not establish scan or Windows host support; current production verification is recorded in [development](development.md).

## Settings and selected remote sources

Scanning, Notifications, Projects, Source control, Connections, General, Appearance, and Keybindings are implemented as routed settings. GitHub/GitLab selected repositories reuse the existing scanner at immutable commits and credentials protected by Windows DPAPI, the macOS login keychain, or the Linux Secret Service; connection alone never scans an account. Paired PCs use a separate pinned HTTPS evidence listener with one-time invitations and revocation, leaving administrative HTTP on loopback. Shared evidence keeps timestamps/coverage while omitting local paths, unsupported credential-bearing dependency requests, notification payloads, snooze and ignore rules with their reasons, the resolved-findings history, and the owner's quiet hours and digest time. Node-generated certificate and two isolated coordinator integration checks pass; physical LAN/Tailscale/firewall/sign-out acceptance and central peer notifications remain open. [Setup and limits](settings-and-connections.md) describe the shipped scope.
