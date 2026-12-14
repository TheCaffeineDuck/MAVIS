"use strict";
// Builds throwaway Claude Code transcripts and a git repo for listener tests. Transcripts use the
// same JSONL shapes Claude Code writes, so the real parser (tally.js) reads them.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { encodeProjectPath } = require("../../plugins/mavis/lib/tally");

const BASE = Date.parse("2026-11-25T08:00:00Z");
// The latest minute written by the current World; collect() defaults its clock to just after
// it, so sessions are not idle unless a test asks for a later "now".
let lastMin = 0;
const at = (min) => { if (min > lastMin) lastMin = min; return new Date(BASE + min * 60000).toISOString(); };

class Transcript {
  constructor(file, cwd) { this.file = file; this.cwd = cwd; this.n = 0; fs.mkdirSync(path.dirname(file), { recursive: true }); }
  // entrypoint: stamped on user and assistant entries, as Claude Code does ("sdk-cli" for claude -p).
  write(o) { if (this.entrypoint && (o.type === "user" || o.type === "assistant")) o = { ...o, entrypoint: this.entrypoint }; fs.appendFileSync(this.file, JSON.stringify(o) + "\n"); return this; }
  id(p) { return `${p}_${path.basename(this.file, ".jsonl")}_${++this.n}`; }
  title(t) { return this.write({ type: "custom-title", customTitle: t }); }
  derivedFrom(id) { return this.write({ type: "derived-from", sessions: [{ id, via: "launch" }] }); }
  human(min, text) { return this.write({ type: "user", timestamp: at(min), cwd: this.cwd, origin: { kind: "human" }, message: { role: "user", content: text } }); }
  peer(min, from, text) { return this.write({ type: "user", timestamp: at(min), cwd: this.cwd, origin: { kind: "peer", from }, message: { role: "user", content: text } }); }
  // An assistant turn with one tool call; tokens = cache-read tokens for the turn.
  tool(min, name, input, tokens = 1000) {
    const id = this.id("toolu");
    this.write({ type: "assistant", timestamp: at(min), cwd: this.cwd, message: { id: this.id("msg"), role: "assistant", content: [{ type: "tool_use", id, name, input }], usage: { input_tokens: 10, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens } } });
    return id;
  }
  result(min, toolId, text, toolUseResult) {
    return this.write({ type: "user", timestamp: at(min), cwd: this.cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: text }] }, ...(toolUseResult ? { toolUseResult } : {}) });
  }
  // A background subagent's completion notice, as Claude Code delivers it.
  notify(min, agentId, status = "completed") { return this.write({ type: "user", timestamp: at(min), cwd: this.cwd, isMeta: true, message: { role: "user", content: `<task-notification><task-id>${agentId}</task-id><status>${status}</status></task-notification>` } }); }
  say(min, tokens = 1000) { return this.write({ type: "assistant", timestamp: at(min), cwd: this.cwd, message: { id: this.id("msg"), role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens } } }); }
  // Agent tool call plus its result (agentId); sync by default.
  agent(min, { type = "general-purpose", desc, prompt = "", agentId, async = false, doneMin }) {
    const id = this.tool(min, "Agent", { subagent_type: type, description: desc, prompt });
    this.result(doneMin != null ? doneMin : min + 1, id, `agentId: ${agentId}`, { agentId, status: async ? "async_launched" : "completed", isAsync: async });
    return this;
  }
  start(min, { title, name, prompt = "", local, host }) {
    const id = this.tool(min, "mcp__ccd_session__start_session", { title, name, prompt, ...(host ? { target: "ssh", host } : {}) });
    return this.result(min, id, `Started. session_id: ${local}`);
  }
  send(min, to, message) { this.tool(min, "SendMessage", { to, message }); return this; }
  bash(min, command) { this.tool(min, "Bash", { command }); return this; }
  hostNote(min, local, cli, title) {
    return this.write({ type: "user", timestamp: at(min), cwd: this.cwd, isMeta: true, message: { role: "user", content: `The session "${title}" you started (${local}) finished a turn. Its Claude Code session is ${cli}.` } });
  }
}

