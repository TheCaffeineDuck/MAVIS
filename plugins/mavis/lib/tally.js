// Usage tally from Claude Code session transcripts.
// Self-contained (only node built-ins) so it can be piped to `node -` on a remote machine.
"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

// Claude Code names a project's transcript folder after its absolute path, with every
// character that is not a letter or digit replaced by "-".
function encodeProjectPath(abs) {
  return String(abs).replace(/[^A-Za-z0-9]/g, "-");
}

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

// Where Claude Code keeps transcripts: $CLAUDE_CONFIG_DIR/projects, else ~/.claude/projects
// (the same on Windows, macOS and Linux; ~ is %USERPROFILE% on Windows).
function defaultProjectsRoot() {
  return process.env.CLAUDE_CONFIG_DIR ? path.join(expandHome(process.env.CLAUDE_CONFIG_DIR), "projects") : path.join(os.homedir(), ".claude", "projects");
}

// The project folder plus every worktree folder (<encoded>--...).
function transcriptDirs(projectPath, projectsRoot) {
  const root = projectsRoot || defaultProjectsRoot();
  const enc = encodeProjectPath(path.resolve(expandHome(projectPath)));
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  const lower = enc.toLowerCase();
  return names
    .filter((n) => { const l = n.toLowerCase(); return l === lower || l.startsWith(lower + "--"); })
    .map((n) => path.join(root, n))
    .filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
}

// Every main transcript in the given folders, with its subagent transcripts.
function listTranscripts(dirs) {
  const out = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const id = n.slice(0, -6);
      const file = path.join(dir, n);
      const subs = [];
      const sd = path.join(dir, id, "subagents");
      try {
        for (const s of fs.readdirSync(sd)) {
          if (!s.endsWith(".jsonl")) continue;
          let meta = {};
          try { meta = JSON.parse(fs.readFileSync(path.join(sd, s.replace(/\.jsonl$/, ".meta.json")), "utf8")) || {}; } catch {}
          subs.push({
            file: path.join(sd, s), agentId: s.replace(/^agent-/, "").replace(/\.jsonl$/, ""), agentType: meta.agentType || null,
            meta: { description: meta.description || null, worktreeBranch: meta.worktreeBranch || null, worktreePath: meta.worktreePath || null, finished: meta.finished === true },
          });
        }
      } catch {}
      out.push({ id, dir, file, subs });
    }
  }
  return out;
}

// Incremental reader for one transcript file. Keeps a byte offset so repeated reads only
// parse new lines. Calls are deduplicated by message id through the shared `seen` set.
// Besides usage it extracts the events the listener needs (dispatches, messages, git commands).
// The transcript format is internal to Claude Code, so every field is read defensively.
function newFileState() {
  return { offset: 0, partial: "", calls: [], wakes: [], first: null, last: null, events: [], pending: {}, toolSeen: {}, title: null, parent: null, cwd: null, branch: null, entrypoint: null, firstPrompt: null, exited: false };
}

const CAP = 2000; // characters kept from prompts and messages
const clip = (s, n) => { s = s == null ? "" : String(s); return s.length > (n || CAP) ? s.slice(0, n || CAP) : s; };
const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x && (x.text || (typeof x.content === "string" ? x.content : ""))) || "").join("\n") : "";
const GIT_RE = /\bgit\b[^\n]*?\b(checkout\s+-b|switch\s+-c|branch\s+(?!-)|worktree\s+add|push|merge(?!-base|-tree)|commit)\b/;

function readFileIncremental(file, st, seen, knownSize) {
  let size = knownSize;
  if (size == null) { try { size = fs.statSync(file).size; } catch { return st; } }
  if (size < st.offset) { // file was replaced; start over
    Object.assign(st, newFileState());
  }
  if (size === st.offset) return st;
  const fd = fs.openSync(file, "r");
  try {
    const CHUNK = 8 * 1024 * 1024;
    let pos = st.offset;
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      pos += len;
      const text = st.partial + buf.toString("utf8");
      const lines = text.split("\n");
      st.partial = lines.pop();
      for (const line of lines) parseLine(line, st, seen);
    }
    st.offset = size;
  } finally { fs.closeSync(fd); }
  return st;
}

