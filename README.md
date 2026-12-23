# MAVIS: Multi-Agent Visual Insight System

A Claude Code plugin that shows, live, what a Claude Code run is doing: the master session, its
worker sessions and subagents (and any OpenAI Codex sessions working in the same project), each unit of work and where it stands (queued, building, review,
merged, live, or done for work that needs no branch), review and fix rounds, owner messages, and token use per session and per landed unit.

It is a **listener**. It reads the transcripts Claude Code already writes (and Codex's rollout files) and the project's git refs,
and works everything out from them. The master session never has to call it or report events, so
it costs no tokens and cannot fall out of date because someone forgot to update it.

The board is a local web page that refreshes every 30 seconds. The board reads in the background
and serves its last finished reading at once, so the page never waits on a read. MAVIS never calls a
model, never sends anything to a cloud service and never sends notifications.

The board keeps running after the session that started it is closed, until `mavis board stop`. On
Windows, Claude Code ends every process of a closed session's job, including detached ones, so the
board is started through WMI (`Win32_Process.Create`), outside that job. It writes its output to
`.mavis/state/board.log`. Where WMI is not available, the board starts as a plain detached process
with a warning that it will stop when the session closes.

License: MIT (see [LICENSE](LICENSE)).

## Why

When one Claude Code session hands work to several others, the state of the run lives in many
transcripts at once. Asking the master to keep a status file current costs tokens on every event and
drifts as soon as it forgets one. MAVIS reads the record that already exists instead: who was
dispatched on what, which review rounds ran, which branches were merged, which commits went live.

## Install

The repo is a plugin marketplace with one plugin, `mavis`, for Claude Code and for OpenAI Codex.

**Claude Code:**

```powershell
claude plugin marketplace add TheCaffeineDuck/MAVIS
```

```powershell
claude plugin install mavis@mavis --scope user
```

In the desktop app the same can be done from **+ > Plugins**. A local checkout also works:
`claude plugin marketplace add ./MAVIS`.

**OpenAI Codex** (the CLI, or the plugins directory in the app):

```powershell
codex plugin marketplace add TheCaffeineDuck/MAVIS
```

```powershell
codex plugin add mavis@mavis
```

Start a new Codex session to pick up its skills (`mavis:board`, `mavis:run`). Codex does not put a
plugin's `bin/` on the PATH, so the skills run `node <plugin folder>/bin/mavis`. The repo
carries both manifests: `.claude-plugin/` for Claude Code and `.agents/plugins/marketplace.json` with
`plugins/mavis/.codex-plugin/plugin.json` for Codex.

Requirements: Node 18 or later, and git on the PATH. Works on Windows, macOS and Linux, from Git
Bash, PowerShell, bash or zsh.

While the plugin is enabled, its `bin/` folder is on the Bash tool's PATH, so sessions can run
`mavis` directly. In PowerShell, call `mavis.cmd`. From a plain terminal, run
`node <plugin folder>/bin/mavis` (or add that folder to your PATH).

## Use it with no configuration

In any project where Claude Code has run in the last 24 hours:

1. Ask Claude "open the MAVIS board" (the `mavis:board` skill), or run `mavis board` in the project
   folder. It prints a URL like `http://localhost:4377/`.
2. Open that URL in the desktop app's Browser pane or any browser.

That is all. The first screen shows four numbers (running now, needs attention, landed, tokens this
run), a timeline of landings with the estimated finish, the units running now and the ones that need
attention. Each running unit shows the step it has reached and its time so far against the usual time
for that kind of unit. Expand a unit for its details. "More detail" holds the rest. The board covers:

- **Sessions**: the master (the session that dispatched work), workers started from it, and each
  session's subagents, with context size, calls and tokens.
- **Units**: one row per unit of work, with status, current round, rounds so far, branch, start,
  merged and live times, and the sessions that worked on it. Hover a status to see the evidence.
- **Owner messages and worker replies**, newest first.
- **Other session activity**: subagents and messages that do not belong to a unit (research,
  exploration), shown as activity rather than guessed into a unit.

`mavis status` prints the same in the terminal, and `mavis units` lists the units with their evidence.

### How units and statuses are found

A unit is identified, in this order:

1. a `Unit: <ID>` line in a brief (worker message, `start_session` prompt or subagent prompt), or in
   a worker's own first prompt when nothing seen here dispatched it (a headless `claude -p` started
   from a shell, for example over ssh on another machine; a dispatch tied to the session wins);
