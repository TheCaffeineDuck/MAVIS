"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Q = require("../plugins/mavis/lib/queue");

const cfg = { classes: ["product", "audit", "harness"] };
const fixture = () => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "queue.json"), "utf8"));

test("fixture queue is valid and keeps the required shape", () => {
  const q = fixture();
  assert.deepEqual(Q.validate(q), []);
  for (const it of q.items) {
    for (const k of ["id", "title", "class", "machine", "status", "origin", "added_at", "started_at", "merged_at", "live_at", "checkpoint", "rounds"]) assert.ok(k in it, k);
    assert.deepEqual(Object.keys(it.rounds), ["review", "fix", "doc", "merge"]);
  }
});

test("add places items and fills the documented fields", () => {
  const q = Q.newQueue("r1", "2026-11-25T06:00:00Z");
  Q.addItem(q, { id: "a", title: "A", class: "product" }, cfg);
  Q.addItem(q, { id: "b", title: "B", class: "audit", pos: { top: true } }, cfg);
  Q.addItem(q, { id: "c", title: "C", class: "harness", pos: { after: "b" }, origin: "owner", machine: "PC" }, cfg);
  assert.deepEqual(q.items.map((x) => x.id), ["b", "c", "a"]);
  const c = q.items[1];
  assert.equal(c.status, "queued"); assert.equal(c.origin, "owner"); assert.equal(c.machine, "PC");
  assert.equal(c.started_at, null); assert.equal(c.merged_at, null); assert.equal(c.live_at, null); assert.equal(c.checkpoint, null);
  assert.deepEqual(c.rounds, { review: 0, fix: 0, doc: 0, merge: 0 });
  assert.throws(() => Q.addItem(q, { id: "a", title: "dup", class: "product" }, cfg), /already exists/);
  assert.throws(() => Q.addItem(q, { id: "z", title: "Z", class: "nope" }, cfg), /not in config classes/);
  assert.throws(() => Q.addItem(q, { id: "z", title: "Z", class: "product", origin: "bot" }, cfg), /origin/);
  assert.deepEqual(Q.validate(q), []);
});

test("move reorders without losing items", () => {
  const q = Q.newQueue("r1");
  for (const id of ["a", "b", "c", "d"]) Q.addItem(q, { id, title: id, class: "product" }, cfg);
  Q.moveItem(q, "d", { top: true });
  assert.deepEqual(q.items.map((x) => x.id), ["d", "a", "b", "c"]);
  Q.moveItem(q, "d", { after: "b" });
  assert.deepEqual(q.items.map((x) => x.id), ["a", "b", "d", "c"]);
  Q.moveItem(q, "a", {});
  assert.deepEqual(q.items.map((x) => x.id), ["b", "d", "c", "a"]);
  Q.moveItem(q, "a", { index: 1 });
  assert.deepEqual(q.items.map((x) => x.id), ["b", "a", "d", "c"]);
  assert.throws(() => Q.moveItem(q, "a", { before: "zzz" }), /no item/);
  assert.equal(q.items.length, 4);
});

test("status changes stamp times once; rounds take N, +N, -N", () => {
  const q = Q.newQueue("r1");
  Q.addItem(q, { id: "a", title: "A", class: "product" }, cfg);
  Q.updateItem(q, "a", { status: "building", at: "2026-11-25T07:00:00Z" }, cfg);
  Q.updateItem(q, "a", { status: "review", at: "2026-11-25T07:30:00Z" }, cfg);
  let a = q.items[0];
  assert.equal(a.started_at, "2026-11-25T07:00:00.000Z");
  Q.updateItem(q, "a", { review: "+1" }, cfg);
  Q.updateItem(q, "a", { review: "+1", fix: "3" }, cfg);
  Q.updateItem(q, "a", { fix: "-5" }, cfg);
  // On a listener item, N sets the count outright and +N / -N adjust the derived count.
  assert.deepEqual(a.rounds, { review: 0, fix: 3, doc: 0, merge: 0 });
  assert.deepEqual(a.rounds_adjust, { review: 2, fix: -5 });
  assert.ok(a.overrides.includes("rounds.fix"));
  assert.ok(a.overrides.includes("status"));
  Q.updateItem(q, "a", { status: "live", at: "2026-11-25T09:00:00Z" }, cfg);
  assert.equal(a.merged_at, "2026-11-25T09:00:00.000Z");
  assert.equal(a.live_at, "2026-11-25T09:00:00.000Z");
  Q.updateItem(q, "a", { merged_at: "2026-11-25T08:45:00Z", checkpoint: "c1", machine: "null" }, cfg);
  assert.equal(a.merged_at, "2026-11-25T08:45:00.000Z");
  assert.equal(a.checkpoint, "c1");
  assert.equal(a.machine, null);
  assert.throws(() => Q.updateItem(q, "a", { status: "finished" }, cfg), /status/);
  assert.throws(() => Q.updateItem(q, "a", { review: "lots" }, cfg), /review/);
  assert.throws(() => Q.updateItem(q, "a", { started_at: "yesterday" }, cfg), /ISO/);
});

test("sessions, meter and checkpoints", () => {
  const q = Q.newQueue("r1");
  Q.registerSession(q, { id: "abc-123", role: "master", machine: "PC", at: "2026-11-25T06:00:00Z" });
  Q.registerSession(q, { id: "def-456", role: "worker", machine: "build-mac" });
  assert.throws(() => Q.registerSession(q, { id: "x", role: "boss" }), /role/);
  assert.throws(() => Q.registerSession(q, { role: "worker" }), /session id/);
  Q.retireSession(q, "def", "2026-11-25T10:00:00Z");
  assert.equal(q.sessions[1].retired_at, "2026-11-25T10:00:00.000Z");
  Q.registerSession(q, { id: "def-456", role: "worker" }); // re-register revives
  assert.equal(q.sessions[1].retired_at, null);
  assert.equal(q.sessions.length, 2);
  Q.addMeter(q, "61.5");
  assert.equal(q.meter[0].weekly_pct, 61.5);
  assert.throws(() => Q.addMeter(q, "lots"), /number/);

  Q.addItem(q, { id: "a", title: "A", class: "product", status: "merged", at: "2026-11-25T07:00:00Z" }, cfg);
  Q.addItem(q, { id: "b", title: "B", class: "product" }, cfg);
  Q.addCheckpoint(q, "c1", "2026-11-25T08:00:00Z");
  assert.equal(q.items[0].checkpoint, "c1");
  assert.equal(q.items[1].checkpoint, null);
  assert.throws(() => Q.addCheckpoint(q, "c1"), /already/);
  assert.deepEqual(Q.validate(q), []);
});

test("mutate writes atomically under a lock and refuses with no run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-q-"));
  const file = path.join(dir, "queue.json"), lock = path.join(dir, "queue.lock");
  assert.throws(() => Q.mutate(file, lock, () => {}), /no run started/);
  Q.writeQueue(file, Q.newQueue("r1"));
  Q.mutate(file, lock, (q) => Q.addItem(q, { id: "a", title: "A", class: "product" }, cfg));
  assert.equal(Q.readQueue(file).items.length, 1);
  assert.ok(!fs.existsSync(lock));
  // A stale lock (older than 30s) is broken.
  fs.writeFileSync(lock, "999999");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  Q.mutate(file, lock, (q) => Q.addItem(q, { id: "b", title: "B", class: "product" }, cfg));
  assert.equal(Q.readQueue(file).items.length, 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["queue.json"]);
});
