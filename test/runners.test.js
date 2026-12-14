"use strict";
// Headless remote runners (`claude -p` on other machines, whose first prompt is a brief and which
// each run one subagent) are workers, never masters: the local master stays current, their units
// build, nothing is paused, and the master_context tripwire watches the real master.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { World, Transcript, BASE } = require("./helpers/world");
const { tallyProject } = require("../plugins/mavis/lib/tally");

const M = "aaaaaaaa-1111-4000-8000-000000000001";
const R1 = "cccccccc-1111-4000-8000-000000000001";
const R2 = "cccccccc-1111-4000-8000-000000000002";
const R3 = "cccccccc-1111-4000-8000-000000000003";

// A runner's transcripts on a remote machine: main session plus one running subagent.
function runner(w, machine, id, { start, unit, brief, entrypoint, until }) {
  const dir = path.join(w.tmp, "remote-" + machine, "projects", "demo");
  const r = new Transcript(path.join(dir, id + ".jsonl"), "/Users/runner/demo");
  if (entrypoint) r.entrypoint = entrypoint;
  r.human(start, brief);
  r.agent(start + 1, { type: "general-purpose", desc: "Build " + unit, prompt: `Unit: ${unit}\nKind: build`, agentId: "r" + id.slice(-1), async: true });
  r.say(start + 2, 9000);
  const sd = path.join(dir, id, "subagents");
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, `agent-r${id.slice(-1)}.meta.json`), JSON.stringify({ agentType: "general-purpose", description: "Build " + unit }));
  const sub = new Transcript(path.join(sd, `agent-r${id.slice(-1)}.jsonl`), "/Users/runner/demo");
  for (let m = start + 2; m <= until; m += 5) sub.say(m, 9000);
  sub.say(until, 9000);
  return dir;
}

// What the remote machine would report: the same reader, run on its own folders.
function writeTally(w, machine, dirs) {
  const r = tallyProject("/Users/runner/demo", { dirs, since: BASE - 3600000, withCalls: true, withEvents: true, machine, now: BASE + 41 * 60000 });
  const f = path.join(w.tmp, `tally-${machine}.json`);
  fs.writeFileSync(f, JSON.stringify(r));
  return f;
}

function scenario(cfgExtra = {}, queue) {
  const w = new World();
  // The real master: local, interactive, runs its own subagent on LOCAL-1.
  const m = w.session(M);
  m.title("master");
  m.human(0, "Run the night queue: LOCAL-1 here, RUN-A, RUN-B and RUN-C on the Macs.");
  m.agent(1, { type: "general-purpose", desc: "Build LOCAL-1", prompt: "Unit: LOCAL-1\nKind: build", agentId: "m1", async: true });
  const ms = w.sub(M, "m1", { agentType: "general-purpose", description: "Build LOCAL-1" });
  for (let t = 2; t <= 40; t += 5) ms.say(t);
  ms.say(40);
  m.say(3);
  // Three runners, overlapping, each started after the master; the newest starts last.
  const d1 = runner(w, "mac1", R1, { start: 5, unit: "RUN-A", brief: "MAC RUNNER mac1\nUnit: RUN-A\nBuild it and push the branch.", entrypoint: "sdk-cli", until: 40 });
  const d2 = runner(w, "mac2", R2, { start: 10, unit: "RUN-B", brief: "MAC RUNNER mac2\nUnit: RUN-B\nBuild it and push the branch.", until: 40 });
  const d3 = runner(w, "mac1", R3, { start: 15, unit: "RUN-C", brief: "Unit: RUN-C\nBuild it and push the branch.", entrypoint: "sdk-cli", until: 40 });
  assert.equal(d1, d3, "R1 and R3 share mac1's project folder");
  const t1 = writeTally(w, "mac1", [d1]);
  const t2 = writeTally(w, "mac2", [d2]);
  w.writeConfig({
    local_machine: "PC",
    machines: { PC: { slots: 2 }, mac1: { slots: 2, remote: { tally_file: t1 } }, mac2: { slots: 1, remote: { tally_file: t2 } } },
    tripwires: { master_context: 5000 },
    ...cfgExtra,
  });
  if (queue) w.writeQueue(queue);
  return w;
}