2. an id already known (from the plan, an override or step 1) in a subagent description, session
   title or a message's first line;
3. an id-looking word (upper-case words joined by hyphens, like `AUTH-FIX` or `TEST-FLAKES-5`) where a
   unit name sits: `Build AUTH-FIX`, `Review AUTH-FIX`, `AUTH-FIX: add retry`, `BUILD unit AUTH-FIX`;
4. when a run uses no ids at all, each subagent description (or worker session title) is a unit.

Status is the highest stage with evidence:

| status | evidence |
|---|---|
| queued | listed in the plan file or an override, not yet dispatched |
| building | a worker or subagent was dispatched on it, or a branch or worktree for it exists |
| review | a review (or merge) round is the latest work on it; a fix round after a review is building again |
| paused | it was building or in review, but no live session is working on it (see below); it keeps its last stage and returns to building or review when a live session picks it up |
| merged | the integration branch (or main) merged one of its branches |
| live | the configured live signal fired for a commit that contains the merge |
| done | no branch is known for it, and every dispatch for it has finished: each subagent returned, and each worker it was sent to reported back naming the unit (research, a ruling, docs-only work) |
| cancelled | only by override or the plan file |

A unit is done only while nothing for it is open. A later dispatch (a review, a fix) moves it back to
review or building until that one returns too. Done counts as landed, like merged and live, in landed
units, the class share and tokens per landed unit. Its time is the time the last dispatch finished. A
branch named in a worker's report on the unit ("done on branch x") counts as the unit's branch, so
work on a branch that never reached this machine is not called done.

**Roles.** A session that started workers, or that the owner talked to and that ran subagents for
units, is a master. A headless runner is a worker, never a master: a session whose transcript
says it was started headless (`claude -p` or the SDK, entrypoint `sdk-*`), or whose first prompt
matches `runner_prompt_pattern` (default `^MAC RUNNER`). Its brief and its one subagent would
otherwise look like a master's work. With `master_machines` set, a session on any other machine is
never a master. A role set with `mavis session register` wins over all of this (see Overrides).

