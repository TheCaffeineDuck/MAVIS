"use strict";
// Read and write .mavis/state/queue.json. The format is fixed (see docs/queue-format.md);
// MAVIS adds only optional fields. Array order is queue order and only the master changes it.
const fs = require("fs");
const path = require("path");

const STATUSES = ["queued", "building", "review", "merged", "live", "done", "cancelled"];
const ORIGINS = ["plan", "owner", "agent"];
const ROLES = ["master", "worker"];
const ROUNDS = ["review", "fix", "doc", "merge"];
// "done": finished with no branch (research, docs-only). It counts as landed but is never live.
const LANDED = new Set(["merged", "live", "done"]);

function nowIso() { return new Date().toISOString(); }

function newQueue(run, at) {
  return { run, started_at: at || nowIso(), sessions: [], meter: [], items: [] };
}

// A queue file made by an override command rather than `mavis run start`. Its started_at is not
// a run start, so the listener does not use it as the run window.
function onDemandQueue() {
  const q = newQueue("run", nowIso());
  q.on_demand = true;
  return q;
}

function readQueue(file) {
  if (!fs.existsSync(file)) return null;
  const q = JSON.parse(fs.readFileSync(file, "utf8"));
  q.sessions = q.sessions || [];
  q.meter = q.meter || [];
  q.items = q.items || [];
  return q;
}

function writeQueue(file, q) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(q, null, 2) + "\n");
  // rename over an existing file is atomic on POSIX; on Windows it can fail while a reader holds
  // the file open, so retry briefly.
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i >= 20) { try { fs.unlinkSync(tmp); } catch {} throw e; }
      sleepMs(25);
    }
  }
}

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Exclusive lock around read-modify-write so two CLI calls cannot lose each other's change.
function withLock(lockFile, fn) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const start = Date.now();
  let fd;
  for (;;) {
    try { fd = fs.openSync(lockFile, "wx"); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // A lock older than 30s is from a crashed process.
      try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 30000) { fs.unlinkSync(lockFile); continue; } } catch {}
      if (Date.now() - start > 10000) throw new Error("queue is locked: " + lockFile);
      sleepMs(50);
    }
  }
  try { fs.writeSync(fd, String(process.pid)); return fn(); } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(lockFile); } catch {}
  }
}

function mutate(file, lockFile, fn, opts = {}) {
  return withLock(lockFile, () => {
    let q = readQueue(file);
    if (!q) {
      if (!opts.create) throw new Error("no run started: " + file + " is missing (run `mavis run start <id>` first)");
      q = onDemandQueue();
    }
    const result = fn(q);
    writeQueue(file, q);
    return result;
  });
}

function findItem(q, id) {
  const i = q.items.findIndex((x) => x.id === id);
  if (i < 0) throw new Error("no item with id " + id);
  return i;
}

function checkIso(v, name) {
  if (v === null) return null;
  if (Number.isNaN(Date.parse(v))) throw new Error(name + " is not an ISO time: " + v);
  return new Date(v).toISOString();
}

// Position helper: {index}|{before}|{after}|{top}|{bottom}; default bottom.
function insertAt(q, item, pos = {}) {
  let idx = q.items.length;
  if (pos.top) idx = 0;
  else if (pos.index != null) idx = Math.max(0, Math.min(q.items.length, Number(pos.index)));
  else if (pos.before) idx = findItem(q, pos.before);
  else if (pos.after) idx = findItem(q, pos.after) + 1;
  q.items.splice(idx, 0, item);
  return idx;
}

function addItem(q, f, cfg) {
  if (!f.id) throw new Error("id is required");
  if (q.items.some((x) => x.id === f.id)) throw new Error("item " + f.id + " already exists");
  if (cfg && f.class && cfg.classes && cfg.classes.length && !cfg.classes.includes(f.class)) throw new Error("class " + f.class + " is not in config classes: " + cfg.classes.join(", "));
  const origin = f.origin || "owner";
  if (!ORIGINS.includes(origin)) throw new Error("origin must be one of " + ORIGINS.join(", "));
  const status = f.status || "queued";
  if (!STATUSES.includes(status)) throw new Error("status must be one of " + STATUSES.join(", "));
  const item = {
    id: f.id, title: f.title || f.id, class: f.class || null, machine: f.machine || null,
    status, origin,
    added_at: checkIso(f.added_at || nowIso(), "added_at"),
    started_at: null, merged_at: null, live_at: null, done_at: null,
    checkpoint: f.checkpoint || null,
    rounds: { review: 0, fix: 0, doc: 0, merge: 0 },
    // Fields set by hand. They win over what the listener derives; see docs/queue-format.md.
    overrides: ["added_at", "origin"],
  };
  for (const k of ["title", "class", "machine", "checkpoint"]) if (f[k]) item.overrides.push(k);
  if (f.status) { item.overrides.push("status"); stampStatus(item, status, f.at); for (const k of ["started_at", "merged_at", "live_at", "done_at"]) if (item[k]) item.overrides.push(k); }
  const idx = insertAt(q, item, f.pos);
  return { item, index: idx };
}