test("headless remote runners are workers; the local master stays current and nothing is paused", () => {
  const w = scenario();
  const sc = w.collect();
  assert.equal(sc.restart.current_master && sc.restart.current_master.id, M, "the local master is current");
  assert.deepEqual(sc.restart.retired_masters, [], "no master retired");
  for (const id of [R1, R2, R3]) {
    const s = sc.sessions.find((x) => x.id === id);
    assert.ok(s, "runner " + id + " is listed");
    assert.equal(s.role, "worker", "runner " + id + " is a worker");
    assert.equal(s.retired_at, null);
  }
  const ms = sc.sessions.find((x) => x.id === M);
  assert.equal(ms.role, "master");
  assert.equal(ms.state, "current master");
  for (const u of ["LOCAL-1", "RUN-A", "RUN-B", "RUN-C"]) assert.equal(w.unit(sc, u).status, "building", u + " is building");
  assert.equal(sc.counts.paused || 0, 0, "nothing paused");
  assert.equal(w.unit(sc, "RUN-A").machine, "mac1");
  assert.equal(w.unit(sc, "RUN-B").machine, "mac2");
  // The tripwire watches the real master (small context), not a runner (9000 per call).
  const tw = sc.tripwires.find((t) => t.id === "master_context");
  assert.equal(tw.crossed, false);
  assert.ok(tw.value > 0 && tw.value < 5000, "master_context reads the local master: " + tw.value);
});

test("runner_prompt_pattern false and master_machines: an interactive remote session cannot be master", () => {
  // With the prompt check off, R2 (no sdk entrypoint) is judged on its own; master_machines keeps it a worker.
  const w = scenario({ runner_prompt_pattern: false, master_machines: ["PC"] });
  const sc = w.collect();
  assert.equal(sc.restart.current_master.id, M);
  assert.equal(sc.sessions.find((x) => x.id === R2).role, "worker");
  assert.equal(sc.counts.paused || 0, 0);
});

test("without the runner checks, a remote session that dispatched is a master (old behaviour, shows the guard matters)", () => {
  const w = scenario({ runner_prompt_pattern: false });
  const sc = w.collect();
  // R2 has no sdk entrypoint and the prompt check is off: it looks like a master and is the newest.
  assert.equal(sc.restart.current_master.id, R2);
});

test("a role set with `mavis session register` decides master selection and retirement", () => {
  const w = scenario({ runner_prompt_pattern: false }, {
    run: "night", started_at: new Date(BASE - 3600000).toISOString(), meter: [], items: [],
    sessions: [{ id: R2.slice(0, 8), role: "worker", machine: "PC", started_at: new Date(BASE).toISOString(), retired_at: null }],
  });
  const sc = w.collect();
  assert.equal(sc.restart.current_master.id, M, "registered worker cannot be master");
  assert.equal(sc.sessions.find((x) => x.id === R2).role, "worker");
  assert.equal(sc.sessions.find((x) => x.id === M).state, "current master");
  assert.equal(sc.counts.paused || 0, 0);
});

test("after a master restart, runners still working keep their units building; the old master's unit pauses", () => {
  const w = scenario();
  const M2 = "aaaaaaaa-1111-4000-8000-000000000002";
  const b = w.session(M2);
  b.title("master two");
  b.human(20, "Resume the run");
  b.agent(21, { type: "general-purpose", desc: "Build LOCAL-2", prompt: "Unit: LOCAL-2\nKind: build", agentId: "m2", async: true });
  b.say(39);
  // The old master stops; its own subagent stops too.
  const sc = w.collect({ now: BASE + 41 * 60000 });
  assert.equal(sc.restart.current_master.id, M2);
  assert.deepEqual(sc.restart.retired_masters.map((m) => m.id), [M]);
  for (const u of ["RUN-A", "RUN-B", "RUN-C", "LOCAL-2"]) assert.equal(w.unit(sc, u).status, "building", u + " is building");
  assert.equal(w.unit(sc, "LOCAL-1").status, "paused", "the retired master's own unit is paused");
});
