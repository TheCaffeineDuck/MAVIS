"use strict";
// Board server. Reads files only; never calls a model.
//
// The status is computed in the background, one pass at a time, on the refresh interval:
// - a worker thread runs each pass (transcripts, git, plan, listener, scorecard), so a long pass
//   never blocks the server or the SSH reads;
// - the main thread keeps one SSH reader per remote machine and hands the latest result to each
//   pass; a failed read keeps the last good data, marked stale, and the board says so;
// - /api/status answers at once with the last finished snapshot (the one saved by an earlier
//   board is served until the first pass finishes).
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Worker } = require("worker_threads");
const { loadConfig, paths } = require("./config");
const { readQueue } = require("./queue");
const { RemoteReader } = require("./remote");
const { runRegister, windowStart, remoteMachines } = require("./collect");

const BOARD_DIR = path.join(__dirname, "..", "board");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

class Board {
  constructor(root, opts = {}) {
    this.root = root;
    this.opts = opts;
    this.stateDir = opts.stateDir || paths(root).state;
    this.snapFile = path.join(this.stateDir, "snapshot.json");
    this.body = null;        // last snapshot (JSON string)
    this.meta = null;        // { at, ms, refresh_s, from_previous_board }
    this.running = null;     // { started_at } while a pass runs
    this.passes = 0;
    this.lastError = null;
    this.remotes = new Map(); // name -> { reader, cfg, data, good, goodAt, at, pending }
    this.register = { data: null, at: 0, pending: false };
    this.waiters = [];
    this.timer = null;
    this.closed = false;
    this.loadPrevious();
  }

  loadPrevious() {
    try {
      const raw = fs.readFileSync(this.snapFile, "utf8");
      const sc = JSON.parse(raw);
      if (sc && sc.root && path.resolve(sc.root).toLowerCase() === path.resolve(this.root).toLowerCase()) {
        this.body = raw;
        this.meta = { at: Date.parse(sc.pass && sc.pass.finished_at) || Date.parse(sc.generated_at) || null, ms: sc.pass ? sc.pass.ms : null, refresh_s: sc.refresh_s || 30, from_previous_board: true };
      }
    } catch {}
  }

  config() { try { return loadConfig(this.root, this.opts.config); } catch (e) { this.lastError = String(e.message || e); return null; } }

  windowSince(cfg) {
    try { return windowStart(cfg, this.opts.noOverrides ? null : readQueue(paths(this.root).queue), this.opts).since; } catch { return Date.now() - 24 * 3600000; }
  }

  // Start a remote read when its interval is up. Never waits.
  refreshRemotes(cfg) {
    if (this.opts.noRemote) return [];
    const since = this.windowSince(cfg);
    const started = [];
    for (const [name, m] of remoteMachines(cfg)) {
      const key = JSON.stringify(m.remote);
      let st = this.remotes.get(name);
      if (st && st.key !== key) { st.reader.close(); st = null; }
      if (!st) { st = { key, reader: new RemoteReader(this.root, name, m.remote), data: null, good: null, goodAt: null, at: 0, pending: null }; this.remotes.set(name, st); }
      const every = (m.remote.refresh_s || (cfg.board && cfg.board.refresh_s) || 30) * 1000;
      if (st.pending || Date.now() - st.at < every) { if (st.pending) started.push(st.pending); continue; }
      // Rounded so a moving lookback window does not force a full re-read on the remote.
      const s = Math.floor(since / 600000) * 600000;
      st.pending = st.reader.fetch(s).then((d) => {
        st.at = Date.now(); st.pending = null;
        d.read_at = new Date(st.at).toISOString();
        if (!d.error) { st.good = d; st.goodAt = st.at; st.data = d; }
        else st.data = d;
      });
      started.push(st.pending);
    }
    return started;
  }

  // What each pass gets for a remote machine: the latest good read, marked stale when the last
  // read failed; the failure alone when no read ever worked; pending before the first answer.
  remoteInputs() {
    const out = {};
    for (const [name, st] of this.remotes) {
      if (!st.data) out[name] = { machine: name, pending: true, sessions: [] };
      else if (!st.data.error) out[name] = st.data;
      else if (st.good) out[name] = { ...st.good, error: st.data.error, stale_from: new Date(st.goodAt).toISOString(), read_at: st.data.read_at };
      else out[name] = st.data;
    }
    return out;
  }

  refreshRegister(reg) {
    if (!reg || !reg.command) return;
    const ttl = (reg.refresh_s || 300) * 1000;
    if (this.register.pending || Date.now() - this.register.at < ttl) return;
    this.register.pending = true;
    runRegister(this.root, reg).then((d) => { this.register = { data: d, at: Date.now(), pending: false }; });
  }

