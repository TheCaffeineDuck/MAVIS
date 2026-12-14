# Override file: `.mavis/state/queue.json`

MAVIS works out units, statuses and rounds from transcripts and git by itself. This file holds only
what a person (or the master) set by hand. It is optional: with no file, the board shows the derived
view. The file lives in `.mavis/state/` (gitignored by `.mavis/.gitignore`) and is written only by the
`mavis` CLI; do not edit it by hand.

```json
{
  "run": "<run id>",
  "started_at": "<ISO time>",
  "on_demand": true,
  "sessions": [
    { "id": "<session id>", "role": "master | worker", "machine": "<name>", "label": "<name>", "started_at": "<ISO>", "retired_at": null }
  ],
  "meter": [ { "at": "<ISO>", "weekly_pct": 0 } ],
  "checkpoints": [ { "id": "<name>", "at": "<ISO>" } ],
  "items": [
    {
      "id": "<unit id>", "title": "<short title>", "class": "<class or null>",
      "machine": "<name or null>",
      "status": "queued | building | review | merged | live | done | cancelled",
      "origin": "plan | owner | agent | null",
      "added_at": null, "started_at": null, "merged_at": null, "live_at": null, "done_at": null,
      "checkpoint": null,
      "rounds": { "review": 0, "fix": 0, "doc": 0, "merge": 0 },
      "rounds_adjust": { "review": 1 },
      "overrides": ["status", "title", "rounds.fix"]
    }
  ]
}
```

## How the board combines it with what was derived

- **`overrides`** lists the fields set by hand. Each listed field wins over the derived value and is
  marked on the board (dotted underline, "set by hand" on hover). Fields not listed are ignored, so a
  stale value in the file never hides newer evidence.
- **`rounds.<r>`** is listed as `rounds.review` and so on when set to an absolute number
  (`mavis update X --review 2`). **`rounds_adjust`** holds `+N` / `-N` changes on top of the derived
  count (`mavis round X review`, `mavis update X --fix +1`).
- **Order:** items in this file come first, in file order, then plan items, then units in order of
  first dispatch. `mavis move` reorders.
- **Units only in this file** (added by hand, never dispatched) show with the status set here.
- **`mavis unset X [field ...]`** drops overrides so the derived values show again.
- **`on_demand: true`** marks a file created by an override command rather than `mavis run start`.
  Its `started_at` is then not used as the run start.
- **`started_at`** from `mavis run start` fixes the run window (otherwise the window starts at the
  newest master session's first entry).

## v0.1 files

A file written by MAVIS 0.1 has no `overrides` lists. Its items are read as seeds and floors:

- id, title, class, origin and order are used as seeds (derived values fill gaps only);
- `cancelled` wins;
- any other status, the times and the round counts are floors: evidence can raise them, not lower
  them.

The first override command on a v0.1 item turns it into a v0.2 record (an empty `overrides` list plus
the field just set).

## Field rules

- `sessions[].id`: the Claude Code CLI session id, which is the transcript file name
  (`~/.claude/projects/<project>/<id>.jsonl`) and `$CLAUDE_CODE_SESSION_ID` inside the session. A
  unique prefix is accepted. Desktop `local_...` ids do not match any transcript. Registering is
  optional: the listener finds workers by itself.
- Times are ISO 8601. The CLI writes UTC with milliseconds.
- Setting `status` through the CLI stamps the matching time when it is still `null`: `building` or
  `review` stamps `started_at`; `merged` stamps `merged_at`; `live` stamps `live_at` (and `merged_at`
  if empty); `done` stamps `done_at`. `mavis update X --done-at <ISO>` sets it outright.
- `done` is for a unit that finished with no branch (research, a ruling, docs-only work). The
  listener sets it when every dispatch for the unit has finished and no branch is known for it; set
  it by hand (`mavis update X --status done`) when the listener cannot see the finish.
- An item is **landed** when its status is `merged`, `live` or `done`. Its unit time is
  `merged_at - started_at`, or `done_at - started_at` for a done unit; a checkpoint window takes a
  done unit by its `done_at`.
- A v0.1 `merged` or `live` status is a floor over a derived `done` (it names a merge).
- `checkpoints`: written by `mavis checkpoint <id>`. Each closes a window from the previous mark (or
  the run start). Landed items with no `checkpoint` are stamped with the id when it is closed.
- A landed unit counts in the checkpoint window that contains its `merged_at` (or `done_at`),
  whether or not it is live yet. Going live never moves it, and its `checkpoint` field (often read
  from a deploy label) does not decide its window. Without `checkpoints`, each `checkpoint` label
  closes a window at the latest time one of its units went live, and units still count by merge time.
