---
name: run
description: How a master session uses MAVIS during a multi-session or multi-subagent run - start the board at run start and open it in the in-app browser; MAVIS then follows the run from transcripts and git with no calls at each event. Also covers the optional hand overrides. Use when acting as master (orchestrator) of workers or subagents, or when the owner asks to track a run with MAVIS.
---

# Running a project with MAVIS

MAVIS watches the run by itself. It reads the transcripts Claude Code already writes (yours, your
workers', your subagents'), the rollouts OpenAI Codex writes, and the project's git refs, and
works out the units, their status, review rounds and token use. You do not report events to it.

**In Codex:** MAVIS follows a run led by a Claude Code master. Codex sessions are shown as workers,
with their own token totals, tied to a unit by a `codex/<unit>` branch or a `Unit:` line in their
first message. A run led by a Codex session is not followed yet: the board shows its sessions and
tokens, but no master and no review rounds.

MAVIS only reports. You still decide order, assignments and what to do about a tripwire.

Run every `mavis` command in the project folder. In Claude Code the `mavis` CLI is on the Bash
tool's PATH while the plugin is enabled (in PowerShell use `mavis.cmd`). In Codex, or when `mavis` is
not found, use `node <plugin>/bin/mavis ...`, where `<plugin>` is the folder two levels above this
SKILL.md (Node 18 or newer).

## At run start

1. Run `mavis board`. It starts the board in the background (or finds the one already running) and
   prints a URL like `http://localhost:4377/`.
2. Open that URL in the in-app browser and leave it open for the owner: in Claude Code the Browser
   pane (`preview_start` with that `url`, or `navigate` to it); in Codex its in-app browser if
   available, otherwise give the owner the URL.

That is all. Optional, if the owner wants a named run with a fixed start: `mavis run start <run-id>`
before step 1.

## Writing dispatches MAVIS can read

Nothing here is required, but it makes the board exact:

- Put `Unit: <ID>` and `Kind: build | review | fix | doc | merge` on the first lines of each brief
  (worker message, `start_session` prompt or subagent prompt).
- Name branches after the unit (`feature/auth-fix` for `AUTH-FIX`; `codex/AUTH-FIX` for a Codex
  session) or put `Branch: <name>` in the brief.
- Start subagent descriptions with the work and the id: `Build AUTH-FIX`, `Review AUTH-FIX`.

Without ids, each subagent description becomes a unit of its own.

## At each checkpoint (optional)

`mavis status --json` gives `tripwires_crossed`, `estimate`, `tokens_per_landed_unit`,
`product_share` and per-session `ctx_current`. If a tripwire is crossed, decide what to do (retire a
worker whose context is over the limit, move product units up) and say so in your checkpoint note.
`mavis checkpoint <name>` closes a window for per-checkpoint numbers.

## Overrides (only when the board is wrong)

A value set by hand wins over the derived one and is marked on the board. Use these only to correct
something transcripts and git cannot show:

| Situation | Command |
|---|---|
| A unit was dropped | `mavis update <id> --status cancelled` |
| A planned unit not yet dispatched should show in the queue | `mavis add <id> --title "<short>" [--class C] [--top \| --before <id>]` |
| Queue order | `mavis move <id> --top` / `--before <id>` / `--after <id>` / `--index N` |
| A round done inline (no subagent, no message) | `mavis round <id> review` (adds 1) |
| Wrong title, class, machine or origin | `mavis update <id> --title ... --class ... --machine ... --origin owner` |
| Undo a correction | `mavis unset <id> [field ...]` |
| Owner reads you the weekly plan meter | `mavis meter <pct>` |

`mavis units` shows what MAVIS derived and why (hover a status on the board for the same evidence).