function parseLine(line, st, seen) {
  if (!line) return;
  // Claude Code writes a cost-state entry when its process exits. For a headless runner that is the
  // end of the session; any timestamped line after it (a resumed session) clears the mark again.
  if (line.indexOf('"type":"cost-state"') >= 0 && line.indexOf('"timestamp"') < 0) { st.exited = true; return; }
  if (st.exited && line.indexOf('"timestamp":"') >= 0) st.exited = false;
  // Cheap filter before JSON.parse: only these entry kinds matter.
  if (line.indexOf('"usage"') < 0 && line.indexOf('"type":"user"') < 0 && line.indexOf('"custom-title"') < 0
    && line.indexOf('"derived-from"') < 0 && line.indexOf('"agent-name"') < 0) return;
  let e;
  try { e = JSON.parse(line); } catch { return; }
  try { parseEntry(e, st, seen); } catch { /* unknown shape: skip the line */ }
}

function parseEntry(e, st, seen) {
  if (e.type === "custom-title" && e.customTitle) { st.title = String(e.customTitle); return; }
  if (e.type === "agent-name" && e.agentName) { if (!st.title) st.title = String(e.agentName); return; }
  if (e.type === "derived-from") {
    const s = Array.isArray(e.sessions) ? e.sessions[0] : null;
    if (s) st.parent = { id: s.id || null, via: s.via || null };
    return;
  }
  const ts = e.timestamp ? Date.parse(e.timestamp) : NaN;
  const t = Number.isNaN(ts) ? 0 : ts;
  if (!Number.isNaN(ts)) {
    if (st.first === null || ts < st.first) st.first = ts;
    if (st.last === null || ts > st.last) st.last = ts;
  }
  if (e.cwd && !st.cwd) st.cwd = String(e.cwd);
  // How the session was started: "cli" (interactive), "claude-desktop", "sdk-cli" (claude -p)...
  if (e.entrypoint && !st.entrypoint) st.entrypoint = String(e.entrypoint);
  if (e.gitBranch) st.branch = String(e.gitBranch);
  const m = e.message;
  if (e.type === "user" && m) {
    const c = m.content;
    // A "wake" is a user turn that is not a tool result: an owner message, a worker message or a
    // notification (string content, not meta).
    if (typeof c === "string" && !e.isMeta && !Number.isNaN(ts)) st.wakes.push(ts);
    if (Array.isArray(c) && c.some((x) => x && x.type === "tool_result")) { toolResults(e, c, st); return; }
    // The session's first prompt (a headless runner's brief), whatever its origin.
    if (st.firstPrompt == null && !e.isMeta) { const ft = stripWrap(textOf(c)); if (ft) st.firstPrompt = clip(ft, 600); }
    userEvent(e, textOf(c), t, st);
    return;
  }
  if (e.type !== "assistant" || !m) return;
  if (Array.isArray(m.content)) for (const c of m.content) if (c && c.type === "tool_use") toolUse(c, t, st);
  if (!m.usage) return;
  const key = m.id || e.uuid;
  if (key) { if (seen.has(key)) return; seen.add(key); }
  const u = m.usage;
  const inp = u.input_tokens || 0, out = u.output_tokens || 0;
  const cw = u.cache_creation_input_tokens || 0, cr = u.cache_read_input_tokens || 0;
  // [time ms, input, output, cache write, cache read]
  st.calls.push([t, inp, out, cw, cr]);
}

const WRAPPED = /^\s*<(system-reminder|command-|local-command|cross-session|task-notification|agent-message)/;

function userEvent(e, text, t, st) {
  const o = e.origin && typeof e.origin === "object" ? e.origin : null;
  const kind = o && o.kind;
  let mm;
  if ((mm = /you started \((local_[0-9a-f-]+)\) finished a turn\. Its Claude Code session is ([0-9a-f-]{36})/.exec(text))) {
    const tm = /The session "([^"]*)" you started/.exec(text);
    st.events.push({ k: "host_note", t, local: mm[1], cli: mm[2], title: tm ? tm[1] : null });
    return;
  }
  if ((mm = /<agent-message from="([^"]+)"/.exec(text))) { st.events.push({ k: "agent_done", t, id: mm[1] }); return; }
  if (/<task-notification>/.test(text)) {
    const id = /<task-id>([^<]+)<\/task-id>/.exec(text), status = /<status>([^<]+)<\/status>/.exec(text);
    if (id) st.events.push({ k: "agent_done", t, id: id[1], status: status ? status[1] : null });
    return;
  }
  if (kind === "peer" && o.from) {
    st.events.push({ k: "peer", t, from: String(o.from), name: o.name ? String(o.name) : null, text: clip(o.body || stripWrap(text), 600) });
    return;
  }
  const legacyHuman = !kind && !e.isMeta && typeof e.message.content === "string" && e.turnOrigin !== "host_synthetic"
    && !WRAPPED.test(text) && !/^This session is being continued/.test(text) && !/^Background \(from the session that started this one\)/.test(text);
  if ((kind === "human" && !WRAPPED.test(text)) || legacyHuman) {
    if (!text.trim()) return;
    st.events.push({ k: "human", t, text: clip(stripWrap(text), 600) });
  }
}

