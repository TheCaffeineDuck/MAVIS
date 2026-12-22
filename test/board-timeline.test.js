"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../plugins/mavis/board/groups");

const H = 3600000;
const now = new Date(2026, 11, 22, 18, 30).getTime();
const iso = (t) => new Date(t).toISOString();
const landed = (id, t, extra) => ({ id, status: "merged", merged_at: t == null ? null : iso(t), ...extra });

test("timeline counts each landing once, in its bucket", () => {
  const items = [landed("A", now - 5 * H), landed("B", now - 5 * H + 1000), landed("C", now - 60000),
    { id: "D", status: "done", done_at: iso(now - 2 * H) }, { id: "E", status: "building", started_at: iso(now - H) }];
  const t = G.timeline(items, iso(now - 6 * H), null, now);
  assert.equal(t.landed, 4);
  assert.equal(t.bars.reduce((n, b) => n + b.ids.length, 0), 4);
  for (const b of t.bars) for (const id of b.ids) {
    const at = G.landedMs(items.find((x) => x.id === id));
    assert.ok(at >= b.from && at < b.to, `${id} is outside its bar`);
  }
  assert.equal(t.last, now - 60000);
  assert.ok(t.bars.length <= 72);
  assert.ok(t.bars.at(-1).from <= now && t.bars.at(-1).to > now);
  assert.equal(t.finish, null);
});

test("timeline keeps landings from before the stated start and reports those without a time", () => {
  const t = G.timeline([landed("A", now - 30 * H), landed("B", null)], iso(now - 3 * H), null, now);
  assert.ok(t.from <= now - 30 * H);
  assert.equal(t.landed, 1);
  assert.equal(t.undated, 1);
});

test("timeline gives the future at most half of the width", () => {
  const near = G.timeline([], iso(now - 10 * H), { finish_low: iso(now + H), finish_high: iso(now + 4 * H) }, now);
  assert.equal(near.to, now + 4 * H);
  assert.equal(near.clipped, false);
  const far = G.timeline([], iso(now - 10 * H), { finish_low: iso(now + 90 * H), finish_high: iso(now + 99 * H) }, now);
  assert.equal(far.clipped, true);
  assert.ok(far.to - now <= now - far.from);
});

test("timeline is absent when the run has no past, and holds up over months", () => {
  assert.equal(G.timeline([], null, null, now), null);
  assert.equal(G.timeline([], iso(now + H), null, now), null);
  const long = G.timeline([landed("A", now - 400 * 24 * H)], iso(now - H), null, now);
  assert.ok(long.bars.length <= 73);
  assert.equal(long.bars[0].ids.length, 1);
});

test("pace compares time so far with the usual time", () => {
  const est = { unit_low_min: 60, unit_high_min: 120 };
  assert.deepEqual(G.pace(30, est), { fill: 0.25, usual: 0.5, over: false });
  assert.deepEqual(G.pace(240, est), { fill: 1, usual: 0.25, over: true });
  assert.equal(G.pace(null, est), null);
  assert.equal(G.pace(30, { waiting_for: "mac" }), null);
});
