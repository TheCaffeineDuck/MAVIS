"use strict";
// Gather everything the board needs: transcripts on this machine (and remote machines over SSH),
// git, the optional plan file and the optional override file, then derive units and compute the
// scorecard. Nothing here asks the master for anything.
const path = require("path");
const { execSync, exec } = require("child_process");
const { loadConfig, paths } = require("./config");
const { readQueue } = require("./queue");
const { Tally, transcriptDirs, report } = require("./tally");
const { fetchRemoteSync } = require("./remote");
const { computeScorecard } = require("./scorecard");
const { snapshot, GitCache } = require("./git");
const { readPlan, planIdsAt } = require("./plan");
const { derive } = require("./listen");
const { CodexReader } = require("./codex");

function parseRegister(out) {
  const s = String(out).trim();
  try {
    const j = JSON.parse(s);
    if (j && typeof j === "object" && "opened" in j) return { opened: Number(j.opened), closed: Number(j.closed) };
  } catch {}
  const nums = s.match(/-?\d+/g);
  if (nums && nums.length >= 2) return { opened: Number(nums[0]), closed: Number(nums[1]) };
  throw new Error("register command output not understood (want JSON {opened, closed} or two numbers): " + s.slice(0, 120));
}

function runRegisterSync(root, reg) {
  if (!reg || !reg.command) return null;
  try {
    const out = execSync(reg.command, { cwd: reg.cwd ? path.resolve(root, reg.cwd) : root, timeout: 30000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    return { ...parseRegister(out), at: new Date().toISOString() };
  } catch (e) { return { error: String(e.message || e).slice(0, 300), at: new Date().toISOString() }; }
}

function runRegister(root, reg) {
  return new Promise((resolve) => {
    if (!reg || !reg.command) return resolve(null);
    exec(reg.command, { cwd: reg.cwd ? path.resolve(root, reg.cwd) : root, timeout: 30000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve({ error: String(err.message || err).slice(0, 300), at: new Date().toISOString() });
      try { resolve({ ...parseRegister(stdout), at: new Date().toISOString() }); } catch (e) { resolve({ error: e.message, at: new Date().toISOString() }); }
    });
  });
}

// The window transcripts are read in. Order: --since, config run.since, the start of a run made
// with `mavis run start`, else the last run.lookback_h hours (default 24). The board then narrows
// to the derived run start (first entry of the most recent master session).
function windowStart(cfg, q, opts) {
  if (opts.since != null) return { since: opts.since, explicit: true };
  if (cfg.run && cfg.run.since) return { since: Date.parse(cfg.run.since), explicit: true };
  if (q && !q.on_demand && q.started_at && !opts.noOverrides) return { since: Date.parse(q.started_at), explicit: true };
  const h = Number((cfg.run && cfg.run.lookback_h) || 24);
  return { since: (opts.now || Date.now()) - h * 3600000, explicit: false };
}

// Transcripts on this machine. `tally` (a long-lived Tally) makes repeated reads incremental;
// the scan's file filter uses the window start rounded down to 10 minutes so a moving lookback
// window does not force a full re-check on every pass.
function localTally(root, cfg, since, tally, now) {
  const dirs = cfg.transcript_dirs || transcriptDirs(root, cfg.projects_root);
  const t = tally || new Tally();
  const floor = since != null ? Math.floor(since / 600000) * 600000 : null;
  return { machine: cfg.local_machine, sessions: report(t.scan(dirs, floor), { since, withCalls: true, withEvents: true, now }), dirs, scan: t.lastScan };
}

function remoteMachines(cfg) {
  return Object.entries(cfg.machines || {}).filter(([n, m]) => n !== cfg.local_machine && m && m.remote);
}

// Turn the listener's view into the queue shape the scorecard reads.
function synthQueue(q, d, win, cfg) {
  const started = win.explicit ? win.since : (d.run_start || win.since);
  const reg = new Map(((q && q.sessions) || []).map((s) => [String(s.id).toLowerCase(), s]));
  const sessions = d.sessions
    .filter((s) => win.explicit || !d.run_start || (s.last_at && Date.parse(s.last_at) >= d.run_start))
    .map((s) => {
      const r = [...reg.entries()].find(([k]) => s.id.toLowerCase().startsWith(k));
      const v = r ? r[1] : null;
      // Retired: the registry says so, or a later master took over (derived).
      const retired = (v && v.retired_at) || (s.retired ? s.last_at : null);
      return { id: s.id, provider: s.provider, role: s.provider === "openai" ? "worker" : v && (v.role === "master" || v.role === "worker") ? v.role : s.role, machine: s.machine, label: (v && v.label) || s.label, started_at: s.first_at, retired_at: retired || null, units: s.units, active: s.active, live: s.live && !retired, idle: !!s.idle && !retired, exited: !!s.exited, state: retired && s.state !== "retired" && s.state !== "current master" ? "ended" : s.state, parent: s.parent, title: s.title, files_at: s.files_at };
    });
  return {
    run: (q && !q.on_demand && q.run) || (cfg.run && cfg.run.name) || "current run",
    started_at: new Date(started).toISOString(),
    sessions, meter: (q && q.meter) || [], checkpoints: q && q.checkpoints, items: d.items, live_machines: d.restart ? d.restart.live_machines : null,
    // The run's real master (hand-set roles and headless runners already applied by the listener).
    current_master: d.restart && d.restart.current_master ? d.restart.current_master.id : null,
  };
}

function finish(sc, d, qs, plan, extra) {
  // Session rows: add what the listener knows (label, units, parent).
  const byId = new Map(qs.sessions.map((s) => [s.id, s]));
  for (const row of sc.sessions) {
    const s = byId.get(row.id);
    if (s) Object.assign(row, { provider: s.provider || row.provider, label: s.label, units: s.units, active: s.active, live: s.live, idle: !!s.idle, exited: !!s.exited, state: s.state, parent: s.parent, title: s.title, files_at: s.files_at });
  }
  sc.events = d.events;
  sc.activity = d.activity;
  sc.git = d.git;
  sc.plan = plan ? { file: plan.file, items: plan.items.length, error: plan.error } : null;
  sc.listener = { from_descriptions: d.from_descriptions, run_start: d.run_start ? new Date(d.run_start).toISOString() : null };
  sc.restart = d.restart;
  sc.unpicked = d.unpicked;
  return Object.assign(sc, extra);
}

// Machines whose transcripts could not be read (or not yet): their sessions and tokens are
// missing from the totals, so the board must say the numbers are incomplete.
function incompleteMachines(machines) {
  const out = [];
  for (const m of machines) {
    if (m.pending) out.push({ machine: m.machine, state: "pending", cause: "first read over SSH still running" });
    else if (m.error) out.push({ machine: m.machine, state: m.stale_from ? "stale" : "failed", cause: m.error, last_good_at: m.stale_from || null });
  }
  return out;
}

// Replay: drop everything recorded after `until` (ms) from one machine's tally, as if read then.
function clipAt(md, until) {
  const keep = [];
  for (const r of md.sessions || []) {
    if (r.first != null && r.first > until) continue;
    if (r.calls) r.calls = r.calls.filter((c) => c[0] <= until);
    if (r.mainCalls) r.mainCalls = r.mainCalls.filter((t) => t <= until);
    if (r.events) r.events = r.events.filter((e) => e.t <= until);
    const ts = [...(r.calls || []).map((c) => c[0]), ...(r.events || []).map((e) => e.t)];
    if (r.last != null && r.last > until) r.last = ts.length ? Math.max(...ts) : r.first;
    r.subs = (r.subs || []).filter((x) => x.first == null || x.first <= until).map((x) => {
      const done = x.last != null && x.last <= until;
      return { ...x, last: x.last != null ? Math.min(x.last, until) : x.last, tree_at: x.tree_at != null && x.tree_at <= until ? x.tree_at : null, meta: done ? x.meta : { ...(x.meta || {}), finished: false }, events: (x.events || []).filter((e) => e.t <= until) };
    });
    keep.push(r);
  }
  md.sessions = keep;
  return md;
}

function gather(root, cfg, opts, getLocal, getRemote, getSnap, register, codexReader) {
  const ph = {};
  const lap = (k, f) => { const t = Date.now(); const r = f(); ph[k] = Date.now() - t; return r; };
  const q = opts.noOverrides ? null : readQueue(paths(root).queue);
  const win = windowStart(cfg, q, opts);
  const machines = [lap("local_ms", () => getLocal(win.since))];
  if (!opts.noRemote) for (const [name, m] of remoteMachines(cfg)) machines.push(getRemote(name, m.remote, win.since));
  const snap = opts.noGit ? null : lap("git_ms", () => getSnap(win.since));
  // OpenAI Codex rollouts on this machine (skipped when the folders are missing).
  const codex = opts.noCodex ? [] : lap("codex_ms", () => (codexReader || new CodexReader()).read(root, cfg, { since: win.since, until: opts.until, snap, machine: cfg.local_machine }));
  const plan = cfg.plan ? lap("plan_ms", () => readPlan(root, cfg.plan)) : null;
  if (opts.until != null) for (const m of machines) clipAt(m, opts.until);
  const planAt = plan && plan.file ? (t) => planIdsAt(root, cfg.plan, plan.file, t) : null;
  const d = lap("derive_ms", () => derive({ cfg, machines, queue: q, plan, snap, now: opts.now, until: opts.until, noOverrides: !!opts.noOverrides, codex, since: win.since, runExplicit: win.explicit, runSince: win.explicit ? win.since : null, planAt, debug: !!opts.debug }));
  const qs = synthQueue(q, d, win, cfg);
  const sc = lap("scorecard_ms", () => computeScorecard({ cfg, queue: qs, tallies: machines, codex, register, now: opts.now }));
  const incomplete = incompleteMachines(machines);
  const out = finish(sc, d, qs, plan, { config_found: cfg._exists, overrides_file: !!q, incomplete, complete: incomplete.length === 0, remote_pending: incomplete.filter((x) => x.state === "pending").map((x) => x.machine) });
  out.read = {
    phases: ph,
    local_scan: machines[0].scan || null,
    remote: machines.slice(1).map((m) => ({ machine: m.machine, at: m.read_at || null, fetch_ms: m.fetch_ms != null ? m.fetch_ms : null, read_ms: m.read_ms != null ? m.read_ms : null, scan: m.scan || null, error: m.error || null })),
    git: snap ? snap.incremental || "full" : null,
  };
  out.window_since = win.since;
  return out;
}

// One-shot, synchronous: used by `mavis status`.
function collectSync(root, opts = {}) {
  const cfg = loadConfig(root, opts.config);
  const register = opts.noRegister ? null : runRegisterSync(root, cfg.register);
  return gather(root, cfg, opts,
    (since) => localTally(root, cfg, since, undefined, opts.until != null ? opts.until : opts.now),
    (name, r, since) => fetchRemoteSync(root, name, r, since),
    (since) => snapshot(root, cfg, since),
    register);
}

// Long-lived pass for the board (run inside the board's worker thread, see server.js). Keeps a
// Tally and the last git snapshot so each pass reads only what changed. Remote tallies are read
// by the board's main thread and handed in: `remotes` maps machine name -> the latest result.
class Collector {
  constructor(root, opts = {}) {
    this.root = root;
    this.opts = opts;
    this.tally = new Tally();
    this.git = new GitCache(root);
    this.codex = new CodexReader();
  }
  pass(remotes, register) {
    const t0 = Date.now();
    const cfg = loadConfig(this.root, this.opts.config);
    const sc = gather(this.root, cfg, { ...this.opts },
      (since) => localTally(this.root, cfg, since, this.tally),
      (name) => (remotes && remotes[name]) || { machine: name, pending: true, sessions: [] },
      // The git window moves with a lookback; round it so the snapshot can be reused.
      (since) => this.git.get(cfg, Math.floor(since / 3600000) * 3600000),
      register || null, this.codex);
    sc.refresh_s = (cfg.board && cfg.board.refresh_s) || 30;
    sc.root = this.root;
    sc.pass = { started_at: new Date(t0).toISOString(), finished_at: new Date().toISOString(), ms: Date.now() - t0 };
    return sc;
  }
  // Same as pass() but reads remote machines itself (used by tests and one-off callers).
  status() { return this.pass(null, null); }
}

module.exports = { collectSync, Collector, parseRegister, runRegister, windowStart, remoteMachines, gather };
