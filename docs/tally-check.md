# Live tally check: Martini run 2026-11-25b

Read-only. MAVIS's tally (`plugins/mavis/lib/tally.js`) was run against Martini's transcripts on the
PC (`~/.claude/projects/C--Users-<user>-Desktop-Martini*`) and on mac-1 over SSH (the same code the
board uses: `lib/tally.js` piped to `node -`). Nothing was written in the Martini folder or on mac-1.

Window: the run start (`2026-11-25T06:56:54Z`, the master's first entry) to the moment the run report's
own tally files were written (`usage-tally.json` 2026-11-26T05:02:37Z on the PC,
`usage-tally-mac.json` 05:05:52Z for mac-1). With that window MAVIS discovered exactly the report's
session set from the folder scan alone: 6 PC sessions and 4 mac-1 sessions (including the 3-call
`b00c1408` chore listed in `usage-tally-mac.json`). Worktree folders on both machines were scanned and
held no calls in the window.

## Per session

The report labels sessions by desktop ids; the transcripts are named by CLI ids. Mapping, by matching
numbers in the report's `usage-tally*.json`:

| report label | transcript | report calls | MAVIS calls | report cache read | MAVIS cache read |
|---|---|---:|---:|---:|---:|
| bbbb87ed master | bbbb87ed | 1,852 | 1,852 | 1,066.1M | 1,066.1M |
| ↳ master subagents (88) | | 1,807 | 1,807 | 159.2M | 159.2M |
| ab9af742 (mac-1) | 2b64c2b4 | 3,061 | 3,066 | 1,521.4M | 1,525.2M |
| 66aa7d51 (mac-1) | 8d0d8587 | 2,624 | 2,630 | 1,311.7M | 1,315.0M |
| e4a5fb96 (mac-1) | a8e4171d | 1,674 | 1,679 | 900.4M | 905.1M |
| aa68caf9 | e1336a94 | 1,740 | 1,740 | 893.4M | 893.4M |
| 22965140 | 540232c0 | 1,636 | 1,637 | 824.7M | 825.5M |
| cac613cc | 5837f175 | 1,090 | 1,090 | 561.4M | 561.4M |
| 7a823fd3 | 7462a805 | 840 | 840 | 360.3M | 360.3M |
| be93a10a | 7eca3e57 | 43 | 43 | 6.0M | 6.0M |
| workers' subagents (37) | | — | 430 | 26M | 25.6M |

## Totals

| | report section 6 | MAVIS | difference |
|---|---:|---:|---:|
| API calls | ~16,400 | 16,817 | +2.5% |
| output | ~12M | 12.24M | +2.0% |
| cache read | ~7.6B | 7.643B | +0.6% |
| cache write | ~34M | 35.2M | +3.5% |

## Why calls and cache write differ by more than 2%

- **Calls (+417).** The report's total is the sum of its rows, and its "workers' subagents" row has no
  call count ("—"). Those 430 calls (PC 67+20+18+16, mac-1 86+38+185) are in MAVIS's total and not
  in the report's. The other 3 are the `b00c1408` chore, which the report's table leaves out. Without
  those two, MAVIS has 16,384 against the rows' 16,367. The remaining 17 are most likely calls written
  between the report's reads and its file times (the window ends at the file time): 16 on mac-1,
  whose sessions were still running, and 1 in PC session 540232c0.
- **Cache write (+1.2M).** The report's rows sum to 33.3M plus "~1M" for workers' subagents. MAVIS
  measures the workers' subagents at 1.7M (PC 0.6M, mac-1 1.1M) and the main rows at 33.5M (the
  0.2M is rounding of ten rows to one decimal). The "~1M" was an understated round number.
- Output (+2.0%) is at the limit for the same reasons: the report's rows round to 0.1M each and the
  total to "~12M".

Every main session matches the report's own tally to the call (PC) or within the extra minute
(mac-1), so the method is the same; the differences are in how the report rounded and which rows
it summed.

## Notes

- MAVIS dedupes by message id across all files on a machine; the report dedupes per file. On this run
  they give the same numbers.
- Without a run window (for example from midnight UTC), the scan also picks up sessions before the run
  start or after the report (for example `067846c6`, 286 calls with 96 subagents, all after 05:02Z).
  MAVIS always windows by `queue.started_at`, so a project's board counts only its run.
- Scripts used: `.scratch/livecheck.cjs` and `.scratch/extras.cjs` (gitignored).
