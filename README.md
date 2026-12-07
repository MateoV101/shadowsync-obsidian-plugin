# ShadowSync Obsidian plugin

**Shared context for offensive security teams and their AI agents.**

Built for engagements with more than one operator: pentests, red team operations, adversary emulation.

On an engagement, the context an AI agent needs (scope, confirmed findings, what a teammate tried an hour ago) lives in people's heads, chat threads and terminals, so every agent starts blank. ShadowSync keeps the whole engagement in one Obsidian vault on your own server, and puts the team's status, confirmed facts and broadcasts into each operator's Claude Code or Codex session automatically. What one operator confirms, every agent hears.

![ShadowSync in Obsidian: ribbon menu, sync status, settings](docs/images/obsidian-overview.png)

[Documentation](https://mateov101.github.io/shadowsync-docs/components/obsidian/) · [CLI (start here)](https://github.com/MateoV101/shadowsync-cli) · [Server](https://github.com/MateoV101/shadowsync-server) · [Docs source](https://github.com/MateoV101/shadowsync-docs) · [Security model](https://mateov101.github.io/shadowsync-docs/reference/security/) · [Known limits](https://mateov101.github.io/shadowsync-docs/reference/security/#known-limits)

This repository is the plugin inside each engagement vault: sync status, agent launchers, team broadcasts, settings, and the five agent tools that run inside Obsidian. For what ShadowSync is and how to get started, see [shadowsync-cli](https://github.com/MateoV101/shadowsync-cli). Release notes: [CHANGELOG.md](CHANGELOG.md).

## Installing

You don't install it yourself, and it isn't in Obsidian's community plugins. `ss` bundles a copy, and `ss open <engagement>` installs and configures it in each vault. `ss update` and the `ss` installer update it in every vault that has it, to newer versions only; reload Obsidian afterwards. Desktop only, Obsidian 1.5.0 or newer.

Why not the community store:

- **It's useless without `ss`.** The plugin makes no network requests of its own. It runs the local `ss` and reads the state `ss` writes in `.shadowsync/`, so it has to match the installed `ss` and the server's recommended version.
- **It comes only from your own `ss`.** `.obsidian/` is never synced, so a teammate or a compromised server can't put a plugin or its settings into your vault. `ss open` writes the absolute path to `ss` into the plugin settings, and the plugin refuses a path that isn't absolute, isn't named `ss`, isn't executable or lies inside the vault.
- **One release channel.** The plugin is released and checked the same way as `ss`: `checksums.txt` and a build provenance attestation on each GitHub release, with the version recommended by your server.

On first open Obsidian asks whether to trust the vault's plugins. Choose **Trust author and enable plugins**: the plugins in `.obsidian/` came from your own `ss`.

## What it adds

![The ShadowSync ribbon menu](docs/images/obsidian-ribbon-menu.png)

- **Automatic sync:** when the vault opens it runs `ss sync --start`, which starts the background `ss sync --watch` unless it is running (setting: *Automatic sync*).
- **Status bar:** an icon and label read from `.shadowsync/status.json`: *Up to date*, *Syncing 12/340* with a progress bar (spinning icon), *Starting sync…*, *Syncing in the background*, *Offline, retrying*, *Sync error, retrying*, *Sync stopped*, *Sync off* or *Sync not running* (click to start). Its menu has *Sync now*, *Engagement status*, *Sync activity*, *Team broadcasts* and *Broadcast to team…*.
- **Ribbon menu and commands:** open a hooked terminal (`ss terminal`), a plain terminal, the vault folder, Claude Code or Codex; *Show team status*. Terminal or iTerm2 on macOS, `x-terminal-emulator` on Linux, or a custom command (the only option on Windows).
- **Hook approval:** before opening Claude Code or Codex, it checks `ss hooks status --agent <agent> --json`. If the hooks aren't approved, a pop-up walks through it: *Hooks not authorized* → *Set up hooks* → *Waiting for approval* (checks every 1.5 s, for up to 5 minutes) → *Hooks authorized*. "Approval is stored on this device."
- **Team broadcasts:** a pop-up when a teammate or their agent broadcasts (criticals stay until dismissed; more than three become one summary), an unread count (red while any is high or critical), the last 30 days in a live list, and a form to send one with `ss broadcast` that asks again before sending text that looks like a key or password. Broadcasts are shown as plain text, never as HTML or Markdown. Settings: *Broadcast notifications* and *Minimum severity* (default medium).
- **Versions:** the settings header shows plugin, `ss` and server version badges (from `status.json`). When the server recommends a newer `ss` or plugin, a notice there (*Update available* or *Update needed*) has an **Update** button that runs `ss update --yes` and shows the result (with *Reload Obsidian* when the plugin changed); the status-bar menu has *Update to …*; and when this `ss` isn't accepted any more the status bar shows *Update needed*.
- **Settings** in the web console's style: sync and notifications; Claude Code, Codex and the hooked terminal (program, default arguments, environment, which shell; env values are written, never shown); where new engagement folders go; the terminal application; the path to `ss` and `SS_HOME`. They are the same settings as `ss config`, kept on this machine and never in the vault, so no teammate can change how your agents start.
- **Welcome and tour:** the first time a vault opens, a welcome offers a two-minute tour: the ribbon and status-bar menus, the vault's folders, scope, team broadcasts, the ShadowSync commands, and the settings (sync, agent flags and environment variables, workspace). **ShadowSync: Show the tour**, or **Show the tour** in the settings header, opens the welcome again.
- **Read-only views** for recorded-terminal logs (`.jsonl`) and captured output (`.out`).
- **Obsidian Sync:** it turns off Obsidian's built-in Sync core plugin in the vault when it isn't connected to a remote vault.

Every menu and setting: [Obsidian plugin](https://mateov101.github.io/shadowsync-docs/components/obsidian/).

## Tools for agents

The agents' `ss-team` MCP server, served by `ss`, reads and writes notes without Obsidian. Five of its tools need Obsidian itself, and this plugin runs them:

| Tool | What it does |
|---|---|
| `vault_move` | moves or renames a note, only when you ask; Obsidian updates the links to it |
| `open_file` | opens a note in Obsidian, optionally in a new tab |
| `active_file_get_path` | the note you have open in Obsidian |
| `command_list` | every Obsidian command, Obsidian's own and each plugin's |
| `command_execute` | runs an Obsidian command by its id |

`ss` writes each request to a folder in the ss home, outside the vault (the plugin asks `ss bridge-dir` which one), the plugin carries it out and writes the answer next to it: no port and no key. The plugin checks each path again with the same rules as `ss`, refuses moves from or into another operator's folder, and refuses to move a note that a teammate's note links to. `ss open` turns on Obsidian's *Automatically update internal links* with absolute link paths, so moved notes keep full-path links. `command_execute` can run any command, other plugins' included, and some of them run code; Claude Code asks before each MCP tool that writes, by default, so keep it that way. Without Obsidian open on the vault, these five return "Obsidian isn't open on this vault: open it with ss open". Details: [Tools for agents](https://mateov101.github.io/shadowsync-docs/components/obsidian/#tools-for-agents).

## What it runs and touches

- It runs one external program: the local `ss`, at the absolute path `ss open` writes into the plugin settings. It refuses a path that isn't absolute, isn't named `ss`, isn't executable, or lies inside the vault.
- On macOS it opens your terminal with a small `.command` script in a private temporary folder (the script deletes itself); on Linux it runs `x-terminal-emulator`; anywhere, it can run a custom terminal command you set. That command is stored on this device (Obsidian's local storage), never in the vault, so files in the vault can't change what the plugin runs.
- The plugin itself makes no network requests and opens no ports; `ss` talks to the server.
- It reads `.shadowsync/status.json` and `.shadowsync/sync.log` and shows them as plain text; malformed values are ignored.
- It reads the broadcast inbox in `.shadowsync/` (`inbox.jsonl`, `inbox.json`, `vault.json` and `role`) and shows it as plain text; malformed lines are skipped and long fields clipped.
- It writes only its own read cursor (`.shadowsync/inbox.cur/plugin`), the shared read mark (`.shadowsync/inbox.read`), and its answers to the agents' requests in the bridge folder in the ss home.
- It opens every `.jsonl` and `.out` file in the vault in its read-only views. A log line can only open an existing file in the vault.

## How the parts fit

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.png">
  <img alt="ShadowSync architecture. Two operator machines, alice and bob, each run Obsidian with the ShadowSync plugin, the ss CLI and the Claude Code or Codex agent on the same engagement vault of Markdown notes, which ss syncs with the ShadowSync server over mutual TLS on port 8443; the server keeps metadata in Postgres and files encrypted at rest in S3 (SeaweedFS), and admins and members use its web console on port 8445. Highlighted: when alice's agent confirms a finding and broadcasts it, the server sends it to everyone on the engagement, and bob's agent gets it at its next step, or wakes if it is idle." src="docs/images/architecture-light.png" width="880">
</picture>

## How it's built

The plugin is the thin end of the system; the work happens in `ss` and the server.

- **Enrollment and identity:** device codes with a pinned CA, then mTLS client certificates that renew themselves. Handled by `ss`; the plugin never sees a key.
- **Live sync with conflict handling:** the background `ss sync --watch` the plugin starts. The plugin shows its state from `.shadowsync/status.json`, and conflicts and reverted edits as notices.
- **Prompt-injection handling:** teammate text is quoted, cleaned and labelled as data before an agent sees it. The plugin shows broadcasts as plain text, skips malformed lines and clips long fields.
- **Release integrity:** each release carries `checksums.txt`, `release.json` and a build provenance attestation; `ss update` installs the version the server recommends after checking it against GitHub's `checksums.txt`.

Details: [Security model](https://mateov101.github.io/shadowsync-docs/reference/security/).

## Build and test

There's no build step and no test suite in this repository; the `ss` end-to-end tests cover installing the plugin into vaults.

| File | What |
|---|---|
| [`main.js`](main.js) | the whole plugin (plain JavaScript, no build step) |
| [`manifest.json`](manifest.json) | id, version, minimum Obsidian version |
| [`styles.css`](styles.css) | styles for the settings, status bar, pop-ups and views |
| [`scripts/release.sh`](scripts/release.sh) | builds the release zip and `release.json` |
| [`docs/images/`](docs/images) | images used in this README |

After changing it, copy it into `ss` and rebuild, from [shadowsync-cli](https://github.com/MateoV101/shadowsync-cli) checked out next to this folder:

```bash
make sync-plugin     # copies main.js, manifest.json and styles.css into internal/obsidianplugin
make check-plugin    # fails if the embedded copy differs (CI runs it)
make build
```

Bump `version` in `manifest.json` and add the notes to [CHANGELOG.md](CHANGELOG.md), so `ss open` and `ss update` replace older copies in vaults. A release (tag `vX.Y.Z`) carries `manifest.json`, `main.js`, `styles.css`, a zip and `release.json` (`{component, version, min_server, min_ss}`), which servers read to recommend a plugin version.

## Authorized use only

ShadowSync is for security testing you are authorized to do. Use it only on systems you own or have written permission to test, within the agreed scope. You are responsible for following the law and your engagement's rules of engagement.

## Status

Version 1.0.0. ShadowSync is a personal project, not a product for sale, and comes with no support commitment. Where to ask questions: [SUPPORT.md](SUPPORT.md). Report security issues as described in [SECURITY.md](SECURITY.md), not in public issues.

## Contributing

Issues are welcome: bug reports, questions and ideas. Pull requests from outside contributors aren't accepted; describe the change in an issue instead. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

ShadowSync is source-available, not open source. You may use, copy, modify and share it for any purpose except a Competing Use: making it available to others in a commercial product or service that substitutes for it or offers substantially similar functionality. Internal company use, paid penetration tests and red-team engagements are allowed. See [LICENSE.md](LICENSE.md) (FSL-1.1-ALv2); each release becomes Apache-2.0 two years after it is published. The plugin has no third-party dependencies; the icons in the architecture diagram are listed in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES), and the name and logo are covered by [TRADEMARKS.md](TRADEMARKS.md).