function stripWrap(s) {
  return String(s).replace(/<\/?pasted_content[^>]*>/g, "").replace(/^Another Claude session sent a message:\s*/, "").replace(/<\/?cross-session-message[^>]*>/g, "").trim();
}

function toolUse(c, t, st) {
  if (!c.id || st.toolSeen[c.id]) return;
  st.toolSeen[c.id] = 1;
  const name = String(c.name || ""), inp = c.input || {};
  let ev = null;
  if (name === "Agent" || name === "Task") {
    ev = { k: "agent", t, type: String(inp.subagent_type || "general-purpose"), desc: clip(inp.description, 200), prompt: clip(inp.prompt), isolation: inp.isolation || null, agentId: null, done: false };
  } else if (/start_session$/.test(name)) {
    ev = { k: "start", t, title: clip(inp.title, 200), name: inp.name || null, host: inp.target === "ssh" ? (inp.host || null) : null, prompt: clip(inp.prompt || ""), local: null };
  } else if (/send_message$/.test(name) || name === "SendMessage") {
    const to = inp.session_id || inp.to || null;
    if (!to) return;
    ev = { k: "send", t, to: String(to), text: clip(inp.message), title: null };
  } else if (name === "Bash" || name === "PowerShell") {
    const cmd = String(inp.command || "");
    if (!GIT_RE.test(cmd)) return;
    ev = { k: "git", t, cmd: clip(cmd, 800) };
  } else return;
  st.events.push(ev);
  if (ev.k !== "git") st.pending[c.id] = ev;
}

function toolResults(e, c, st) {
  for (const r of c) {
    if (!r || r.type !== "tool_result") continue;
    const ev = st.pending[r.tool_use_id];
    if (!ev) continue;
    delete st.pending[r.tool_use_id];
    const txt = textOf(r.content);
    const tur = e.toolUseResult && typeof e.toolUseResult === "object" && !Array.isArray(e.toolUseResult) ? e.toolUseResult : null;
    if (r.is_error) ev.error = true;
    if (ev.k === "agent") {
      ev.agentId = (tur && tur.agentId) || ((/agentId:\s*([0-9a-z]+)/.exec(txt) || [])[1]) || null;
      if (tur && !tur.isAsync && tur.status !== "async_launched") { ev.done = true; ev.doneAt = Date.parse(e.timestamp) || null; }
    } else if (ev.k === "start") {
      const mm = /session_id:\s*(local_[0-9a-f-]+)/.exec(txt);
      if (mm) ev.local = mm[1]; else ev.error = true;
    } else if (ev.k === "send") {
      const mm = /session (local_[0-9a-f-]+) \(\\?"([^"\\]*)\\?"\)/.exec(txt);
      if (mm) { ev.local = mm[1]; ev.title = mm[2]; }
    }
  }
}

// Sum calls inside [since, until] (ms; null = open).
function summarize(calls, since, until) {
  const s = { calls: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, ctxSum: 0, ctxMax: 0, ctxLast: 0, lastAt: null };
  for (const c of calls) {
    const t = c[0];
    if (since != null && t < since) continue;
    if (until != null && t > until) continue;
    const ctx = c[1] + c[3] + c[4];
    s.calls++; s.input += c[1]; s.output += c[2]; s.cacheWrite += c[3]; s.cacheRead += c[4];
    s.ctxSum += ctx; if (ctx > s.ctxMax) s.ctxMax = ctx;
    if (s.lastAt === null || t >= s.lastAt) { s.lastAt = t; s.ctxLast = ctx; }
  }
  s.total = s.input + s.output + s.cacheWrite + s.cacheRead;
  s.ctxAvg = s.calls ? Math.round(s.ctxSum / s.calls) : 0;
  delete s.ctxSum;
  return s;
}

