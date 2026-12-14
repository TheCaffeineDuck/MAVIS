# MAVIS assessment (step 1)

Read on 2026-11-26 from code.claude.com/docs: plugins, plugins-reference, plugin-marketplaces,
discover-plugins, skills, desktop. Checked against this PC (Claude Code 2.1.331, desktop Code tab).

## Verdict

Nothing in the brief is blocked. Plugins run in the desktop Code tab (local and SSH sessions), and the
Browser pane opens any `http://localhost:<port>` page, including one served by a process a plugin
command started. No hard stop applies.

## Packaging

- The repo is a plugin marketplace. `.claude-plugin/marketplace.json` at the repo root lists one plugin,
  `mavis`, with `source: "./plugins/mavis"`.
- The plugin (`plugins/mavis/`) holds `.claude-plugin/plugin.json`, a `skills/` folder and a `bin/`
  folder. The docs say `bin/` is on the Bash tool's PATH while the plugin is enabled, so a master
  session runs `mavis ...` as a bare command. `bin/mavis` is a Node script with a shebang (Git Bash,
  macOS, Linux); `bin/mavis.cmd` covers PowerShell and cmd on Windows.
- Everything is plain Node (no dependencies, Node 18+), so the same CLI runs on the PC and on a Mac.
- Skills: `mavis:run` (how a master session uses MAVIS at every event) and `mavis:board` (start the
  board and open it in the Browser pane). Skill bodies can use `${CLAUDE_PLUGIN_ROOT}`; Bash commands
  cannot, which is why the CLI lives in `bin/`.

## Install

```
claude plugin marketplace add TheCaffeineDuck/MAVIS
claude plugin install mavis@mavis --scope user
```

The repo is private. The docs say Claude Code clones with the existing git credentials (here the `gh`
login over HTTPS) and never prompts, so no extra token is needed. In the desktop app the same can be
done from + > Plugins. A local clone also works: `claude plugin marketplace add ./MAVIS`.

## Opening the board

`mavis board` starts a small Node HTTP server in the background (detached, one per project), writes
its port and pid to `.mavis/state/board.json`, and prints `http://localhost:<port>/`. The master opens
that URL in its Browser pane (`preview_start` with `url`, or `navigate`). The docs restrict a
`launch.json` localhost `url` to an origin with no path, which is what MAVIS prints. A project can
also add a `.claude/launch.json` entry with `runtimeExecutable: "mavis"`, `runtimeArgs:
["board", "--foreground"]` and the port, but it is not required.

The page refreshes every 30 seconds by calling `/api/status`, which reads `.mavis/state/queue.json`,
`.mavis/config.json` and the session transcripts directly. No model is called.

## Things that work differently from the brief

1. **Session ids.** The transcripts are named by the CLI session id (a UUID), not the desktop
   `local_...` id. The run report labels sessions by short desktop ids (for example `cac613cc`) that do
   not appear in any file name. MAVIS registers sessions by the CLI id, which every Bash call exposes as
   `$CLAUDE_CODE_SESSION_ID`; `mavis session register` uses it by default. A prefix of the id is
   accepted. Transcripts active during the run that nobody registered are still counted, as
   "unregistered", so the totals never miss a session.
2. **Worktrees.** Sessions started in a worktree write to a separate projects folder
   (`<project>--claude-worktrees-<name>` on the PC, `<project>--worktrees-<name>` on the Mac). MAVIS
   reads the project folder and every `<project>--*` folder.
3. **Remote machines.** `ssh mac-1` works from a script with `BatchMode=yes`, but Node is not on the
   non-interactive PATH there (`/opt/homebrew/bin/node`). MAVIS pipes its tally code to `node -` over
   SSH with Homebrew paths prepended, so nothing has to be installed on the remote. If SSH is not
   possible, `mavis tally --write` on the remote writes `.mavis/state/tally-<machine>.json`, and the
   board reads that file from the path given in config.
4. **Checkpoints.** The queue format has `checkpoint` per item but no list of checkpoints. MAVIS adds an
   optional `checkpoints: [{id, at}]` array (written by `mavis checkpoint <id>`) so tokens can be
   split by checkpoint window. Without it, each `checkpoint` label closes a window at its deploy time.
   Either way a unit counts in the window that holds its merge time.
5. **Plan meter.** The weekly percentage is not in any file Claude Code writes. The master records it
   with `mavis meter <pct>` from the plan's own reading.
