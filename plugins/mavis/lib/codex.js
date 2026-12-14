"use strict";
// OpenAI Codex sessions. Codex writes one rollout per session under
// ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (config codex_dirs; $CODEX_HOME moves ~/.codex).
// A rollout counts for this project when its session_meta cwd is the project root, a folder in
// it, or one of its git worktrees (Codex's own worktrees sit at ~/.codex/worktrees/<id>/<repo>).
// Read defensively: the format is Codex's own and may change.
const fs = require("fs");
const os = require("os");
const path = require("path");

const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

function codexDirs(cfg) {
  const v = cfg.codex_dirs;
  if (v === false) return [];
  const list = v == null ? [path.join(codexHome(), "sessions")] : Array.isArray(v) ? v : [v];
  return list.map((d) => String(d).replace(/^~(?=$|[\\/])/, os.homedir()));
}

// Symlinks resolved where the path exists: git reports real paths (macOS /var is /private/var),
// while a rollout's cwd is whatever path Codex was started in.
const real = (p) => {
  const abs = path.resolve(String(p));
  try { return fs.realpathSync.native(abs); } catch {}
  // A folder that is gone (a removed worktree): resolve its nearest existing ancestor.
  const rest = [];
  for (let d = abs; ; ) {
    const up = path.dirname(d);
    if (up === d) return abs;
    rest.unshift(path.basename(d));
    d = up;
    try { return path.join(fs.realpathSync.native(d), ...rest); } catch {}
  }
};
const norm = (p) => {
  let s = real(p).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") s = s.toLowerCase();
  return s;
};
const within = (p, dir) => p === dir || p.startsWith(dir + "/");

// Where this project's work can happen: the root, its git worktrees and Codex's worktrees of the
// same repository (matched by the repository's folder name).
function projectPlaces(root, snap) {
  const r = norm(root);
  const trees = ((snap && snap.worktrees) || []).filter((w) => w && w.path).map((w) => ({ dir: norm(w.path), branch: w.branch || null }));
  const codexTrees = norm(path.join(codexHome(), "worktrees"));
  const repo = path.basename(r);
  return {
    match(cwd) {
      if (!cwd) return null;
      const c = norm(cwd);
      const t = trees.filter((x) => within(c, x.dir)).sort((a, b) => b.dir.length - a.dir.length)[0];
      if (t) return { place: t.dir === r ? "root" : "worktree", branch: t.dir === r ? null : t.branch };
      if (within(c, r)) return { place: "root", branch: null };
      if (within(c, codexTrees)) {
        const parts = c.slice(codexTrees.length + 1).split("/");
        if (parts.length >= 2 && parts[1] === repo) return { place: "codex-worktree", branch: null };
      }
      return null;
    },
  };
}

const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x && (x.text || x.input_text)) || "").join("\n") : "";
// Context Codex adds as user messages: AGENTS.md, environment and instruction blocks.
const INJECTED = /^\s*(<[a-z_]+[\s>]|# AGENTS\.md|<user_instructions>|<environment_context>)/i;

function parseRollout(text, until) {
  const out = { id: null, cwd: null, branch: null, first: null, last: null, firstPrompt: null, usage: null, last_usage: null, context_window: null, subagent: false, calls: 0 };
  let fallbackPrompt = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== "object") continue;
    const t = e.timestamp ? Date.parse(e.timestamp) : NaN;
    if (until != null && !Number.isNaN(t) && t > until) continue;
    if (!Number.isNaN(t)) {
      if (out.first == null || t < out.first) out.first = t;
      if (out.last == null || t > out.last) out.last = t;
    }
    const p = e.payload && typeof e.payload === "object" ? e.payload : {};
    if (e.type === "session_meta") {
      if (!out.id) out.id = String(p.id || p.session_id || "") || null;
      if (!out.cwd && p.cwd) out.cwd = String(p.cwd);
      if (p.git && p.git.branch && !out.branch) out.branch = String(p.git.branch);
      if (p.source && typeof p.source === "object" && p.source.subagent) out.subagent = true;
    } else if (e.type === "event_msg" && p.type === "token_count" && p.info && p.info.total_token_usage) {
      // Codex repeats a token_count with the same totals; a call is one where the total moved.
      if (!out.usage || Number(p.info.total_token_usage.total_tokens) !== Number(out.usage.total_tokens)) out.calls++;
      out.usage = p.info.total_token_usage;
      out.last_usage = p.info.last_token_usage || null;
      if (p.info.model_context_window) out.context_window = p.info.model_context_window;
    } else if (e.type === "event_msg" && p.type === "user_message" && out.firstPrompt == null) {
      const s = textOf(p.message);
      if (s.trim()) out.firstPrompt = s.slice(0, 2000);
    } else if (e.type === "response_item" && p.type === "message" && p.role === "user" && fallbackPrompt == null) {
      const s = textOf(p.content);
      if (s.trim() && !INJECTED.test(s)) fallbackPrompt = s.slice(0, 2000);
    }
  }
  if (out.firstPrompt == null) out.firstPrompt = fallbackPrompt;
  return out;
}

