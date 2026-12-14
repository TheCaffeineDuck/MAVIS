"use strict";
// Listener tests: real-format transcripts and a real git repo in a temp folder, read through
// collectSync exactly as the board and the CLI read them.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { World, at } = require("./helpers/world");
const { makeIdFinder, unitForBranch, kindOf } = require("../plugins/mavis/lib/listen");

const MASTER = "aaaaaaaa-0000-4000-8000-000000000001";
const W1 = "bbbbbbbb-0000-4000-8000-000000000002";

test("id finder: label, known id, pattern only where a unit name sits", () => {
  const P = "(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+)(?![A-Za-z0-9_]|-[A-Za-z0-9])";
  const find = makeIdFinder(new Set(["PAY-1"]), P);
  assert.deepEqual(find("Unit: AUTH-FIX\nKind: build", ["x"]), { id: "AUTH-FIX", how: "label" });
  assert.deepEqual(find("", ["Review PAY-1 again"]), { id: "PAY-1", how: "known" });
  assert.deepEqual(find("", ["Build BIBLE-PROP-COPY"]), { id: "BIBLE-PROP-COPY", how: "pattern" });
  assert.deepEqual(find("", ["Master → mac-w2: BUILD unit LIB-REV (product)"]), { id: "LIB-REV", how: "pattern" });
  assert.deepEqual(find("", ["POLL-RECON: 900k calls"]), { id: "POLL-RECON", how: "pattern" });
  assert.equal(find("", ["product: rule S-3106 and NEW-D"]), null);
  assert.equal(find("", ["Research Q4 NEW-1 framing"]), null);
  assert.equal(unitForBranch("run/pay-1-fix1", ["PAY-1", "PAY-10"]), "PAY-1");
  assert.equal(kindOf("Kind: fix round"), "fix");
  assert.equal(kindOf("Review PAY-1", "PAY-1"), "review");
});

test("subagents only, no config: units from descriptions, statuses from git", () => {
  const w = new World();
  const m = w.session(MASTER);
  m.title("main");
  m.human(0, "Add dark mode and write the changelog");
  m.agent(1, { type: "general-purpose", desc: "Add dark mode", prompt: "Add a dark mode toggle.", agentId: "a1", async: true });
  m.agent(2, { type: "general-purpose", desc: "Write changelog", prompt: "Write CHANGELOG.md.", agentId: "a2", async: true });
  m.agent(3, { type: "Explore", desc: "Find the theme file", prompt: "Where is the theme?", agentId: "a3" });
  // The changelog subagent finishes; it made no branch, so the unit is done.
  m.notify(20, "a2");
  m.say(30);
  const sc = w.collect();
  const ids = sc.items.map((x) => x.id).sort();
  assert.deepEqual(ids, ["Add dark mode", "Write changelog"]);
  for (const it of sc.items) {
    assert.equal(it.identified_by, "description");
    assert.ok(it.started_at);
  }
  assert.equal(w.unit(sc, "Add dark mode").status, "building");
  assert.equal(w.unit(sc, "Write changelog").status, "done");
  assert.equal(w.unit(sc, "Write changelog").done_at, at(20));
  // The read-only Explore subagent is session activity, not a unit.
  assert.ok(sc.activity.some((a) => /Find the theme file/.test(a.what)));
  assert.equal(sc.config_found, false);
});

test("subagents with unit ids: building, review, merged into main, base commits ignored", () => {
  const w = new World();
  const m = w.session(MASTER);
  m.title("main");
  m.human(0, "Fix AUTH-FIX first, then PAY-1");
  m.agent(1, { type: "build", desc: "Build AUTH-FIX", prompt: "Unit: AUTH-FIX\nKind: build\nBranch: auth-fix", agentId: "b1" });
  m.agent(20, { type: "reviewer", desc: "Review AUTH-FIX", prompt: "Unit: AUTH-FIX\nKind: review", agentId: "r1" });
  m.agent(25, { type: "build", desc: "Build PAY-1", prompt: "Unit: PAY-1\nKind: build", agentId: "b2" });
  m.say(60);
  w.branch("auth-fix");
  w.commit(10, "auth fix");
  w.checkout("main");
  w.merge(30, "auth-fix");
  // PAY-1's branch is cut from main after the merge and has no commit of its own yet.
  w.branch("pay-1");
  w.checkout("main");
  const sc = w.collect();
  const a = w.unit(sc, "AUTH-FIX"), p = w.unit(sc, "PAY-1");
  assert.equal(a.status, "merged");
  assert.equal(a.merged_at, at(30));
  assert.equal(a.rounds.review, 1);
  assert.equal(a.origin, "owner");
  assert.equal(p.status, "building", "a branch cut from main is not merged work");
  assert.equal(p.merged_at, null);
});

