---
name: board
description: Start this project's MAVIS board and open it in the in-app browser (Claude Code's Browser pane or Codex's browser). Use when the owner asks to see, open or show the MAVIS board.
---

# Open the MAVIS board

1. In the project folder, run `mavis board`. It starts the board in the background if it is not
   already running and prints its URL, for example `MAVIS board: http://localhost:4377/`.
   - **Claude Code:** `mavis` is on the Bash tool's PATH while the plugin is enabled; in PowerShell
     use `mavis.cmd board`.
   - **Codex, or when `mavis` is not found:** run `node <plugin>/bin/mavis board`, where `<plugin>`
     is the folder two levels above this SKILL.md (the plugin root; it holds `bin/` and `skills/`).
     Node 18 or newer is needed.
2. Open that URL in the in-app browser:
   - **Claude Code:** the Browser pane, `preview_start` with `url` set to it (or `navigate` if the
     pane is already open).
   - **Codex:** the in-app browser (the Browser plugin) if it is available. Otherwise give the owner
     the URL to open.

No setup is needed: the board reads this project's Claude Code transcripts, Codex rollouts and git
refs. If the page shows no sessions, nothing has run in this project in the last 24 hours;
`mavis board --since <ISO>` reads further back. `.mavis/config.json` is optional (`mavis init`
writes a starter one).

The page refreshes itself every 30 seconds from files on disk. It never calls a model. `mavis board
stop` stops it.
