"use strict";
// Pure computation: queue + config + tallies -> scorecard and tripwires. No I/O here.
const { LANDED, ROUNDS } = require("./queue");
const { estimate } = require("./estimate");
const { codexUsage } = require("./codex");

function landedItems(q) { return q.items.filter((it) => LANDED.has(it.status)); }
// When a landed unit landed: merged, or (status done, no branch) when its last dispatch returned.
const landedAt = (it) => it.merged_at || it.done_at || null;

function sumRounds(r) { return ROUNDS.reduce((a, k) => a + ((r && r[k]) || 0), 0); }

// Match tally records to registered sessions. A registered id may be a prefix of the transcript
// id. Unmatched records still count, as role "unregistered".
function mapSessions(q, cfg, machineTallies, codex) {
  const rows = [];
  const used = new Set();
  const all = [];
  for (const mt of machineTallies) for (const rec of mt.sessions || []) all.push({ machine: mt.machine, rec });
  const codexById = new Map((codex || []).map((r) => [r.id, r]));
  for (const s of q.sessions) {
    // A Codex session: its tokens come from its rollout, never from a Claude transcript.
    if (s.provider === "openai") { rows.push(codexRow(s, codexById.get(s.id) || null, s.machine || cfg.local_machine)); continue; }
    const sid = String(s.id).toLowerCase();
    const hit = all.find((x) => !used.has(x.rec) && x.rec.id.toLowerCase().startsWith(sid) && (!s.machine || s.machine === x.machine));
    if (hit) used.add(hit.rec);
    rows.push(row(s, hit ? hit.rec : null, s.machine || (hit && hit.machine) || cfg.local_machine));
  }
  for (const x of all) {
    if (used.has(x.rec)) continue;
    rows.push(row({ id: x.rec.id, role: "unregistered", machine: x.machine, started_at: null, retired_at: null }, x.rec, x.machine));
  }
  return rows;
}

function codexRow(s, r, machine) {
  const u = r ? codexUsage(r) : null;
  return {
    id: s.id, provider: "openai", transcript: r ? r.file : null, label: s.label || null, role: "worker", machine,
    started_at: s.started_at || null, retired_at: s.retired_at || null, found: !!r,
    calls: r ? r.calls : 0, output: u ? u.output : 0, input: u ? u.input : 0, reasoning: u ? u.reasoning : 0,
    cache_read: u ? u.cache_read : 0, cache_write: u ? u.cache_write : 0, tokens: u ? u.tokens : 0,
    ctx_avg: 0, ctx_max: u ? u.ctx_current : 0, ctx_current: u ? u.ctx_current : 0,
    last_call_at: r && r.last != null ? new Date(r.last).toISOString() : null,
    subagents: 0, sub_calls: 0, sub_output: 0, sub_cache_read: 0, sub_cache_write: 0, sub_tokens: 0, wakes: 0,
    _calls: [],
  };
}

function row(s, rec, machine) {
  const m = rec ? rec.main : null, sub = rec ? rec.sub : null;
  return {
    id: s.id, provider: "anthropic", transcript: rec ? rec.id : null, label: s.label || null, role: s.role, machine,
    started_at: s.started_at || null, retired_at: s.retired_at || null,
    found: !!rec,
    calls: m ? m.calls : 0, output: m ? m.output : 0, input: m ? m.input : 0,
    cache_read: m ? m.cacheRead : 0, cache_write: m ? m.cacheWrite : 0, tokens: m ? m.total : 0,
    ctx_avg: m ? m.ctxAvg : 0, ctx_max: m ? m.ctxMax : 0, ctx_current: m ? m.ctxLast : 0,
    // The session's latest call, its subagents' included.
    last_call_at: rec && Math.max(m.lastAt || 0, sub.lastAt || 0) ? new Date(Math.max(m.lastAt || 0, sub.lastAt || 0)).toISOString() : null,
    subagents: rec ? rec.subagents : 0,
    sub_calls: sub ? sub.calls : 0, sub_output: sub ? sub.output : 0,
    sub_cache_read: sub ? sub.cacheRead : 0, sub_cache_write: sub ? sub.cacheWrite : 0, sub_tokens: sub ? sub.total : 0,
    wakes: rec ? rec.wakes : 0,
    _calls: rec && rec.calls ? rec.calls : [],
  };
}

