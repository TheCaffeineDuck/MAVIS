"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawnSync } = require("child_process");

const BIN = path.join(__dirname, "..", "plugins", "mavis", "bin", "mavis");
const FIX = path.join(__dirname, "fixtures");

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-cli-"));
  fs.mkdirSync(path.join(dir, ".mavis"));
  const cfg = JSON.parse(fs.readFileSync(path.join(FIX, "config.json"), "utf8"));
  cfg.transcript_dirs = [path.join(FIX, "projects", "C--work-demo"), path.join(FIX, "projects", "C--work-demo--claude-worktrees-unit-2")];
  cfg.board.port = 45000 + Math.floor(Math.random() * 1000);
  cfg.idle_after_min = 0; // the fixtures are old; these tests are not about idle sessions
  fs.writeFileSync(path.join(dir, ".mavis", "config.json"), JSON.stringify(cfg));
  return dir;
}

function mavis(dir, args, env = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env: { ...process.env, CLAUDE_CODE_SESSION_ID: "", ...env }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function ok(dir, args, env) {
  const r = mavis(dir, args, env);
  assert.equal(r.code, 0, `mavis ${args.join(" ")} failed: ${r.err}`);
  return r.out;
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: p }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: b })); }).on("error", reject);
  });
}

test("init writes config and .gitignore", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-init-"));
  fs.mkdirSync(path.join(dir, ".git"));
  ok(dir, ["init"]);
  assert.ok(fs.existsSync(path.join(dir, ".mavis", "config.json")));
  assert.equal(fs.readFileSync(path.join(dir, ".mavis", ".gitignore"), "utf8").trim(), "state/");
  assert.match(ok(dir, ["init"]), /config exists/);
});

test("full master flow through the CLI, then status --json", () => {
  const dir = project();
  ok(dir, ["run", "start", "r-1", "--at", "2026-11-25T06:00:00Z"]);
  assert.notEqual(mavis(dir, ["run", "start", "r-1"]).code, 0, "same run twice needs --force");
  ok(dir, ["session", "register", "--role", "master"], { CLAUDE_CODE_SESSION_ID: "11111111-aaaa-4000-8000-000000000001" });
  ok(dir, ["session", "register", "22222222", "--role", "worker", "--machine", "PC"]);
  ok(dir, ["session", "register", "33333333", "--role", "worker"]);
  ok(dir, ["session", "retire", "33333333"]);
  ok(dir, ["add", "P-1", "--title", "Money page", "--class", "product", "--machine", "PC"]);
  ok(dir, ["add", "A-1", "--title", "Flake audit", "--class", "audit", "--origin", "agent"]);
  ok(dir, ["add", "O-1", "--title", "Owner fix", "--class", "product", "--origin", "owner", "--top"]);
  ok(dir, ["move", "A-1", "--before", "P-1"]);
  ok(dir, ["update", "P-1", "--status", "building", "--at", "2026-11-25T07:00:00Z"]);
  ok(dir, ["update", "P-1", "--status", "review", "--at", "2026-11-25T07:30:00Z"]);
  ok(dir, ["round", "P-1", "review"]);
  ok(dir, ["round", "P-1", "fix", "--by", "2"]);
  ok(dir, ["update", "P-1", "--status", "merged", "--at", "2026-11-25T08:00:00Z", "--doc", "+1"]);
  ok(dir, ["meter", "73%"]);
  ok(dir, ["checkpoint", "c1", "--at", "2026-11-25T08:10:00Z"]);
  assert.notEqual(mavis(dir, ["update", "P-1", "--status", "finished"]).code, 0);
  assert.notEqual(mavis(dir, ["add", "Z", "--title", "Z", "--class", "nope"]).code, 0);

  const q = JSON.parse(fs.readFileSync(path.join(dir, ".mavis", "state", "queue.json"), "utf8"));
  assert.deepEqual(q.items.map((x) => x.id), ["O-1", "A-1", "P-1"]);
  const p1 = q.items[2];
  assert.equal(p1.status, "merged");
  assert.equal(p1.started_at, "2026-11-25T07:00:00.000Z");
  assert.equal(p1.merged_at, "2026-11-25T08:00:00.000Z");
  assert.equal(p1.checkpoint, "c1");
  // Hand-counted rounds are adjustments on top of what the transcripts show.
  assert.deepEqual(p1.rounds_adjust, { review: 1, fix: 2, doc: 1 });
  assert.ok(p1.overrides.includes("status"));
  assert.equal(q.sessions.length, 3);
  assert.ok(q.sessions[2].retired_at);
  assert.match(ok(dir, ["list"]), /1\. O-1/);

  const sc = JSON.parse(ok(dir, ["status", "--json"]));
  assert.equal(sc.run, "r-1");
  assert.equal(sc.landed, 1);
  assert.equal(sc.estimate.remaining, 2);
  assert.ok(sc.estimate.finish_low && sc.estimate.finish_high);
  assert.equal(sc.meter.weekly_pct, 73);
  assert.ok(sc.tripwires_crossed.includes("weekly_meter"));
  assert.ok(sc.tripwires_crossed.includes("master_context"));
  assert.equal(sc.sessions.find((s) => s.role === "master").calls, 3);
  for (const k of ["landed_by_class", "product_share", "tokens_per_landed_unit", "master_wakes_per_unit", "rounds_per_unit", "checkpoints", "tripwires", "sessions", "items"]) assert.ok(k in sc, k);
  assert.match(ok(dir, ["status"]), /TRIPWIRES CROSSED/);
});

