# AI coding CLIs on This PC: detect, check, update

Status: approved by the owner, 2026-12-19. Two details were corrected while planning: what `origin` holds, and that an unverified row's update cell stays blank.

## Intent

The owner wants Versionstead to do what T3 Code does for AI coding tools: notice that Claude Code, Codex or Antigravity is installed, say when a newer version exists, and update it. Today Versionstead sees only npm and Bun global packages, so a copy from the vendor's own installer, which is how all three are installed on the owner's Linux machine, is invisible.

Success: after a PC scan, each of the three that is installed appears on This PC with its installed version and, if behind, the newer one. **Update now** runs the vendor's updater, and the row then shows the new version.

## Decisions

Owner's:

- An update runs only when someone clicks **Update now**. Nothing updates automatically.
- Claude Code, Codex and Antigravity come first.
- Copies that Versionstead cannot prove came from the vendor's installer are listed, not updated.
- These updates have no five-minute limit, because stopping one halfway can leave the CLI broken.

Mine, open to correction:

- **Update all leaves these tools out.** Each update replaces a CLI that may be in use, so each gets its own click. This also means a paired PC cannot start one, even with **Allow updates** on.
- **No new setting.** A vendor's feed is contacted only when that vendor's own install was found.
- **Quitting Versionstead does not stop one.** The updater finishes by itself, and the next scan shows the result.

## Not included

Installing a missing CLI, choosing a version, signing in, updating through Homebrew, winget, pnpm, Volta or mise, and other tools (OpenCode, Cursor and so on). npm and Bun copies keep today's exact-version update.

## Approaches

1. **Run the vendor's own update command, only on its known install location (chosen).** Little code, and the vendor's own download checks and file layout apply. The cost: the command installs whatever is newest at that moment, not an exact version.
2. **Download and install the release ourselves.** This allows exact versions, and T3 Code does it for the copies it manages. But we would be rewriting three installers and tracking their layouts. Rejected.
3. **Copy T3 Code's full resolver,** which also updates through Homebrew, pnpm, Volta, mise and more. Far more code and cases than these three tools need now. Rejected; a package manager can be added when someone needs it.

## Design

### The three tools

| Tool        | Vendor install location                                                                                                                           | Latest version from                                                 | Update command                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------- |
| Claude Code | `~/.local/bin/claude`, linking into `~/.local/share/claude/versions` (`$XDG_DATA_HOME` respected); Windows: `%USERPROFILE%\.local\bin\claude.exe` | `downloads.claude.ai/claude-code-releases/<channel>`                | `claude update`                                                |
| Codex       | `bin/codex` (`codex.exe`) under `packages/standalone/current` in `$CODEX_HOME` or `~/.codex`                                                      | `releases.openai.com/codex/channels/latest`, field `tag_name`       | `codex update`, with `CODEX_HOME` set to the home that owns it |
| Antigravity | `~/.local/bin/agy`, a regular file; Windows: `%LOCALAPPDATA%\agy\bin\agy.exe`                                                                     | `<os>_<arch>.json` in Google's CLI update manifest, field `version` | `agy update`                                                   |

Claude's channel is `autoUpdatesChannel` (`latest` or `stable`, default `latest`) from the owner's Claude settings, overridden by `managed-settings.json`. Only that field is used, and nothing from those files is stored or logged.

On December 19, 2026 all three feeds answered from the Linux machine, with no redirect from the Codex feed. The Windows locations for Codex and Antigravity fit the vendors' install scripts; Claude's comes from T3 Code. None has been checked on a real Windows PC.

### Finding and checking (coordinator, during a PC scan)

A new adapter, `apps/server/src/adapters/vendor-tools.ts`:

