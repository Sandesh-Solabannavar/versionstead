# Roadmap

Milestones are sequential evidence gates, not dates or promises of existing features. Track implementation status here as capabilities land.

## 0 — Runnable foundation

Status: implemented; superseded by the local monitoring views below.

Scope: monorepo, contracts, local status endpoint, web UI, Electron shell, checks, and project documents.

Acceptance:

- A clean install can run the web application and build the desktop application.
- The UI reads actual coordinator status and communicates that scanning is not implemented.
- Shared contracts validate the status response; automated checks cover the behavior they claim.
- The coordinator is restricted to loopback, and application startup/shutdown is documented.

## 1 — One PC and one project

Status: npm/Bun detection and top-level global-tool update and known-advisory checks, selected npm/pnpm/Bun scans, public npm/OSV lookups, durable evidence, live progress, grouped notifications, and tray/client separation are implemented. Windows registry/WinGet scanning has been removed. The Windows per-user sign-in task and the `versionstead` command are implemented and their install, crash restart, sticky stop and uninstall ran on Windows hardware; starting at sign-in, sleep, and a Windows restart remain open. Private registries, prerelease channels, discovery and updates of standalone binaries other than the three AI coding CLIs below, and inventory of additional inactive Node prefixes remain deferred. Explicit npm/Bun global-package updates and Windows CLI discovery fallbacks are implemented, as are detection, feed checks and Update now for Claude Code, Codex and Antigravity installed by their vendors (detection and feed checks run on one Linux machine and one Windows PC; no real update and nothing on macOS yet); see [Global tool updates](global-tool-updates.md). Wave 3 made large workspaces and idle polling cheaper: pnpm lockfiles parse on a worker thread with a 30-second deadline, monitoring state is stored as per-subject SQLite rows (schema version 2, migrated in place and not downgradable), npm metadata and OSV advisory details are cached and shared between scans (the OSV batch query is not) while public requests retry once, and the tray takes its settings from progress and reads the snapshot only while a project command runs. Its measurements, mostly synthetic, are in [Wave 3 verification](development.md#wave-3-verification-october-9-2026).

Scope: an independent Windows background host, owner npm/Bun global tools, selected local npm/pnpm/Bun projects, update availability, known project dependency vulnerabilities, SQLite history, and a local notification path. See the [monitoring implementation plan](monitoring-implementation.md) and the implemented four-view interface.

Acceptance:

- Monitoring starts when you sign in to Windows (a per-user sign-in task, no administrator rights) and continues after closing Electron and while the screen is locked, but stops at sign-out; the UI reconnects to the existing coordinator instead of starting a duplicate.
- Follow-ups: verify `CurrentUser`-scope Windows DPAPI (implemented with `LocalMachine` read fallback; automated tests only, including OpenSSH key-authenticated sessions) on real Windows hardware, and add code signing (stage 3 under 5).
- Verify selected-project and captured global-root access under the actual background identity. Inaccessible sources remain unknown; notifications collected while signed out are delivered when the user returns.
- Collect installed package versions using a verified structured source; unsupported/unmatched installations remain visible as unknown.
- Read manifests and a supported lockfile without installing, restoring, or running project scripts.
- Distinguish installed/resolved versions, compatible upgrades, major upgrades, and advisory findings.
- Record coverage, evidence source, input identity, timestamps, errors, and available fixed versions.
- Restart without losing the last successful scan or notification state.
- Notify once for a newly detected finding; an unchanged rescan does not notify again.
- Simulated offline, malformed-input, and interrupted-scan cases preserve evidence and show failure or stale status honestly.

This is the first useful end-to-end release. Validate it on the owner’s real machine before broadening the adapter list.

## 2 — The owner’s project ecosystems

Bun text lockfile v0 to v3 scans, workspace resolution, and catalogs are implemented for local and selected provider projects.

Scope: broader npm/pnpm/Bun workspace coverage, Yarn 1 workspaces and running Yarn's own outdated check (Yarn lockfiles are read today), binary Bun lockfiles, .NET/NuGet, Rust/Cargo, and other CLI tools. Claude Code, Codex and Antigravity installed by their vendors are already detected (see [Global tool updates](global-tool-updates.md#ai-coding-clis)); Homebrew, winget, pnpm, Volta and mise installs of them, and other tools such as OpenCode and Cursor, are not.

Acceptance:

- Each supported lockfile format has a representative checked fixture, including workspace and transitive-dependency cases.
- Binary Bun lockfiles, missing NuGet restore data, and Git/local dependencies produce explicit coverage limitations when unsupported.
- Version rules, prereleases, release channels, and installation source are respected per ecosystem.
- CLI installations are attributed to their actual location/source; duplicate installations and PATH precedence can be explained from evidence.
- Background scans still execute no repository scripts, install no dependencies, and trigger no implicit restore.

## 3 — Other computers and repositories

Project display names/icons, confirmed removal, and manually launched owner commands for local checkouts are implemented; see [Project settings](project-settings.md). Background scanning remains read-only. Remote project administration/command execution, worktree workflows, and automatic project scripts remain outside the current scope.

Status: selected GitHub.com/GitLab.com repository scans, credentials protected by Windows DPAPI, the macOS login keychain, or the Linux Secret Service, routed settings, release checks, and pinned HTTPS pairing/evidence/scan/revocation are implemented. Connections has grouped settings and a Remote link/SSH dialog, with pairing-link autofill, saved-environment switches, and action menus. Optional owner-session OpenSSH forwarding targets an already-running monitor. Each paired PC's evidence is read on demand and saved only when it changes (Wave 3). A paired PC the owner allows can start verified global-tool updates in the other PC's desktop app, checked by automated tests between isolated coordinators only. Regression checks exercise two isolated HTTPS coordinators and pinned TLS through a controlled TCP forward. Find everywhere lists every project and PC that uses a package or that an advisory affects, each with its own target's scan status and time, from this PC's evidence and each paired PC's last receipt (unit and rendered tests with mocked PCs only). Physical second-PC networking, actual SSH authentication, firewall configuration, sign-out operation, central cross-device notifications, certificate rotation, and managed Tailscale MagicDNS/Serve remain open.

Scope: independently running coordinators with explicit LAN/Tailscale pairing, and selected GitHub/GitLab repositories.

Acceptance:

- A second PC enrolls through a one-time pairing flow and receives a unique revocable credential over authenticated TLS.
- Revocation prevents future evidence reads and scan requests; malformed, oversized, replayed, and unauthorized requests are rejected.
- Temporary disconnection and coordinator restart recover without losing acknowledged data or duplicating findings.
- Repository access is read-only, tokens use OS-backed storage, and every scan records a commit and file path.
- Projects can be marked maintained by me or watch only, independent of repository ownership.
- One advisory can show every affected device/project, while preserving each source’s evidence and freshness.

## 4 — Cross-platform daily use

Status: macOS/Linux connection credentials (OS keychain), paired-PC hosting, custom commands, a background host (LaunchAgent, systemd user service) and open-at-login are implemented with the automated checks listed in the [README platform table](../README.md#platform-support); pacman's installed count and pending updates are listed on This PC (see [Global tool updates](global-tool-updates.md#system-packages-arch-linux)); listing every system package, advisories for them, apt, dnf, Homebrew, winget and Flatpak adapters, packaging and hardware acceptance remain open.

Status: runtime support timelines from endoflife.date (each with its source and check date), deprecated packages, install-script changes, release age with a cooldown, and license/provenance from deps.dev are implemented; see [Architecture](architecture.md).

Noise control is implemented: expiring snooze and reasoned ignore rules, notification scope and watch-only routing, quiet hours, and a daily digest, with deterministic injected-clock and time-zone tests.

Acting on findings is implemented: Update all for This PC's global tools (desktop only, confirmed first, one package at a time), copy-only upgrade commands for each project, Markdown, CSV, and JSON exports, and a Version drift table with a column per project and align commands. The command and export builders and the Update all runner have unit tests. Windows hardware ran the commands, exports, and drift view in an isolated check and Update all with one Bun package; macOS and Linux hardware have not run them. See the [README platform table](../README.md#platform-support) and [Development](development.md#wave-4-verification-act-on-findings-october-11-2026).

Everyday use from the keyboard is implemented: a command palette (Ctrl+K) over pages, settings, projects, packages, and actions; Cancel scan and Retry failed checks; and Needs attention's New and Resolved views, backed by a 30-day, 500-entry history. Windows hardware ran each of them in an isolated check, except typing with an input method editor, which no platform has tried; macOS and Linux hardware have not run them. See the [README platform table](../README.md#platform-support) and [Development](development.md#wave-4-verification-everyday-desktop-october-11-2026).

Scope: macOS/Homebrew and Linux package-manager adapters, tested desktop packaging, digests, snoozes, and lifecycle signals.

Acceptance:

- Build and smoke-test each claimed OS/architecture; unsupported targets remain documented.
- Linux findings account for distribution/vendor backports rather than comparing upstream versions alone.
- Theme selection, keyboard navigation, screen-reader labels, and contrast work throughout core workflows.
- Daily digests, quiet hours, expiring snoozes, and reconnect behavior have deterministic tests.
- Backup/restore and database migrations are verified on an existing data file. (Wave 3 verified the monitoring database's version 1 to 2 migration on a database built with the version 1 schema; `versionstead backup` and `versionstead restore` exist and are covered by automated tests, including a restore of the version 1 pre-migration copy; they have not been run on the installed app's data.)
- Runtime support timelines identify their authoritative source and last verification date.

## 5 — Releases and updates

Stage 1 is built: a per-user Windows installer (unsigned NSIS, x64) with upgrade and uninstall hooks, the `versionstead` command from the installed app, and a CI workflow that builds, smoke-tests and drafts a release from a version tag. CI built it and passed its smoke on a Windows runner on December 19, 2026, and the owner's Windows PC has run it through the in-app updater (stage 2). The first release, [v0.1.0](https://github.com/Sandesh-Solabannavar/versionstead/releases/tag/v0.1.0), was published on December 19, 2026. See [development](development.md#packages-and-releases).

Stage 2, the in-app updater, is built: the update drawer downloads the release's installer (electron-updater, only in the installed Windows app) and, on Restart to install, runs it silently and relaunches. It is verified by unit tests, the installer smoke (`app-update.yml`), and a real update between published releases on the owner's Windows PC, reported on December 20, 2026. Installs of 0.1.0 to 0.3.0 need one manual install of the first release that has it.

Linux x64 packages are built: an AppImage and a `.deb`, attached to the same release. Both passed the package smoke in Ubuntu containers on December 22, 2026. The in-app updater covers the AppImage from 0.4.14 (tested between local builds in a container, and from the published 0.4.14 to 0.4.15 on a desktop); the `.deb` is updated by hand.

Updating Versionstead on paired PCs from one place (Update everything) is built and covered by automated tests. The owner has run it between their own PCs with the 0.4.18 release, without problems (reported December 24, 2026).

Stage 3: code signing, so an update can be checked against a publisher as well as the SHA-512 in `latest.yml`. Not started.

## Later, only when needed

- Renovate-assisted upgrade PRs with explicit authorization and reviewable changes.
- Source analysis and secret scanning as separate capabilities with independent coverage.
- Archived package signals and release notes.
- Letting a coding agent check a package before adding it, and read paired PCs; reading findings and rescanning are [built](coding-agents.md).
- Always-on coordinator deployment and SBOM export formats.

Automatic software upgrades, arbitrary remote commands, and executing untrusted project builds are outside the initial scope.
