"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { World, at, BASE } = require("./helpers/world");

// A master that starts one worker, which makes a call and then goes quiet.
function setup() {
  const w = new World();
  const m = w.session("aaaaaaaa-0000-4000-8000-000000000001");
  const k = w.session("bbbbbbbb-0000-4000-8000-000000000002").title("Cart worker");
  m.human(0, "run it");
  m.start(1, { title: "Cart worker", prompt: "Unit: CART-1", local: "local_00000000-0000-4000-8000-00000000000b" });
  k.say(2);
  return { w, m, k };
}
const unpicked = (w, min) => w.collect({ now: BASE + min * 60000 }).unpicked;

test("a master message with no call for 5 minutes is listed with its send time", () => {
  const { w, m } = setup();
  m.send(10, "local_00000000-0000-4000-8000-00000000000b", "CART-1: please fix");
  m.say(12);
  assert.deepEqual(unpicked(w, 14), []);
  const u = unpicked(w, 15);
  assert.equal(u.length, 1);
  assert.equal(u[0].session, "Cart worker");
  assert.equal(u[0].sent_at, at(10));
});

test("a call by the worker clears it", () => {
  const { w, m, k } = setup();
  m.send(10, "local_00000000-0000-4000-8000-00000000000b", "CART-1: please fix");
  k.say(11);
  assert.deepEqual(unpicked(w, 30), []);
});

test("an owner message to a worker counts; one to the master does not", () => {
  const { w, m, k } = setup();
  m.human(8, "status?");
  k.human(10, "also check totals");
  const u = unpicked(w, 20);
  assert.deepEqual(u.map((x) => [x.session, x.sent_at]), [["Cart worker", at(10)]]);
});

test("a subagent's calls do not count as the worker picking it up", () => {
  const { w, k } = setup();
  k.human(10, "also check totals");
  w.sub("bbbbbbbb-0000-4000-8000-000000000002", "s9").say(12);
  assert.equal(unpicked(w, 20).length, 1);
});