// Checkpoint windows. A landed unit counts in the window that contains its landed time (merged_at,
// or done_at for a unit with no branch), whether or not it is live yet. Going live never moves a
// unit: its checkpoint field (often read from a deploy label) only names windows when the queue
// has no checkpoint marks. With queue.checkpoints (optional MAVIS field), each mark closes a window
// from the previous mark. The first window takes everything landed up to its mark, and the open
// window takes everything after the last mark (plus landed units with no time), so the windows'
// landed counts add up to the run's landed total.
function checkpointWindows(q) {
  const start = Date.parse(q.started_at);
  const landed = landedItems(q);
  const t = (it) => { const v = landedAt(it); return v ? Date.parse(v) : NaN; };
  let marks;
  if (Array.isArray(q.checkpoints) && q.checkpoints.length) {
    marks = q.checkpoints.map((c) => ({ id: c.id, at: Date.parse(c.at) }));
  } else {
    // No marks: each checkpoint label closes at the latest time one of its units went live (or
    // landed, if none is live), which is when that checkpoint shipped.
    const ends = new Map();
    for (const it of landed) {
      if (!it.checkpoint) continue;
      const e = Math.max(...[it.live_at, landedAt(it)].filter(Boolean).map(Date.parse));
      if (Number.isFinite(e)) ends.set(it.checkpoint, Math.max(ends.get(it.checkpoint) || -Infinity, e));
    }
    marks = [...ends.entries()].map(([id, at]) => ({ id, at }));
  }
  marks.sort((a, b) => a.at - b.at);
  const wins = [];
  let prev = -Infinity;
  for (const m of marks) {
    wins.push({ id: m.id, from: wins.length ? prev : start, to: m.at, closed: true, items: landed.filter((it) => t(it) > prev && t(it) <= m.at) });
    prev = m.at;
  }
  wins.push({ id: "(open)", from: wins.length ? prev : start, to: null, closed: false, items: landed.filter((it) => !(t(it) <= prev)) });
  return wins;
}

function tokensIn(rows, from, to) {
  let t = 0;
  for (const r of rows) for (const c of r._calls) if (c[0] > from && (to == null || c[0] <= to)) t += c[1];
  return t;
}

