---
name: board
description: Start this project's MAVIS board and open it in the Browser pane. Use when the owner asks to see, open or show the MAVIS board.
---

# Open the MAVIS board

1. Run `mavis board` in the project folder (Bash tool; in PowerShell use `mavis.cmd board`). It starts
   the board in the background if it is not already running and prints its URL, for example
   `MAVIS board: http://localhost:4377/`.
2. Open that URL in the Browser pane: `preview_start` with `url` set to it (or `navigate` if the pane
   is already open).

No setup is needed: the board reads this project's Claude Code transcripts and git refs. If the page
shows no sessions, nothing has run in this project in the last 24 hours; `mavis board --since <ISO>`
reads further back. `.mavis/config.json` is optional (`mavis init` writes a starter one).

The page refreshes itself every 30 seconds from files on disk. It never calls a model. `mavis board
stop` stops it.