test("worker sessions: start_session, host note, messages; worker reports are not dispatches", () => {
  const w = new World();
  w.writeConfig({ machines: { PC: { slots: 2 } }, local_machine: "PC" });
  const m = w.session(MASTER);
  m.title("Run master");
  m.start(0, { title: "w1 dispatcher", name: "w1", prompt: "You are worker w1.", local: "local_11111111-1111-4111-8111-111111111111" });
  m.hostNote(1, "local_11111111-1111-4111-8111-111111111111", W1, "w1 dispatcher");
  m.send(2, "local_11111111-1111-4111-8111-111111111111", "Unit: CART-2   Kind: build\nBuild the cart.");
  m.send(40, "local_11111111-1111-4111-8111-111111111111", "Unit: CART-2   Kind: review\nReview it.");
  m.say(70);
  const s = w.session(W1);
  s.title("w1 dispatcher");
  s.peer(2, MASTER, "Unit: CART-2   Kind: build\nBuild the cart.");
  s.agent(3, { type: "build", desc: "Build CART-2", prompt: "Unit: CART-2\nKind: build", agentId: "wb1" });
  s.send(35, MASTER, "CART-2 (w1): Kind: review requested? Build DONE on branch cart-2.");
  s.agent(41, { type: "reviewer", desc: "Review CART-2", prompt: "Unit: CART-2\nKind: review", agentId: "wr1" });
  s.send(60, MASTER, "CART-2 review: pass");
  m.peer(60, W1, "CART-2 review: pass");
  s.say(61);
  const sc = w.collect();
  const c = w.unit(sc, "CART-2");
  assert.ok(c, "unit found");
  assert.equal(c.status, "review");
  assert.deepEqual(c.rounds, { review: 1, fix: 0, doc: 0, merge: 0 });
  assert.equal(c.machine, "PC");
  const worker = sc.sessions.find((x) => x.id === W1);
  assert.equal(worker.role, "worker");
  assert.ok(sc.sessions.find((x) => x.id === MASTER).role === "master");
  assert.ok(sc.events.some((e) => /review: pass/.test(e.text || "")), "worker reply shows as an event");
});

test("worktree subagent: the worktree branch counts when there is nothing else", () => {
  const w = new World();
  const m = w.session(MASTER);
  m.title("main");
  m.agent(1, { type: "general-purpose", desc: "Build SEARCH-BOX", prompt: "Unit: SEARCH-BOX", agentId: "c0ffee", async: true });
  m.say(5);
  const sub = w.sub(MASTER, "c0ffee", { agentType: "general-purpose", description: "Build SEARCH-BOX", worktreeBranch: "worktree-agent-c0ffee" });
  sub.bash(2, "git commit -am 'search box'");
  sub.say(3);
  w.branch("worktree-agent-c0ffee");
  w.commit(3, "search box");
  w.checkout("main");
  w.merge(9, "worktree-agent-c0ffee");
  const sc = w.collect();
  const u = w.unit(sc, "SEARCH-BOX");
  assert.equal(u.status, "merged");
  assert.ok(u.branches.includes("worktree-agent-c0ffee"));
  assert.ok(u.tokens > 0, "subagent tokens are counted");
});

test("owner additions show as owner messages; owner-named units get origin owner", () => {
  const w = new World();
  const m = w.session(MASTER);
  m.title("main");
  m.agent(1, { type: "build", desc: "Build LIST-A", prompt: "Unit: LIST-A", agentId: "x1" });
  m.human(10, "Also add EXPORT-CSV: a CSV export on the report page.");
  m.agent(11, { type: "build", desc: "Build EXPORT-CSV", prompt: "Unit: EXPORT-CSV\nKind: build", agentId: "x2" });
  m.say(12);
  const sc = w.collect();
  assert.equal(w.unit(sc, "EXPORT-CSV").origin, "owner");
  assert.equal(w.unit(sc, "LIST-A").origin, "agent");
  assert.ok(sc.events.some((e) => e.kind === "owner" && /EXPORT-CSV/.test(e.text)));
});

