"use strict";
// Master restarts: current vs retired masters, live sessions, paused units, live-only estimate,
// and the board's grouping. Real-format transcripts and a real git repo, read through collectSync.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { World, BASE } = require("./helpers/world");
const G = require("../plugins/mavis/board/groups");

const M1 = "aaaaaaaa-0000-4000-8000-000000000001";
const M2 = "aaaaaaaa-0000-4000-8000-000000000002";
const W1 = "bbbbbbbb-0000-4000-8000-000000000001";
const W2 = "bbbbbbbb-0000-4000-8000-000000000002";
const L1 = "local_11111111-1111-4111-8111-111111111111";
const L2 = "local_22222222-2222-4222-8222-222222222222";
const L3 = "local_33333333-3333-4333-8333-333333333333";
const NOW = BASE + 24 * 3600000;
const hhmm = (iso) => new Date(iso).toISOString().slice(11, 16);

test("master restart in the same run: one current master, the old one retired, its tokens kept", () => {
  const w = new World();
  const a = w.session(M1);
  a.title("master one");
  a.human(0, "Run UNIT-A");
  a.agent(1, { type: "build", desc: "Build UNIT-A", prompt: "Unit: UNIT-A\nKind: build", agentId: "a1", async: true });
  a.say(30);
  const b = w.session(M2);
  b.title("master two");
  b.human(300, "Resume the run");
  b.agent(301, { type: "build", desc: "Build UNIT-B", prompt: "Unit: UNIT-B\nKind: build", agentId: "b1", async: true });
  b.say(305);
  const sc = w.collect();
  assert.equal(sc.restart.current_master.id, M2);
  assert.deepEqual(sc.restart.retired_masters.map((m) => m.id), [M1]);
  const s1 = sc.sessions.find((s) => s.id === M1), s2 = sc.sessions.find((s) => s.id === M2);
  assert.equal(s1.state, "retired");
  assert.ok(s1.retired_at, "old master is retired");
  assert.equal(s1.live, false);
  assert.equal(s2.state, "current master");
  assert.equal(s2.retired_at, null);
  assert.equal(sc.sessions.filter((s) => s.role === "master" && !s.retired_at).length, 1, "one current master");
  assert.ok(s1.calls > 0 && sc.tokens.calls >= s1.calls + s2.calls, "retired master's calls stay in the run totals");
  assert.equal(w.unit(sc, "UNIT-A").status, "paused");
  assert.equal(w.unit(sc, "UNIT-A").paused_stage, "building");
  assert.equal(w.unit(sc, "UNIT-B").status, "building");
  assert.equal(sc.counts.paused, 1);
  assert.equal(sc.counts.building, 1);
});

function reviewBeforeRestart(w) {
  w.writeConfig({ machines: { PC: { slots: 2 } }, local_machine: "PC" });
  const a = w.session(M1);
  a.title("master one");
  a.human(0, "Run CART-2");
  a.start(1, { title: "w1", name: "w1", prompt: "You are worker w1.", local: L1 });
  a.hostNote(2, L1, W1, "w1");
  a.send(3, L1, "Unit: CART-2   Kind: review\nReview it.");
  a.say(20);
  const s = w.session(W1);
  s.title("w1");
  s.peer(3, M1, "Unit: CART-2   Kind: review\nReview it.");
  s.agent(4, { type: "reviewer", desc: "Review CART-2", prompt: "Unit: CART-2\nKind: review", agentId: "r1", async: true });
  s.say(10);
  const b = w.session(M2);
  b.title("master two");
  b.human(300, "Resume the run");
  b.agent(300, { type: "build", desc: "Build OTHER-1", prompt: "Unit: OTHER-1\nKind: build", agentId: "o1", async: true });
  b.say(301);
  return b;
}