**OpenAI Codex sessions.** MAVIS also reads Codex rollouts (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`,
or `codex_dirs`; skipped when the folder is missing). A rollout belongs to the project when its
`session_meta` cwd is the project root, a folder in it, one of its git worktrees, or a Codex worktree
of the same repository (`~/.codex/worktrees/<id>/<repo>`). It is tied to a unit by a `Unit:` line in
its first user message, else by its branch: a unit id in the branch name, else what follows
`codex/` in a `codex/<unit>` branch. Its tokens are the last `token_count` event's
`total_token_usage`; it is live or idle by its last timestamp, like any session. Codex sessions
show with provider `openai`, are always workers and never masters (a registered role does not
change that), and have no context tripwire. Their tokens are kept apart from Claude's: the run
totals, tokens per landed unit and checkpoint figures count Claude tokens only, and Codex tokens show
on their own (`tokens_openai` in the status JSON, a note on the board's token tile, a line in
`mavis status`).

**Restarts.** The current master is the run's most recently started master session; older masters
of the run show as retired, and their history and tokens stay in the run totals. A session is live
only if it made a call, itself or through a subagent, since the current master started and within
the last 30 minutes (`idle_after_min`). Files changing in a running subagent's own worktree count
too, so one long build command does not read as idle (ignored files do not count). A session past
that cutoff shows as idle, the rest show as ended. A headless runner (`claude -p`) ends as soon as
its process exits, since Claude Code writes an exit entry as its transcript's last line. Before
that, it stayed live until the cutoff. Interactive sessions write the same entry when the app parks
them, so for them it is ignored. On the board, each machine folds its ended and retired sessions
into a count you can open. A unit is building
or in review while any live session works on it: the master, a worker or runner on the unit it
took on last, a session with a subagent for the unit still running, or the session behind its latest
dispatch since the current master started. It is paused only when none of them is live. The
`master_context` tripwire reads the current master only. Nothing here needs the master to say anything: a new master is
recognized as soon as it dispatches work.

Rounds (review, fix, doc, merge) are counted from dispatches. A `Kind: review` line, or a leading
word in the description (`Review X`, `Fix X`), says which.

To make the board exact without any config, write briefs like:

```
Unit: AUTH-FIX   Kind: build
Branch: feature/auth-fix
...
```

and name subagents `Build AUTH-FIX`, `Review AUTH-FIX`.

The design and its limits are written up in [docs/listener-design.md](docs/listener-design.md).

## Configuration (optional): `.mavis/config.json`

`mavis init` writes a starter file. Every key is optional. Two examples:
[examples/subagents-only.config.json](examples/subagents-only.config.json) (one session using
subagents, releases tagged `vX.Y.Z`) and [examples/martini.config.json](examples/martini.config.json)
(a master, six workers on two machines, a plan file, an integration branch and deploy commits).

### What the listener reads

| key | meaning |
|---|---|
| `plan` | a plan file giving queue order, titles and classes before work starts: `{ "path": "docs/queue-*.md", "format": "markdown" }`. Formats: `markdown` (headings or list items starting with an id; `items`: `headings`, `list` or `both`; `section` to read one section; `class_pattern` regex to find a class under each item), `table` (a markdown table; `id_column`, `title_column`, `class_column`, `status_column`), `json` (an array, or `{ "items": [...] }`, of `{ id, title, class, status }`). A glob picks the newest matching file. `id_pattern` overrides the id regex. |
| `unit_pattern` | regex for unit ids (first group is the id). Default: upper-case words joined by hyphens. `false` turns pattern matching off. |
| `units.from_descriptions` | `true`/`false` forces rule 4 above on or off |
| `units.default_class` | class for units with no other class source |
| `codex_dirs` | folders of OpenAI Codex rollouts (default `~/.codex/sessions`, or `$CODEX_HOME/sessions`); a missing folder is skipped; `false` turns Codex reading off |
| `class_rules` | `[{ "id": "<regex>", "class": "harness" }, { "branch": "<regex>", "class": "audit" }]`, first match wins. A `Class: x` line in a brief also works. |
| `branches.main` | the main branch (default `main`, else `master`) |
| `branches.integration` | a branch units are merged into before main, or a glob (`run/integration-*`, newest wins). Merged then means merged into it. |
| `live` | what "live" means. One of: `{ "type": "commit_pattern", "pattern": "\\[deploy\\]" }` (a commit on main whose subject matches), `{ "type": "tag_pattern", "pattern": "^v\\d+" }`, `{ "type": "github_deployments", "repo": "owner/name", "environment": "production" }` (successful deployments, read with your `gh` login), `{ "type": "command", "command": "..." }` (prints `<ref-or-sha> [ISO time]` lines). Add `checkpoint_pattern` to read a checkpoint name from the signal's label. |
| `run.since`, `run.lookback_h` | where the run starts. Default: the first entry of the newest master session within the last 24 hours. |
| `machines` | `{ "name": { "slots": 3, "remote": { "ssh": "host", "path": "~/project" } } }`: worker slots per machine; `remote` reads that machine's transcripts over SSH (below). |
| `local_machine` | this machine's name in `machines` (default: the hostname) |

### Estimate, scorecard and tripwires

| key | meaning |
|---|---|
| `project` | name shown on the board |
| `classes`, `target_class`, `target_share` | unit classes, and the class whose share of landed units is tracked against a target (0 to 1) |
| `pickup_after_min` | minutes after an owner or master message to a worker, with no call by it, before the board lists it as "message not picked up" (default 5; 0 turns it off) |
| `runner_prompt_pattern` | regex tested against each session's first prompt (multiline); a match makes it a headless runner, so a worker and never a master (default `^MAC RUNNER`; `false` turns the check off; entrypoint `sdk-*` still counts) |
| `master_machines` | optional list of machine names that may hold a master; a session elsewhere that looks like one is a worker |
| `idle_after_min` | minutes without a call (its own or a subagent's) or a file change in a running subagent's worktree after which a session counts as idle: its units show paused and it adds no capacity (default 30; 0 turns the cutoff off) |
| `fallback_pace_min`, `default_pace_min` | minutes per unit per class until 3 units of that class have landed (default 60) |
| `tripwires.worker_context`, `tripwires.master_context` | limit on a session's current context (tokens) |
| `tripwires.tokens_per_unit` | limit on tokens per landed unit in the current checkpoint |
| `tripwires.weekly_meter_warn` | warning level for the latest weekly plan meter reading (%) |
| `register` | `{ "command": "..." }` printing `{"opened": n, "closed": n}`: an issue register count shown as opened vs closed |
| `board.port`, `board.refresh_s` | first port to try (default 4377) and refresh interval (default 30) |
| `live.refresh_s` | how often a live signal that calls out (`github_deployments`, `command`) runs again (default 60) |

The estimate uses, per class and machine, the median (low) and upper quartile (high) of the last 10
landed unit times, spread over the machine's worker slots in queue order (units in progress, then
paused units, then queued ones). A unit with no machine in the plan is spread across the live
machines (each takes the slot that frees first) and shows its machine as "any". Only machines with a live session add capacity: units for a
machine with no live session get no ETA ("waiting for <machine>"), and the finish estimate covers the
live machines only and names the ones it leaves out. A unit already past its expected time gets a
short extension (a quarter of its pace, at least 10 minutes), so no ETA is ever "now".

The board groups units as **Now** (a live session is working on it), **Paused or needs attention**
(paused, or the latest worker reply on it says it is blocked or waiting on the owner), **Up next**
(queued, in the plan's order; a unit that was not in the plan when the run started, judged from the
plan file's git history, is tagged "added") and **Done** (collapsed). A unit that is in no plan sits
right after the unit its id grew from (`A-1-fix1` after `A-1`).

### Remote machines

When workers run on another machine (`start_session` with an SSH host), their transcripts are there.
Add the machine with a `remote`:

```json
"machines": {
  "laptop": { "slots": 2 },
  "build-mac": { "slots": 3, "remote": { "ssh": "build-mac", "path": "~/my-project", "refresh_s": 120 } }
}
```

The board keeps one SSH session open per remote machine (`ssh -o BatchMode=yes <host> node -e ...`)
and sends MAVIS's reader over it, so nothing is installed on the remote; it needs only Node. The
reader stays running there and reads only what changed since the last request, so a refresh costs
a fraction of a second. If the session drops, the next refresh opens a new one. Homebrew and
`/usr/local/bin` are added to PATH; set `remote.node` for another Node path. SSH must work without a
prompt. If SSH from a script is not possible, run `mavis tally --write --machine <name>` on the
remote and point `remote.tally_file` at the file it writes.

| key | meaning |
|---|---|
| `remote.ssh` | the SSH host (as in `~/.ssh/config`) |
| `remote.path` | the project folder on that machine |
| `remote.refresh_s` | how often that machine is read (default: `board.refresh_s`) |
| `remote.timeout_s` | how long one read may take before it counts as failed (default 120) |
| `remote.ssh_bin` | the ssh program, when `ssh` on PATH is not the one to use: a path, or an argument list |
| `remote.node` | the Node program on the remote (default `node`) |

When a machine cannot be read, the board shows a banner naming the machine and the cause (`timeout`,
`ssh not found`, `auth refused`, `host not found`, `unreachable`, `node not found`), marks
session counts and token totals as incomplete (`+` after the number), and, if an earlier read
worked, keeps that machine's last good data marked out of date. A unit sent to a worker on that
machine is still credited to it: the machine comes from the master's own `start_session` (its SSH
host) or a `Machine:` line in the brief, which are in the master's transcript.

### Board speed

Each refresh is one pass in a background thread: transcripts, git, the plan and the listener. The
first pass reads everything in the run window; later passes reopen only transcripts that grew
(and every 5 minutes check all of them again), and read git again only when a ref moved.
`/api/status` answers at once with the last finished pass. A new board serves the reading the
previous board saved (`.mavis/state/snapshot.json`) until its own first pass is done. The page shows
how old its data is and how long the last pass took, and warns when a pass takes longer than the
refresh interval.

Merged and live come from the git refs on this machine. MAVIS never runs `git fetch`; branches that
exist only on a remote machine count once someone fetches them here.

## Overrides

When the board is wrong about something transcripts and git cannot show (a unit was dropped, a
review was done inline), correct it by hand. A value set by hand wins over the derived value and is
marked on the board with a dotted underline.

```
mavis update <id> --status cancelled
mavis update <id> --title "..." --class product --origin owner
mavis add <id> --title "..." [--top | --before <id>]      # a planned unit not yet dispatched
mavis move <id> --top | --before <id> | --after <id> | --index N
mavis round <id> review [--by N]                          # adjust a derived round count
mavis unset <id> [field ...]                              # back to the derived value
mavis list                                                # what is set by hand
```

Session roles can be set by hand too. A role set this way is applied before MAVIS works out roles,
so it changes which session is the current master and which masters are retired:

```
mavis session register <id> --role master|worker          # e.g. a remote runner taken for a master
mavis session retire <id>                                 # never the current master again
```

The id may be a prefix of the session id.

Overrides live in `.mavis/state/queue.json` ([format](docs/queue-format.md)). A queue file from MAVIS
0.1 is read as seeds and floors: its ids, titles, classes and order are used, `cancelled` wins, and
other statuses, times and rounds are minimums that evidence can raise. `--no-overrides` on `board`,
`status` and `units` shows the derived view alone.

Other commands: `mavis run start <id>` names a run and fixes its start; `mavis session register`
labels a session or sets its role; `mavis meter <pct>` records a weekly plan meter reading; `mavis checkpoint <id>`
closes a checkpoint window. Run `mavis help` for all flags. `--project <dir>` works with every
command; otherwise MAVIS uses the nearest folder with `.mavis/`, else the git root.

## Privacy

- MAVIS reads local files only: Claude Code transcripts under `~/.claude/projects/` (or
  `$CLAUDE_CONFIG_DIR/projects`), OpenAI Codex rollouts under `~/.codex/sessions/` (or `codex_dirs`),
  the project's git refs, and `.mavis/`.
- It writes only inside `.mavis/state/` (board process info, the board's last reading and overrides), or the folder given with
  `--state-dir`.
- It makes no network calls of its own. The exceptions are ones you configure: SSH to your own
  machines (`remote`), `gh api` with your own login (`live.type: github_deployments`), and shell
  commands you write (`live.type: command`, `register`).
- The board listens on `localhost` only.
- It never calls a model.

## Limits

- The transcript format is internal to Claude Code and may change. MAVIS reads every field
  defensively and skips what it does not recognise; a format change can make units or rounds go
  missing until MAVIS is updated.
- Transcripts show intent, not outcome. Merged and live therefore come from git and the live signal;
  without git (or with `--no-git`) units stop at building or review.
- A unit nobody named with an id is shown under its subagent description. Units that exist only in
  someone's head appear only through the plan file or `mavis add`.
- Class, review verdicts and cancellations are rarely written in a machine-readable way; use the plan
  file, `class_rules` or overrides.
- Rounds done inline (no subagent, no message) leave no trace; use `mavis round`.
- Agent-team teammates and background sessions show only if their transcripts are in the project's
  transcript folders.
- Codex support is read-only and partial. Codex rollouts are read on the machine running the board only, not on
  remote machines. A Codex session is always a worker: a run that Codex directs is not modelled as one. Codex
  sessions have no dispatches, so they add no review or fix rounds; a unit is tied to one only by its branch or a
  `Unit:` line in its first message. The rollout format is Codex's own and may change.
- In Codex the plugin opens the board, but MAVIS follows a run led by a Claude Code master; a run that a
  Codex session directs shows its sessions and tokens only (see the Codex point above).

## Development

```powershell
npm test
```

Layout: `plugins/mavis/` is the plugin (`bin/`, `lib/`, `board/`, `skills/`); `test/` holds tests that
write real-format transcripts and a git repo into a temp folder; `docs/` holds the design, the
override file format and earlier notes.

The tests need Node 18 or later and git, and nothing else (no dependencies). They run on every push
and pull request on Windows, macOS and Linux with Node 18, 22 and 24
([workflow](.github/workflows/test.yml)). Changes by version are in [CHANGELOG.md](CHANGELOG.md).
