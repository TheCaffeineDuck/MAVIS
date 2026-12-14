"use strict";
// A headless runner (`claude -p`) that has exited is ended at once: Claude Code writes a cost-state
// entry as the last line of the transcript when the process exits. Before, an exited runner stayed
// live until the idle cutoff and was then listed as idle. Interactive sessions also write the mark
// when the app parks them, so for them it changes nothing; a runner resumed after the mark is live.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { World, Transcript, BASE } = require("./helpers/world");
const { tallyProject } = require("../plugins/mavis/lib/tally");

const M = "aaaaaaaa-2222-4000-8000-000000000001";
const DONE = "dddddddd-2222-4000-8000-000000000001";    // runner, exited
const BUSY = "dddddddd-2222-4000-8000-000000000002";    // runner, still running
const AGAIN = "dddddddd-2222-4000-8000-000000000003";   // runner, exited then resumed
const PARKED = "dddddddd-2222-4000-8000-000000000004";  // interactive, parked by the app

const exitMark = (t) => t.write({ type: "cost-state", sessionId: path.basename(t.file, ".jsonl"), totalCostUSD: 1.2, totalDuration: 600000 });

function runner(dir, id, { start, unit, last, entrypoint = "sdk-cli", brief }) {
  const r = new Transcript(path.join(dir, id + ".jsonl"), "/Users/runner/demo");
  if (entrypoint) r.entrypoint = entrypoint;
  r.human(start, brief || `MAC RUNNER mac1\nUnit: ${unit}\nBuild it and push the branch.`);
  for (let t = start + 1; t <= last; t += 4) r.say(t, 9000);
  r.say(last, 9000);
  return r;
}

function scenario() {
  const w = new World();
  const m = w.session(M);
  m.title("master");
  m.human(0, "Run the queue: RUN-DONE, RUN-BUSY, RUN-AGAIN and RUN-PARKED on mac1.");
  m.say(2);
  m.say(38);
  const dir = path.join(w.tmp, "remote-mac1", "projects", "demo");
  exitMark(runner(dir, DONE, { start: 5, unit: "RUN-DONE", last: 30 }));
  runner(dir, BUSY, { start: 6, unit: "RUN-BUSY", last: 39 });
  const again = runner(dir, AGAIN, { start: 7, unit: "RUN-AGAIN", last: 20 });
  exitMark(again);
  again.human(33, "Resume: the review asked for one more test.");
  again.say(36, 9000);
  // Interactive (desktop) session: no runner brief, no headless entrypoint.
  exitMark(runner(dir, PARKED, { start: 8, unit: "RUN-PARKED", last: 31, entrypoint: "claude-desktop", brief: "Unit: RUN-PARKED\nBuild it." }));
  const r = tallyProject("/Users/runner/demo", { dirs: [dir], since: BASE - 3600000, withCalls: true, withEvents: true, machine: "mac1", now: BASE + 41 * 60000 });
  const f = path.join(w.tmp, "tally-mac1.json");
  fs.writeFileSync(f, JSON.stringify(r));
  w.writeConfig({ local_machine: "PC", machines: { PC: { slots: 1 }, mac1: { slots: 4, remote: { tally_file: f } } } });
  return { w, tally: r };
}

test("the tally marks a transcript whose last entry is the exit mark", () => {
  const { tally } = scenario();
  const ex = Object.fromEntries(tally.sessions.map((s) => [s.id, s.exited]));
  assert.equal(ex[DONE], true, "exited runner");
  assert.equal(ex[BUSY], false, "running runner");
  assert.equal(ex[AGAIN], false, "entries after the mark clear it");
  assert.equal(ex[PARKED], true, "the tally marks any transcript; the listener decides what it means");
});

test("an exited headless runner is ended at once, not live and later idle", () => {
  const { w } = scenario();
  const sc = w.collect();
  const by = Object.fromEntries(sc.sessions.map((s) => [s.id, s]));
  assert.equal(by[DONE].state, "ended");
  assert.equal(by[DONE].live, false);
  assert.equal(by[DONE].idle, false);
  assert.equal(by[DONE].exited, true);
  assert.equal(by[BUSY].state, "live", "a runner still writing is live");
  assert.equal(by[AGAIN].state, "live", "a runner resumed after exiting is live again");
  assert.equal(by[PARKED].state, "live", "an interactive session parked by the app is not ended");
  assert.equal(by[PARKED].exited, false);
});