class World {
  constructor() {
    lastMin = 0;
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mavis-world-"));
    this.root = path.join(this.tmp, "proj");
    this.config = path.join(this.tmp, "claude");
    this.codexHome = path.join(this.tmp, "codex");
    fs.mkdirSync(this.root, { recursive: true });
    this.projects = path.join(this.config, "projects");
    this.dir = path.join(this.projects, encodeProjectPath(path.resolve(this.root)));
    this.git("init", "-q", "-b", "main");
    this.git("config", "user.email", "test@example.com");
    this.git("config", "user.name", "Test");
    this.git("config", "commit.gpgsign", "false");
    this.commit(0, "initial");
  }
  git(...args) { return execFileSync("git", args, { cwd: this.root, encoding: "utf8", env: { ...process.env, ...(this._env || {}) }, stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  // A commit at minute `min` (author and committer dates both).
  commit(min, msg) {
    fs.writeFileSync(path.join(this.root, "f.txt"), msg + "\n" + Math.random());
    this.git("add", "-A");
    this._env = { GIT_AUTHOR_DATE: at(min), GIT_COMMITTER_DATE: at(min) };
    this.git("commit", "-q", "-m", msg);
    this._env = null;
    return this.git("rev-parse", "HEAD");
  }
  branch(name, from = "main") { this.git("checkout", "-q", "-b", name, from); }
  checkout(name) { this.git("checkout", "-q", name); }
  merge(min, name, msg) {
    this._env = { GIT_AUTHOR_DATE: at(min), GIT_COMMITTER_DATE: at(min) };
    this.git("merge", "-q", "--no-ff", name, "-m", msg || `Merge branch '${name}'`);
    this._env = null;
    return this.git("rev-parse", "HEAD");
  }
  tag(name, min) { this._env = { GIT_COMMITTER_DATE: at(min) }; this.git("tag", "-a", name, "-m", name); this._env = null; }
  session(id, { worktree } = {}) {
    const dir = worktree ? this.dir + "--claude-worktrees-" + worktree : this.dir;
    return new Transcript(path.join(dir, id + ".jsonl"), this.root);
  }
  sub(sessionId, agentId, meta = {}) {
    const d = path.join(this.dir, sessionId, "subagents");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `agent-${agentId}.meta.json`), JSON.stringify(meta));
    return new Transcript(path.join(d, `agent-${agentId}.jsonl`), this.root);
  }
  writeConfig(cfg) {
    fs.mkdirSync(path.join(this.root, ".mavis"), { recursive: true });
    fs.writeFileSync(path.join(this.root, ".mavis", "config.json"), JSON.stringify(cfg, null, 2));
  }
  writeQueue(q) {
    fs.mkdirSync(path.join(this.root, ".mavis", "state"), { recursive: true });
    fs.writeFileSync(path.join(this.root, ".mavis", "state", "queue.json"), JSON.stringify(q, null, 2));
  }
  // An OpenAI Codex rollout under this world's CODEX_HOME (sessions/YYYY/MM/DD/rollout-*.jsonl).
  // turns: [{ min, total, cached?, output?, ctx? }], one token_count event each.
  codexRollout(id, { cwd, branch, prompt, start = 0, turns = [] }) {
    const t0 = new Date(BASE + start * 60000);
    const d = path.join(this.codexHome, "sessions", String(t0.getUTCFullYear()), String(t0.getUTCMonth() + 1).padStart(2, "0"), String(t0.getUTCDate()).padStart(2, "0"));
    fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, `rollout-${t0.toISOString().slice(0, 19).replace(/:/g, "-")}-${id}.jsonl`);
    const lines = [
      { timestamp: at(start), type: "session_meta", payload: { id, timestamp: at(start), cwd, originator: "codex_cli_rs", cli_version: "0.0.0", git: branch ? { branch, commit_hash: "0", repository_url: "" } : undefined } },
      { timestamp: at(start), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>" + cwd + "</cwd>\n</environment_context>" }] } },
      { timestamp: at(start), type: "event_msg", payload: { type: "user_message", message: prompt || "Build it." } },
    ];
    for (const t of turns) lines.push({ timestamp: at(t.min), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: t.total - (t.output || 0), cached_input_tokens: t.cached || 0, output_tokens: t.output || 0, reasoning_output_tokens: 0, total_tokens: t.total }, last_token_usage: { input_tokens: t.ctx || 1000, output_tokens: 10, total_tokens: (t.ctx || 1000) + 10 }, model_context_window: 200000 } } });
    fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return f;
  }
  collect(opts = {}) {
    const prev = process.env.CLAUDE_CONFIG_DIR;
    const prevCodex = process.env.CODEX_HOME;
    process.env.CLAUDE_CONFIG_DIR = this.config;
    process.env.CODEX_HOME = this.codexHome;
    try {
      const { collectSync } = require("../../plugins/mavis/lib/collect");
      return collectSync(this.root, { noRegister: true, since: BASE - 3600000, now: BASE + (lastMin + 1) * 60000, ...opts });
    } finally {
      if (prev == null) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
      if (prevCodex == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodex;
    }
  }
  unit(sc, id) { return (sc.items || []).find((x) => x.id === id); }
}

module.exports = { World, Transcript, at, BASE };