// Rollout files modified since `since` (ms), walking only day folders that can hold them.
function rolloutFiles(dir, since) {
  const files = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  const day = since != null ? new Date(since - 86400000) : null;
  const floor = day ? [day.getFullYear(), day.getMonth() + 1, day.getDate()] : null;
  for (const y of ls(dir)) {
    if (!y.isDirectory() || !/^\d{4}$/.test(y.name) || (floor && +y.name < floor[0])) continue;
    for (const m of ls(path.join(dir, y.name))) {
      if (!m.isDirectory() || !/^\d{2}$/.test(m.name) || (floor && +y.name === floor[0] && +m.name < floor[1])) continue;
      for (const d of ls(path.join(dir, y.name, m.name))) {
        if (!d.isDirectory() || !/^\d{2}$/.test(d.name) || (floor && +y.name === floor[0] && +m.name === floor[1] && +d.name < floor[2])) continue;
        const dd = path.join(dir, y.name, m.name, d.name);
        for (const f of ls(dd)) if (f.isFile() && /^rollout-.*\.jsonl$/.test(f.name)) files.push(path.join(dd, f.name));
      }
    }
  }
  return files;
}

// Keeps parsed rollouts between passes; a file is parsed again only when its size or time changes.
class CodexReader {
  constructor() { this.cache = new Map(); }
  read(root, cfg, { since, until, snap, machine } = {}) {
    const places = projectPlaces(root, snap);
    const out = [];
    for (const dir of codexDirs(cfg)) {
      if (!fs.existsSync(dir)) continue; // no Codex here: nothing to read
      for (const f of rolloutFiles(dir, since)) {
        let st;
        try { st = fs.statSync(f); } catch { continue; }
        if (since != null && st.mtimeMs < since) continue;
        const key = f + "|" + (until == null ? "" : until);
        let c = this.cache.get(key);
        if (!c || c.size !== st.size || c.mtime !== st.mtimeMs) {
          let r = null;
          try { r = parseRollout(fs.readFileSync(f, "utf8"), until); } catch {}
          c = { size: st.size, mtime: st.mtimeMs, r };
          this.cache.set(key, c);
        }
        const r = c.r;
        if (!r || !r.cwd || r.last == null || (since != null && r.last < since)) continue;
        const m = places.match(r.cwd);
        if (!m) continue;
        const id = r.id || path.basename(f, ".jsonl").replace(/^rollout-[\dT:-]+?-(?=[0-9a-f]{8}-)/, "");
        out.push({ ...r, id, provider: "openai", machine, file: f, place: m.place, branch: m.branch || r.branch || null });
      }
    }
    return out;
  }
}

// One scorecard row's token fields from a rollout's total_token_usage. Codex counts cached input
// inside input_tokens; it is shown as cache read and left out of input.
function codexUsage(r) {
  const u = r.usage || {};
  const n = (v) => Number(v) || 0;
  const cached = n(u.cached_input_tokens);
  const input = Math.max(0, n(u.input_tokens) - cached);
  const output = n(u.output_tokens);
  const total = n(u.total_tokens) || n(u.input_tokens) + output;
  const lu = r.last_usage || {};
  return { input, output, cache_read: cached, cache_write: n(u.cache_write_input_tokens), reasoning: n(u.reasoning_output_tokens), tokens: total, ctx_current: n(lu.input_tokens) || n(lu.total_tokens) };
}

module.exports = { CodexReader, parseRollout, codexDirs, codexUsage, projectPlaces };