test("register command count is parsed", () => {
  const dir = project();
  const cfgFile = path.join(dir, ".mavis", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.register = { command: `node -e "console.log(JSON.stringify({opened:12,closed:9}))"` };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  ok(dir, ["run", "start", "r-2"]);
  const sc = JSON.parse(ok(dir, ["status", "--json"]));
  assert.equal(sc.register.opened, 12);
  assert.equal(sc.register.closed, 9);
});

test("tally --write produces a file the board reads as a remote tally", () => {
  const dir = project();
  ok(dir, ["tally", "--write", "--machine", "mac", "--dir", path.join(FIX, "projects", "C--work-demo")]);
  const f = path.join(dir, ".mavis", "state", "tally-mac.json");
  const t = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.equal(t.machine, "mac");
  assert.equal(t.sessions.length, 2);
  const cfgFile = path.join(dir, ".mavis", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.machines.mac = { slots: 1, remote: { tally_file: ".mavis/state/tally-mac.json" } };
  cfg.transcript_dirs = [];
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  ok(dir, ["run", "start", "r-3", "--at", "2026-11-25T00:00:00Z"]);
  const sc = JSON.parse(ok(dir, ["status", "--json"]));
  assert.ok(sc.sessions.some((s) => s.machine === "mac" && s.calls > 0));
});

test("board starts in the background, serves status, and stops", async () => {
  const dir = project();
  ok(dir, ["run", "start", "r-4", "--at", "2026-11-25T06:00:00Z"]);
  const out = ok(dir, ["board"]);
  const m = out.match(/http:\/\/localhost:(\d+)\//);
  assert.ok(m, out);
  const port = Number(m[1]);
  try {
    assert.match(ok(dir, ["board"]), new RegExp(`localhost:${port}/`), "second call reuses the running board");
    const page = await get(port, "/");
    assert.equal(page.status, 200);
    assert.match(page.body, /<title>MAVIS<\/title>/);
    assert.equal((await get(port, "/board.js")).status, 200);
    const sc = JSON.parse((await get(port, "/api/status?wait=1")).body);
    assert.equal(sc.run, "r-4");
    assert.ok(sc.pass && sc.pass.ms >= 0, "pass time reported");
    assert.ok(sc.last_pass_ms >= 0 && sc.snapshot_at, "snapshot time and pass time served");
    // After the first pass the snapshot is served at once.
    const t0 = Date.now();
    JSON.parse((await get(port, "/api/status")).body);
    assert.ok(Date.now() - t0 < 1000, "status answers in under 1s");
    assert.equal(sc.refresh_s, 30);
    assert.ok(sc.sessions.length >= 3);
    // Losing board.json (state folder cleared) must not orphan the board.
    fs.unlinkSync(path.join(dir, ".mavis", "state", "board.json"));
  } finally {
    assert.match(ok(dir, ["board", "stop"]), new RegExp(`stopped board on port ${port}`));
  }
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(get(port, "/api/ping"));
});

test("remote ssh arguments run node over BatchMode with the tally on stdin", () => {
  const { sshArgs } = require("../plugins/mavis/lib/remote");
  const a = sshArgs("build-mac", { ssh: "build-mac", path: "~/project" }, 123);
  assert.deepEqual(a.slice(0, 4), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]);
  assert.equal(a[4], "build-mac");
  assert.match(a[5], /MAVIS_REMOTE_TALLY=1 MAVIS_REMOTE_EVENTS=1 node - '~\/project' 123 - 'build-mac'/);
  assert.match(a[5], /\/opt\/homebrew\/bin/);
});

test("board stop stops only the board for its own state folder", async () => {
  const dir = project();
  ok(dir, ["run", "start", "r-5", "--at", "2026-11-25T06:00:00Z"]);
  const scratch = path.join(dir, "scratch-state");
  const portOf = (s) => Number((s.match(/http:\/\/localhost:(\d+)\//) || [])[1]);
  const real = portOf(ok(dir, ["board"]));
  let other;
  try {
    other = portOf(ok(dir, ["board", "--state-dir", scratch]));
    assert.ok(other && other !== real, "a second state folder starts its own board instead of reusing the real one");
    const out = ok(dir, ["board", "stop", "--state-dir", scratch]);
    assert.match(out, new RegExp(`stopped board on port ${other}(?!\d)`));
    assert.match(out, new RegExp(`left running: board on port ${real} .*--port ${real} --yes`));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await get(real, "/api/ping")).status, 200, "the real board is still up");
    await assert.rejects(get(other, "/api/ping"));
    // Named by port and confirmed, another state folder's board can be stopped.
    assert.match(ok(dir, ["board", "stop", "--state-dir", scratch, "--port", String(real), "--yes"]), new RegExp(`stopped board on port ${real}`));
    await new Promise((r) => setTimeout(r, 300));
    await assert.rejects(get(real, "/api/ping"));
  } finally {
    mavis(dir, ["board", "stop"]);
    mavis(dir, ["board", "stop", "--state-dir", scratch]);
  }
});

test("winQuote round-trips arguments through Windows command-line parsing", { skip: process.platform !== "win32" }, () => {
  const { winQuote } = require("../plugins/mavis/lib/cli");
  const args = ["plain", "with space", "C:\\Program Files\\x\\", 'quote"inside', "trail\\\\", "", "a\\\"b", "C:\\dir with\\space\\"];
  const script = "console.log(JSON.stringify(process.argv.slice(1)))";
  const r = spawnSync(process.execPath, ["-e", winQuote(script), ...args.map(winQuote)], { encoding: "utf8", windowsVerbatimArguments: true, argv0: winQuote(process.execPath) });
  assert.deepEqual(JSON.parse(r.stdout), args);
});