test("a unit in review from an ended session is paused, then building once a live worker takes it", () => {
  const w = new World();
  const b = reviewBeforeRestart(w);
  let sc = w.collect();
  let u = w.unit(sc, "CART-2");
  assert.equal(u.status, "paused");
  assert.equal(u.paused_stage, "review");
  assert.equal(sc.sessions.find((s) => s.id === W1).state, "ended");
  assert.equal(G.eta(u, sc.estimate.items[u.id], NOW, hhmm).text, "paused");

  // The new master gives it to a new worker for a fix round.
  b.start(302, { title: "w2", name: "w2", prompt: "You are worker w2.", local: L2 });
  b.hostNote(303, L2, W2, "w2");
  b.send(304, L2, "Unit: CART-2   Kind: fix\nFix the review findings.");
  b.say(305);
  const s2 = w.session(W2);
  s2.title("w2");
  s2.peer(304, M2, "Unit: CART-2   Kind: fix\nFix the review findings.");
  s2.agent(305, { type: "build", desc: "Fix CART-2", prompt: "Unit: CART-2\nKind: fix", agentId: "f1", async: true });
  s2.say(306);
  sc = w.collect();
  u = w.unit(sc, "CART-2");
  assert.equal(u.status, "building");
  assert.equal(u.paused_stage, null);
  assert.equal(sc.sessions.find((s) => s.id === W2).live, true);
});

test("a machine with no live sessions: its units get no ETA; the finish leaves it out and names it", () => {
  const w = new World();
  w.writeConfig({ machines: { PC: { slots: 2 }, M2: { slots: 1 } }, local_machine: "PC" });
  const a = w.session(M1);
  a.title("master one");
  a.human(0, "Run MAC-1");
  a.start(1, { title: "mac-w1", name: "mac-w1", prompt: "Unit: MAC-1\nKind: build", local: L3, host: "M2" });
  a.say(20);
  const b = w.session(M2);
  b.title("master two");
  b.human(300, "Resume");
  b.agent(301, { type: "build", desc: "Build PC-1", prompt: "Unit: PC-1\nKind: build", agentId: "p1", async: true });
  b.say(302);
  const sc = w.collect();
  const mac = w.unit(sc, "MAC-1");
  assert.equal(mac.machine, "M2");
  assert.equal(mac.status, "paused");
  const e = sc.estimate;
  assert.equal(e.items["MAC-1"].waiting_for, "M2");
  assert.equal(e.items["MAC-1"].eta_low, null);
  assert.deepEqual(e.excluded_machines, ["M2"]);
  assert.deepEqual(e.live_machines, ["PC"]);
  assert.ok(e.items["PC-1"].eta_low, "live machine's unit is scheduled");
  assert.ok(e.finish_low && Date.parse(e.finish_high) >= Date.parse(e.items["PC-1"].eta_high));
  assert.equal(G.eta({ ...mac, status: "queued" }, e.items["MAC-1"], NOW, hhmm).text, "waiting for M2");
});

test("grouping: a unit added mid-run sits in Up next at its queue position, tagged added", () => {
  const w = new World();
  w.writeConfig({ machines: { PC: { slots: 2 } }, local_machine: "PC", plan: { path: "plan.md", format: "markdown", items: "headings" } });
  fs.writeFileSync(path.join(w.root, "plan.md"), "# Queue\n\n## AAA-1\n\n## BBB-2\n\n## CCC-3\n");
  w.commit(1, "plan");
  const a = w.session(M1);
  a.title("master");
  a.human(5, "Run the queue");
  a.agent(10, { type: "build", desc: "Build AAA-1", prompt: "Unit: AAA-1\nKind: build", agentId: "x1", async: true });
  a.say(12);
  // The queue is rewritten mid-run with a new unit placed second.
  fs.writeFileSync(path.join(w.root, "plan.md"), "# Queue\n\n## AAA-1\n\n## NEW-X\n\n## BBB-2\n\n## CCC-3\n");
  w.commit(100, "plan pass 2");
  // Work grown from AAA-1 mid-run sits right after it, not at the bottom.
  a.agent(110, { type: "build", desc: "Build AAA-1-fix1", prompt: "Unit: AAA-1-fix1\nKind: fix", agentId: "x2", async: true });
  a.say(111);
  const sc = w.collect();
  assert.deepEqual(sc.items.map((x) => x.id), ["AAA-1", "AAA-1-fix1", "NEW-X", "BBB-2", "CCC-3"]);
  const g = G.group(sc.items);
  assert.deepEqual(g.now.map((x) => x.id), ["AAA-1", "AAA-1-fix1"]);
  assert.deepEqual(g.upnext.map((x) => x.id), ["NEW-X", "BBB-2", "CCC-3"]);
  assert.equal(w.unit(sc, "NEW-X").added, true);
  assert.equal(w.unit(sc, "BBB-2").added, false);
  assert.equal(w.unit(sc, "AAA-1").added, false);
  assert.equal(w.unit(sc, "AAA-1-fix1").added, true);
});

