"use strict";
// OpenAI Codex sessions read from rollouts: kept when their cwd is the project or one of its
// worktrees, tied to a unit by branch or Unit: line, tokens from the last token_count, live from
// the last timestamp, provider "openai", tokens apart from Claude's, never a master.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { World, BASE } = require("./helpers/world");
const { parseRollout } = require("../plugins/mavis/lib/codex");

const M = "aaaaaaaa-2222-4000-8000-000000000001";
const CX = "01aa0000-0000-7000-8000-00000000c0de";

function scenario(queue) {
  const w = new World();
  w.writeConfig({ local_machine: "PC", machines: { PC: { slots: 3 } }, tripwires: { worker_context: 5000 } });
  if (queue) w.writeQueue(queue);
  // Claude master on its own unit.
  const m = w.session(M);
  m.title("master");
  m.human(0, "Run AUTH-1 here; PAY-2 goes to Codex.");
  m.agent(1, { type: "general-purpose", desc: "Build AUTH-1", prompt: "Unit: AUTH-1\nKind: build", agentId: "a1", async: true });
  const ms = w.sub(M, "a1", { agentType: "general-purpose", description: "Build AUTH-1" });
  ms.say(2); ms.say(30);
  m.say(3);
  // Codex works in a git worktree on codex/PAY-2.
  const wt = path.join(w.tmp, "proj-codex-pay");
  w.git("worktree", "add", "-q", "-b", "codex/PAY-2", wt, "main");
  fs.writeFileSync(path.join(wt, "pay.txt"), "x");
  w.git("-C", wt, "add", "-A");
  w.git("-C", wt, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "pay");
  w.codexRollout(CX, {
    cwd: wt, branch: "codex/PAY-2", start: 5, prompt: "Implement the payment retry.",
    turns: [{ min: 6, total: 40000, cached: 30000, output: 2000, ctx: 9000 }, { min: 28, total: 95000, cached: 70000, output: 5000, ctx: 12000 }],
  });
  // A rollout from another project is ignored.
  w.codexRollout("01bb0000-0000-7000-8000-00000000beef", { cwd: path.join(w.tmp, "elsewhere"), branch: "codex/OTHER-1", start: 7, turns: [{ min: 8, total: 777 }] });
  return w;
}

test("a Codex rollout on a codex/ branch is a worker on that unit, with its tokens kept apart", () => {
  const w = scenario();
  const sc = w.collect();
  const cs = sc.sessions.find((s) => s.id === CX);
  assert.ok(cs, "the Codex session is listed");
  assert.equal(cs.provider, "openai");
  assert.equal(cs.role, "worker");
  assert.equal(cs.found, true);
  assert.equal(cs.tokens, 95000, "tokens from the last token_count's total_token_usage");
  assert.equal(cs.cache_read, 70000);
  assert.equal(cs.output, 5000);
  assert.equal(cs.state, "live");
  assert.ok(!sc.sessions.some((s) => s.id.startsWith("01bb0000")), "another project's rollout is left out");
  assert.equal(sc.restart.current_master.id, M, "the Claude master stays the master");

  const u = w.unit(sc, "PAY-2");
  assert.ok(u, "unit PAY-2 found from the codex/ branch");
  assert.equal(u.status, "building");
  assert.ok(u.branches.includes("codex/PAY-2"));
  assert.ok(u.sessions.some((n) => /codex/.test(n)), "the unit names the Codex session: " + u.sessions);
  assert.equal(u.tokens_openai, 95000);
  assert.equal(u.tokens, 0, "no Claude tokens on a Codex-only unit");

  // Totals: Claude and OpenAI apart.
  const claude = sc.sessions.filter((s) => s.provider !== "openai").reduce((a, s) => a + s.tokens + s.sub_tokens, 0);
  assert.equal(sc.tokens.tokens, claude, "Claude totals hold no Codex tokens");
  assert.equal(sc.tokens_openai.tokens, 95000);
  assert.equal(sc.tokens_openai.sessions, 1);
  // No context tripwire for a model with its own window (12000 > 5000 would cross it).
  const tw = sc.tripwires.find((t) => t.id === "worker_context");
  assert.equal(tw.crossed, false);
});

test("a Codex session goes idle from its last timestamp, and its unit pauses", () => {
  const w = scenario();
  const sc = w.collect({ now: BASE + 120 * 60000 });
  assert.equal(sc.sessions.find((s) => s.id === CX).state, "idle");
  assert.equal(w.unit(sc, "PAY-2").status, "paused");
});

test("a Codex session is never a master, even when registered as one; a Unit: line ties a Codex worktree session", () => {
  const w = scenario({ run: "r", started_at: new Date(BASE - 3600000).toISOString(), meter: [], items: [], sessions: [{ id: CX.slice(0, 8), role: "master", machine: "PC", started_at: new Date(BASE).toISOString(), retired_at: null }] });
  // Codex's own worktree of this repository, named by a Unit: line in the first message.
  w.codexRollout("01cc0000-0000-7000-8000-0000000000aa", { cwd: path.join(w.codexHome, "worktrees", "ab12", "proj"), start: 9, prompt: "Unit: PAY-3\nAdd receipts.", turns: [{ min: 10, total: 1234 }] });
  const sc = w.collect();
  assert.equal(sc.restart.current_master.id, M);
  assert.equal(sc.sessions.find((s) => s.id === CX).role, "worker");
  const u3 = w.unit(sc, "PAY-3");
  assert.ok(u3, "PAY-3 found from the Unit: line");
  assert.equal(u3.status, "building");
  assert.equal(sc.tokens_openai.sessions, 2);
});

test("codex_dirs missing or false: nothing read, nothing breaks", () => {
  const w = scenario();
  w.writeConfig({ local_machine: "PC", machines: { PC: { slots: 3 } }, codex_dirs: [path.join(w.tmp, "no-such-dir")] });
  let sc = w.collect();
  assert.equal(sc.tokens_openai.sessions, 0);
  assert.ok(!w.unit(sc, "PAY-2") || w.unit(sc, "PAY-2").sessions.every((n) => !/codex/.test(n)));
  w.writeConfig({ local_machine: "PC", machines: { PC: { slots: 3 } }, codex_dirs: false });
  sc = w.collect();
  assert.equal(sc.tokens_openai.sessions, 0);
});

test("parseRollout: the last token_count wins, injected context is not the first prompt", () => {
  const lines = [
    { timestamp: "2026-12-01T00:00:00Z", type: "session_meta", payload: { id: "x", cwd: "/p", git: { branch: "codex/A-1" } } },
    { timestamp: "2026-12-01T00:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /p" }] } },
    { timestamp: "2026-12-01T00:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Unit: A-1\ngo" }] } },
    { timestamp: "2026-12-01T00:01:00Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 10 } } } },
    { timestamp: "2026-12-01T00:02:00Z", type: "event_msg", payload: { type: "token_count", info: null } },
    { timestamp: "2026-12-01T00:03:00Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 25 } } } },
    "not json",
  ];
  const r = parseRollout(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
  assert.equal(r.usage.total_tokens, 25);
  assert.equal(r.firstPrompt, "Unit: A-1\ngo");
  assert.equal(r.branch, "codex/A-1");
  assert.equal(r.last, Date.parse("2026-12-01T00:03:00Z"));
});
