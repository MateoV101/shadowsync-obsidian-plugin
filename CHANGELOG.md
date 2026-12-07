# Changelog

All notable changes to the ShadowSync Obsidian plugin. Versions follow [semantic versioning](https://semver.org). The release notes for every ShadowSync component are also in the [docs changelog](https://github.com/MateoV101/shadowsync-docs/blob/main/docs/changelog/index.md).

## 1.0.0

The first release. Installed into each vault by `ss open`.

- **Sync:** starts background sync when the vault opens (*Automatic sync*), shows its state in the status bar with icons, and notifies about large syncs, conflicts, reverted edits and lost or regained connections.
- **Menus:** a ribbon menu and commands to open Claude Code, Codex, a recorded terminal, a plain terminal or the vault folder, and to show team status, engagement status and sync activity; **ShadowSync settings…** in the ribbon and status-bar menus.
- **Guided tour:** a welcome when a vault first opens, then a six-step tour of the ribbon menu, the status bar, the vault's folders, `engagement/scope.md`, team broadcasts and settings. Finishing or ending it marks it done for that vault; *Maybe later* asks again next time; *Don't show this again* applies to every vault on this machine. **ShadowSync: Show the tour** and a button in the settings header replay it.
- **Hook approval:** a pop-up that walks you through approving ShadowSync's hooks in Claude Code or Codex before the agent opens.
- **Team broadcasts:** pop-ups (filtered by *Minimum severity*, default medium), an unread count, a live list of the last 30 days, and a form to send one.
- **Versions:** the settings header shows the plugin, `ss` and server versions, with an **Update** button that runs `ss update --yes` when a newer `ss` is recommended.
- **Settings** for sync, notifications, how agents and the terminal start, and where vaults go, shared with `ss config` and never stored in the vault.
- **Views:** read-only views for recorded-terminal logs and captured output.
- Turns off Obsidian's built-in Sync in the vault when it isn't connected.
- **Agent bridge:** agents started with `ss claude` or `ss codex` can move notes (Obsidian updates the links), open a note, see which note you have open, and list and run Obsidian commands. `ss` sends each request through a folder in the ss home, outside the vault, so there's no port or key, nothing is synced, and nothing that can write the vault can send requests.
