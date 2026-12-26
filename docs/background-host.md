# Background service

Electron is a tray client, and the coordinator it starts belongs to the app session. A background service can own the coordinator instead: a LaunchAgent on macOS, a `systemd --user` service on Linux, and a per-user sign-in task on Windows. All three run as you, from this checkout's built files and the Node.js 24 that ran the script, and identify as `boot-task`, so the desktop attaches to them, gives them your npm/Bun locations, and never replaces them. No path needs administrator rights or `sudo`.

## The versionstead command

First time, from the repository root after `pnpm build`:

    node scripts/versionstead.mjs install

`install` writes a small `versionstead` launcher so later commands are just `versionstead ...`. macOS and Linux get `~/.local/bin/versionstead` (or `~/bin` when only that folder exists) and a PATH hint if the folder is not on PATH; shell startup files are never edited. Windows gets `%LOCALAPPDATA%\Programs\Versionstead\bin\versionstead.cmd` and adds that folder to your user Path (no admin); open a new terminal afterwards.

| Command                                                                                                  | What it does                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `versionstead install`                                                                                   | Write the launcher (and, on Windows, the user Path entry).                                                                                                                                                                                                                                                                              |
| `versionstead uninstall [--credentials]`                                                                 | Remove the service (best effort), then the launcher if it carries Versionstead's mark, and the Windows Path entry. With `--credentials`, also remove this PC's saved sign-ins and keys; see below.                                                                                                                                      |
| `versionstead service install\|start\|stop\|restart\|status\|uninstall [--linger] [--data-dir ABSOLUTE]` | Manage the background service described below.                                                                                                                                                                                                                                                                                          |
| `versionstead pair`                                                                                      | Print a five-minute pairing link for another PC, the same `https://…/#pair=…` link the window shows. Needs Network access on in Settings › Connections.                                                                                                                                                                                 |
| `versionstead status [--json]`                                                                           | Show network access, paired clients, the PCs this one reads, and the service state (as text or JSON). In JSON, `service` has `installed`, `manager` (the service manager's own word, such as `active`), and where known `enabled`, `lingering` and `coordinator` (`host`, `other` or `none`), beside the `lines` a person reads.        |
| `versionstead doctor [--compact] [--json]`                                                               | Check coordinator lock status, SQLite integrity/size, and log files; `--compact` runs offline `VACUUM`. While Versionstead runs it also lists the health checks below, problems on standard error. The exit code answers for the lock and the database only; `--json` gives the checks as `checks`, `null` when they could not be read. |
| `versionstead backup FILE`                                                                               | Copy the database to a new file, also while Versionstead runs; see below.                                                                                                                                                                                                                                                               |
| `versionstead restore FILE`                                                                              | Replace this PC's database with a backup, with Versionstead stopped; see below.                                                                                                                                                                                                                                                         |
| `versionstead findings [TARGET] [--kind advisory\|update\|lifecycle\|coverage] [--json]`                 | Print open findings, most severe first, with each target's check status; see the exit codes below.                                                                                                                                                                                                                                      |
| `versionstead scan [TARGET] [--wait [--kind …] [--json]]`                                                | Scan again. With `--wait`, wait up to ten minutes, then print the findings and exit like `findings`.                                                                                                                                                                                                                                    |
| `versionstead export [TARGET] [--format markdown\|csv\|json] [--output FILE]`                            | Print the report the window's Export saves, for one target or all; with `--output`, write it to a new file.                                                                                                                                                                                                                             |
| `versionstead open [TARGET\|ADDRESS]`                                                                    | Show the desktop app at Needs attention, a target, or a `versionstead://open/…` address; see below.                                                                                                                                                                                                                                     |
| `versionstead mcp`                                                                                       | Serve findings and rescans to a [coding agent](coding-agents.md) over MCP (standard input and output).                                                                                                                                                                                                                                  |
| `versionstead access`                                                                                    | Print the browser access code, the same as `pnpm run access`.                                                                                                                                                                                                                                                                           |

### Addresses that open the app

`versionstead findings --json` gives every target and every finding an `address`, and a [coding agent](coding-agents.md) gets the same one with each finding. `versionstead open ADDRESS` shows the desktop app at that place; `versionstead open` alone shows Needs attention, and `versionstead open TARGET` a project or This PC. An address names one of six places and nothing else: `versionstead://open/` (Needs attention), `/pc`, `/projects`, `/project/<id>`, `/finding/<id>` and `/find?q=<text>`. Anything else is refused by the command and ignored by the app, so an address cannot make the app load a page of its own choosing or act on a finding.

The command starts the app's own program with the address, and a running app takes it over, so it works from the launcher an installed app wrote. Run from a source checkout it prints the address and exits 1, because there is no app to start. The `versionstead://` scheme is not registered with Windows, Linux or macOS: a link of that form in a browser, a chat or a terminal does nothing when clicked. Notifications do not carry an address yet.

### Findings in a script, a Git hook or a status bar

`TARGET` is `this-pc`, a selected project's folder, or the project id that `findings` prints in square brackets; without one the command covers this computer and every project. `findings` reads what the last scan recorded and starts nothing; `scan` only asks the running monitor for a scan it could also start itself, so neither installs or changes a package. Findings you snoozed or ignored are counted, not listed.

| Exit code | Meaning                                                                                                                                                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0         | Nothing is open and every check behind that finished.                                                                                                                                   |
| 1         | At least one advisory, update or end-of-life finding is open (of the `--kind` asked for).                                                                                               |
| 2         | The command line was not understood.                                                                                                                                                    |
| 3         | Not confirmed either way: Versionstead is not running, the command itself could not run, the target is unknown, or a check is partial, failed, unsupported, still running or never ran. |

A check that did not finish is never reported as clean. The command does not judge how old a finished check is: the status line prints when it last ran, and `scan --wait` gets a fresh one. For example, a pre-push hook that stops on a known advisory in the current repository:

    versionstead scan "$(git rev-parse --show-toplevel)" --wait --kind advisory || exit 1

Names, versions and descriptions are printed as plain single lines, with terminal escape sequences removed. `--json` prints one object: `exit`, and per target its `evidence` and `findings` as the monitor recorded them.

While Versionstead runs, Settings › General › Diagnostics makes `doctor`'s database and log checks without a terminal. Compacting stays in the terminal, because it needs Versionstead stopped.

Both also list health checks for the parts that fail quietly, each as passed or as a problem with where to look:

- **Saved sign-ins**: the OS credential store cannot be read or written (a locked keyring, for one).
- **Network access**: it is on but not listening.
- **HTTPS certificate**: this PC's certificate has expired or expires within 30 days. Listed only while Network access is listening.
- **Connected PCs**: a connected PC could not be read at the last try. One the owner switched off is not counted.
- **GitHub and GitLab accounts**: the last check of a connected account failed.
- **Notification address**: the last message to it did not arrive. Listed only when an address is set.
- **Package managers**: one was found but could not be read, or npm was found with no Node.js on the PATH the monitor runs with.
- **Last scans**: a target's last scan failed.
- **Window sandbox** (the desktop app's Diagnostics only; `doctor` has no window to ask): Off when the window runs without Chromium's sandbox, which the Linux AppImage does where the system blocks unprivileged user namespaces (Ubuntu 24.04 and newer). The line says that the `.deb` package keeps the sandbox.

The checks read what Versionstead last recorded and ask nothing new, so each is as fresh as that record: a PC that went offline since the last read still passes until the next one. They name no PC, account, folder or address, so the copied report stays safe to share. With Versionstead stopped, `doctor` says these checks were not made.

To update the installed Windows app, use the app's update drawer (Download update, then Restart to install), or run a newer Windows installer. The Linux AppImage updates from the same drawer, and the updated app restarts the service on its first start. After replacing the AppImage by hand or installing a new `.deb`, the old monitor keeps running until it is restarted: the installed app does that at its next start when the monitor reports an older version than the app (it restarts the service, or the monitor an earlier app session started), and shows a notification with what to run if that fails. Without opening the app, run `versionstead service restart`. This start-up check is unit-tested; it has not been tried with a real `.deb` upgrade. From a source checkout, rebuild and run `service restart`.

`versionstead uninstall` keeps the data directory, and the saved credentials: on macOS and Linux the GitHub and GitLab tokens, each paired PC's token, this PC's certificate key and the notification address are items in the login keychain (service `dev.versionstead`), which neither removing the app nor deleting the data directory takes away. `versionstead uninstall --credentials` removes those items as well, and their records in the database (on Windows the protected values are only there). Quit the app first: with Versionstead running it removes nothing and says so. With a locked keyring it removes what it can, keeps the rest on record and exits 1, so it can be run again after logging in. Evidence, settings and rules stay in the data directory. A token stays valid at GitHub or GitLab until you revoke it there, and a PC paired with this one keeps its own record until you remove this PC there.

Without the launcher, use `node scripts/versionstead.mjs` in place of `versionstead` everywhere below.

### Backup, restore and moving to another PC

`versionstead backup FILE` writes one SQLite file with everything Versionstead keeps: the projects and their folder paths, findings and scan evidence, snooze and ignore rules, settings, and the list of connected accounts and paired PCs. It works while Versionstead runs, refuses a file name that already exists, and makes the file readable by the owner only. The file is not encrypted and holds folder paths and package names, so keep it private. There is no scheduled backup; run the command from your own backup routine.

`versionstead restore FILE` needs Versionstead stopped (quit the app and run `versionstead service stop`). It first opens the backup the way a start would, upgrading a backup from an older build, and changes nothing when the file is not a readable backup or comes from a newer build. Then it moves the current database aside as `monitoring.before-restore-<time>.sqlite` in the data directory and puts the backup in its place. Restoring that file undoes the restore. The `monitoring.v1-backup.sqlite` file written before a database upgrade is accepted too.

A restore never takes access from the backup. The saved credentials, the paired clients with their permissions, and whether Network access is on stay as this PC has them at the moment of the restore; when this PC has no readable database, there are none and Network access is off. So restoring an older backup cannot bring back a client you revoked, a permission you turned off, or an account you disconnected. The backup's list of accounts and connected PCs does come back, so:

- **On the same PC**, accounts and PCs that are connected now keep working. One that the backup lists but this PC has since disconnected or removed shows as needing reconnecting.
- **On the same PC with a damaged database**, and **on another PC**, reconnect each GitHub or GitLab account, pair each PC again in both directions, set the notification address again, and turn Network access on. Projects are looked for at the same folder paths as before.
- **On another PC**, the restore also says which PC the backup came from and renames this PC's entry to its own name, but it keeps that PC's identity: this is a move, so stop using Versionstead on the old PC. Two PCs with one identity take each other's place on any PC paired with both, and cannot pair with each other.

Appearance, keyboard shortcuts, and window layout belong to the desktop app on each device and are not in the backup.

### When the saved connections cannot be read

The accounts, connected PCs, paired clients, Network access and notification address are saved as one record, beside the scan evidence. If that record cannot be read at start (it is not valid, or holds more than its limits allow), Versionstead does not refuse to start: it copies the record, untouched, to the `application_state_unreadable` table of the same database, and starts as a new install would, with no account signed in, nothing paired and Network access off. Scanning and what this PC has scanned are unaffected. Nothing that granted access is carried over.

The owner is told until they dismiss it: a banner on every page of the window, a **Saved connections** problem in Diagnostics and `versionstead doctor`, and an `application.connections_unreadable` line in the log at each start. The connections then need setting up again. Credentials the lost record referred to stay in the OS credential store, and `versionstead uninstall --credentials` does not find them. A damaged database is a different case and still stops the start with its own message.

## Install the service

As your own user (not with `sudo` or an administrator prompt) and with Node.js 24:

    versionstead service install            # macOS, Linux while you are logged in, or Windows
    versionstead service install --linger   # Linux, also before login and after logout

Install stops a running coordinator gracefully, writes the service definition, starts it, waits until it answers as the background host, and saves your npm and Bun global locations through the same validated route the desktop uses. It pins the data directory it resolves now; `--data-dir ABSOLUTE` overrides it. Every other action works on the data directory the host was installed with, whatever `VERSIONSTEAD_DATA_DIR` says at that moment, and refuses a different `--data-dir`; to change the directory, run install again. If you set `VERSIONSTEAD_DATA_DIR` or `XDG_DATA_HOME` only in a shell profile, give the desktop app the same value or pass `--data-dir`, or the two will use different data. Install installs no packages, runs no repository scripts, and changes no firewall, keychain or Tailscale setting.

- macOS: `~/Library/LaunchAgents/dev.versionstead.coordinator.plist`, with `RunAtLoad` and `KeepAlive` → `SuccessfulExit` = false, loaded with `launchctl bootstrap gui/<uid>`. Run install from Terminal in your logged-in desktop session; an SSH session has no `gui/<uid>` domain. The host runs from login to logout; monitoring before login or after logout would need a LaunchDaemon, which Versionstead does not install. Protected connection credentials use your login keychain.
- Linux: `~/.config/systemd/user/versionstead.service` (or the folder under the systemd manager's `XDG_CONFIG_HOME`), with `Restart=on-failure` and `WantedBy=default.target`, enabled with `systemctl --user enable --now`. Without lingering it runs while you are logged in. `--linger` runs `loginctl enable-linger <you>` right after the unit is enabled, even when the host then fails to answer, so it also runs before login and after logout. GNOME Keyring and KWallet stay locked until you log in (only GNOME Keyring was tested; KWallet's Secret Service is untested): until then provider scans and paired PCs that need a saved credential report "Unlock your login keyring…" and keep their last evidence; the coordinator checks the keyring again at most once a minute while something needs it.
- Windows: a per-user Task Scheduler task named `Versionstead coordinator (<DOMAIN>-<user>)` with a sign-in trigger and a one-minute repeat, so a coordinator that exits is restarted within a minute. It runs without a window (`conhost --headless`), with least privilege, as you, and stops at sign-out: lock the screen instead of signing out when monitoring should continue. Protected connection credentials still use Windows DPAPI. `service stop` lasts until `service start`, `restart` or `install`, or until Windows restarts (a stop marker in the data directory keeps the repeat from starting it again).
- Windows, upgrading from the old boot task: remove the administrator task `Versionstead Monitoring (<SID>)` first, because it would start a second coordinator at every boot. `whoami /user` prints your SID. From an elevated prompt, remove the task once:

      schtasks /Delete /TN "Versionstead Monitoring (<SID>)" /F

  `service install` refuses while it can see the old task, or while the data directory still carries the old LocalService grant. A standard user usually cannot see a task an administrator registered, so the grant is what install mostly finds; if the data directory's permissions cannot be read, install goes ahead on the task check alone.

  The old installer also granted the LocalService account (`S-1-5-19`) access to the data directory and read/execute access to the checkout, the Node folder, project roots and global `node_modules` folders, and deleting the task leaves those grants. Credentials in the data directory are DPAPI `LocalMachine`-protected, so remove the grants too, for each folder that was granted (explicit grants only; inherited access is untouched):

      icacls "<folder>" /remove:g *S-1-5-19 /T

  Then run `versionstead service install` as yourself.

Paths that systemd would expand or trim (`%`, `$`, quotes, backslashes, control characters, a trailing space) are refused with a message; move the checkout or choose another data directory. If the systemd user manager's own `XDG_CONFIG_HOME` holds spaces or shell characters, every action stops before changing anything, because systemd prints such a value in a quoted form this script does not read; use a configuration folder without them.

## Operate and remove

    versionstead service status
    versionstead service restart
    versionstead service stop
    versionstead service start
    versionstead service uninstall

Stop, like the tray's Stop monitoring, ends the coordinator with a clean exit, which neither launchd nor systemd restarts; it starts again at your next login, or at boot with lingering. On Windows the sign-in task's repeat would restart it, so a stop marker holds it down until `service start`, `restart`, `install` or the next Windows restart. On macOS, stop then asks launchd whether the job has ended and tells you if it has not. A crash restarts the host: systemd waits ten seconds (`RestartSec=10`); launchd restarts a crashed host at once, at most once every ten seconds. After rebuilding Versionstead, run `restart` so the host loads the new build. After upgrading or moving Node.js 24, run install again; the host keeps the Node.js path it was installed with. Uninstall removes the service definition (on Windows, the task) and keeps the data directory; with nothing installed it only asks launchd, systemd or Task Scheduler to drop any leftover job, says so, and succeeds.

On macOS and Linux the desktop app does not start a coordinator of its own while a background service is installed for its data directory: when none answers (both open at login, or the service was stopped), the app starts the service and attaches to it, as the tray's Start monitoring does. It reads the service definition to decide, and only for the data directory the app uses. If the service cannot be started or does not answer within 45 seconds, the app says so in its log and starts its own coordinator, as it does when no service is installed.

When the desktop's own coordinator does hold the data directory (that fallback, or Windows, where the app does not ask Task Scheduler at every launch), the background host finds it in use and exits cleanly. On macOS and Linux it does not retry; run `restart` to hand monitoring back to it. On Windows the sign-in task's one-minute repeat starts it again, so it takes over within a minute of the desktop's coordinator exiting. Install, start and restart report this at once instead of waiting for a host that will not come up, and status names the desktop's coordinator as the owner. Only a held lock counts as another coordinator: a lock file that is not a database makes the host exit with a message and a failure status, which launchd and systemd report instead of leaving the host silently stopped.

## The installed Windows app

The installer ([development](development.md#packages-and-releases)) installs the app into `%LOCALAPPDATA%\Programs\versionstead` and no separate Node. Everything that elsewhere runs `node` runs the app's own `Versionstead.exe` with `ELECTRON_RUN_AS_NODE=1` instead. Task Scheduler cannot set an environment variable, so the sign-in task's action is `conhost.exe --headless cmd.exe /d /s /c ""...\scripts\run-as-node.cmd" "<exe>" "<bin.js>" --data-dir ..."`; the committed `run-as-node.cmd` sets the variable and runs the rest. The coordinator records its `executable` in `runtime.json`. Settings › Desktop app shows `versionstead service install` for an installed app; the first launch installs the command (a launcher in `%LOCALAPPDATA%\Programs\Versionstead\bin`, inside the same folder as the app because Windows ignores case), and removing it there is remembered. That launcher names `Versionstead.exe` and its script relative to its own folder (`%~dp0..\`), so it stays pure ASCII even under non-ASCII user profiles; when a launcher embeds a non-ASCII absolute path, it temporarily switches the console code page with `"%SystemRoot%\System32\chcp.com" 65001` and restores it on exit. A checkout keeps `node scripts/versionstead.mjs install`.

The installer runs the hidden `versionstead __installer before|after|uninstall` steps from its upgrade and uninstall hooks. They act only on what belongs to this install, because a checkout or another copy may own the same data directory:

- the sign-in task, only if it runs this install's `bin.js`;
- the `versionstead` launcher, only if it names this install's `versionstead.mjs`;
- a coordinator, only if its `runtime.json` `executable` is this install's exe;
- the `Versionstead.Desktop` open-at-login entry, only if it names this exe.

Uninstall removes the task, the command, its PATH entry and the login entry, and keeps the data directory. An upgrade stops the running app and coordinator, then restarts the background host only if this install owned it and you had not stopped it since this boot, and restores the command if it was this install's. A failing step is reported and never stops the install or uninstall.

The launcher folder lies inside the install folder, which the uninstaller deletes. An upgrade saves a checkout's launcher there and writes it back afterwards (its PATH entry stays), but uninstalling the app removes it: run `node scripts/versionstead.mjs install` in the checkout again. The installer asks a running tray app to quit with `Versionstead.exe --quit`; a checkout's tray (`pnpm desktop`) shares the app name and single-instance lock, so it quits too.

## The installed Linux app

The `.deb` installs into `/opt/Versionstead`, and `/usr/bin/versionstead-desktop` starts the app. As on Windows there is no separate Node: the `versionstead` launcher in `~/.local/bin` and the systemd unit run the app's own executable with `ELECTRON_RUN_AS_NODE=1`, and the first launch installs the launcher.

An AppImage has a new mount path on every run, so its launcher, unit and login entry name the AppImage file, and each start mounts it again and runs the script inside. The unit sets `KillMode=process`: the mount's helper process shares the unit, and stopping it with the coordinator would take the files away mid-shutdown. It ends by itself afterwards.

Neither package has uninstall hooks. Run `versionstead uninstall` before removing the package or the AppImage; it removes the command and the service and keeps the data directory. Add `--credentials` to remove the saved sign-ins from the keychain too, which nothing else does.

## Verification

Automated checks cover the generated LaunchAgent and unit files (paths with spaces, XML escaping, refused characters, `systemd-analyze verify`, and `plutil` on macOS), the command sequence of every action against stand-in `launchctl`, `systemctl` and `loginctl`, and the clean exit when another coordinator owns the data directory. The `macos-latest` CI job ran the macOS checks and passed at commit e4e3a53; no CI result exists for later commits. The real systemd user service installed, stopped, started, checked and removed cleanly in a Linux container with systemd 252 as PID 1 and a lingering non-root user. GitHub Actions defines the same steps on `ubuntu-latest` for pull requests, but they have not run there yet. Loading a real LaunchAgent, login and logout, sleep and wake, and lingering across a reboot are unverified on macOS and Linux hardware.

The Windows task has generated-definition and command-sequence checks. An opt-in CI smoke (`VERSIONSTEAD_SCHTASKS_SMOKE=1`) registers a real sign-in task with a data directory named with a space and `ü`, and round-trips the launcher Path entry; it passed on the `windows-latest` runner at commit 4f9f8d5. On December 18, 2026, on the owner's Windows PC (commit 0166876, a throwaway data directory) the task installed and ran as the owner with run level Limited through `conhost --headless`, came back 55 seconds after its process was killed, stayed stopped for over three minutes while the minute trigger started and immediately ended the host, and passed start, restart, reinstall, status and uninstall; no console window was seen while polling the visible windows every 65 ms. The launcher installed, worked from a new terminal, and was removed; that run found uninstall dropping a trailing `;` from the user Path, fixed afterwards. Starting at sign-in, sleep and wake, restart, shutdown with Fast Startup, and the refusal while an old boot task exists (that PC had none) are unverified on hardware.