test("no row renders a finish time equal to the render time", () => {
  const w = new World();
  const a = w.session(M1);
  a.title("master");
  a.human(0, "Run OLD-1 and NEXT-1");
  // Started almost a day before render time with a 60-minute pace: long overdue.
  a.agent(1, { type: "build", desc: "Build OLD-1", prompt: "Unit: OLD-1\nKind: build", agentId: "o1", async: true });
  a.agent(2, { type: "build", desc: "Build NEXT-1", prompt: "Unit: NEXT-1\nKind: build", agentId: "n1", async: true });
  a.say(NOW / 60000 - BASE / 60000 - 1);
  const sc = w.collect({ now: NOW });
  const old = w.unit(sc, "OLD-1");
  assert.equal(old.status, "building");
  const est = sc.estimate.items["OLD-1"];
  assert.ok(est.overrun_min > 0, "overrun is reported");
  for (const it of sc.items) {
    const e = sc.estimate.items[it.id];
    if (e && e.eta_low) assert.ok(Date.parse(e.eta_low) > NOW, `${it.id} ETA is after render time`);
    const txt = G.eta(it, e, NOW, hhmm).text;
    assert.ok(!txt.includes(hhmm(new Date(NOW).toISOString())), `${it.id}: "${txt}" shows the render time`);
  }
  assert.match(G.eta(old, est, NOW, hhmm).text, /^~\d\d:\d\d \(over /);
});

const at = (min) => BASE + min * 60000;

test("idle cutoff: a session with no call for 30 minutes is idle, its unit paused, no capacity", () => {
  const w = new World();
  w.writeConfig({ machines: { PC: { slots: 2 } }, local_machine: "PC" });
  const a = w.session(M1);
  a.title("master");
  a.human(0, "Run IDLE-1 and BUSY-1");
  a.start(1, { title: "w1", name: "w1", prompt: "You are worker w1.", local: L1 });
  a.hostNote(2, L1, W1, "w1");
  a.send(3, L1, "Unit: IDLE-1   Kind: build\nBuild it.");
  a.start(4, { title: "w2", name: "w2", prompt: "You are worker w2.", local: L2 });
  a.hostNote(5, L2, W2, "w2");
  a.send(6, L2, "Unit: BUSY-1   Kind: build\nBuild it.");
  const s1 = w.session(W1);
  s1.title("w1");
  s1.peer(3, M1, "Unit: IDLE-1   Kind: build\nBuild it.");
  s1.say(10);
  const s2 = w.session(W2);
  s2.title("w2");
  s2.peer(6, M1, "Unit: BUSY-1   Kind: build\nBuild it.");
  s2.say(30);
  a.say(35);

  // 25 minutes after w1's last call: still live.
  let sc = w.collect({ now: at(35) });
  assert.equal(sc.sessions.find((s) => s.id === W1).state, "live");
  assert.equal(w.unit(sc, "IDLE-1").status, "building");

  // 31 minutes after: idle, and the master being live does not keep its unit building.
  s2.say(40);
  a.say(41);
  sc = w.collect({ now: at(41) });
  const r1 = sc.sessions.find((s) => s.id === W1);
  assert.equal(r1.state, "idle");
  assert.equal(r1.idle, true);
  assert.equal(r1.live, false);
  assert.equal(sc.sessions.find((s) => s.id === W2).state, "live");
  const u = w.unit(sc, "IDLE-1");
  assert.equal(u.status, "paused");
  assert.equal(u.paused_stage, "building");
  assert.match(u.evidence[0], /gone idle/);
  assert.equal(w.unit(sc, "BUSY-1").status, "building");
  assert.equal(G.eta(u, sc.estimate.items[u.id], at(41), hhmm).text, "paused");

  // Everyone quiet for over 30 minutes: no live machine adds capacity.
  sc = w.collect({ now: at(80) });
  assert.deepEqual(sc.restart.live_machines, []);
  assert.equal(sc.restart.live_sessions, 0);
  assert.equal(w.unit(sc, "BUSY-1").status, "paused");
  assert.deepEqual(sc.estimate.live_machines, []);
  assert.equal(sc.estimate.scheduled, 0);
  assert.equal(sc.estimate.finish_low, null);
});

test("idle cutoff: a running subagent's calls keep its parent live; idle_after_min 0 turns it off", () => {
  const w = new World();
  const a = w.session(M1);
  a.title("master");
  a.human(0, "Run LONG-1");
  a.agent(1, { type: "build", desc: "Build LONG-1", prompt: "Unit: LONG-1\nKind: build", agentId: "l1", async: true });
  a.say(5);
  const sub = w.sub(M1, "l1", { agentType: "build", description: "Build LONG-1" });
  sub.say(60);
  let sc = w.collect({ now: at(70) });
  assert.equal(sc.sessions.find((s) => s.id === M1).live, true, "subagent called 10 minutes ago");
  assert.equal(w.unit(sc, "LONG-1").status, "building");
  sc = w.collect({ now: at(120) });
  assert.equal(sc.sessions.find((s) => s.id === M1).idle, true);
  assert.equal(w.unit(sc, "LONG-1").status, "paused");
  w.writeConfig({ idle_after_min: 0 });
  sc = w.collect({ now: at(600) });
  assert.equal(sc.sessions.find((s) => s.id === M1).live, true);
  assert.equal(w.unit(sc, "LONG-1").status, "building");
});

const iso = (min) => new Date(at(min)).toISOString();

test("last call includes subagents: a main session waiting on its build is not shown as stale", () => {
  const w = new World();
  const a = w.session(M1);
  a.human(0, "Run LONG-1");
  a.agent(1, { type: "build", desc: "Build LONG-1", prompt: "Unit: LONG-1\nKind: build", agentId: "l1", async: true });
  a.say(2);
  w.sub(M1, "l1", { agentType: "build" }).say(60);
  const sc = w.collect({ now: at(61) });
  const row = sc.sessions.find((s) => s.id === M1);
  assert.equal(row.last_call_at, iso(60));
  assert.equal(row.active, true);
});

test("idle cutoff: files changing in a running subagent's worktree keep its session live", () => {
  const w = new World();
  const tree = path.join(w.tmp, "tree");
  w.git("worktree", "add", "-q", "-b", "worktree-agent-l1", tree);
  const a = w.session(M1);
  a.human(0, "Run LONG-1");
  a.agent(1, { type: "build", desc: "Build LONG-1", prompt: "Unit: LONG-1\nKind: build", agentId: "l1", async: true });
  const meta = { agentType: "build", worktreePath: tree };
  w.sub(M1, "l1", meta).say(5);
  const touch = (name, min) => { const f = path.join(tree, name); fs.writeFileSync(f, "x"); fs.utimesSync(f, new Date(at(min)), new Date(at(min))); };
  touch("with space.txt", 55);
  const row = (sc) => sc.sessions.find((s) => s.id === M1);
  let sc = w.collect({ now: at(60) });
  assert.equal(row(sc).live, true, "a file changed 5 minutes ago");
  assert.equal(row(sc).files_at, iso(55));
  assert.equal(row(sc).last_call_at, iso(5), "a file change is not a call");
  assert.equal(w.unit(sc, "LONG-1").status, "building");
  sc = w.collect({ now: at(90) });
  assert.equal(row(sc).idle, true, "no file change for 35 minutes");
  // A finished subagent's worktree is not looked at.
  w.sub(M1, "l1", { ...meta, finished: true });
  sc = w.collect({ now: at(60) });
  assert.equal(row(sc).files_at, null);
  assert.equal(row(sc).idle, true);
});