function stampStatus(item, status, at) {
  const t = at ? checkIso(at, "at") : nowIso();
  if ((status === "building" || status === "review") && !item.started_at) item.started_at = t;
  if ((status === "merged" || status === "live") && !item.merged_at) item.merged_at = t;
  if (status === "live" && !item.live_at) item.live_at = t;
  if (status === "done" && !item.done_at) item.done_at = t;
}

function moveItem(q, id, pos) {
  if (!q.items.some((x) => x.id === id)) q.items.push(blankItem(id));
  const i = findItem(q, id);
  const [item] = q.items.splice(i, 1);
  try { return insertAt(q, item, pos); } catch (e) { q.items.splice(i, 0, item); throw e; }
}

// A record for a unit the listener found; it holds only what is set by hand.
function blankItem(id) {
  return { id, title: id, class: null, machine: null, status: "queued", origin: null, added_at: null, started_at: null, merged_at: null, live_at: null, done_at: null, checkpoint: null, rounds: { review: 0, fix: 0, doc: 0, merge: 0 }, overrides: [] };
}

function updateItem(q, id, f, cfg) {
  let i = q.items.findIndex((x) => x.id === id);
  if (i < 0) {
    // A unit the listener found but the file does not hold yet: add it as an override record.
    q.items.push(blankItem(id));
    i = q.items.length - 1;
  }
  const item = q.items[i];
  const ov = Array.isArray(item.overrides) ? item.overrides : null;
  const mark = (k) => { if (ov && !ov.includes(k)) ov.push(k); };
  const before = { ...item };
  if (f.title != null) item.title = f.title;
  if (f.class != null) {
    if (cfg && cfg.classes && cfg.classes.length && !cfg.classes.includes(f.class)) throw new Error("class " + f.class + " is not in config classes");
    item.class = f.class;
  }
  if (f.machine !== undefined) item.machine = f.machine === "null" || f.machine === "" ? null : f.machine;
  if (f.checkpoint !== undefined) item.checkpoint = f.checkpoint === "null" || f.checkpoint === "" ? null : f.checkpoint;
  if (f.origin != null) {
    if (!ORIGINS.includes(f.origin)) throw new Error("origin must be one of " + ORIGINS.join(", "));
    item.origin = f.origin;
  }
  for (const k of ["added_at", "started_at", "merged_at", "live_at", "done_at"]) {
    if (f[k] !== undefined) item[k] = f[k] === "null" ? null : checkIso(f[k], k);
  }
  if (f.status != null) {
    if (!STATUSES.includes(f.status)) throw new Error("status must be one of " + STATUSES.join(", "));
    item.status = f.status;
    // An override status only stamps a time the caller gives; otherwise the derived time stays.
    if (!ov || f.at) stampStatus(item, f.status, f.at);
  }
  for (const k of ["title", "class", "machine", "checkpoint", "origin", "status", "added_at", "started_at", "merged_at", "live_at", "done_at"]) {
    if (f[k] !== undefined || (k.endsWith("_at") && item[k] !== before[k])) mark(k);
  }
  item.rounds = item.rounds || { review: 0, fix: 0, doc: 0, merge: 0 };
  for (const r of ROUNDS) {
    if (f[r] === undefined) continue;
    const v = String(f[r]);
    if (/^[+-]\d+$/.test(v)) {
      // +N / -N on a listener item adjusts the derived count; on a v0.1 item it edits the count.
      if (ov) { item.rounds_adjust = item.rounds_adjust || {}; item.rounds_adjust[r] = (item.rounds_adjust[r] || 0) + Number(v); }
      else item.rounds[r] = Math.max(0, (item.rounds[r] || 0) + Number(v));
    } else if (/^\d+$/.test(v)) { item.rounds[r] = Number(v); mark("rounds." + r); }
    else throw new Error(r + " must be N, +N or -N");
  }
  return item;
}

