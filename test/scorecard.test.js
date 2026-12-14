"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { estimate, quantile } = require("../plugins/mavis/lib/estimate");
const { computeScorecard } = require("../plugins/mavis/lib/scorecard");
const { merge, DEFAULTS } = require("../plugins/mavis/lib/config");
const T = require("../plugins/mavis/lib/tally");

const FIX = path.join(__dirname, "fixtures");
const cfg = () => { const c = merge(DEFAULTS, JSON.parse(fs.readFileSync(path.join(FIX, "config.json"), "utf8"))); return c; };
const queue = () => JSON.parse(fs.readFileSync(path.join(FIX, "queue.json"), "utf8"));
const NOW = Date.parse("2026-11-25T10:00:00Z");
const iso = (s) => new Date(s).toISOString();

function pcTally(q) {
  const dirs = [path.join(FIX, "projects", "C--work-demo"), path.join(FIX, "projects", "C--work-demo--claude-worktrees-unit-2")];
  return { machine: "PC", sessions: T.report(new T.Tally().scan(dirs), { since: Date.parse(q.started_at), withCalls: true }) };
}

test("quantile interpolates", () => {
  assert.equal(quantile([30, 40, 60], 0.5), 40);
  assert.equal(quantile([30, 40, 60], 0.75), 50);
  assert.equal(quantile([10], 0.75), 10);
  assert.equal(quantile([], 0.5), null);
});

test("estimate: fallback pace under 3 landed, median..p75 after, spread over slots", () => {
  const e = estimate(queue().items, cfg(), NOW);
  assert.equal(e.remaining, 4); // P-3 building + P-4, A-4, H-1 queued
  // product has 2 landed -> fallback 90 min
  assert.equal(e.items["P-4"].basis, "fallback");
  assert.equal(e.items["P-4"].unit_low_min, 90);
  // P-3 started 09:30 on PC -> ends 11:00, P-4 takes the other PC slot -> 11:30
  assert.equal(e.items["P-3"].eta_low, iso("2026-11-25T11:00:00Z"));
  assert.equal(e.items["P-4"].eta_low, iso("2026-11-25T11:30:00Z"));
  assert.equal(e.items["P-4"].machine, "PC");
  // audit has 3 landed (30, 60, 40 min) -> median 40, upper quartile 50
  assert.equal(e.items["A-4"].basis, "class");
  assert.equal(e.items["A-4"].eta_low, iso("2026-11-25T10:40:00Z"));
  assert.equal(e.items["A-4"].eta_high, iso("2026-11-25T10:50:00Z"));
  // H-1 has no machine: goes to whichever slot frees first (build-mac after A-4)
  assert.equal(e.items["H-1"].machine, "build-mac");
  assert.equal(e.items["H-1"].eta_low, iso("2026-11-25T11:00:00Z"));
  assert.equal(e.items["H-1"].eta_high, iso("2026-11-25T11:10:00Z"));
  assert.equal(e.finish_low, iso("2026-11-25T11:30:00Z"));
  assert.equal(e.finish_high, iso("2026-11-25T11:30:00Z"));
});

test("estimate: more slots finish sooner; machine-specific history wins at 3 units", () => {
  const c = cfg();
  const items = [];
  for (let i = 0; i < 3; i++) items.push({ id: "d" + i, class: "audit", machine: "build-mac", status: "merged", started_at: "2026-11-25T06:00:00Z", merged_at: new Date(Date.parse("2026-11-25T06:00:00Z") + (100 + i * 10) * 60000).toISOString() });
  items.push({ id: "pc", class: "audit", machine: "PC", status: "merged", started_at: "2026-11-25T06:00:00Z", merged_at: "2026-11-25T06:10:00Z" });
  for (let i = 0; i < 4; i++) items.push({ id: "q" + i, class: "audit", machine: "build-mac", status: "queued" });
  const one = estimate(items, c, NOW);
  assert.equal(one.items.q0.basis, "machine");
  assert.equal(one.items.q0.unit_low_min, 110); // median of 100,110,120 on build-mac
  assert.equal(one.finish_low, iso(NOW + 4 * 110 * 60000));
  c.machines["build-mac"].slots = 2;
  const two = estimate(items, c, NOW);
  assert.equal(two.finish_low, iso(NOW + 2 * 110 * 60000));
});

