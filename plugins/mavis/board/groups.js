"use strict";
// Board grouping and per-row ETA text. Shared by the board page and the tests (no DOM here).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MavisGroups = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const LANDED = new Set(["merged", "live", "done"]);
  const IN_PROGRESS = new Set(["building", "review"]);

  // Four groups, in queue order within each:
  //   now       units a live session is working on
  //   attention paused units, and open units blocked or waiting on the owner
  //   upnext    queued units (work added mid-run keeps its queue position)
  //   done      landed or cancelled
  function group(items) {
    const g = { now: [], attention: [], upnext: [], done: [] };
    for (const it of items || []) {
      if (LANDED.has(it.status) || it.status === "cancelled") g.done.push(it);
      else if (it.status === "paused" || it.attention) g.attention.push(it);
      else if (IN_PROGRESS.has(it.status)) g.now.push(it);
      else g.upnext.push(it);
    }
    return g;
  }

  function dur(min) {
    if (min == null || !isFinite(min)) return "–";
    if (min < 1) return "<1m";
    const h = Math.floor(min / 60), m = Math.round(min % 60);
    if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`;
    return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
  }

  // How long the unit has been (or was) under way.
  function elapsed(it, now) {
    const from = (!LANDED.has(it.status) && it.resumed_at) || it.started_at;
    if (!from) return null;
    const end = LANDED.has(it.status) ? Date.parse(it.merged_at || it.done_at || "") : now;
    if (!isFinite(end)) return null;
    return (end - Date.parse(from)) / 60000;
  }

  // One ETA per row. Paused and waiting units name why instead of a time; a time is always in
  // the future (the estimate gives an overrunning unit a short extension, never "now").
  function eta(it, est, now, fmt) {
    if (LANDED.has(it.status)) return { text: "", title: "" };
    if (it.status === "cancelled") return { text: "", title: "" };
    if (it.status === "paused") return { text: "paused", title: `paused at ${it.paused_stage || "its last stage"} until a live session picks it up` };
    if (!est) return { text: "–", title: "" };
    if (est.waiting_for) return { text: `waiting for ${est.waiting_for}`, title: `no live session on ${est.waiting_for}` };
    const lo = Date.parse(est.eta_low), hi = Date.parse(est.eta_high);
    if (!isFinite(lo)) return { text: "–", title: "" };
    const t = lo <= now ? now + 60000 : lo;
    const range = `between ${fmt(new Date(t).toISOString())} and ${fmt(new Date(Math.max(hi, t)).toISOString())}; ${dur(est.unit_low_min)}–${dur(est.unit_high_min)} per unit${est.basis === "fallback" ? " (fallback pace)" : ""}`;
    const over = est.overrun_min ? ` (over ${dur(est.overrun_min)})` : "";
    return { text: `~${fmt(new Date(t).toISOString())}${over}`, title: (est.overrun_min ? `past its expected time by ${dur(est.overrun_min)}; ` : "") + range };
  }

  // When a landed unit landed (merged, or done without a branch), in ms; null when unknown.
  function landedMs(it) {
    if (!LANDED.has(it.status)) return null;
    const t = Date.parse(it.merged_at || it.done_at || "");
    return isFinite(t) ? t : null;
  }

  const BUCKETS_MIN = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080];

  // The run as a timeline: units landed per time bucket from the start of the run to now, then the
  // estimated finish. Buckets line up with the local clock. The future never takes more than half
  // of the width; `clipped` says the finish lies past the right edge.
  function timeline(items, startedAt, est, now, maxBars = 72) {
    const lands = [];
    let undated = 0;
    for (const it of items || []) {
      if (!LANDED.has(it.status)) continue;
      const t = landedMs(it);
      if (t == null || t > now) undated++; else lands.push({ t, id: it.id });
    }
    lands.sort((a, b) => a.t - b.t);
    const start = Date.parse(startedAt || "");
    const first = Math.min(isFinite(start) ? start : Infinity, lands.length ? lands[0].t : Infinity);
    if (!isFinite(first) || first >= now) return null;
    const span = (now - first) / 60000;
    const min = BUCKETS_MIN.find((b) => span / b <= maxBars - 1) || Math.ceil(span / (maxBars - 1));
    const size = min * 60000;
    const midnight = new Date(first); midnight.setHours(0, 0, 0, 0);
    const from = midnight.getTime() + Math.floor((first - midnight.getTime()) / size) * size;
    const bars = [];
    for (let t = from; t <= now; t += size) bars.push({ from: t, to: t + size, ids: [] });
    for (const l of lands) bars[Math.floor((l.t - from) / size)].ids.push(l.id);
    const lo = Date.parse((est && est.finish_low) || ""), hi = Date.parse((est && est.finish_high) || "");
    const finish = isFinite(lo) && isFinite(hi) ? { low: Math.max(lo, now), high: Math.max(hi, lo, now) } : null;
    const barsEnd = from + bars.length * size;
    const limit = now + (now - from);
    const to = Math.max(barsEnd, finish ? Math.min(finish.high, limit) : 0);
    return { from, to, now, bucket_min: min, bars, max: Math.max(0, ...bars.map((b) => b.ids.length)), landed: lands.length, undated,
      last: lands.length ? lands[lands.length - 1].t : null, finish, clipped: !!finish && finish.high > to };
  }

  // Time so far against the usual time for the unit's class (median to upper quartile). Positions
  // are shares of the gauge, whose full width is the upper quartile or the time so far if longer.
  function pace(min, est) {
    if (min == null || !est || !est.unit_low_min) return null;
    const full = Math.max(est.unit_high_min || 0, est.unit_low_min, min);
    return { fill: min / full, usual: est.unit_low_min / full, over: min > (est.unit_high_min || est.unit_low_min) };
  }

  // Machine cell. A unit with no machine in the plan is spread across the live machines by the
  // estimate and shows "any" (naming the machine the estimate used).
  function machine(it, est) {
    if (it.machine) return { text: it.machine, title: "" };
    if (est && est.machine) return { text: "any", title: `no machine in the plan; estimated on ${est.machine}` };
    return { text: "–", title: "" };
  }

  return { group, eta, elapsed, dur, machine, landedMs, timeline, pace, LANDED };
});
