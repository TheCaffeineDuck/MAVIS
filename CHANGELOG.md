# Changelog

Each version is the `version` in `package.json`, `plugins/mavis/.claude-plugin/plugin.json` and
`plugins/mavis/.codex-plugin/plugin.json`.
Releases are tagged `vX.Y.Z`, starting with 0.6.2, the first public version. Earlier versions are listed for reference.

## Unreleased

- A Claude Code worker that nothing here dispatched (a headless `claude -p` started from a shell, for
  example over ssh) is tied to its unit by a `Unit:` line in its own first prompt, as Codex sessions
  are. The unit shows on that worker's machine, and a branchless unit is done when the worker exits.

## 0.7.0 (2026-12-22)

- Board: a new look, in light and dark. The four numbers and the "More detail" fold stay; running now
  leads, and color is used only for state (in progress, landed, on hold, over a limit).
- New landings timeline: units landed per time bucket since the run started, the present, and the
  estimated finish. Hover it, or focus it and use the arrow keys, to read each bar.
- Units running now and those needing attention are strips showing the step reached (build, review,
  merge) and the time so far against the usual time for that kind of unit. Paused units say when they
  were last worked on.
- Landed units are listed latest first with the time each took and landed; cancelled units are counted
  apart. The landed and up next lists show 10 units until expanded.
- When the board's server stops answering, the page says so, keeps the last reading and retries every
  5 seconds. Keyboard focus on a unit survives a refresh.

## 0.6.6 (2026-12-19)

- Board: a simpler first screen. Four numbers (running now, needs attention, landed, tokens this run),
  then the units running now and the ones that need attention, with the reason shown. Landed units fold.
- Everything else (up next, estimates, messages, tripwires, classes, sessions, checkpoints) is under
  "More detail", closed by default. Warnings and errors still show at the top.
- Unit rows show stage, elapsed time and ETA; machine, sessions and rounds are in the row's details.

## 0.6.5 (2026-12-14)

- MAVIS installs as an OpenAI Codex plugin: `codex plugin marketplace add TheCaffeineDuck/MAVIS`, then
  `codex plugin add mavis@mavis`. The repo adds Codex's manifest (`plugins/mavis/.codex-plugin/plugin.json`)
  and marketplace (`.agents/plugins/marketplace.json`) beside the Claude Code ones.
- The `board` and `run` skills work in both: they run `mavis` from the PATH in Claude Code, or
  `node <plugin>/bin/mavis` in Codex, and open the board in either app's in-app browser.
- A test keeps the three version fields and both marketplaces in step.

## 0.6.4 (2026-12-14)

- Remote machines: when ssh exits before reading the reader script (for example, the login was
  refused), the board gives the real cause instead of "could not start ssh: EPIPE". Seen with
  Node 18 on macOS.

## 0.6.3 (2026-12-14)

- A headless runner (`claude -p`) ends when its process exits, read from the exit entry Claude Code
  writes as the transcript's last line. Before, a finished runner stayed live for up to 30 minutes
  (`idle_after_min`) and was then listed as idle. A runner resumed after exiting is live again.
  Interactive sessions write the same entry when the app parks them, so it is ignored for them.
- Units whose runner has exited show as paused at once, not after the idle cutoff.
- Board: each machine folds its ended sessions into a count, like retired ones, and the header
  counts ended sessions.

## 0.6.2 (2026-12-14)

- Ready to share: automated tests run on Windows, macOS and Linux with Node 18, 22 and 24.
- Added this changelog. The descriptions now mention OpenAI Codex, and the README lists what
  Codex support does not cover.
- Docs and tests use neutral machine names.

## 0.6.1 (2026-12-14)

- Codex: project paths are compared with symlinks resolved. Before this, Codex sessions were never
  matched to the project on macOS, where git reports `/private/var/...` and Codex records `/var/...`.

## 0.6.0 (2026-12-14)

- OpenAI Codex sessions are read from rollouts (`~/.codex/sessions`, or `codex_dirs`; `$CODEX_HOME`).
  - **Which sessions:** a rollout counts when its cwd is the project, one of its git worktrees, or a
    Codex worktree of the same repository.
  - **Units:** a session is tied to a unit by a `Unit:` line or by its branch (`codex/<unit>`).
  - **Tokens and liveness:** tokens come from the last `token_count` event; live or idle from the
    last timestamp.
  - **Display:** Codex sessions show with provider `openai`. They are never a master, and their
    tokens are kept apart from Claude's.

## 0.5.0 (2026-12-14)

- Headless runners are workers, never masters. A runner is a session started with `claude -p` or
  the SDK, or whose first prompt matches `runner_prompt_pattern`. New optional `master_machines`.
- A role set with `mavis session register` or `retire` applies before roles are worked out, so it
  decides which master is current and which are retired.
- A unit is paused only when no session working on it is live.
- The `master_context` tripwire reads the current master only.

## 0.4.1 (2026-12-04)

- A session's last call includes its subagents' calls. Files changing in a running subagent's
  worktree count as signs of life.

## 0.4.0 (2026-12-04)

- The board lists messages to a worker that it has not picked up (`pickup_after_min`).

## 0.3.2 (2026-12-04)

- Windows: the board starts through WMI, outside the launching session's job, so closing that
  session no longer stops it.

## 0.3.1 (2026-12-03)

- Sessions with no call for `idle_after_min` are idle.
- Units with no planned machine are spread across live machines as "any".
- `board stop` matches the board by its state folder.

## 0.3.0 (2026-12-03)

- Board state after a master restart (current and retired masters, paused units), and a board
  layout pass.

## 0.2.2 (2026-11-28)

- Checkpoint windows count units by merge time, not by deploy label.

## 0.2.1 (2026-11-26)

- Board passes run in the background, remote machines are read over persistent SSH sessions, and
  the status "done" was added.

## 0.2.0 (2026-11-26)

- Rebuilt as a listener: units, statuses and rounds are worked out from transcripts and git, with
  no calls from the master.

## 0.1.x (2026-11-26)

- First plugin: queue CLI, usage tally, estimate, tripwires and board.
