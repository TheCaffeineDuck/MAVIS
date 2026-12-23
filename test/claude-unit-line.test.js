"use strict";
// A Claude Code worker that nothing here dispatched (a headless `claude -p` started from a shell,
// often over ssh on another machine) is tied to a unit by a Unit: line in its own first prompt,
// as a Codex session is. A dispatch already tied to the session wins; a worker without a Unit:
// line stays unlinked; Codex sessions are unchanged.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { World, Transcript, BASE } = require("./helpers/world");
const { tallyProject } = require("../plugins/mavis/lib/tally");

const M = "aaaaaaaa-3333-4000-8000-000000000001";
const BUILD = "eeeeeeee-3333-4000-8000-000000000001"; // Unit: line and a Branch:, still running
const WALK = "eeeeeeee-3333-4000-8000-000000000002";  // Unit: line, no branch, exited
const PLAIN = "eeeeeeee-3333-4000-8000-000000000003"; // no Unit: line
const OWN = "eeeeeeee-3333-4000-8000-000000000004";   // Unit: line, but its own subagent names another unit
const MERGED = "eeeeeeee-3333-4000-8000-000000000005"; // Unit: line, its branch merged

const exitMark = (t) => t.write({ type: "cost-state", sessionId: path.basename(t.file, ".jsonl"), totalCostUSD: 1, totalDuration: 600000 });

function worker(dir, id, { start, last, brief }) {
  const r = new Transcript(path.join(dir, id + ".jsonl"), "/home/runner/demo");
  r.entrypoint = "sdk-cli";
  r.human(start, brief);
  for (let t = start + 1; t <= last; t += 4) r.say(t, 5000);
  r.say(last, 5000);
  return r;
}

function scenario() {
  const w = new World();
  // The local master starts the remote workers from a shell, which is not a dispatch MAVIS sees.
  const m = w.session(M);
  m.title("master");
  m.human(0, "Run the queue on the remote machine.");
  m.bash(1, "ssh remote1 'claude -p \"$(cat brief.md)\"'");
  m.say(2);
  m.say(38);

  w.branch("run/MERGE-1");
  w.commit(12, "MERGE-1 work");
  w.checkout("main");
  w.merge(20, "run/MERGE-1", "Merge run/MERGE-1");

  const dir = path.join(w.tmp, "remote-remote1", "projects", "demo");
  worker(dir, BUILD, { start: 5, last: 39, brief: "Unit: BUILD-1   Kind: build   Machine: remote1\nBranch: run/BUILD-1\nBuild it." });
  exitMark(worker(dir, WALK, { start: 6, last: 30, brief: "WALK BRIEF, part 1 of 2. Machine: remote1.\nUnit: WALK-1, the changed screens.\nWalk them." }));
  worker(dir, PLAIN, { start: 7, last: 39, brief: "Look around the repo and report what you find." });
  const own = worker(dir, OWN, { start: 8, last: 39, brief: "Unit: OTHER-1\nBuild it." });
  own.agent(9, { type: "general-purpose", desc: "Build OWN-1", prompt: "Unit: OWN-1\nKind: build", agentId: "o1", async: true });
  const sd = path.join(dir, OWN, "subagents");
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, "agent-o1.meta.json"), JSON.stringify({ agentType: "general-purpose", description: "Build OWN-1" }));
  const sub = new Transcript(path.join(sd, "agent-o1.jsonl"), "/home/runner/demo");
  for (let t = 10; t <= 39; t += 5) sub.say(t, 5000);
  exitMark(worker(dir, MERGED, { start: 10, last: 21, brief: "Unit: MERGE-1   Kind: build\nBranch: run/MERGE-1\nBuild it." }));

  const r = tallyProject("/home/runner/demo", { dirs: [dir], since: BASE - 3600000, withCalls: true, withEvents: true, machine: "remote1", now: BASE + 41 * 60000 });
  const f = path.join(w.tmp, "tally-remote1.json");
  fs.writeFileSync(f, JSON.stringify(r));
  w.writeConfig({ local_machine: "PC", machines: { PC: { slots: 1 }, remote1: { slots: 4, remote: { tally_file: f } } } });
  return w;
}

test("a headless Claude worker with a Unit: line is tied to that unit on its own machine", () => {
  const w = scenario();
  const sc = w.collect({ now: BASE + 40 * 60000 });
  const u = w.unit(sc, "BUILD-1");
  assert.ok(u, "BUILD-1 found from the worker's own Unit: line");
  assert.equal(u.status, "building");
  assert.equal(u.machine, "remote1");
  const s = sc.sessions.find((x) => x.id === BUILD);
  assert.equal(s.role, "worker");
  assert.ok(s.units.includes("BUILD-1"), "the session lists its unit: " + s.units);
  assert.notEqual(sc.sessions.find((x) => x.id === M).role, "worker", "the master is not made a worker");
});

test("an exited worker's branchless unit is done; one whose branch merged is merged", () => {
  const w = scenario();
  const sc = w.collect({ now: BASE + 40 * 60000 });
  assert.equal(w.unit(sc, "WALK-1").status, "done", "the walk's worker exited and no branch is known");
  assert.equal(w.unit(sc, "MERGE-1").status, "merged");
});

test("a worker without a Unit: line stays unlinked, and a session's own dispatch wins over its Unit: line", () => {
  const w = scenario();
  const sc = w.collect({ now: BASE + 40 * 60000 });
  assert.deepEqual(sc.sessions.find((x) => x.id === PLAIN).units, []);
  assert.ok(!w.unit(sc, "OTHER-1"), "the Unit: line is ignored where the session's own subagent names its unit");
  assert.equal(w.unit(sc, "OWN-1").status, "building");
});

test("a Codex session with a Unit: line is still tied by the Codex path", () => {
  const w = scenario();
  w.codexRollout("01dd0000-0000-7000-8000-0000000000bb", { cwd: w.root, start: 11, prompt: "Unit: CX-1\nAdd receipts.", turns: [{ min: 12, total: 4321 }] });
  const sc = w.collect({ now: BASE + 40 * 60000 });
  const u = w.unit(sc, "CX-1");
  assert.ok(u, "CX-1 found");
  assert.equal(u.status, "building");
  assert.equal(sc.tokens_openai.sessions, 1);
  assert.ok(u.sessions.some((n) => /codex/.test(n)), "the unit names the Codex session: " + u.sessions);
});