  worker() {
    if (this.w) return this.w;
    this.w = new Worker(path.join(__dirname, "pass-worker.js"), { workerData: { root: this.root, opts: this.opts } });
    this.w.on("message", (m) => this.passDone(m));
    this.w.on("error", (e) => this.passDone({ ok: false, error: "pass worker failed: " + String((e && e.stack) || e) }));
    this.w.on("exit", () => { const was = this.w; this.w = null; if (this.running && was) this.passDone({ ok: false, error: "pass worker exited" }); });
    return this.w;
  }

  async start() {
    const cfg = this.config();
    // The first pass waits (up to 20 s) for the first remote reads, so it is complete when it can be.
    const first = cfg ? this.refreshRemotes(cfg) : [];
    if (first.length) {
      let t;
      await Promise.race([Promise.all(first), new Promise((r) => { t = setTimeout(r, 20000); })]);
      clearTimeout(t);
    }
    this.runPass();
  }

  runPass() {
    clearTimeout(this.timer);
    if (this.running || this.closed) return;
    const cfg = this.config();
    if (cfg) { this.refreshRemotes(cfg); this.refreshRegister(cfg.register); }
    this.running = { started_at: Date.now() };
    this.worker().postMessage({ remotes: this.remoteInputs(), register: this.register.data });
  }

  passDone(m) {
    if (!this.running) return;
    const started = this.running.started_at;
    this.running = null;
    this.passes++;
    const refresh = ((m && m.refresh_s) || (this.meta && this.meta.refresh_s) || 30);
    if (m.ok) {
      this.body = m.body;
      this.meta = { at: Date.now(), ms: m.ms, wall_ms: Date.now() - started, refresh_s: refresh, from_previous_board: false };
      this.lastError = null;
      fs.mkdir(this.stateDir, { recursive: true }, () => fs.writeFile(this.snapFile + ".tmp", m.body, (e) => { if (!e) fs.rename(this.snapFile + ".tmp", this.snapFile, () => {}); }));
    } else this.lastError = m.error;
    for (const w of this.waiters.splice(0)) w();
    if (this.closed) return;
    // Next pass one interval after this one started; never back to back.
    const wait = Math.max(1000, refresh * 1000 - (Date.now() - started));
    this.timer = setTimeout(() => this.runPass(), wait);
  }

  // The snapshot with what changes between passes, without re-encoding the whole body.
  status() {
    const now = Date.now();
    const info = {
      served_at: new Date(now).toISOString(),
      pass_running: !!this.running,
      pass_running_s: this.running ? Math.round((now - this.running.started_at) / 1000) : null,
      snapshot_at: this.meta && this.meta.at ? new Date(this.meta.at).toISOString() : null,
      snapshot_age_s: this.meta && this.meta.at ? Math.round((now - this.meta.at) / 1000) : null,
      from_previous_board: !!(this.meta && this.meta.from_previous_board),
      last_pass_ms: this.meta ? this.meta.ms : null,
      pass_slow: !!(this.meta && this.meta.ms != null && this.meta.ms > this.meta.refresh_s * 1000),
      passes: this.passes,
      pass_error: this.lastError,
    };
    if (!this.body) return JSON.stringify({ pending: true, root: this.root, ...info });
    const head = JSON.stringify(info);
    return head.slice(0, -1) + "," + this.body.slice(1);
  }

  waitFirst(ms) {
    if (this.body && !(this.meta && this.meta.from_previous_board)) return Promise.resolve();
    return new Promise((r) => { const t = setTimeout(r, ms); this.waiters.push(() => { clearTimeout(t); r(); }); });
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const st of this.remotes.values()) st.reader.close();
    if (this.w) { const w = this.w; this.w = null; w.terminate(); }
    for (const w of this.waiters.splice(0)) w();
  }
}

function createServer(root, opts) {
  const board = new Board(root, opts || {});
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/status") {
      // ?wait=1: hold the answer until the first pass of this board has finished (tests, scripts).
      if (url.searchParams.get("wait")) await board.waitFirst(Number(url.searchParams.get("wait")) > 1 ? Number(url.searchParams.get("wait")) * 1000 : 120000);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(board.status());
    }
    if (url.pathname === "/api/refresh") { board.runPass(); res.writeHead(202, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, pass_running: !!board.running })); }
    if (url.pathname === "/api/ping") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, root, pid: process.pid, stateDir: board.stateDir })); }
    const name = url.pathname === "/" ? "index.html" : path.basename(url.pathname);
    const file = path.join(BOARD_DIR, name);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  srv.board = board;
  srv.on("listening", () => board.start());
  srv.on("close", () => board.close());
  return srv;
}

function listen(root, port, opts) {
  return new Promise((resolve, reject) => {
    const srv = createServer(root, opts);
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve(srv));
  });
}

module.exports = { createServer, listen, Board };