function computeScorecard({ cfg, queue: q, tallies, codex, register, now }) {
  now = now || Date.now();
  const landed = landedItems(q);
  const target = cfg.target_class;
  const targetShare = Number(cfg.target_share);
  const byClass = {};
  for (const c of cfg.classes || []) byClass[c] = 0;
  for (const it of landed) byClass[it.class] = (byClass[it.class] || 0) + 1;
  const productShare = landed.length ? (byClass[target] || 0) / landed.length : null;

  const sessions = mapSessions(q, cfg, tallies, codex);
  // Claude tokens and OpenAI (Codex) tokens are kept apart: different models, different meters.
  // Every per-unit and checkpoint figure uses Claude tokens only.
  const totals = { calls: 0, output: 0, input: 0, cache_read: 0, cache_write: 0, tokens: 0 };
  const openai = { sessions: 0, calls: 0, output: 0, input: 0, reasoning: 0, cache_read: 0, tokens: 0 };
  for (const s of sessions) {
    if (s.provider === "openai") {
      openai.sessions++; openai.calls += s.calls; openai.output += s.output; openai.input += s.input;
      openai.reasoning += s.reasoning || 0; openai.cache_read += s.cache_read; openai.tokens += s.tokens;
      continue;
    }
    totals.calls += s.calls + s.sub_calls; totals.output += s.output + s.sub_output; totals.input += s.input;
    totals.cache_read += s.cache_read + s.sub_cache_read; totals.cache_write += s.cache_write + s.sub_cache_write;
    totals.tokens += s.tokens + s.sub_tokens;
  }
  const masterWakes = sessions.filter((s) => s.role === "master").reduce((a, s) => a + s.wakes, 0);
  const roundsTotal = landed.reduce((a, it) => a + sumRounds(it.rounds), 0);
  const roundsByType = {};
  for (const k of ROUNDS) roundsByType[k] = landed.length ? landed.reduce((a, it) => a + ((it.rounds && it.rounds[k]) || 0), 0) / landed.length : null;

  // Checkpoints
  const wins = checkpointWindows(q).map((w) => {
    const n = w.items.length;
    const tok = tokensIn(sessions, w.from, w.to == null ? now : w.to);
    const tgt = w.items.filter((it) => it.class === target).length;
    return { id: w.id, closed: w.closed, from: new Date(w.from).toISOString(), to: w.to ? new Date(w.to).toISOString() : null, landed: n, tokens: tok, tokens_per_unit: n ? Math.round(tok / n) : null, product_share: n ? tgt / n : null };
  });
  const closed = wins.filter((w) => w.closed);
  const open = wins.find((w) => !w.closed);
  const current = open && open.landed > 0 ? open : (closed[closed.length - 1] || open);

  const meter = q.meter.slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const latestMeter = meter.length ? meter[meter.length - 1] : null;

  // Tripwires. MAVIS only reports them.
  const tw = cfg.tripwires || {};
  const trips = [];
  // Only sessions that are still live can cross a context tripwire.
  const liveById = new Map(q.sessions.map((s) => [s.id, s.live]));
  // Codex sessions run another model with its own context window: no context tripwire for them.
  const active = sessions.filter((s) => s.provider !== "openai" && !s.retired_at && s.found && liveById.get(s.id) !== false);
  if (tw.worker_context) {
    const over = active.filter((s) => s.role === "worker" && s.ctx_current > tw.worker_context);
    trips.push({ id: "worker_context", label: "Worker context over limit", limit: tw.worker_context, crossed: over.length > 0, value: Math.max(0, ...active.filter((s) => s.role === "worker").map((s) => s.ctx_current)), detail: over.map((s) => `${short(s.id)} on ${s.machine}: ${s.ctx_current}`) });
  }
  if (tw.master_context) {
    // The run's current master when the listener named one; otherwise every live master.
    const masters = active.filter((s) => s.role === "master" && (!q.current_master || s.id === q.current_master));
    const over = masters.filter((s) => s.ctx_current > tw.master_context);
    trips.push({ id: "master_context", label: "Master context over limit", limit: tw.master_context, crossed: over.length > 0, value: Math.max(0, ...masters.map((s) => s.ctx_current)), detail: over.map((s) => `${short(s.id)}: ${s.ctx_current}`) });
  }
  if (tw.tokens_per_unit) {
    const v = current ? current.tokens_per_unit : null;
    trips.push({ id: "tokens_per_unit", label: "Tokens per landed unit over limit (current checkpoint)", limit: tw.tokens_per_unit, crossed: v != null && v > tw.tokens_per_unit, value: v, detail: current ? [`checkpoint ${current.id}: ${current.tokens} tokens / ${current.landed} landed`] : [] });
  }
  if (target) {
    const last2 = closed.slice(-2);
    const crossed = last2.length === 2 && last2.every((w) => (w.product_share || 0) < targetShare);
    trips.push({ id: "product_share", label: "Product share under target two checkpoints in a row", limit: targetShare, crossed, value: last2.length ? last2[last2.length - 1].product_share : null, detail: last2.map((w) => `${w.id}: ${w.product_share == null ? "none landed" : Math.round(w.product_share * 100) + "%"}`) });
  }
  if (tw.weekly_meter_warn != null) {
    const v = latestMeter ? latestMeter.weekly_pct : null;
    trips.push({ id: "weekly_meter", label: "Weekly meter over warning level", limit: tw.weekly_meter_warn, crossed: v != null && v > tw.weekly_meter_warn, value: v, detail: latestMeter ? [`read ${latestMeter.at}`] : [] });
  }

  const est = estimate(q.items, cfg, now, q.live_machines || null);
  const machines = {};
  for (const s of sessions) {
    machines[s.machine] = machines[s.machine] || { slots: (cfg.machines[s.machine] || {}).slots || null, sessions: [] };
    machines[s.machine].sessions.push(s.id);
  }
  for (const [name, m] of Object.entries(cfg.machines)) machines[name] = machines[name] || { slots: m.slots || null, sessions: [] };

  const counts = {};
  for (const it of q.items) counts[it.status] = (counts[it.status] || 0) + 1;

  return {
    generated_at: new Date(now).toISOString(),
    project: cfg.project,
    run: q.run,
    started_at: q.started_at,
    counts,
    landed: landed.length,
    landed_by_class: byClass,
    target_class: target,
    target_share: targetShare,
    product_share: productShare,
    tokens: totals,
    tokens_openai: openai,
    tokens_per_landed_unit: landed.length ? Math.round(totals.tokens / landed.length) : null,
    master_wakes: masterWakes,
    master_wakes_per_unit: landed.length ? +(masterWakes / landed.length).toFixed(2) : null,
    rounds_per_unit: landed.length ? +(roundsTotal / landed.length).toFixed(2) : null,
    rounds_per_unit_by_type: roundsByType,
    checkpoints: wins,
    current_checkpoint: current ? current.id : null,
    meter: latestMeter,
    estimate: est,
    tripwires: trips,
    tripwires_crossed: trips.filter((t) => t.crossed).map((t) => t.id),
    machines,
    sessions: sessions.map(({ _calls, ...s }) => s),
    tally_errors: tallies.filter((t) => t.error).map((t) => ({ machine: t.machine, error: t.error, stale_from: t.stale_from || null })),
    register: register || null,
    items: q.items,
  };
}

function short(id) { return String(id).slice(0, 8); }

module.exports = { computeScorecard, mapSessions, checkpointWindows };
