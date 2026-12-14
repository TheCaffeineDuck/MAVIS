"use strict";
// Finish estimate. For each class and machine: the median (low) and upper quartile (high) time
// of the last 10 landed units of that class, spread across that machine's worker slots. Until a
// class has 3 landed units, the config's fallback pace is used.
const { LANDED } = require("./queue");

const MIN = 60000;

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function landedDurations(items) {
  return items
    .filter((it) => LANDED.has(it.status) && it.started_at && it.merged_at)
    .map((it) => ({ cls: it.class, machine: it.machine, end: Date.parse(it.merged_at), ms: Date.parse(it.merged_at) - Date.parse(it.started_at) }))
    .filter((d) => d.ms >= 0)
    .sort((a, b) => b.end - a.end);
}

// Returns a function (cls, machine) -> { low, high, basis, n } in ms.
function paceModel(items, cfg) {
  const durs = landedDurations(items);
  const cache = new Map();
  return function pace(cls, machine) {
    const key = cls + "\u0000" + machine;
    if (cache.has(key)) return cache.get(key);
    const ofClass = durs.filter((d) => d.cls === cls);
    let r;
    if (ofClass.length < 3) {
      const min = (cfg.fallback_pace_min && cfg.fallback_pace_min[cls]) || cfg.default_pace_min || 60;
      r = { low: min * MIN, high: min * MIN, basis: "fallback", n: ofClass.length };
    } else {
      const onMachine = ofClass.filter((d) => d.machine === machine);
      const pool = (onMachine.length >= 3 ? onMachine : ofClass).slice(0, 10).map((d) => d.ms).sort((a, b) => a - b);
      r = { low: quantile(pool, 0.5), high: quantile(pool, 0.75), basis: onMachine.length >= 3 ? "machine" : "class", n: pool.length };
    }
    cache.set(key, r);
    return r;
  };
}

// Simulate worker lanes. Each machine with live sessions has `slots` lanes (every configured
// machine when `live` is not given). In-progress items hold a lane until their expected end; an
// item already past its expected time is given a short overrun (a quarter of its pace, at least
// 10 minutes) so no finish ever equals "now". Paused items resume first, then queued items, each
// taking the lane that frees first on its machine. An item with no machine in the plan is spread
// across the live machines: it takes the lane that frees first, ties going to the machine that has
// taken the fewest such items, and is marked `any`. An item whose machine has no live session is
// not scheduled: it waits for that machine.
function simulate(items, cfg, pace, now, which, live) {
  const lanes = [];
  const known = new Set(Object.keys(cfg.machines || {}));
  for (const [name, m] of Object.entries(cfg.machines || {})) {
    if (live && !live.has(name)) continue;
    const n = Math.max(1, Number(m.slots) || 1);
    for (let i = 0; i < n; i++) lanes.push({ machine: name, free: now });
  }
  const res = new Map();
  const waitFor = (it) => {
    if (!lanes.length) return it.machine || "a live machine";
    if (it.machine && known.has(it.machine) && !lanes.some((l) => l.machine === it.machine)) return it.machine;
    return null;
  };
  const spread = new Map(); // machine -> unassigned items given to it
  const pickAny = (it) => {
    let best = null;
    for (const l of lanes) {
      if (!best || l.free < best.free || (l.free === best.free && (spread.get(l.machine) || 0) < (spread.get(best.machine) || 0))) best = l;
    }
    spread.set(best.machine, (spread.get(best.machine) || 0) + 1);
    const dur = pace(it.class, best.machine)[which];
    return { lane: best, end: best.free + dur, dur, any: true };
  };
  const pick = (it) => {
    if (!it.machine) return pickAny(it);
    let cands = lanes;
    if (it.machine && lanes.some((l) => l.machine === it.machine)) cands = lanes.filter((l) => l.machine === it.machine);
    let best = null, bestEnd = Infinity, bestDur = 0;
    for (const l of cands) {
      const dur = pace(it.class, l.machine)[which];
      const end = l.free + dur;
      if (end < bestEnd) { best = l; bestEnd = end; bestDur = dur; }
    }
    return { lane: best, end: bestEnd, dur: bestDur };
  };
  // In progress first: they already hold a slot.
  for (const it of items) {
    if (it.status !== "building" && it.status !== "review") continue;
    if (!lanes.length) { res.set(it.id, { waiting: it.machine || "a live machine" }); continue; }
    const p = pick(it);
    const s0 = it.resumed_at || it.started_at;
    const started = s0 ? Date.parse(s0) : now;
    let end = started + p.dur, overrun = 0;
    if (end <= now) { overrun = now - end; end = now + Math.max(10 * MIN, p.dur / 4); }
    p.lane.free = Math.max(p.lane.free, end);
    res.set(it.id, { end, machine: p.lane.machine, overrun, any: !!p.any });
  }
  for (const st of ["paused", "queued"]) {
    for (const it of items) {
      if (it.status !== st) continue;
      const w = waitFor(it);
      if (w) { res.set(it.id, { waiting: w }); continue; }
      const p = pick(it);
      p.lane.free = p.end;
      res.set(it.id, { end: p.end, machine: p.lane.machine, any: !!p.any });
    }
  }
  return res;
}

// `live`: machine names with live sessions (null: every configured machine counts).
function estimate(items, cfg, now, live) {
  now = now || Date.now();
  const liveSet = Array.isArray(live) ? new Set(live) : null;
  const pace = paceModel(items, cfg);
  const lo = simulate(items, cfg, pace, now, "low", liveSet);
  const hi = simulate(items, cfg, pace, now, "high", liveSet);
  const perItem = {};
  let finishLow = null, finishHigh = null;
  const left = new Set();
  let waiting = 0;
  for (const [id, r] of lo) {
    const it = items.find((x) => x.id === id);
    if (r.waiting) {
      waiting++; left.add(r.waiting);
      perItem[id] = { machine: it.machine || null, waiting_for: r.waiting, eta_low: null, eta_high: null };
      continue;
    }
    const h = hi.get(id);
    const p = pace(it.class, r.machine);
    perItem[id] = {
      machine: r.machine,
      any: !!r.any,
      eta_low: new Date(r.end).toISOString(),
      eta_high: new Date(h.end).toISOString(),
      remaining_low_min: Math.round((r.end - now) / MIN),
      remaining_high_min: Math.round((h.end - now) / MIN),
      unit_low_min: Math.round(p.low / MIN),
      unit_high_min: Math.round(p.high / MIN),
      overrun_min: r.overrun ? Math.round(r.overrun / MIN) : 0,
      basis: p.basis,
    };
    finishLow = Math.max(finishLow || 0, r.end);
    finishHigh = Math.max(finishHigh || 0, h.end);
  }
  return {
    at: new Date(now).toISOString(),
    remaining: lo.size,
    scheduled: lo.size - waiting,
    waiting,
    live_machines: liveSet ? [...liveSet].sort() : Object.keys(cfg.machines || {}),
    excluded_machines: [...left].sort(),
    finish_low: finishLow ? new Date(finishLow).toISOString() : null,
    finish_high: finishHigh ? new Date(finishHigh).toISOString() : null,
    items: perItem,
  };
}

module.exports = { estimate, paceModel, simulate, quantile, landedDurations };