test("scorecard: shares, rounds, wakes, sessions and tripwires", () => {
  const q = queue();
  const sc = computeScorecard({ cfg: cfg(), queue: q, tallies: [pcTally(q), { machine: "build-mac", sessions: [] }], now: NOW });
  assert.equal(sc.landed, 5);
  assert.deepEqual(sc.landed_by_class, { product: 2, audit: 3, harness: 0 });
  assert.equal(sc.product_share, 0.4);
  assert.equal(sc.rounds_per_unit, 2);
  assert.equal(sc.master_wakes, 2);
  assert.equal(sc.master_wakes_per_unit, 0.4);
  assert.equal(sc.meter.weekly_pct, 72);

  const master = sc.sessions.find((s) => s.role === "master");
  assert.equal(master.transcript, "11111111-aaaa-4000-8000-000000000001");
  assert.equal(master.ctx_current, 323001);
  const w = sc.sessions.find((s) => s.id === "22222222-bbbb");
  assert.equal(w.ctx_max, 170005);
  assert.equal(w.subagents, 2);
  const missing = sc.sessions.find((s) => s.id === "99999999");
  assert.equal(missing.found, false);
  const unreg = sc.sessions.find((s) => s.role === "unregistered");
  assert.ok(unreg.id.startsWith("33333333"));

  assert.equal(sc.tokens.calls, 11);
  assert.equal(sc.tokens.output, 900 + 3000 + 110 + 1000);
  assert.equal(sc.tokens_per_landed_unit, Math.round(sc.tokens.tokens / 5));

  const trip = Object.fromEntries(sc.tripwires.map((t) => [t.id, t]));
  assert.equal(trip.master_context.crossed, true);
  assert.equal(trip.worker_context.crossed, false); // current 95k, though its largest was 170k
  assert.equal(trip.weekly_meter.crossed, true);
  assert.equal(trip.product_share.crossed, false); // c1 67%, c2 0%
  assert.deepEqual(sc.tripwires_crossed.sort(), ["master_context", "weekly_meter"]);
  assert.deepEqual(sc.checkpoints.map((c) => c.id), ["c1", "c2", "(open)"]);
});

test("scorecard: product share under target two checkpoints running, tokens per unit over limit", () => {
  const q = queue();
  // Windows by merge time: k1 = A-1 (0%), k0 = P-1 + P-2 (100%), k2 = A-2 + A-3 (0%). Only the last one is under.
  q.checkpoints = [{ id: "k1", at: "2026-11-25T07:05:00.000Z" }, { id: "k0", at: "2026-11-25T08:45:00.000Z" }, { id: "k2", at: "2026-11-25T09:45:00.000Z" }];
  const sc = computeScorecard({ cfg: cfg(), queue: q, tallies: [pcTally(q)], now: NOW });
  const trip = Object.fromEntries(sc.tripwires.map((t) => [t.id, t]));
  assert.deepEqual(sc.checkpoints.filter((c) => c.closed).map((c) => [c.id, c.product_share]), [["k1", 0], ["k0", 1], ["k2", 0]]);
  assert.equal(trip.product_share.crossed, false);

  // P-2 and P-1 merge early, each in its own early window. Now k1 and k2 are the last two, both 0%.
  q.items.find((x) => x.id === "P-2").merged_at = "2026-11-25T06:40:00.000Z";
  q.items.find((x) => x.id === "P-1").merged_at = "2026-11-25T06:50:00.000Z";
  q.checkpoints = [{ id: "k3", at: "2026-11-25T06:45:00.000Z" }, { id: "k0", at: "2026-11-25T06:55:00.000Z" }, { id: "k1", at: "2026-11-25T07:05:00.000Z" }, { id: "k2", at: "2026-11-25T09:45:00.000Z" }];
  const sc2 = computeScorecard({ cfg: cfg(), queue: q, tallies: [pcTally(q)], now: NOW });
  const ids = sc2.checkpoints.filter((c) => c.closed).map((c) => c.id);
  assert.deepEqual(ids.slice(-2), ["k1", "k2"]);
  assert.equal(sc2.tripwires.find((t) => t.id === "product_share").crossed, true);

  // Explicit checkpoint marks: tokens in the window over the 100k limit.
  const q3 = queue();
  q3.checkpoints = [{ id: "k1", at: "2026-11-25T07:15:00.000Z" }];
  for (const it of q3.items) it.checkpoint = null;
  const sc3 = computeScorecard({ cfg: cfg(), queue: q3, tallies: [pcTally(q3)], now: NOW });
  const k1 = sc3.checkpoints.find((c) => c.id === "k1");
  assert.equal(k1.landed, 2); // A-1 07:00 and P-1 07:10
  assert.ok(k1.tokens > 100000);
  // open window has 3 landed (P-2, A-2, A-3), so it is current
  assert.equal(sc3.current_checkpoint, "(open)");
  const open = sc3.checkpoints.find((c) => c.id === "(open)");
  assert.equal(sc3.tripwires.find((t) => t.id === "tokens_per_unit").crossed, open.tokens_per_unit > 100000);
});

test("scorecard: a worker over its context limit is flagged; a retired one is not", () => {
  const q = queue();
  const c = cfg();
  c.tripwires.worker_context = 90000;
  let sc = computeScorecard({ cfg: c, queue: q, tallies: [pcTally(q)], now: NOW });
  assert.equal(sc.tripwires.find((t) => t.id === "worker_context").crossed, true);
  q.sessions[1].retired_at = "2026-11-25T09:00:00.000Z";
  sc = computeScorecard({ cfg: c, queue: q, tallies: [pcTally(q)], now: NOW });
  assert.equal(sc.tripwires.find((t) => t.id === "worker_context").crossed, false);
});

