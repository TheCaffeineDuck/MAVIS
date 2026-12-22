"use strict";
(function () {
  let timer = null;
  let refreshS = 30;
  let last = null;      // { sc, servedAt (server clock), localAt (this clock) }
  const open = new Set();      // unit ids whose detail row is expanded
  const openMachines = new Set(); // "machine|retired" or "machine|ended": folded rows shown
  const showAll = new Set();   // ids of the long lists shown in full
  const LIST_CAP = 10;
  let refreshing = false;      // Refresh now was pressed and its pass has not finished
  let lost = null;             // why the last status read failed
  const G = window.MavisGroups;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const tok = (n) => n == null ? "–" : n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
  const pct = (x) => x == null ? "–" : Math.round(x * 100) + "%";
  const time = (iso) => {
    if (!iso) return "–";
    const d = new Date(iso);
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return sameDay ? t : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + t;
  };
  const dur = G.dur;
  const cap1 = (x) => x ? x[0].toUpperCase() + x.slice(1) : x;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  // One of the four numbers. `state`: on, off, hold or alarm.
  const fig = (k, v, n, cls = "") => `<div class="fig ${cls}"><div class="kv"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div><div class="n">${n || ""}</div></div>`;
  const fact = (k, v, n, cls = "") => `<div class="${cls}"><dt>${esc(k)}</dt><dd>${esc(v)}${n ? `<span>${esc(n)}</span>` : ""}</dd></div>`;

  // Build, review, merge: which step a unit has reached.
  function track(it) {
    const at = it.status === "paused" ? it.paused_stage : it.status;
    const here = it.current_round === "merge" ? 2 : at === "review" ? 1 : at === "building" ? 0 : -1;
    return here < 0 ? "" : `<div class="track" aria-hidden="true">${[0, 1, 2].map((i) => `<i class="${i < here ? "past" : i === here ? "here" : ""}"></i>`).join("")}</div>`;
  }

  // Why a paused unit is paused, from its evidence, with times in local form. The rule that
  // paused it is the same for every unit, so it stays in the details.
  function pausedWhy(it) {
    const e = (it.evidence || []).find((x) => /^paused: /.test(x));
    if (!e) return "";
    const t = e.slice(8).replace(/, before the current master.*$/, "").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (x) => time(x));
    return cap1(t);
  }

  // One unit: a summary line of cells plus its (hidden unless expanded) details.
  function unitRow(it, sc, now, group) {
    const est = sc.estimate.items[it.id];
    const ov = new Set(it.overrides || []), lg = new Set(it.legacy || []);
    const mark = (field, html) => ov.has(field) ? `<span class="ov" title="set by hand">${html}</span>` : lg.has(field) ? `<span class="legacy" title="from the v0.1 queue file">${html}</span>` : html;
    const r = it.rounds || {};
    const rounds = ["review", "fix", "doc", "merge"].filter((k) => r[k]).map((k) => `${r[k]} ${r[k] === 1 ? k : { review: "reviews", fix: "fixes", doc: "docs", merge: "merges" }[k]}`).join(", ");
    const stage = it.status === "paused" ? `paused (${it.paused_stage || "?"})` : it.status;
    const current = (it.status === "building" || it.status === "review") && it.current_round && it.current_round !== it.status && !(it.status === "building" && it.current_round === "build") ? ` · ${it.current_round}` : "";
    const workers = it.sessions || [];
    const mc = G.machine(it, est);
    const e = G.eta(it, est, now, time);
    const el = G.elapsed(it, now);
    const isOpen = open.has(it.id);
    const why = (it.evidence || []).join("; ");
    const title = it.title && it.title !== it.id ? `<div class="utitle">${mark("title", esc(it.title))}</div>` : "";
    const paused = it.status === "paused" ? pausedWhy(it) : "";
    const reason = it.attention ? `<div class="reason ask">${esc(it.attention)}</div>` : paused ? `<div class="reason">${esc(paused)}</div>` : "";
    const did = `d-${group}-${encodeURIComponent(it.id)}`;
    const name = `<div class="cell"><button class="exp" type="button" aria-expanded="${isOpen}" aria-controls="${esc(did)}">${esc(it.id)}</button>${title}${reason}</div>`;
    const stageHtml = `<span class="t st-${esc(it.status)}">${mark("status", esc(cap1(stage)))}${esc(current)}</span>`;
    let cells;
    if (group === "g-done") {
      const at = G.landedMs(it);
      cells = `<div class="cell stage" title="${esc(why)}">${stageHtml}</div>
        <div class="cell took num">${el == null ? "" : `took ${dur(el)}`}</div>
        <div class="cell num">${at ? esc(time(new Date(at).toISOString())) : ""}</div>`;
    } else if (group === "g-upnext") {
      cells = `<div class="cell stage" title="${esc(why)}">${esc(it.class || "")}</div>
        <div class="cell took" title="${esc(mc.title)}">${esc(mc.text === "–" ? "" : mc.text)}</div>
        <div class="cell num" title="${esc(e.title)}">${/^~/.test(e.text) ? "ETA " : ""}${esc(e.text)}</div>`;
    } else {
      const live = it.status === "building" || it.status === "review";
      const p = live ? G.pace(el, est) : null;
      const lo = est && est.unit_low_min, hi = est && est.unit_high_min;
      const usual = p ? `usually ${dur(lo)}${hi > lo ? ` to ${dur(hi)}` : ""}` : live ? "" : "since it started";
      const isPaused = it.status === "paused";
      const gauge = p ? `<div class="gauge${p.over ? " over" : ""}" aria-hidden="true"><i style="width:${p.fill * 100}%"></i><u style="left:${p.usual * 100}%"></u></div>` : "";
      const over = est && est.overrun_min ? `<span class="small over-by">over by ${dur(est.overrun_min)}</span>` : "";
      const eText = e.text.replace(/ \(over .*\)$/, "");
      cells = `<div class="cell" title="${esc(why)}">${stageHtml}${track(it)}${rounds ? `<span class="small">${esc(rounds)}</span>` : ""}</div>
        <div class="cell${isPaused ? " wide" : ""}"${isPaused ? ` title="${esc(e.title)}"` : ""}>${el == null ? `<span class="small">No start time</span>` : `<span class="t">${dur(el)}</span>${gauge}<span class="small">${esc(usual)}</span>`}</div>
        ${isPaused ? "" : `<div class="cell" title="${esc(e.title)}"><span class="small">ETA</span><span class="${est && est.waiting_for ? "small" : "t"}">${esc(eText)}</span>${over}</div>`}`;
    }
    const branch = (it.branches || []).filter((b) => !/^worktree-agent-/.test(b));
    return `<li class="unit ${it.status === "cancelled" ? "cancelled" : it.status === "paused" ? "paused" : ""}" data-id="${esc(it.id)}"><div class="sum">${name}${cells}</div>
      <div class="detail" id="${esc(did)}" ${isOpen ? "" : "hidden"}><dl>
      <dt>Class</dt><dd>${mark("class", esc(it.class || "–"))}</dd>
      <dt>Origin</dt><dd>${mark("origin", esc(it.origin || "–"))}${it.added ? " (added mid-run)" : ""}</dd>
      <dt>Sessions</dt><dd>${esc(workers.join(", ") || "–")}</dd>
      <dt>Machine</dt><dd title="${esc(mc.title)}">${mark("machine", esc(mc.text))}</dd>
      <dt>Rounds</dt><dd>${mark("rounds", esc(rounds || "–"))}</dd>
      <dt>Branch</dt><dd>${esc(branch.join(", ") || "–")}</dd>
      <dt>Started</dt><dd>${mark("started_at", time(it.started_at))}${it.resumed_at ? `; resumed ${esc(time(it.resumed_at))}` : ""}</dd>
      <dt>Merged</dt><dd>${it.status === "done" && !it.merged_at ? `done ${esc(time(it.done_at))} (no branch)` : mark("merged_at", time(it.merged_at))}</dd>
      <dt>Live</dt><dd title="${esc(it.live_label || "")}">${mark("live_at", time(it.live_at))}</dd>
      ${it.attention ? `<dt>Attention</dt><dd>${esc(it.attention)}</dd>` : ""}
      <dt>Evidence</dt><dd>${esc(why || "–")}</dd></dl></div></li>`;
  }

  function unitList(id, list, sc, now, empty, extra = "", cap = Infinity) {
    const all = showAll.has(id) || list.length <= cap;
    const shown = all ? list : list.slice(0, cap);
    const more = list.length > cap ? `<li class="more-row"><button type="button" class="all" data-list="${id}">${all ? `Show the first ${cap}` : `Show all ${list.length}`}</button></li>` : "";
    $(id).innerHTML = list.length || extra ? extra + shown.map((it) => unitRow(it, sc, now, id)).join("") + more : `<li class="none">${esc(empty)}</li>`;
  }

  // Landings timeline: one bar per bucket, the present, and the estimated finish window.
  let tl = null, tlAt = -1;
  function clock(ms, withDay) {
    const d = new Date(ms);
    const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return withDay ? d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + t : t;
  }
  function renderTimeline(sc, now) {
    tl = G.timeline(sc.items, sc.started_at, sc.estimate, now);
    tlAt = -1; $("tl-tip").hidden = true;
    $("timeline").hidden = !tl;
    if (!tl) return;
    const x = (t) => ((t - tl.from) / (tl.to - tl.from)) * 100;
    const w = x(tl.from + tl.bucket_min * 60000);
    const f = tl.finish;
    $("tl-plot").innerHTML = tl.bars.map((b, i) => `<div class="bar" data-i="${i}" style="left:${x(b.from)}%;width:${w}%">${b.ids.length ? `<i style="height:${(b.ids.length / tl.max) * 88}%"></i>` : ""}</div>`).join("")
      + (f && x(f.low) < 100 ? `<div class="due" style="left:${x(f.low)}%;width:${Math.min(100, x(f.high)) - x(f.low)}%"></div>` : "")
      + `<div class="nowline" style="left:${x(tl.now)}%"><span${x(tl.now) < 94 ? "" : ` class="left"`}>now</span></div>`
      + (tl.landed ? "" : `<div class="none">No units have landed yet.</div>`);
    const per = dur(tl.bucket_min).replace(/ 00m$/, "");
    const lastTxt = tl.last ? `Last one ${dur((now - tl.last) / 60000)} ago` : "None yet";
    $("tl-last").textContent = `${lastTxt}${tl.landed ? ` · each bar is ${per}, tallest ${plural(tl.max, "unit")}` : ""}${tl.undated ? ` · ${tl.undated} without a time` : ""}`;
    const e = sc.estimate;
    const fin = f ? `Estimated finish ${time(e.finish_low)} to ${time(e.finish_high)}` : "";
    $("tl-finish").textContent = fin + (fin && (e.excluded_machines || []).length ? `, without ${e.excluded_machines.join(", ")}` : "");
    $("tl-plot").setAttribute("aria-label", `${plural(tl.landed, "unit")} landed since ${clock(tl.from, true)}. ${lastTxt}. ${fin}. Left and right arrow keys read each bar.`);
    // Axis: whole hours or days, at most about seven labels.
    const H = 3600000, span = tl.to - tl.from;
    const step = [1, 2, 3, 6, 12, 24, 48, 96, 168, 336].find((h) => span / (h * H) <= 7.5) || Math.ceil(span / (7 * 24 * H)) * 24;
    const days = step >= 24;
    const d = new Date(tl.from); d.setHours(0, 0, 0, 0);
    const ticks = [];
    while (d.getTime() <= tl.to && ticks.length < 60) {
      if (x(d.getTime()) >= 2 && x(d.getTime()) <= 97) ticks.push(d.getTime());
      if (days) d.setDate(d.getDate() + step / 24); else d.setHours(d.getHours() + step);
    }
    const day = (t) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
    $("tl-axis").innerHTML = ticks.map((t) => `<span style="left:${x(t)}%">${esc(days || new Date(t).getHours() === 0 ? day(t) : clock(t))}</span>`).join("");
  }
  function showBar(i) {
    const tip = $("tl-tip"), plot = $("tl-plot");
    plot.querySelectorAll(".bar.at").forEach((b) => b.classList.remove("at"));
    tlAt = i;
    if (!tl || i < 0 || !tl.bars[i]) { tip.hidden = true; return; }
    const b = tl.bars[i], el = plot.children[i];
    el.classList.add("at");
    tip.textContent = "";
    const head = document.createElement("b");
    head.textContent = `${b.ids.length || "None"} landed`;
    const when = document.createElement("div");
    when.textContent = `${clock(b.from, true)} to ${clock(Math.min(b.to, tl.now), new Date(b.from).getDate() !== new Date(b.to).getDate())}`;
    tip.append(head, when);
    if (b.ids.length) {
      const ids = document.createElement("div");
      ids.textContent = b.ids.slice(0, 4).join(", ") + (b.ids.length > 4 ? ` and ${b.ids.length - 4} more` : "");
      tip.append(ids);
    }
    tip.hidden = false;
    const mid = el.offsetLeft + el.offsetWidth / 2;
    tip.style.left = Math.max(0, Math.min(plot.clientWidth - tip.offsetWidth, mid - tip.offsetWidth / 2)) + "px";
    tip.style.top = plot.offsetTop + plot.offsetHeight + 4 + "px";
  }

  function render(sc) {
    refreshS = sc.refresh_s || 30;
    const now = Date.now();
    const projName = sc.project || (sc.root ? String(sc.root).split(/[\\/]/).filter(Boolean).pop() : "project");
    $("title").textContent = projName;
    document.title = `${projName} · MAVIS`;
    // Keep keyboard focus where it was: the lists below are rebuilt on every reading.
    const act0 = document.activeElement;
    const li0 = act0 && act0.closest && act0.closest("li.unit");
    const focusKey = li0 && act0.matches("button.exp") ? [li0.parentNode.id, li0.dataset.id] : null;
    const g = sc.git || {};
    const rs = sc.restart || {};
    const liveN = sc.sessions.filter((s) => s.live).length, idleN = sc.sessions.filter((s) => s.idle).length;
    const endedN = sc.sessions.filter((s) => !s.retired_at && s.state === "ended").length;
    $("subtitle").textContent = `${sc.run}, from ${time(sc.started_at)} · ${plural(liveN, "live session")}${(sc.incomplete || []).length ? " (incomplete)" : ""}`;
    const bits = [];
    if (rs.current_master) bits.push(`current master "${rs.current_master.label}" since ${time(rs.current_master.started_at)}${rs.retired_masters && rs.retired_masters.length ? ` (${plural(rs.retired_masters.length, "earlier master")} retired)` : ""}`);
    bits.push(`${liveN} live${idleN ? `, ${idleN} idle` : ""}${endedN ? `, ${endedN} ended` : ""} of ${plural(sc.sessions.length, "session")}${(sc.incomplete || []).length ? " (incomplete)" : ""}`);
    if (g.main) bits.push(g.integration ? `merges into ${g.integration}` : `merges into ${g.main}`);
    if (!sc.config_found) bits.push("no config");
    if (sc.overrides_file) bits.push("with hand overrides");
    $("run-info").textContent = bits.join(" · ");
    const trips = Object.fromEntries(sc.tripwires.map((t) => [t.id, t]));
    // Machines whose transcripts could not be read: their sessions and tokens are missing.
    const inc = sc.incomplete || [];
    const incNote = inc.length ? `incomplete: ${inc.map((x) => x.machine).join(", ")} not read` : "";
    const rb = $("remote-banner");
    rb.hidden = !inc.length;
    rb.innerHTML = inc.map((x) => {
      const what = x.state === "pending" ? "is still being read for the first time" : x.state === "stale" ? `could not be read again; showing its data from ${esc(time(x.last_good_at))}` : "could not be read";
      return `<div><b>${esc(x.machine)}</b> ${what}: ${esc(x.cause)}. Its sessions and tokens are ${x.state === "stale" ? "out of date" : "missing"}, so session counts and token totals are incomplete.</div>`;
    }).join("");
    const crossed = sc.tripwires.filter((t) => t.crossed);
    const banner = $("trip-banner");
    banner.hidden = crossed.length === 0;
    banner.innerHTML = crossed.length ? `<b>${crossed.length === 1 ? "Tripwire" : "Tripwires"} crossed:</b> ${esc(crossed.map((t) => t.label).join("; "))}` : "";

    const e = sc.estimate;
    const groups = G.group(sc.items);
    const c = sc.counts;
    const excl = e.excluded_machines || [];
    const finish = e.finish_low ? `${time(e.finish_high)}` : (e.remaining ? "–" : "Queue empty");
    const finishN = [e.finish_low ? `from ${time(e.finish_low)}; ${dur((Date.parse(e.finish_low) - now) / 60000)}–${dur((Date.parse(e.finish_high) - now) / 60000)}` : "",
      excl.length ? `leaves out ${excl.join(", ")} (no live session; ${e.waiting} waiting)` : ""].filter(Boolean).join("; ");
    const cur = sc.checkpoints.find((x) => x.id === sc.current_checkpoint);
    const reg = sc.register;
    const unpicked = sc.unpicked || [];
    const attentionN = groups.attention.length + unpicked.length;
    // The first screen: what is running, what is stuck, what landed, what it used.
    const nowN = groups.now.length;
    $("tiles").innerHTML = [
      fig("Running now", String(nowN), `${groups.upnext.length} up next`, `lead ${nowN ? "on" : "off"}`),
      fig("Needs attention", String(attentionN), attentionN ? "listed below" : "nothing stuck", attentionN ? "hold" : ""),
      fig("Landed", String(sc.landed), `${plural(e.remaining, "unit")} to go`),
      fig("Tokens this run", tok(sc.tokens.tokens) + (inc.length ? "+" : ""), [incNote ? `<b>${esc(incNote)}</b>` : "", `${tok(sc.tokens_per_landed_unit)} per landed unit`].filter(Boolean).join("<br>"), trips.tokens_per_unit && trips.tokens_per_unit.crossed ? "alarm" : ""),
    ].join("");
    renderTimeline(sc, now);
    $("more-tiles").innerHTML = [
      fact("Work remaining", plural(e.remaining, "unit"), `${c.building || 0} building, ${c.review || 0} in review, ${c.paused || 0} paused, ${c.queued || 0} queued`),
      fact("Estimated finish", finish, finishN, excl.length ? "hold" : ""),
      fact(cap1(`${sc.target_class || "target"} share`), pct(sc.product_share), `target ${pct(sc.target_share)}`, trips.product_share && trips.product_share.crossed ? "alarm" : ""),
      fact("Tokens per landed unit", tok(sc.tokens_per_landed_unit) + (inc.length ? "+" : ""), [incNote, cur ? `checkpoint ${cur.id}: ${tok(cur.tokens_per_unit)}` : ""].filter(Boolean).join("; "), trips.tokens_per_unit && trips.tokens_per_unit.crossed ? "alarm" : inc.length ? "hold" : ""),
      fact("Output tokens", tok(sc.tokens.output) + (inc.length ? "+" : ""), [incNote, `${sc.tokens.calls.toLocaleString()} calls`, sc.tokens_openai && sc.tokens_openai.sessions ? `Claude only; OpenAI (Codex) apart: ${tok(sc.tokens_openai.tokens)} in ${sc.tokens_openai.sessions} sessions` : ""].filter(Boolean).join("; "), inc.length ? "hold" : ""),
      fact("Wakes / rounds per unit", `${sc.master_wakes_per_unit == null ? "–" : sc.master_wakes_per_unit} / ${sc.rounds_per_unit == null ? "–" : sc.rounds_per_unit}`, `${sc.master_wakes} master wakes`),
      fact("Weekly meter", sc.meter ? sc.meter.weekly_pct + "%" : "–", sc.meter ? "read " + time(sc.meter.at) : "no reading yet", trips.weekly_meter && trips.weekly_meter.crossed ? "alarm" : ""),
      reg ? fact("Register", reg.error ? "error" : `${reg.opened} opened / ${reg.closed} closed`, reg.error ? reg.error : "read " + time(reg.at)) : "",
    ].join("");

    // Units in four groups.
    unitList("g-now", groups.now, sc, now, "Nothing in progress. Units appear here while a live session works on them.");
    const unpickedRows = unpicked.map((x) => `<li class="msg"><b>Message not picked up</b> by ${esc(x.session)} on ${esc(x.machine)}, sent ${esc(time(x.sent_at))}</li>`).join("");
    unitList("g-attention", groups.attention, sc, now, "Nothing paused or waiting on the owner.", unpickedRows);
    unitList("g-upnext", groups.upnext, sc, now, "Nothing queued.", "", LIST_CAP);
    // Latest landing first; cancelled units and those without a time go last.
    const done = groups.done.slice().sort((a, b) => (G.landedMs(b) || 0) - (G.landedMs(a) || 0));
    const cancelledN = done.filter((x) => x.status === "cancelled").length;
    unitList("g-done", done, sc, now, "Nothing landed yet.", "", LIST_CAP);
    if (focusKey) {
      const li = [...$(focusKey[0]).children].find((x) => x.dataset.id === focusKey[1]);
      if (li) li.querySelector("button.exp").focus({ preventScroll: true });
    }
    $("now-count").textContent = groups.now.length || "";
    $("attention-count").textContent = attentionN || "";
    $("attention-box").hidden = !attentionN;
    const added = groups.upnext.filter((x) => x.added).length;
    $("upnext-count").textContent = groups.upnext.length ? `${groups.upnext.length}${added ? `, ${added} added mid-run` : ""}` : "";
    $("done-count").textContent = `${done.length - cancelledN}${cancelledN ? `, ${cancelledN} cancelled` : ""}`;
    const en = $("estimate-note");
    en.hidden = !excl.length;
    en.textContent = excl.length ? `No live session on ${excl.join(", ")}: its units get no ETA and the finish estimate leaves them out.` : "";
    const notes = [];
    const nOv = sc.items.filter((it) => (it.overrides || []).length || (it.legacy || []).length).length;
    if (nOv) notes.push(`${plural(nOv, "unit")} ${nOv === 1 ? "has" : "have"} fields set by hand (underlined; hover for detail).`);
    if (sc.listener && sc.listener.from_descriptions) notes.push("No unit ids found, so each subagent description is treated as a unit.");
    $("units-note").textContent = notes.join(" ");
    $("units-note").hidden = !notes.length;

    // Events: owner messages and worker replies, newest first.
    const evs = sc.events || [];
    $("events").innerHTML = evs.length ? evs.slice(0, 80).map((x) =>
      `<li><span class="when">${time(x.at)}</span><span class="who">${x.kind === "owner" ? "Owner" : esc(x.session)}</span>${x.units && x.units.length ? ` <span class="small">${esc(x.units.join(", "))}</span>` : ""}<div class="txt">${esc(x.text)}</div></li>`).join("")
      : `<li class="empty">No owner messages or worker replies in this window.</li>`;
    const act = sc.activity || [];
    $("activity").innerHTML = act.length ? act.slice(0, 80).map((x) =>
      `<li><span class="when">${time(x.at)}</span><span class="who">${esc(x.session)}</span><div class="txt">${esc(x.what)}</div></li>`).join("")
      : `<li class="empty">Nothing outside the units.</li>`;

    // Classes
    const entries = Object.entries(sc.landed_by_class);
    const max = Math.max(1, ...entries.map(([, v]) => v));
    $("classes").innerHTML = entries.length ? entries.map(([k, v]) =>
      `<div class="bar-row${k === sc.target_class ? " target" : ""}"><div>${esc(k)}</div><div><i style="width:${(v / max) * 85}%"></i><span class="num">${v}</span></div></div>`).join("")
      + `<p class="sub">${esc(sc.target_class || "target")} share ${pct(sc.product_share)} of ${sc.landed} landed; target ${pct(sc.target_share)}.</p>`
      : `<p class="empty">Nothing landed yet.</p>`;

    // Tripwires: crossed ones stay in the banner and lead here; the rest are within limits.
    const fmtT = (t, v) => v == null ? "–" : t.id === "product_share" ? pct(v) : t.id === "weekly_meter" ? v + "%" : tok(v);
    const NAMES = { worker_context: "Worker context", master_context: "Master context", tokens_per_unit: "Tokens per landed unit (current checkpoint)", product_share: "Product share, last two checkpoints", weekly_meter: "Weekly meter" };
    const tripRow = (t) => {
      const full = t.id === "product_share" ? 1 : t.id === "weekly_meter" ? 100 : (t.limit || 0) * 1.25;
      const at = (v) => full ? Math.max(0, Math.min(100, (v / full) * 100)) : 0;
      const gauge = t.value == null || t.limit == null ? "<span></span>" : `<div class="gauge" aria-hidden="true"><i style="width:${at(t.value)}%"></i><u style="left:${at(t.limit)}%"></u></div>`;
      const detail = t.crossed && t.detail && t.detail.length ? `<div class="d">${esc(t.detail.join("; "))}</div>` : "";
      return `<li class="${t.crossed ? "crossed" : ""}"><span class="name">${t.crossed ? "Crossed: " : ""}${esc(NAMES[t.id] || t.label || t.id)}</span>${gauge}<span class="num now">${esc(fmtT(t, t.value))}</span><span class="num small">${t.id === "product_share" ? "target" : "limit"} ${esc(fmtT(t, t.limit))}</span>${detail}</li>`;
    };
    $("tripwires").innerHTML = crossed.concat(sc.tripwires.filter((t) => !t.crossed)).map(tripRow).join("") || `<li class="empty">No tripwires configured.</li>`;

    // Sessions grouped by machine: live first, then idle; ended and retired fold to a count.
    const wctx = trips.worker_context ? trips.worker_context.limit : null;
    const mctx = trips.master_context ? trips.master_context.limit : null;
    const byM = {};
    for (const s of sc.sessions) (byM[s.machine] = byM[s.machine] || []).push(s);
    const machines = Object.keys(sc.machines);
    const rank = (s) => s.state === "current master" ? 0 : s.live ? 1 : s.retired_at ? 3 : 2;
    const sessRow = (s) => {
      const lim = s.provider === "openai" ? null : s.role === "master" ? mctx : s.role === "worker" ? wctx : null;
      const hot = s.live && lim && s.ctx_current > lim;
      const state = s.state || (s.retired_at ? "retired" : s.active ? "active" : "");
      return `<tr class="${hot ? "hot" : ""} ${s.live ? "" : "done"}"><td title="${esc(s.id)}">${esc(s.label || String(s.id).slice(0, 8))}${s.units && s.units.length ? `<div class="small">${esc(s.units.slice(-4).join(", "))}</div>` : ""}</td><td>${esc(s.role)}${s.provider === "openai" ? ' <span class="small">openai</span>' : ""}${state ? `, <span class="${s.live ? "liveText" : ""}">${esc(state)}</span>` : ""}${s.found ? "" : " (no transcript found)"}</td>
        <td class="num">${tok(s.ctx_current)}</td><td class="num">${tok(s.ctx_max)}</td><td class="num">${s.calls.toLocaleString()}</td>
        <td class="num">${tok(s.output)}</td><td class="num">${tok(s.cache_read)}</td>
        <td class="num">${s.subagents} / ${tok(s.sub_tokens)}</td><td class="num">${s.role === "master" ? s.wakes : ""}</td><td>${time(s.last_call_at)}${s.files_at && !(Date.parse(s.files_at) <= Date.parse(s.last_call_at)) ? `<br>files ${time(s.files_at)}` : ""}</td></tr>`;
    };
    $("sessions").innerHTML = machines.map((m) => {
      const list = (byM[m] || []).sort((a, b) => rank(a) - rank(b) || (Date.parse(b.last_call_at || 0) - Date.parse(a.last_call_at || 0)));
      const retired = list.filter((s) => s.retired_at);
      const ended = list.filter((s) => !s.retired_at && s.state === "ended");
      const shown = list.filter((s) => !s.retired_at && s.state !== "ended");
      const slots = sc.machines[m].slots;
      const pending = (sc.remote_pending || []).includes(m);
      const incM = (sc.incomplete || []).find((x) => x.machine === m);
      const liveM = list.filter((s) => s.live).length;
      const fold = (rows, kind) => {
        if (!rows.length) return "";
        const key = m + "|" + kind, on = openMachines.has(key);
        return `<tr class="ret"><td colspan="10"><button type="button" class="ret-toggle" data-m="${esc(key)}">${on ? "Hide" : "Show"} ${plural(rows.length, kind + " session")}</button></td></tr>` + (on ? rows.map(sessRow).join("") : "");
      };
      const body = shown.map(sessRow).join("") + fold(ended, "ended") + fold(retired, "retired");
      return `<div class="machine"><h3>${esc(m)} <span>${liveM} live${ended.length ? ` · ${ended.length} ended` : ""}${slots ? ` · ${slots} worker slots` : ""}${incM && !pending ? ` · <b class="warnText">${incM.state === "stale" ? "out of date" : "not read"}: ${esc(incM.cause)}</b>` : ""}${pending ? " · reading over SSH…" : ""}</span></h3>
        <div class="scroll"><table><tr><th>Session</th><th>Role</th><th class="num">Context now</th><th class="num">Largest</th><th class="num">Calls</th><th class="num">Output</th><th class="num">Cache read</th><th class="num">Subagents / tokens</th><th class="num">Wakes</th><th>Last call</th></tr>
        ${body || `<tr><td colspan="10" class="empty">No sessions.</td></tr>`}</table></div></div>`;
    }).join("");

    // Checkpoints
    $("checkpoints").innerHTML = `<tr><th>Checkpoint</th><th>From</th><th>To</th><th class="num">Landed</th><th class="num">Tokens</th><th class="num">Tokens per unit</th><th class="num">${esc(sc.target_class || "Target")} share</th></tr>` +
      sc.checkpoints.map((x) => `<tr class="${x.id === sc.current_checkpoint ? "" : "done"}"><td>${esc(x.id)}${x.id === sc.current_checkpoint ? " (current)" : ""}</td><td>${time(x.from)}</td><td>${x.to ? time(x.to) : "now"}</td>
        <td class="num">${x.landed}</td><td class="num">${tok(x.tokens)}</td><td class="num">${tok(x.tokens_per_unit)}</td><td class="num">${pct(x.product_share)}</td></tr>`).join("");

    const errBox = $("errors");
    const errs = [];
    if (lost) errs.push(lost);
    if (sc.pass_error) errs.push("Last pass failed (showing the one before): " + sc.pass_error);
    if (g.live_error) errs.push("Live signal error: " + g.live_error);
    if (sc.plan && sc.plan.error) errs.push("Plan: " + sc.plan.error);
    errBox.hidden = !errs.length;
    errBox.textContent = errs.join(" · ");
    document.body.classList.remove("loading");
  }

  // Row expand and retired-session toggles (delegated, so they survive re-renders).
  document.addEventListener("click", (ev) => {
    // The whole summary line toggles, unless the click ended a text selection.
    const sum = ev.target.closest && ev.target.closest(".sum");
    if (sum) {
      if (!ev.target.closest("button.exp") && String(window.getSelection())) return;
      const li = sum.parentNode, id = li.dataset.id, on = !open.has(id);
      if (on) open.add(id); else open.delete(id);
      li.querySelector(".detail").hidden = !on;
      li.querySelector("button.exp").setAttribute("aria-expanded", String(on));
      return;
    }
    const all = ev.target.closest && ev.target.closest("button.all");
    if (all) {
      const id = all.dataset.list;
      if (showAll.has(id)) showAll.delete(id); else showAll.add(id);
      if (last) render(last.sc);
      const again = document.querySelector(`button.all[data-list="${id}"]`);
      if (again) again.focus({ preventScroll: showAll.has(id) });
      return;
    }
    const rt = ev.target.closest && ev.target.closest("button.ret-toggle");
    if (rt) {
      const m = rt.dataset.m;
      if (openMachines.has(m)) openMachines.delete(m); else openMachines.add(m);
      if (last) render(last.sc);
    }
  });

  // Timeline readout, by pointer and by arrow keys.
  $("tl-plot").addEventListener("pointermove", (ev) => {
    const b = ev.target.closest(".bar");
    const i = b ? Number(b.dataset.i) : -1;
    if (i !== tlAt) showBar(i);
  });
  $("tl-plot").addEventListener("pointerleave", () => showBar(-1));
  $("tl-plot").addEventListener("blur", () => showBar(-1));
  $("tl-plot").addEventListener("keydown", (ev) => {
    if (!tl) return;
    const n = tl.bars.length;
    const to = { ArrowLeft: tlAt < 0 ? n - 1 : Math.max(0, tlAt - 1), ArrowRight: tlAt < 0 ? 0 : Math.min(n - 1, tlAt + 1), Home: 0, End: n - 1, Escape: -1 }[ev.key];
    if (to == null) return;
    ev.preventDefault();
    showBar(to);
  });

  // Snapshot age and pass time, kept current between fetches.
  function tick() {
    const el = $("updated");
    if (!last) return;
    const sc = last.sc;
    const since = (Date.now() - last.localAt) / 1000;
    const age = (iso) => iso ? Math.max(0, Math.round((Date.parse(last.servedAt) - Date.parse(iso)) / 1000 + since)) : null;
    const ago = (s) => s == null ? "–" : s < 90 ? s + "s ago" : dur(s / 60) + " ago";
    if (sc.pending) {
      $("fresh").className = "fresh";
      el.textContent = `First pass running (${Math.round((sc.pass_running_s || 0) + since)}s)…`;
      return;
    }
    const passS = sc.last_pass_ms == null ? null : sc.last_pass_ms / 1000;
    const bits = [`snapshot ${time(sc.snapshot_at)}`];
    if (passS != null) bits.push(`pass ${passS < 10 ? passS.toFixed(1) : Math.round(passS)}s`);
    bits.push(`every ${refreshS}s`);
    if (sc.pass_running) bits.push("pass running");
    el.textContent = `Updated ${ago(age(sc.snapshot_at))}${sc.from_previous_board ? " by the previous board; first pass running" : ""}`;
    el.title = bits.join(" · ");
    const ageS = age(sc.snapshot_at);
    $("fresh").className = "fresh " + (lost ? "lost" : ageS != null && ageS > refreshS * 3 ? "late" : "ok");
    const slow = $("slow-banner");
    slow.hidden = !sc.pass_slow;
    slow.textContent = sc.pass_slow ? `The last pass took ${Math.round(passS)}s, longer than the ${refreshS}s refresh interval, so the board falls behind. Raise board.refresh_s or narrow the run window.` : "";
  }

  let shownAt = null;
  async function load() {
    clearTimeout(timer);
    let next = refreshS * 1000;
    try {
      const r = await fetch("/api/status", { cache: "no-store" });
      const sc = await r.json();
      if (sc.error) throw new Error(sc.error);
      const wasLost = lost;
      lost = null;
      last = { sc, servedAt: sc.served_at, localAt: Date.now() };
      if (!sc.pass_running) busy(false);
      if (sc.pending) { $("subtitle").textContent = "Reading transcripts and git for the first time…"; next = 2000; }
      else {
        if (sc.snapshot_at !== shownAt || wasLost) { render(sc); shownAt = sc.snapshot_at; }
        document.body.dataset.refreshedAt = sc.snapshot_at;
        // Check back soon after the next pass should finish; sooner while a pass runs.
        next = sc.pass_running || sc.from_previous_board ? 3000 : Math.min(refreshS * 1000, 10000);
      }
    } catch (err) {
      busy(false);
      next = 5000;
      $("fresh").className = "fresh lost";
      lost = `Could not read the board's status (${err.message}).`;
      if (last && !last.sc.pending) {
        lost += " Showing the last reading. If this stays, run mavis board to start the board again.";
        render(last.sc);
      } else $("subtitle").textContent = lost;
    }
    timer = setTimeout(load, next);
    tick();
  }

  function busy(on) {
    if (refreshing === on) return;
    refreshing = on;
    $("refresh").textContent = on ? "Refreshing…" : "Refresh now";
    $("refresh").setAttribute("aria-busy", String(on));
  }
  $("refresh").addEventListener("click", async () => {
    if (refreshing) return;
    busy(true);
    try { await fetch("/api/refresh", { cache: "no-store" }); } catch {}
    setTimeout(load, 500);
  });
  setInterval(tick, 1000);
  load();
})();