- Looks in each vendor location. If the file is there and has the expected shape, it is a vendor install. A location that fails the shape test is treated as another copy.
- Searches the existing tool directories, plus winget's links folder on Windows, for another copy. An npm or Bun copy already in the inventory is not listed twice. A mise shim is never run and is reported in coverage.
- Reads the version with `--version` through the existing bounded, shell-free probe, in an empty folder and with each tool's self-updater switched off where it has a switch. The time limit is raised to 15 seconds, because these are 300 to 400 MB programs.
- Fetches the latest version with the existing `readSource` (no redirects, 12-second limit) and a 1 MB size cap. Anything that is not a plain `x.y.z` version counts as a failed check.

A failed check is never shown as "up to date". If a CLI is there but its version cannot be read, the previous row stays, marked unverified, and coverage names the problem. A vendor problem makes the scan partial; it never fails the npm and Bun results.

### Data

`Installation` gains an optional `vendor` field: `claude`, `codex` or `antigravity`. These rows have no `manager` or `packageId`, so:

- Older paired PCs can still read the evidence. They do not know the field and offer no update.
- No npm, deps.dev or advisory lookup is made under a package name that may not match the vendor's build.

`origin` is absent for a proven vendor install and `unknown` for any other copy. It is not `registry`, because paired PCs on older builds offer Update now for any `registry` row. Only a proven install is ever checked, so only it can read `available`. A vendor install that is behind gets the normal update finding, so Needs attention, notifications, snooze and ignore work as they do for other tools. Its release date is unknown, so the release cooldown does not hold it back.

### Updating (desktop app only)

Update now uses the existing request, runner and progress messages, with a vendor branch in the resolve, execute and verify steps:

1. **Resolve:** look in the vendor location again, with the same checks. If its location or version changed since the scan, refuse and ask for a new scan. Refuse if the file or the folder its updater writes to is not writable.
2. **Execute:** run the absolute executable with the fixed arguments above, no shell, no input, output discarded and no time limit. Versionstead never elevates.
3. **Verify:** read the version again. Success means it is at least the version that was shown. Exit code 0 with the old version is a failure.
4. **Rescan,** after success or failure, as today, but not when Versionstead is quitting, because the scan would read a CLI that is being replaced.

A failure names the command to run in a terminal, since the updater's output is discarded. Only one update per tool runs at a time. While one runs, the app's own **Restart to install** is refused, as it is for npm updates.

### What the owner sees

This PC gets the rows in the existing table and an **AI tools** choice in the manager filter:

```
Global tool    Installed   Available   Manager / channel        Update check
Claude Code    2.1.340     2.1.353     Claude installer         Update available   [Update now]
Codex          0.179.0                 Codex installer          Current at source
Antigravity    1.6.1                   Other install
```

- The Update now tooltip says it runs `claude update` and installs the newest release.
- The details drawer shows the command with **Copy update command**. A browser, which cannot start updates, shows the same command.
- For another copy, the drawer says to update it with whatever installed it.
- Text that says This PC covers only npm and Bun is corrected, including the empty states.

### Docs

`docs/global-tool-updates.md`, `docs/security.md` (three new hosts, and that a scan runs these CLIs with `--version`), README and roadmap. Each says what was checked on real hardware and what was not.

## Testing

- Adapter tests with stand-in executables and feeds: each location on each platform, wrong shape, another copy, an npm copy not listed twice, unreadable version, malformed or oversized feed, and Claude's channel.
- Runner tests: changed since the scan, not writable, exit 0 with no change, a version newer than shown, and closing the app without stopping the updater.
- Contract test: evidence with the new field decodes in a schema without it.
- Web tests: the filter, the rows, the copied command, and Update all leaving these out.
- By hand, with the owner: one real update per tool on Windows. Until then the docs say it is unverified.

## Risks

- A vendor can move its install location, feed or command. The tool then shows as unverified or another copy; no other command is tried.
- An updater that hangs stays "Updating…" until Versionstead is restarted, and blocks **Restart to install** meanwhile.
- Updating a CLI in the middle of a session may disturb that session. `codex update` can also restart Codex's managed background server; its own help says so.