// Units land in the checkpoint whose window holds their merged_at, live or not. A deploy label on
// the unit (here "2026", read from "checkpoint 2026-11-25-1 [deploy]") never moves it.
test("scorecard: units merged inside a window and deployed at its close count in that window", () => {
  const q = queue();
  q.checkpoints = [{ id: "cp-1", at: "2026-11-25T09:00:00.000Z" }, { id: "cp-2", at: "2026-11-25T09:50:00.000Z" }];
  for (const id of ["P-1", "P-2", "A-1"]) {
    const it = q.items.find((x) => x.id === id);
    it.status = "live"; it.live_at = "2026-11-25T09:00:00.000Z"; it.checkpoint = "2026";
  }
  const c = cfg(); c.tripwires.tokens_per_unit = 1;
  const sc = computeScorecard({ cfg: c, queue: q, tallies: [pcTally(q)], now: NOW });
  const w = Object.fromEntries(sc.checkpoints.map((x) => [x.id, x]));
  // A-1 07:00, P-1 07:10, P-2 08:30 (all live at cp-1's deploy) and A-2, merged right at the close.
  assert.equal(w["cp-1"].landed, 4);
  assert.equal(w["cp-1"].tokens_per_unit, Math.round(w["cp-1"].tokens / 4));
  assert.equal(w["cp-1"].product_share, 0.5);
  assert.equal(w["cp-2"].landed, 1); // A-3 09:40
  assert.equal(sc.checkpoints.reduce((a, x) => a + x.landed, 0), sc.landed);
});

test("scorecard: a unit merged in one window and deployed in the next counts where it merged", () => {
  const q = queue();
  q.checkpoints = [{ id: "cp-1", at: "2026-11-25T08:45:00.000Z" }, { id: "cp-2", at: "2026-11-25T09:50:00.000Z" }];
  // P-2 merged 08:30 (cp-1), went live 09:00 in cp-2's deploy and carries cp-2's label.
  const p2 = q.items.find((x) => x.id === "P-2");
  p2.checkpoint = "cp-2"; p2.live_at = "2026-11-25T09:40:00.000Z";
  const c = cfg(); c.tripwires.tokens_per_unit = 1;
  const sc = computeScorecard({ cfg: c, queue: q, tallies: [pcTally(q)], now: NOW });
  const w = Object.fromEntries(sc.checkpoints.map((x) => [x.id, x]));
  assert.deepEqual([w["cp-1"].landed, w["cp-2"].landed, w["(open)"].landed], [3, 2, 0]);
  assert.equal(w["cp-1"].product_share, 2 / 3);
  assert.equal(w["cp-2"].product_share, 0);
  assert.equal(sc.checkpoints.reduce((a, x) => a + x.landed, 0), sc.landed);
  // The tokens-per-unit tripwire reads the corrected figure for the current (last closed) window.
  const trip = sc.tripwires.find((t) => t.id === "tokens_per_unit");
  assert.equal(sc.current_checkpoint, "cp-2");
  assert.equal(trip.value, w["cp-2"].tokens_per_unit);
  assert.equal(trip.value, Math.round(w["cp-2"].tokens / 2));
});

test("scorecard: without marks, a deploy label closes at its deploy and units still count by merge time", () => {
  const q = queue();
  // c1 ships at P-2's deploy (09:00); A-2 merged 09:00 with label c2 still counts in c1.
  const sc = computeScorecard({ cfg: cfg(), queue: q, tallies: [pcTally(q)], now: NOW });
  const w = Object.fromEntries(sc.checkpoints.map((x) => [x.id, x]));
  assert.equal(w.c1.to, "2026-11-25T09:00:00.000Z");
  assert.equal(w.c1.landed, 4);
  assert.equal(w.c2.landed, 1);
  assert.equal(sc.checkpoints.reduce((a, x) => a + x.landed, 0), sc.landed);
});

test("estimate: units with no machine are spread across live machines and marked any", () => {
  const G = require("../plugins/mavis/board/groups");
  const c = merge(DEFAULTS, { machines: { PC: { slots: 2 }, MAC: { slots: 1 } }, default_pace_min: 60 });
  const items = ["U1", "U2", "U3", "U4", "U5", "U6"].map((id) => ({ id, class: "product", status: "queued", machine: null }));
  items.push({ id: "P1", class: "product", status: "queued", machine: "PC" });
  let e = estimate(items, c, NOW, ["PC", "MAC"]);
  const on = (m) => items.filter((it) => !it.machine && e.items[it.id].machine === m).length;
  assert.ok(on("MAC") >= 2, `MAC takes its share: ${on("MAC")}`);
  assert.ok(on("PC") >= 3, `PC takes its share: ${on("PC")}`);
  for (const it of items) assert.equal(e.items[it.id].any, !it.machine, it.id);
  // First wave fills every live slot at once rather than queueing behind PC.
  assert.deepEqual(["U1", "U2", "U3"].map((id) => e.items[id].remaining_low_min), [60, 60, 60]);
  assert.deepEqual(G.machine(items[0], e.items.U1), { text: "any", title: `no machine in the plan; estimated on ${e.items.U1.machine}` });
  assert.equal(G.machine(items[6], e.items.P1).text, "PC");
  // Only live machines take them.
  e = estimate(items, c, NOW, ["PC"]);
  assert.ok(items.every((it) => e.items[it.id].machine === "PC"));
});
