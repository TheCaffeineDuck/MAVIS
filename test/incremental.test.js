"use strict";
// Each board pass reads only what changed: transcripts by size and mtime, git by moved refs.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { World } = require("./helpers/world");
const { Tally, report } = require("../plugins/mavis/lib/tally");
const { GitCache, snapshot } = require("../plugins/mavis/lib/git");

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";

test("tally scan: later scans skip cold sessions and read only new lines", () => {
  const w = new World();
  const a = w.session(A); a.title("a"); a.say(1);
  const b = w.session(B); b.title("b"); b.say(1);
  // Session b went quiet two days ago.
  const old = new Date(Date.now() - 2 * 86400000);
  fs.utimesSync(b.file, old, old);
  const since = Date.now() - 86400000;
  const t = new Tally();
  let s = t.scan([w.dir], since);
  assert.equal(t.lastScan.full, true);
  assert.equal(s.length, 1, "only the warm session is in the window");
  a.say(2); a.say(3);
  s = t.scan([w.dir], since);
  assert.equal(t.lastScan.full, false);
  assert.equal(t.lastScan.skipped, 1, "the cold session is not opened");
  assert.equal(report(s, { withCalls: true }).find((x) => x.id === A).calls.length, 3, "new lines are read");
  // A cold session that wakes up is picked up on the next scan.
  b.say(4);
  s = t.scan([w.dir], since);
  assert.equal(s.length, 2);
});

test("git snapshot: unchanged refs reuse the last read; new commits are read on their own", () => {
  const w = new World();
  const cfg = { branches: {}, live: null };
  const c = new GitCache(w.root);
  const s1 = c.get(cfg, 0);
  assert.equal(s1.incremental, "full");
  assert.equal(c.get(cfg, 0).incremental, "refs unchanged");
  w.branch("feat-1");
  w.commit(5, "feat");
  w.checkout("main");
  w.merge(6, "feat-1");
  const s3 = c.get(cfg, 0);
  assert.match(s3.incremental, /^new commits only/);
  // Same answer as reading everything again.
  const fresh = snapshot(w.root, cfg, 0, null);
  assert.deepEqual([...s3.graph.keys()].sort(), [...fresh.graph.keys()].sort());
  assert.deepEqual([...s3.mainIdx.idx.entries()].sort(), [...fresh.mainIdx.idx.entries()].sort());
  assert.deepEqual(s3.refs, fresh.refs);
});
