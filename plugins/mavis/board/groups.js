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
  //   upnext    queued units (work added mid-run keeps its queue position and is tagged)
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

  // Machine cell. A unit with no machine in the plan is spread across the live machines by the
  // estimate and shows "any" (naming the machine the estimate used).
  function machine(it, est) {
    if (it.machine) return { text: it.machine, title: "" };
    if (est && est.machine) return { text: "any", title: `no machine in the plan; estimated on ${est.machine}` };
    return { text: "–", title: "" };
  }

  return { group, eta, elapsed, dur, machine, LANDED };
});
