# Coding agents (MCP)

`versionstead mcp` serves Versionstead's recorded evidence to a coding agent on this computer over the [Model Context Protocol](https://modelcontextprotocol.io), so it can see what is outdated, vulnerable or out of support before it changes a project, and check its work afterwards.

## Set up

Install the `versionstead` command first ([how](background-host.md#the-versionstead-command)), and keep the app or the background service running. Then:

    claude mcp add --scope user versionstead -- versionstead mcp     # Claude Code
    codex mcp add versionstead -- versionstead mcp                   # Codex

Any other MCP client that starts local servers can run `versionstead mcp` over stdio. In a checkout without the launcher, use `node scripts/versionstead.mjs mcp` with an absolute path. The command finds the running coordinator on every call, so the configuration holds across restarts, when the port and access code change. While Versionstead is not running, each tool says so.

## Tools

| Tool                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `versionstead_overview` | Lists this PC and each selected project: id, folder or repository, scan status and times, finding counts, running scans, and the release cooldown.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `versionstead_findings` | One target's findings, most severe first, with the evidence behind them: advisories with their listed fixed version, updates with release signals, lifecycle findings and incomplete checks. Names the workspaces that declare a package, and counts packages without a completed advisory check. Snoozed and ignored findings are only counted unless asked for, then with the reason. Each finding has an `address` that `versionstead open` shows in the desktop app, for the agent to hand to its owner; see [Addresses that open the app](background-host.md#addresses-that-open-the-app). |
| `versionstead_rescan`   | Scans one target again, waits up to 45 seconds, and returns that scan's outcome. A longer scan carries on and is reported as unfinished.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Limits

- An agent can read and rescan. It cannot update tools, add projects, change settings, or snooze findings.
- A scan reads the project folder you selected, not another worktree or clone of it that an agent works in; a GitHub or GitLab project is read at its selected ref.
- Only packages in scanned targets are known. It cannot judge a package that is not installed yet.
- Evidence received from paired PCs is not included.
- The agent sends what it reads to its model provider: project names and folders, this PC's name, and package names and versions. See [security](security.md#coding-agents).
- On Windows, installing an update closes running `versionstead mcp` processes after 10 seconds; reconnect the server in the agent afterwards.

Automated tests run the real command against a real coordinator, and the official MCP TypeScript client has read findings and rescanned a Linux PC through it. It has not been run on Windows or macOS.
