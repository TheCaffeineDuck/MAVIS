"use strict";
// Remote machines: a fake ssh (test/helpers/fake-ssh.js) stands in for OpenSSH, so these run
// with no network. A failing machine must show up with a readable cause and mark the numbers
// incomplete; a unit sent to it is still credited to it from the master's own dispatch.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { World, at, BASE } = require("./helpers/world");
const { RemoteReader, explain } = require("../plugins/mavis/lib/remote");
const { createServer } = require("../plugins/mavis/lib/server");

const FAKE = path.join(__dirname, "helpers", "fake-ssh.js");
const fake = (...mode) => [process.execPath, FAKE, ...mode];
const MASTER = "aaaaaaaa-0000-4000-8000-000000000001";
const W1 = "bbbbbbbb-0000-4000-8000-000000000002";
const LOCAL = "local_22222222-2222-4222-8222-222222222222";

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: p }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: b }));
    }).on("error", reject);
  });
}

test("explain: readable causes instead of \"ssh exit null\"", () => {
  assert.match(explain("h", { spawnError: { code: "ENOENT" }, cmd: "ssh" }), /^ssh not found/);
  assert.match(explain("h", { timedOut: true, timeoutS: 5 }), /^timeout: no answer from h in 5s/);
  assert.match(explain("h", { code: 255, stderr: "Permission denied (publickey)." }), /^auth refused by h/);
  assert.match(explain("h", { code: 255, stderr: "ssh: Could not resolve hostname h: No such host is known." }), /^host not found/);
  assert.match(explain("h", { code: 127, stderr: "" }), /^node not found on h/);
  assert.match(explain("h", { code: null, signal: "SIGTERM" }), /stopped by SIGTERM/);
  assert.doesNotMatch(explain("h", { code: null }), /exit null/);
});

test("remote reader: each failure gives its cause", async () => {
  const cases = [
    [{ ssh: "mac-1", ssh_bin: fake("deny") }, /^auth refused by mac-1/],
    [{ ssh: "mac-1", ssh_bin: fake("nonode") }, /^node not found on mac-1/],
    [{ ssh: "mac-1", ssh_bin: fake("hang"), timeout_s: 2 }, /^timeout: no answer from mac-1 in 2s/],
    [{ ssh: "mac-1", ssh_bin: "mavis-no-such-ssh-binary" }, /^ssh not found/],
  ];
  for (const [r, re] of cases) {
    const rr = new RemoteReader(os.tmpdir(), "mac-1", r);
    const d = await rr.fetch(BASE - 3600000);
    rr.close();
    assert.match(d.error, re, JSON.stringify(r.ssh_bin));
    assert.equal(d.machine, "mac-1");
    assert.deepEqual(d.sessions, []);
  }
});

test("remote reader: one SSH session serves every refresh, and reads only what changed", async () => {
  const remote = new World();
  const s = remote.session(W1);
  s.title("mac worker");
  s.say(1, 5000);
  const r = { ssh: "mac", ssh_bin: fake("ok", remote.config), path: remote.root };
  const rr = new RemoteReader(os.tmpdir(), "mac", r);
  try {
    const a = await rr.fetch(BASE - 3600000);
    assert.equal(a.error, undefined, a.error);
    assert.equal(a.sessions.length, 1);
    assert.equal(a.sessions[0].calls.length, 1);
    const child = rr.child;
    s.say(2, 5000);
    const b = await rr.fetch(BASE - 3600000);
    assert.equal(rr.child, child, "same SSH session");
    assert.equal(b.sessions[0].calls.length, 2, "new turn read");
    assert.equal(b.scan.full, false, "second read is incremental");
  } finally { rr.close(); }
});

// The master sends GBYOK-1 to a worker it started on mac-1; mac-1 cannot be read.
function failingRemoteWorld() {
  const w = new World();
  w.writeConfig({
    local_machine: "PC",
    machines: { PC: { slots: 2 }, "mac-1": { slots: 2, remote: { ssh: "mac-1", path: "/Users/x/proj", ssh_bin: fake("deny") } } },
  });
  const m = w.session(MASTER);
  m.title("Run master");
  m.start(0, { title: "mac-w1", name: "mac-w1", prompt: "You are worker mac-w1.", local: LOCAL, host: "mac-1" });
  m.send(2, LOCAL, "Unit: GBYOK-1   Kind: build\nBuild it.");
  // The master also asked its own subagent a product question about the unit.
  m.agent(5, { type: "general-purpose", desc: "Product ruling on GBYOK-1", prompt: "Unit: GBYOK-1\nKind: review\nIs this in scope?", agentId: "q1" });
  m.say(6);
  return w;
}

test("a remote machine that fails: banner data, incomplete totals, unit still credited to it", () => {
  const w = failingRemoteWorld();
  const sc = w.collect();
  assert.equal(sc.complete, false);
  const inc = sc.incomplete.find((x) => x.machine === "mac-1");
  assert.ok(inc, "mac-1 listed as incomplete");
  assert.equal(inc.state, "failed");
  assert.match(inc.cause, /^auth refused by mac-1/);
  assert.ok(sc.tally_errors.some((x) => x.machine === "mac-1" && /auth refused/.test(x.error)));
  const u = w.unit(sc, "GBYOK-1");
  assert.equal(u.machine, "mac-1", "credited from the master's dispatch, not its own consult");
  assert.notEqual(u.status, "done", "the worker never reported back");
  assert.ok(u.sessions.includes("mac-w1"), "the worker is named from the dispatch");
});

test("board: status answers at once from the last snapshot, with pass time and the failed machine", async () => {
  const w = failingRemoteWorld();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-board-"));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = w.config;
  const srv = createServer(w.root, { stateDir, since: BASE - 3600000, now: BASE + 24 * 3600000, noRegister: true });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    const sc = JSON.parse((await get(port, "/api/status?wait=60")).body);
    assert.equal(sc.pending, undefined);
    assert.ok(sc.last_pass_ms >= 0 && sc.pass.ms >= 0);
    assert.equal(sc.pass_slow, false);
    assert.equal(sc.complete, false);
    assert.match(sc.incomplete[0].cause, /auth refused/);
    assert.equal(w.unit(sc, "GBYOK-1").machine, "mac-1");
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const r = await get(port, "/api/status");
      assert.equal(r.status, 200);
      assert.ok(Date.now() - t0 < 1000, "under 1s");
    }
    // The snapshot is written in the background after the pass; give it a moment.
    for (let i = 0; i < 50 && !fs.existsSync(path.join(stateDir, "snapshot.json")); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(path.join(stateDir, "snapshot.json")), "snapshot saved for the next board");
  } finally {
    await new Promise((r) => srv.close(r));
    if (prev == null) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
  // A new board serves the saved snapshot before its own first pass finishes.
  process.env.CLAUDE_CONFIG_DIR = w.config;
  const srv2 = createServer(w.root, { stateDir, since: BASE - 3600000, now: BASE + 24 * 3600000, noRegister: true });
  await new Promise((r) => srv2.listen(0, "127.0.0.1", r));
  try {
    const sc = JSON.parse((await get(srv2.address().port, "/api/status")).body);
    assert.equal(sc.from_previous_board, true);
    assert.ok(sc.snapshot_at);
    assert.equal(w.unit(sc, "GBYOK-1").machine, "mac-1");
  } finally {
    await new Promise((r) => srv2.close(r));
    if (prev == null) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});
