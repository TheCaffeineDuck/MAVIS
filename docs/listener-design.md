# Listener design

MAVIS v0.2 builds the board by watching what sessions do. The master never calls it. This note
records what the transcripts carry, how each signal becomes a unit, a status or a round, and what
cannot be derived without help.

Evidence base: the Martini run of 2026-11-26 (master `e8e7663d`, four PC workers, three workers on a
Mac reached over SSH, about 170 subagents), read in place, and the Claude Code docs on sessions,
subagents, worktrees, cross-session messaging and agent teams (code.claude.com/docs, fetched
2026-11-26).

## Ground rule: the format is not a contract

The docs say it plainly: the transcript entry format "is internal to Claude Code and changes between
versions". So the listener:

- reads every line with `try/catch` and ignores entry types it does not know;
- matches on a few fields that have been stable across many versions (`type`, `timestamp`,
  `message.content[].type == "tool_use"`, `tool_result`, `origin`), and on tool names;
- treats each signal as one piece of evidence among several, so one missing field degrades a column,
  not the board;
- never guesses: what it cannot place on a unit stays as session activity.

## Where transcripts are

| | path |
|---|---|
| all platforms | `~/.claude/projects/<encoded cwd>/<session-id>.jsonl` (`~` is `%USERPROFILE%` on Windows) |
| override | `$CLAUDE_CONFIG_DIR/projects/...` when `CLAUDE_CONFIG_DIR` is set |
| encoding | the absolute cwd with every non-alphanumeric character replaced by `-` (`C:\Users\a\Proj` becomes `C--Users-a-Proj`, `/Users/a/Proj` becomes `-Users-a-Proj`) |
| worktree sessions | a sibling folder `<encoded cwd>--<rest>` (for example `...-Proj--claude-worktrees-x`) |
| subagents | `<session-id>/subagents/agent-<agentId>.jsonl` plus `agent-<agentId>.meta.json` |
| retention | deleted after `cleanupPeriodDays` (default 30) |

Paths longer than 200 characters get a hash suffix in the folder name; MAVIS falls back to scanning
all project folders for sessions whose `cwd` field is inside the project when the computed name is
not found.

## Signals

Each row: what it is, where it is found, and what MAVIS takes from it. "Master" below means the
session that dispatches; MAVIS does not need to be told which one it is.

### 1. Master starts a worker session

Desktop app, `start_session` tool (`mcp__ccd_session__start_session`):

- **master side:** an assistant `tool_use` with input `{ title, name, prompt, background, target?,
  host?, cwd?, use_worktree? }`. `target: "ssh"` with `host` means the worker runs on that machine.
- **result:** a `tool_result` whose text reads `Started session "<title>" (session_id:
  local_<uuid>, name: <name>)`. This is the desktop id, not the CLI session id.
- **local id to transcript:** when the worker ends a turn, the master gets a user entry with
  `turnOrigin: "host_synthetic"` reading `The session "<title>" you started (local_<id>) finished a
  turn. Its Claude Code session is <cli-uuid>.` That gives the transcript file name.