test("overrides: a v0.2 override wins and is marked; rounds_adjust; v0.1 record is a floor", () => {
  const w = new World();
  const m = w.session(MASTER);
  m.title("main");
  m.agent(1, { type: "build", desc: "Build OV-1", prompt: "Unit: OV-1", agentId: "o1" });
  m.agent(2, { type: "build", desc: "Build OV-2", prompt: "Unit: OV-2", agentId: "o2" });
  m.agent(3, { type: "build", desc: "Build OV-3", prompt: "Unit: OV-3", agentId: "o3" });
  m.agent(4, { type: "reviewer", desc: "Review OV-1", prompt: "Unit: OV-1\nKind: review", agentId: "o4" });
  m.say(5);
  w.writeQueue({
    version: 2, run: "r", on_demand: true, started_at: null, sessions: [], checkpoints: [], meter: [],
    items: [
      { id: "OV-1", title: "First", class: "product", status: "cancelled", overrides: ["status", "title"], rounds: { review: 0, fix: 0, doc: 0, merge: 0 }, rounds_adjust: { review: 2 } },
      { id: "OV-2", title: "Second (old record)", class: "audit", status: "merged", merged_at: at(50), rounds: { review: 0, fix: 1, doc: 0, merge: 0 } },
      { id: "OV-3", title: "Third", class: "product", status: "cancelled", rounds: { review: 0, fix: 0, doc: 0, merge: 0 } },
      { id: "OV-4", title: "Added by hand", class: "product", status: "queued", overrides: ["title"], rounds: { review: 0, fix: 0, doc: 0, merge: 0 } },
    ],
  });
  const sc = w.collect();
  const o1 = w.unit(sc, "OV-1"), o2 = w.unit(sc, "OV-2"), o3 = w.unit(sc, "OV-3"), o4 = w.unit(sc, "OV-4");
  assert.equal(o1.status, "cancelled");
  assert.ok(o1.overrides.includes("status"));
  assert.equal(o1.title, "First");
  assert.equal(o1.rounds.review, 3, "1 derived review + 2 from rounds_adjust");
  assert.equal(o2.status, "merged", "v0.1 status is a floor over derived building");
  assert.equal(o2.class, "audit", "v0.1 class seeds");
  assert.equal(o2.rounds.fix, 1);
  assert.ok(o2.legacy);
  assert.equal(o3.status, "cancelled", "v0.1 cancelled wins");
  assert.equal(o4.status, "queued");
  // --no-overrides ignores the file.
  const raw = w.collect({ noOverrides: true });
  assert.equal(w.unit(raw, "OV-1").status, "done", "build and review returned, no branch");
  assert.equal(w.unit(raw, "OV-4"), undefined);
});

// One unit merged into main at minute 30; each live signal type should mark it live.
function liveWorld(live) {
  const w = new World();
  w.writeConfig({ live, branches: { main: "main" } });
  const m = w.session(MASTER);
  m.title("main");
  m.agent(1, { type: "build", desc: "Build SHIP-1", prompt: "Unit: SHIP-1", agentId: "s1" });
  m.say(2);
  w.branch("ship-1");
  w.commit(10, "ship it");
  w.checkout("main");
  const merge = w.merge(30, "ship-1");
  return { w, merge };
}

test("live signal: commit_pattern on main", () => {
  const { w } = liveWorld({ type: "commit_pattern", pattern: "\\[deploy\\]", checkpoint_pattern: "checkpoint (\\d+)" });
  w.commit(45, "chore: checkpoint 3 [deploy]");
  const u = w.unit(w.collect(), "SHIP-1");
  assert.equal(u.status, "live");
  assert.equal(u.live_at, at(45));
  assert.equal(u.checkpoint, "3");
});

test("live signal: tag_pattern", () => {
  const { w } = liveWorld({ type: "tag_pattern", pattern: "^release-" });
  w.tag("release-1", 50);
  const u = w.unit(w.collect(), "SHIP-1");
  assert.equal(u.status, "live");
  assert.equal(u.live_at, at(50));
});

test("live signal: shell command printing ref and time", () => {
  const { w } = liveWorld({ type: "command", command: `node -e "console.log('main ${at(55)}')"` });
  const u = w.unit(w.collect(), "SHIP-1");
  assert.equal(u.status, "live");
  assert.equal(u.live_at, at(55));
});