function addSummary(a, b) {
  for (const k of ["calls", "input", "output", "cacheWrite", "cacheRead", "total"]) a[k] += b[k];
  if (b.lastAt != null && (a.lastAt == null || b.lastAt > a.lastAt)) a.lastAt = b.lastAt;
  return a;
}

function emptySummary() {
  return { calls: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, ctxAvg: 0, ctxMax: 0, ctxLast: 0, lastAt: null };
}

const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
function readMeta(file) {
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch {}
  return { agentType: meta.agentType || null, meta: { description: meta.description || null, worktreeBranch: meta.worktreeBranch || null, worktreePath: meta.worktreePath || null, finished: meta.finished === true } };
}

// A Tally keeps state between calls (the board server and the remote reader reuse one instance),
// so a repeated scan reads only what changed: folder listings are re-read only when the folder
// changed, transcripts from their last byte offset, and subagent meta files until they say
// finished. Sessions with no activity inside the window are only re-checked in full every
// `fullEveryMs` (default 5 minutes).
class Tally {
  constructor(opts = {}) {
    this.files = new Map(); this.seen = new Set();
    this.dirCache = new Map();  // folder -> { mtime, names }
    this.sessCache = new Map(); // main transcript -> { subDirMtime, subNames, activity }
    this.metaCache = new Map(); // meta file -> { agentType, meta, size }
    this.fullEveryMs = opts.fullEveryMs != null ? opts.fullEveryMs : 300000;
    this.lastFull = 0; this.lastSince = undefined;
    this.lastScan = null;
  }
  read(file, size) {
    let st = this.files.get(file);
    if (!st) { st = newFileState(); this.files.set(file, st); }
    readFileIncremental(file, st, this.seen, size);
    return st;
  }
  names(dir) {
    const s = statOf(dir);
    if (!s) { this.dirCache.delete(dir); return []; }
    const c = this.dirCache.get(dir);
    if (c && c.mtime === s.mtimeMs) return c.names;
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    this.dirCache.set(dir, { mtime: s.mtimeMs, names });
    return names;
  }
  meta(file, size, mtime, now, full) {
    const c = this.metaCache.get(file);
    if (c && (c.meta.finished || (c.size === size && now - mtime > 120000 && !full))) return c;
    const m = readMeta(file);
    m.size = size;
    this.metaCache.set(file, m);
    return m;
  }
  // Read every transcript in `dirs`. Returns one record per main session with raw calls,
  // so callers can window them however they need.
  // Files not modified since `minMtime` (ms) are skipped: they cannot hold calls in the window.
  scan(dirs, minMtime) {
    const t0 = Date.now();
    const full = minMtime == null || this.lastSince !== minMtime || t0 - this.lastFull >= this.fullEveryMs;
    if (full) { this.lastFull = t0; this.lastSince = minMtime; }
    const fresh = (m) => minMtime == null || m >= minMtime;
    const sessions = [];
    let nMain = 0, nSub = 0, skipped = 0;
    for (const dir of dirs) {
      for (const n of this.names(dir)) {
        if (!n.endsWith(".jsonl")) continue;
        const id = n.slice(0, -6);
        const file = path.join(dir, n);
        const ms = statOf(file);
        if (!ms) continue;
        nMain++;
        const sd = path.join(dir, id, "subagents");
        let ent = this.sessCache.get(file);
        if (!ent) { ent = { subDirMtime: null, subNames: [], activity: 0 }; this.sessCache.set(file, ent); }
        const sds = statOf(sd);
        if (!sds) ent.subNames = [];
        else if (sds.mtimeMs !== ent.subDirMtime) {
          try { ent.subNames = fs.readdirSync(sd).filter((x) => x.endsWith(".jsonl")); } catch { ent.subNames = []; }
          ent.subDirMtime = sds.mtimeMs;
        }
        const warm = fresh(ms.mtimeMs) || (sds && fresh(sds.mtimeMs)) || fresh(ent.activity);
        if (!warm && !full) { skipped++; continue; }
        let activity = Math.max(ms.mtimeMs, sds ? sds.mtimeMs : 0);
        const subs = [];
        for (const s of ent.subNames) {
          const f = path.join(sd, s);
          const ss = statOf(f);
          if (!ss) continue;
          nSub++;
          if (ss.mtimeMs > activity) activity = ss.mtimeMs;
          if (!fresh(ss.mtimeMs)) continue;
          const m = this.meta(path.join(sd, s.replace(/\.jsonl$/, ".meta.json")), ss.size, ss.mtimeMs, t0, full);
          subs.push({ agentId: s.replace(/^agent-/, "").replace(/\.jsonl$/, ""), agentType: m.agentType, meta: m.meta, st: this.read(f, ss.size) });
        }
        ent.activity = activity;
        if (!fresh(ms.mtimeMs) && !subs.length) continue;
        sessions.push({ id, dir: path.basename(dir), main: this.read(file, ms.size), subs });
      }
    }
    this.lastScan = { ms: Date.now() - t0, full, mains: nMain, subs: nSub, skipped };
    return sessions;
  }
}