// Drop hand-set fields so the derived values show again. No fields: drop them all.
function unsetItem(q, id, fieldsToDrop) {
  const i = findItem(q, id);
  const item = q.items[i];
  if (!Array.isArray(item.overrides)) item.overrides = []; // a v0.1 item becomes a plain record
  const drop = fieldsToDrop && fieldsToDrop.length ? fieldsToDrop : item.overrides.slice().concat(["rounds_adjust"]);
  for (const f of drop) {
    if (f === "rounds" || f === "rounds_adjust") { delete item.rounds_adjust; item.overrides = item.overrides.filter((x) => !x.startsWith("rounds.")); continue; }
    item.overrides = item.overrides.filter((x) => x !== f && !(f === "rounds" && x.startsWith("rounds.")));
  }
  return item;
}

function registerSession(q, f) {
  if (!f.id) throw new Error("session id is required (pass it, or run inside Claude Code where $CLAUDE_CODE_SESSION_ID is set)");
  const role = f.role || "worker";
  if (!ROLES.includes(role)) throw new Error("role must be master or worker");
  const existing = q.sessions.find((s) => s.id === f.id);
  if (existing) {
    existing.role = role;
    if (f.machine) existing.machine = f.machine;
    existing.retired_at = null;
    if (f.label) existing.label = f.label;
    return existing;
  }
  const s = { id: f.id, role, machine: f.machine, started_at: checkIso(f.at || nowIso(), "at"), retired_at: null };
  if (f.label) s.label = f.label;
  q.sessions.push(s);
  return s;
}

function retireSession(q, id, at) {
  const s = q.sessions.find((x) => x.id === id || x.id.startsWith(id));
  if (!s) throw new Error("no session " + id);
  s.retired_at = checkIso(at || nowIso(), "at");
  return s;
}

function addMeter(q, pct, at) {
  const v = Number(pct);
  if (!Number.isFinite(v)) throw new Error("meter reading must be a number");
  const r = { at: checkIso(at || nowIso(), "at"), weekly_pct: v };
  q.meter.push(r);
  return r;
}

// Optional field: checkpoints [{id, at}]. Closing a checkpoint stamps landed items that have
// no checkpoint yet with its id.
function addCheckpoint(q, id, at) {
  q.checkpoints = q.checkpoints || [];
  if (q.checkpoints.some((c) => c.id === id)) throw new Error("checkpoint " + id + " already recorded");
  const c = { id, at: checkIso(at || nowIso(), "at") };
  const cut = Date.parse(c.at);
  for (const it of q.items) {
    const landedAt = it.merged_at || it.done_at;
    if (LANDED.has(it.status) && !it.checkpoint && landedAt && Date.parse(landedAt) <= cut) it.checkpoint = id;
  }
  q.checkpoints.push(c);
  return c;
}

function validate(q) {
  const errs = [];
  if (!q || typeof q !== "object") return ["not an object"];
  if (typeof q.run !== "string") errs.push("run must be a string");
  if (Number.isNaN(Date.parse(q.started_at))) errs.push("started_at must be an ISO time");
  for (const k of ["sessions", "meter", "items"]) if (!Array.isArray(q[k])) errs.push(k + " must be an array");
  const ids = new Set();
  for (const it of q.items || []) {
    if (ids.has(it.id)) errs.push("duplicate item id " + it.id);
    ids.add(it.id);
    if (!STATUSES.includes(it.status)) errs.push(it.id + ": bad status " + it.status);
    if (it.origin && !ORIGINS.includes(it.origin)) errs.push(it.id + ": bad origin " + it.origin);
  }
  for (const s of q.sessions || []) if (!ROLES.includes(s.role)) errs.push("session " + s.id + ": bad role " + s.role);
  return errs;
}

module.exports = {
  STATUSES, ORIGINS, ROLES, ROUNDS, LANDED,
  newQueue, onDemandQueue, unsetItem, readQueue, writeQueue, withLock, mutate,
  addItem, moveItem, updateItem, registerSession, retireSession, addMeter, addCheckpoint, validate, findItem,
};
