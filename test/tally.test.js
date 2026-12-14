"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const T = require("../plugins/mavis/lib/tally");

const FIX = path.join(__dirname, "fixtures", "projects");
const MAIN = path.join(FIX, "C--work-demo");
const WT = path.join(FIX, "C--work-demo--claude-worktrees-unit-2");
const since = Date.parse("2026-11-25T06:00:00Z");

function byId(records, prefix) { return records.find((r) => r.id.startsWith(prefix)); }

test("encodeProjectPath matches Claude Code folder names", () => {
  assert.equal(T.encodeProjectPath("C:\\Users\\me\\Desktop\\proj"), "C--Users-me-Desktop-proj");
  assert.equal(T.encodeProjectPath("/Users/me/proj"), "-Users-me-proj");
  assert.equal(T.encodeProjectPath("C:\\x\\Martini\\.claude\\worktrees\\a-b"), "C--x-Martini--claude-worktrees-a-b");
});

test("transcriptDirs takes the project and its worktrees, not a sibling with the same prefix", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-dirs-"));
  const proj = path.join(root, "work", "demo");
  const enc = T.encodeProjectPath(path.resolve(proj));
  for (const n of [enc, enc + "--claude-worktrees-u1", enc + "-other", "unrelated"]) fs.mkdirSync(path.join(root, "projects", n), { recursive: true });
  const dirs = T.transcriptDirs(proj, path.join(root, "projects")).map((d) => path.basename(d)).sort();
  assert.deepEqual(dirs, [enc, enc + "--claude-worktrees-u1"].sort());
});

test("tally dedupes by message id and sums usage per session", () => {
  const r = T.tallyProject("demo", { dirs: [MAIN, WT] });
  const m = byId(r.sessions, "11111111");
  assert.equal(m.main.calls, 4); // msg_m1 appears twice but counts once
  assert.equal(m.main.output, 1000);
  assert.equal(m.main.cacheRead, 679000);
  assert.equal(m.main.cacheWrite, 11000);
  assert.equal(m.wakes, 3); // string user messages; the tool result is not a wake
  assert.equal(r.sessions.length, 3);
  assert.ok(!r.sessions.some((s) => s.id.startsWith("44444444")), "sibling project excluded");
});

test("window, context and subagents", () => {
  const r = T.tallyProject("demo", { dirs: [MAIN, WT], since });
  const m = byId(r.sessions, "11111111");
  assert.equal(m.main.calls, 3);
  assert.equal(m.main.output, 900);
  assert.equal(m.main.cacheRead, 670000);
  assert.equal(m.main.ctxMax, 323001);
  assert.equal(m.main.ctxLast, 323001);
  assert.equal(m.main.ctxAvg, Math.round((105002 + 252001 + 323001) / 3));
  assert.equal(m.wakes, 2);

  const w = byId(r.sessions, "22222222");
  assert.equal(w.main.calls, 3);
  assert.equal(w.main.ctxMax, 170005);
  assert.equal(w.main.ctxLast, 95005);
  assert.equal(w.subagents, 2);
  assert.equal(w.sub.calls, 3);
  assert.equal(w.sub.cacheRead, 15500);
  assert.equal(w.sub.cacheWrite, 5500);
  assert.equal(w.subByType.docs.n, 1);
  assert.equal(w.subByType["?"].n, 1);

  const t = r.totals;
  assert.equal(t.calls, 3 + 3 + 3 + 2);
  assert.equal(t.output, 900 + 3000 + 110 + 1000);
  assert.equal(t.cacheRead, 670000 + 280000 + 15500 + 100000);
});

test("until bound drops later calls", () => {
  const r = T.tallyProject("demo", { dirs: [MAIN], since, until: Date.parse("2026-11-25T07:30:00Z") });
  assert.equal(byId(r.sessions, "11111111").main.calls, 2);
  assert.equal(byId(r.sessions, "22222222").main.calls, 2);
});

test("incremental reads only parse appended lines and keep dedupe", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-inc-"));
  const f = path.join(dir, "abc.jsonl");
  const line = (id, cr) => JSON.stringify({ type: "assistant", timestamp: "2026-11-25T07:00:00Z", message: { id, usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: cr } } }) + "\n";
  fs.writeFileSync(f, line("a", 10) + line("b", 20));
  const tally = new T.Tally();
  let r = T.report(tally.scan([dir]));
  assert.equal(r[0].main.calls, 2);
  // Append a duplicate of "b", a new call "c", and half a line.
  const half = line("d", 40);
  fs.appendFileSync(f, line("b", 20) + line("c", 30) + half.slice(0, 20));
  r = T.report(tally.scan([dir]));
  assert.equal(r[0].main.calls, 3);
  assert.equal(r[0].main.cacheRead, 60);
  fs.appendFileSync(f, half.slice(20));
  r = T.report(tally.scan([dir]));
  assert.equal(r[0].main.calls, 4);
  assert.equal(r[0].main.cacheRead, 100);
});

test("scan skips files not modified since the window start", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-mt-"));
  const f = path.join(dir, "old.jsonl");
  fs.writeFileSync(f, JSON.stringify({ type: "assistant", timestamp: "2020-01-01T00:00:00Z", message: { id: "z", usage: { output_tokens: 5 } } }) + "\n");
  const past = new Date("2020-01-02T00:00:00Z");
  fs.utimesSync(f, past, past);
  assert.equal(new T.Tally().scan([dir], Date.parse("2021-01-01T00:00:00Z")).length, 0);
  assert.equal(new T.Tally().scan([dir], null).length, 1);
});

test("remote entry: tally.js piped to `node -` prints a report", () => {
  // Same invocation the SSH path uses, run locally. HOME points at a fake ~/.claude/projects.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-home-"));
  const proj = path.join(home, "Proj");
  fs.mkdirSync(proj);
  const enc = T.encodeProjectPath(path.resolve(proj));
  const pdir = path.join(home, ".claude", "projects", enc);
  fs.mkdirSync(pdir, { recursive: true });
  fs.copyFileSync(path.join(MAIN, "11111111-aaaa-4000-8000-000000000001.jsonl"), path.join(pdir, "11111111-aaaa-4000-8000-000000000001.jsonl"));
  const res = spawnSync(process.execPath, ["-", "~/Proj", String(since), "-", "mac"], {
    input: fs.readFileSync(path.join(__dirname, "..", "plugins", "mavis", "lib", "tally.js")),
    env: { ...process.env, MAVIS_REMOTE_TALLY: "1", HOME: home, USERPROFILE: home },
  });
  assert.equal(res.status, 0, String(res.stderr));
  const out = JSON.parse(res.stdout.toString());
  assert.equal(out.machine, "mac");
  assert.equal(out.sessions.length, 1);
  assert.equal(out.sessions[0].main.calls, 3);
  assert.ok(Array.isArray(out.sessions[0].calls));
});