- **worker side:** the worker's first entry is `{"type":"derived-from","sessions":[{"id":
  "<master cli id>","via":"launch"}]}`, followed by `custom-title` / `agent-name` entries holding
  the title. On a remote machine the parent id is `null`, so the worker is matched by its title.
- **its unit:** the prompt. A line `Unit: <id>` names it; else a known unit id in the title or first
  lines; else the title itself becomes the unit (see "Units").

Other ways a master can start work, all handled the same way when present: `claude -p` run through
Bash (the command text is the prompt; the session is a normal transcript with no parent link, so it
is matched by time and cwd only as session activity), and agent-team teammates (experimental; the
docs do not say where their transcripts go, so teammates are not modelled beyond `SendMessage`).

### 2. Master sends a worker a message

Two tool names carry it: `mcp__ccd_session_mgmt__send_message` (`{ session_id, message }`) and
`SendMessage` (`{ to, message, summary? }`). The result text names the target title:
`Message delivered to session local_<id> ("<title>")`. On the worker side the same text arrives as a
user entry with `origin: { kind: "peer", from: "local_<master id>", name: "<master title>", body }`.

MAVIS reads the message on the master side (it is always local) and uses the worker side only to
dedupe. A message to a worker this master started is always a dispatch, even when the worker wrote
first (a worker asking for its next unit does not turn the master's answer into a reply). From the message it takes: the target session, unit ids it names, and the round kind
(`Kind: <k>` line, else a leading word: review, fix, doc, merge, build).

### 3. A subagent is started and returns

- **start:** an assistant `tool_use` named `Agent` (older: `Task`) with `{ description,
  subagent_type, prompt, isolation?, run_in_background? }`.
- **result:** `toolUseResult` holds `agentId` (and `isAsync: true` for background runs). Sync runs
  return the report in the same `tool_result`.
- **its transcript:** `subagents/agent-<agentId>.jsonl`; the `.meta.json` holds `agentType`,
  `description`, `toolUseId`, `worktreePath`, `worktreeBranch` and `finished`.
- **return:** for background runs, a user entry with `origin.kind: "peer"` whose content starts
  `<agent-message from="<agentId>">` (the hand-back), or a `<task-notification>` with
  `<task-id><agentId></task-id>` and `<status>completed</status>`. Either marks it done; so does
  `finished: true` in the meta file.
- **its unit and kind:** `Unit:` / `Kind:` lines in the prompt, else known ids and the round word in
  `description` and `subagent_type` (`reviewer` is a review round, `fix-sonnet` a fix round). The
  built-in read-only types (`Explore`, `Plan`, `claude-code-guide`, `statusline-setup`,
  `web-fetch`) are never units.

### 4. A worker's reply reaches the master

A user entry in the master with `origin: { kind: "peer", from: "local_<worker id>", name:
"<worker title>", body: "<text>" }`, content wrapped in `<cross-session-message ...>`. MAVIS shows
the first line as an event on the worker's row and on any unit it names. It does not read verdicts
out of prose: whether a review passed is shown by what happens next in git. Two things are taken
from a reply that names exactly one unit: that the worker reported back on it (the dispatch is
finished, see "Done"), and any branch it names ("done on branch x"), which becomes one of the
unit's branches.

### 5. The owner's messages to the master

User entries with `origin.kind: "human"` (older versions: string content with no `origin`, no
`isMeta`, not a tool result, and no `<system-reminder>` / `<task-notification>` /
`<cross-session-message>` wrapper). Each is an event. A unit id that first appears in an owner
message gets origin `owner`.

### 6. Git, through Bash

Bash `tool_use` commands in any session or subagent, matched by pattern:

| command | taken |
|---|---|
| `git checkout -b X`, `git switch -c X`, `git branch X`, `git worktree add P -b X` | branch X created, with the session that made it |
| `git push [-u] origin X` | branch X pushed |
| `git merge ... X` (into whatever is checked out) | a merge round on the unit owning the current branch |
| `git commit -m "..."` | commit subject (used only to name units in the timeline) |

Transcripts show intent, not outcome (a merge can fail). So **merged** and **live** are read from the
repository itself, not from commands:

- `git for-each-ref refs/heads refs/remotes` lists branches; a branch belongs to a unit when its name
  contains the unit id as a slug (`run/harness-dispatch-2026-11-26` belongs to `HARNESS-DISPATCH`),
  when a dispatch named it (`Branch: X`), or when a session working on the unit created or pushed it.
- `git log <integration> --since=<run start>` with parents gives the commit graph. Only branch tips
  committed after the unit was first dispatched count (2 minutes of slack), and a tip that is itself a
  merge commit on the integration line is ignored: that branch was just cut from the line and holds no
  work yet. Claude Code's own `worktree-agent-*` branches count only when the unit has no other branch.
- A unit is merged when the integration branch (or main) took one of its tips **on purpose**: the tip
  is on the first-parent line (fast-forward), or it is a non-first parent of a merge commit on that
  line. When several tips were merged, the latest explicit merge wins (a `-fix1` branch after the
  first one). Only when nothing was merged on purpose does a tip that merely arrived inside another
  unit's branch count, at its earliest reach. A reach from before the unit started never counts.
  Merged time is the time of the first first-parent commit that contains the tip. Merge commits named
  `Merge branch 'X'` are used when a branch has been deleted. Evidence notes "newer X not merged" when
  a later branch of the unit is still out.
- `git worktree list --porcelain` shows live worktrees and their branches (building evidence).

MAVIS never runs `git fetch`; it reads the refs the project already has. Branches only on a remote
machine are seen once pushed and fetched by anyone on this machine.

## Units

A unit is identified, in this order:

1. a `Unit: <id>` line in a dispatch (worker prompt, message, subagent prompt);
2. a known id appearing as a whole token in a dispatch's title, description or first lines, or in a
   branch name as a slug. Known ids come from the plan source, overrides, and ids already found by 1;
3. an id pattern on the same short fields, only where a unit name sits: the first word of the field
   (after a `Name:` or `Master → w1:` prefix) or right after a work word (`Build X`, `Review X`,
   `BUILD unit X`, `Next unit: X`). Ids mentioned in passing ("product: rule S-3106 and NEW-D") are
   not units. The default pattern is upper-case words joined by hyphens (`AUTH-FIX`, `TEST-FLAKES-5`);
   `unit_pattern` replaces it, `false` turns it off;
4. when the run has no ids at all (no `Unit:` lines, no plan, no overrides, no pattern hits): the
   subagent `description` or worker `title` itself, as a unit with a slug id.

Rule 4 is what makes a subagents-only project work with no config. It switches off as soon as a run
uses explicit ids, so advisory subagents ("research: X") in a project like Martini stay activity.
`config.units.from_descriptions` forces it on or off.

## Status from evidence

| status | evidence |
|---|---|
| queued | named in the plan source or in a dispatch that has not started work; or an override seed |
| building | a worker or subagent dispatched on it, or a branch or worktree of it exists |
| review | a review round started on it (a review subagent, or a review message to a worker) |
| merged | a branch of it is reachable from the integration branch or main |
| live | the live signal fired for a commit that contains its merge |
| done | no branch is known for it, and every dispatch for it has finished (below) |
| cancelled | override or plan source only |

Status is the highest stage with evidence. Times: started = first dispatch or branch; merged = from
git; live = from the live signal; done = when the last dispatch finished.

**Done.** Some units never get a branch: research, a product ruling, a write-up. Without a rule they
would sit at building forever. A unit below merged is done when it has no branch (from git, a
`Branch:` line, a subagent's git commands, its worktree, or a worker's report) and every dispatch
for it has finished:

- a subagent: it returned (a sync result, the hand-back, a `<task-notification>`, or `finished` in
  its meta file);
- a `start_session` or a message to a worker: the worker later messaged the dispatching session
  naming the unit, or (when the worker's transcript is readable here) the host reported that the
  worker finished a turn after the dispatch.

A dispatch after that which is still open makes the unit building or review again, until it
finishes too. Done counts as landed: in landed units, landed by class, the class share and tokens
per landed unit, and in checkpoint windows by its done time. A done unit has no live time.

**Machine.** A unit is credited to the machine it was sent to, taken from the dispatching
session's own record: the `host` of the `start_session` that started its worker, or a `Machine:`
line in the brief. That record is in the master's transcript, so it holds even when the worker's
machine cannot be read. A worker's own subagents come next. A subagent the master ran itself (a
consult, a product question) sets the machine only when nothing else does.

**Rounds** (review, fix, doc, merge) are counted from dispatches: each subagent call whose kind is a
round, plus each round message to a worker that the worker did not turn into a subagent call of the
same kind before its next message (so one round is not counted twice). A merge round is also counted
for each `git merge` of the integration branch into a unit branch.

**Live signal**, configured, one of:

- `commit_pattern`: a regex on commit subjects of the main branch (Martini: `\[deploy\]`);
- `tag_pattern`: tags whose name matches;
- `github_deployments`: deployment records via the user's `gh` login
  (`gh api repos/{owner}/{repo}/deployments`), optionally one environment, success status only;
- `command`: a shell command that prints the live commit sha (or `sha time` lines).

A unit is live at the earliest signal whose commit contains its merge commit.

## Sessions and roles

- **master:** a session that started other sessions or dispatched units, and that receives human
  messages. More than one may exist. The current master is the most recently started one in the run;
  older masters of the run (the run window was set for the run, or they shared a unit with a later
  master) are retired and keep their history and tokens in the totals.
- **live / ended:** a session is live when it made a call since the current master started. A unit
  whose latest dispatch predates the current master, or came from and went to sessions that have
  ended, is paused at its last stage until a live session dispatches it again.
- **worker:** a session started by a master (`derived-from` launch, a `host_synthetic` id note, or a
  title match with a `start_session` call), or that receives dispatch messages from it.
- **subagent:** a file under `subagents/`, attached to its parent session.
- **machine:** local, or the `host` of the `start_session` call; remote transcripts are read over SSH,
  through one SSH session per machine that stays open and reads only what changed. A machine that
  cannot be read is listed in `incomplete` with a readable cause, and the board marks session counts
  and token totals incomplete; its workers and units still show from the master's side.
- **run window:** from the first entry of the earliest master of the current run (or `run.since`
  in config, or `started_at` of an existing queue file) to now.

Tokens per call, context and wakes are read exactly as in v0.1 (calls deduplicated by message id).

## What cannot be derived reliably, and the config that closes it

| gap | why | closed by |
|---|---|---|
| queue order and units not yet dispatched | they exist only in the master's head or a plan file | `plan` source (markdown list, table column or JSON) |
| unit ids in free text, in projects that do not write `Unit:` lines | any id regex matches noise in prose | `unit_pattern`, applied only to titles, first lines and branch names |
| class of a unit (product, audit...) | rarely in transcripts | plan `class_pattern`; `class_rules` on id or branch; a `Class: x` line in a brief; `units.default_class`; else unclassed |
| merged and live | transcripts show commands, not outcomes | git refs (read-only) plus a `live` signal |
| which branch is the integration branch | project convention | `branches.integration`, `branches.main` (default: `main`, else `master`) |
| review verdicts, cancellations | prose; a cancelled unit simply stops | overrides; plan source may mark cancelled |
| owner origin when the master renames the owner's request | the owner wrote prose, the master chose the id | override `--origin owner` |
| rounds a master or worker does inline (no subagent, no message) | nothing marks them | override `mavis round` |
| remote workers whose branches are never pushed | the refs exist only on the remote | `machines.<m>.remote` (transcripts) still shows building; merged needs the push |
| the finish of work with no branch, when the worker never names the unit in its report | the report is prose | name the unit in the report, or `mavis update X --status done` |
| teammates (agent teams), background `--bg` sessions | transcript location not documented | shown only if their transcripts land in the project folders |

None of these blocks the listener. With zero config a run shows its sessions, the units dispatched
with an id or a description, building and review from transcripts, merged from git against `main`,
owner messages and token use. Config adds order, classes, the integration branch and live.

## Overrides

The existing commands (`add`, `move`, `update`, `round`, `session register`, `checkpoint`, `meter`)
remain and write `.mavis/state/queue.json` as before. Each field a command sets is recorded in the
item's `overrides` list and wins over the derived value; the board marks it. A v0.1 queue file (no
`overrides` lists) is read as seed items and floors: its ids, titles, classes, origins and order are
used, `cancelled` wins, and any other status is a floor the evidence can raise but not lower.