// A second sign of life for a long build: one tool call can run for a long time with no model
// call. The latest modification time among the changed and untracked files (ignored files do not
// count) of a subagent's own worktree, or null. --no-optional-locks: never take the index lock
// from the agent working there.
const TREE_QUIET_MS = 5 * 60000;    // calls newer than this already show the subagent is alive
const TREE_STALE_MS = 24 * 3600000; // a subagent silent this long is not looked at again
const TREE_MAX_FILES = 2000;
function treeChangedAt(dir) {
  let out;
  try { out = execFileSync("git", ["--no-optional-locks", "-C", dir, "status", "--porcelain", "-z", "--untracked-files=all"], { encoding: "utf8", timeout: 10000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); } catch { return null; }
  let best = null, n = 0;
  const parts = out.split("\0");
  for (let i = 0; i < parts.length && n < TREE_MAX_FILES; i++) {
    if (parts[i].length < 4) continue;
    const s = statOf(path.join(dir, parts[i].slice(3))); // a deleted file has no time
    if (/[RC]/.test(parts[i].slice(0, 2))) i++;          // the next field is the old name
    n++;
    if (s && (best === null || s.mtimeMs > best)) best = Math.round(s.mtimeMs);
  }
  return best;
}

// Only for an unfinished subagent that has its own worktree and has gone quiet.
function subTreeAt(x, now) {
  const dir = x.meta && !x.meta.finished && x.meta.worktreePath;
  const quiet = now - x.st.last;
  return dir && quiet > TREE_QUIET_MS && quiet < TREE_STALE_MS ? treeChangedAt(dir) : null;
}

// Plain-data report for one machine: per-session summaries inside the window plus compact
// call lists (used for checkpoint windows). Sessions with no calls in the window are dropped.
function report(sessions, opts = {}) {
  const since = opts.since != null ? opts.since : null;
  const until = opts.until != null ? opts.until : null;
  const out = [];
  for (const s of sessions) {
    const main = summarize(s.main.calls, since, until);
    const sub = emptySummary();
    const subByType = {};
    let subCalls = [];
    let nSub = 0;
    for (const x of s.subs) {
      const r = summarize(x.st.calls, since, until);
      if (!r.calls) continue;
      nSub++;
      addSummary(sub, r);
      const k = x.agentType || "?";
      subByType[k] = subByType[k] || { n: 0, calls: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      subByType[k].n++; subByType[k].calls += r.calls; subByType[k].output += r.output;
      subByType[k].cacheRead += r.cacheRead; subByType[k].cacheWrite += r.cacheWrite;
      if (opts.withCalls) subCalls = subCalls.concat(x.st.calls);
    }
    const inWin = (t) => (since == null || t >= since) && (until == null || t <= until);
    const active = s.main.last != null && inWin(s.main.last);
    if (!main.calls && !sub.calls && !(opts.withEvents && active)) continue;
    const wakes = s.main.wakes.filter(inWin).length;
    const rec = { id: s.id, dir: s.dir, main, sub, subagents: nSub, subByType, wakes, entrypoint: s.main.entrypoint, firstPrompt: s.main.firstPrompt, exited: !!s.main.exited };
    if (opts.withCalls) {
      // Only time and total tokens are needed for windows; keep them compact.
      rec.calls = s.main.calls.concat(subCalls)
        .filter((c) => inWin(c[0]))
        .map((c) => [c[0], c[1] + c[2] + c[3] + c[4]]);
    }
    if (opts.withEvents) {
      // What the listener needs: titles, parent link, dispatches, messages and git commands.
      rec.title = s.main.title; rec.parent = s.main.parent; rec.cwd = s.main.cwd; rec.branch = s.main.branch;
      rec.first = s.main.first; rec.last = s.main.last;
      rec.events = s.main.events.filter((e) => inWin(e.t));
      // The main session's own call times (rec.calls mixes in its subagents').
      rec.mainCalls = s.main.calls.map((c) => c[0]).filter(inWin);
      rec.subs = s.subs.filter((x) => x.st.last != null && (since == null || x.st.last >= since)).map((x) => {
        const r = summarize(x.st.calls, since, until);
        return {
          agentId: x.agentId, agentType: x.agentType, meta: x.meta, first: x.st.first, last: x.st.last, cwd: x.st.cwd, branch: x.st.branch,
          tree_at: subTreeAt(x, opts.now != null ? opts.now : Date.now()),
          tokens: r.total, calls: r.calls, events: x.st.events.filter((e) => (e.k === "git" || e.k === "agent") && inWin(e.t)),
        };
      });
    }
    out.push(rec);
  }
  return out;
}

function totals(records) {
  const t = { sessions: records.length, calls: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0 };
  for (const r of records) { addSummary(t, r.main); addSummary(t, r.sub); }
  return t;
}

// One-shot helper: tally a project folder on this machine.
function tallyProject(projectPath, opts = {}) {
  const dirs = opts.dirs || transcriptDirs(projectPath, opts.projectsRoot);
  const tally = opts.tally || new Tally();
  const sessions = tally.scan(dirs, opts.since);
  const records = report(sessions, opts);
  return { machine: opts.machine || os.hostname(), project: projectPath, dirs, at: new Date().toISOString(), sessions: records, totals: totals(records) };
}

// Long-lived remote reader (the board keeps one SSH session open per remote machine). Requests
// arrive one JSON object per line on stdin: { id, project, since, until, machine, events }.
// Each answer is one JSON line: { id, ok, data } or { id, ok: false, error }. One Tally is kept
// for the life of the process, so each request reads only what changed since the last one.
function serve(initial, input, output) {
  input = input || process.stdin; output = output || process.stdout;
  const tally = new Tally();
  let buf = initial && initial.length ? initial.toString("utf8") : "";
  const handle = (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch (e) { output.write(JSON.stringify({ ok: false, error: "bad request: " + e.message }) + "\n"); return; }
    try {
      const t0 = Date.now();
      const data = tallyProject(req.project || ".", { since: req.since != null ? Number(req.since) : null, until: req.until != null ? Number(req.until) : null, machine: req.machine, withCalls: true, withEvents: !!req.events, tally });
      data.read_ms = Date.now() - t0;
      data.scan = tally.lastScan;
      output.write(JSON.stringify({ id: req.id, ok: true, data }) + "\n");
    } catch (e) { output.write(JSON.stringify({ id: req.id, ok: false, error: String((e && e.message) || e) }) + "\n"); }
  };
  const drain = () => { let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handle(line); } };
  drain();
  input.on("data", (d) => { buf += d.toString("utf8"); drain(); });
  input.on("end", () => { if (input === process.stdin) process.exit(0); });
  output.write(JSON.stringify({ ready: true, node: process.version }) + "\n");
}

module.exports = { defaultProjectsRoot, encodeProjectPath, expandHome, transcriptDirs, listTranscripts, Tally, summarize, report, totals, tallyProject, newFileState, readFileIncremental, serve };

// Remote entry: `node - <project> <sinceMs|-> <untilMs|-> <machine>` with this file on stdin.
if (process.env.MAVIS_REMOTE_TALLY === "1" && process.argv[1] === "-") {
  {
    const [project, since, until, machine] = process.argv.slice(2);
    const r = tallyProject(project, {
      since: since && since !== "-" ? Number(since) : null,
      until: until && until !== "-" ? Number(until) : null,
      machine, withCalls: true, withEvents: process.env.MAVIS_REMOTE_EVENTS === "1",
    });
    process.stdout.write(JSON.stringify(r));
  }
}