test("live signal: github_deployments through gh (a stand-in script)", () => {
  const { w, merge } = liveWorld({ type: "github_deployments", repo: "example/app", environment: "production" });
  const fake = path.join(w.tmp, "fake-gh.js");
  fs.writeFileSync(fake, `
const ep = process.argv[3];
if (/statuses/.test(ep)) console.log(JSON.stringify([{ state: "success", created_at: "${at(60)}" }]));
else console.log(JSON.stringify([{ id: 7, sha: "${merge}", environment: "production", created_at: "${at(58)}" }]));
`);
  process.env.MAVIS_GH_SCRIPT = fake;
  try {
    const u = w.unit(w.collect(), "SHIP-1");
    assert.equal(u.status, "live");
    assert.equal(u.live_at, at(60));
    assert.match(u.live_label, /production/);
  } finally { delete process.env.MAVIS_GH_SCRIPT; }
});

test("unmerged work is never live; a live signal before the merge does not count", () => {
  const { w } = liveWorld({ type: "commit_pattern", pattern: "\\[deploy\\]" });
  w.branch("other");
  w.commit(70, "unrelated [deploy]");
  w.checkout("main");
  const u = w.unit(w.collect(), "SHIP-1");
  assert.equal(u.status, "merged");
});

test("done: a no-branch unit finishes when its last dispatch returns; a later dispatch reopens it", () => {
  const w = new World();
  w.writeConfig({ machines: { PC: { slots: 2 } }, local_machine: "PC", classes: ["product", "audit"] });
  const m = w.session(MASTER);
  m.title("main");
  m.agent(1, { type: "general-purpose", desc: "EGRESS-RECON", prompt: "Unit: EGRESS-RECON\nKind: build\nMap every egress call.", agentId: "e1", async: true });
  m.agent(2, { type: "general-purpose", desc: "POLLING-RECON", prompt: "Unit: POLLING-RECON\nKind: build", agentId: "p1", async: true });
  m.notify(10, "e1");
  m.say(11);
  let sc = w.collect();
  const e = w.unit(sc, "EGRESS-RECON");
  assert.equal(e.status, "done");
  assert.equal(e.done_at, at(10));
  assert.equal(e.merged_at, null);
  assert.equal(w.unit(sc, "POLLING-RECON").status, "building", "still running");
  // Done counts as landed.
  assert.equal(sc.landed, 1);
  assert.ok(sc.tokens_per_landed_unit > 0);
  assert.equal(Object.values(sc.landed_by_class).reduce((a, b) => a + b, 0), 1);
  // A review sent later reopens it; when that returns too, it is done again.
  m.agent(20, { type: "reviewer", desc: "Review EGRESS-RECON", prompt: "Unit: EGRESS-RECON\nKind: review", agentId: "e2", async: true });
  m.say(21);
  sc = w.collect();
  assert.equal(w.unit(sc, "EGRESS-RECON").status, "review");
  assert.equal(sc.landed, 0);
  m.notify(30, "e2");
  m.say(31);
  sc = w.collect();
  assert.equal(w.unit(sc, "EGRESS-RECON").status, "done");
  assert.equal(w.unit(sc, "EGRESS-RECON").done_at, at(30));
});

test("done: a worker that reports back on a unit with no branch finishes it; a named branch keeps it open", () => {
  const w = new World();
  w.writeConfig({ machines: { PC: { slots: 2 } }, local_machine: "PC" });
  const L = "local_33333333-3333-4333-8333-333333333333";
  const m = w.session(MASTER);
  m.title("Run master");
  m.start(0, { title: "w1", name: "w1", prompt: "You are worker w1.", local: L });
  m.hostNote(1, L, W1, "w1");
  m.send(2, L, "Unit: PRODUCT-RULINGS-1   Kind: build\nWrite up the rulings.");
  m.send(3, L, "Unit: SHIP-IT   Kind: build\nBuild it.");
  m.peer(20, L, "PRODUCT-RULINGS-1 finished: rulings are in docs/rulings.md.");
  m.peer(25, L, "SHIP-IT done on branch ship-it-w1, ready for review.");
  m.say(26);
  const s = w.session(W1);
  s.title("w1");
  s.say(4);
  const sc = w.collect();
  const r = w.unit(sc, "PRODUCT-RULINGS-1");
  assert.equal(r.status, "done");
  assert.equal(r.done_at, at(20));
  const ship = w.unit(sc, "SHIP-IT");
  assert.ok(ship.branches.includes("ship-it-w1"), "branch named in the report");
  assert.equal(ship.status, "building", "a unit with a branch is never done");
});
