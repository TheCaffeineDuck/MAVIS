"use strict";
(function () {
  let timer = null;
  let refreshS = 30;
  let last = null;      // { sc, servedAt (server clock), localAt (this clock) }
  const open = new Set();      // unit ids whose detail row is expanded
  const openMachines = new Set(); // "machine|retired" or "machine|ended": folded rows shown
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
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  function tile(k, v, n, bad, warn) {
    return `<div class="tile${bad ? " bad" : warn ? " warn" : ""}"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>${n ? `<div class="n">${esc(n)}</div>` : ""}</div>`;
  }

  // One unit row plus its (hidden unless expanded) detail row.
  function unitRows(it, sc, now) {
    const est = sc.estimate.items[it.id];
    const ov = new Set(it.overrides || []), lg = new Set(it.legacy || []);
    const mark = (field, html) => ov.has(field) ? `<span class="ov" title="set by hand">${html}</span>` : lg.has(field) ? `<span class="legacy" title="from the v0.1 queue file">${html}</span>` : html;
    const r = it.rounds || {};
    const rounds = ["review", "fix", "doc", "merge"].map((k) => r[k] ? `${k[0]}${r[k]}` : "").filter(Boolean).join(" ") || "–";
    const stage = it.status === "paused" ? `paused (${it.paused_stage || "?"})` : it.status;
    const current = (it.status === "building" || it.status === "review") && it.current_round && it.current_round !== it.status && !(it.status === "building" && it.current_round === "build") ? ` · ${it.current_round}` : "";
    const workers = it.sessions || [];
    const mc = G.machine(it, est);
    const e = G.eta(it, est, now, time);
    const el = G.elapsed(it, now);
    const isOpen = open.has(it.id);
    const title = it.title && it.title !== it.id ? `<div class="utitle">${mark("title", esc(it.title))}</div>` : "";
    const reason = it.attention ? `<div class="reason">${esc(it.attention)}</div>` : "";
    const why = (it.evidence || []).join("; ");
    const row = `<tr class="unit ${it.status === "cancelled" ? "cancelled" : ""}" data-id="${esc(it.id)}">
      <td class="u"><button class="exp" type="button" aria-expanded="${isOpen}" title="Details">${isOpen ? "▾" : "▸"}</button><span class="uid">${esc(it.id)}</span>${title}${reason}</td>
      <td class="st st-${esc(it.status)}" title="${esc(why)}">${mark("status", esc(stage))}${esc(current)}</td>
      <td class="num">${el == null ? "–" : dur(el)}</td>
      <td class="eta${it.status === "paused" || (est && est.waiting_for) ? " muted" : ""}" title="${esc(e.title)}">${esc(e.text)}</td></tr>`;
    const branch = (it.branches || []).filter((b) => !/^worktree-agent-/.test(b));
    const detail = `<tr class="detail" ${isOpen ? "" : "hidden"}><td colspan="4"><dl>
      <dt>Class</dt><dd>${mark("class", esc(it.class || "–"))}</dd>
      <dt>Origin</dt><dd>${mark("origin", esc(it.origin || "–"))}${it.added ? " (added mid-run)" : ""}</dd>
      <dt>Sessions</dt><dd>${esc(workers.join(", ") || "–")}</dd>
      <dt>Machine</dt><dd title="${esc(mc.title)}">${mark("machine", esc(mc.text))}</dd>
      <dt>Rounds</dt><dd title="review / fix / doc / merge rounds">${mark("rounds", esc(rounds))}</dd>
      <dt>Branch</dt><dd>${esc(branch.join(", ") || "–")}</dd>
      <dt>Started</dt><dd>${mark("started_at", time(it.started_at))}${it.resumed_at ? `; resumed ${esc(time(it.resumed_at))}` : ""}</dd>
      <dt>Merged</dt><dd>${it.status === "done" && !it.merged_at ? `done ${esc(time(it.done_at))} (no branch)` : mark("merged_at", time(it.merged_at))}</dd>
      <dt>Live</dt><dd title="${esc(it.live_label || "")}">${mark("live_at", time(it.live_at))}</dd>
      ${it.attention ? `<dt>Attention</dt><dd>${esc(it.attention)}</dd>` : ""}
      <dt>Evidence</dt><dd>${esc(why || "–")}</dd></dl></td></tr>`;
    return row + detail;
  }

  const HEAD = `<tr><th>Unit</th><th>Stage</th><th class="num">Elapsed</th><th>ETA</th></tr>`;
  function unitTable(id, list, sc, now, empty, extra = "") {
    $(id).innerHTML = HEAD + (list.length || extra ? extra + list.map((it) => unitRows(it, sc, now)).join("") : `<tr><td colspan="4" class="empty">${esc(empty)}</td></tr>`);
  }

  function render(sc) {
    refreshS = sc.refresh_s || 30;
    const now = Date.now();
    const projName = sc.project || (sc.root ? String(sc.root).split(/[\\/]/).filter(Boolean).pop() : "project");
    $("title").textContent = "MAVIS · " + projName;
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
    banner.textContent = crossed.length ? `Tripwires crossed: ${crossed.map((t) => t.label).join("; ")}` : "";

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
    $("tiles").innerHTML = [
      tile("Running now", String(groups.now.length), `${groups.upnext.length} up next`),
      tile("Needs attention", String(attentionN), attentionN ? "listed below" : "nothing stuck", attentionN > 0),
      tile("Landed", String(sc.landed), `${plural(e.remaining, "unit")} to go`),
      tile("Tokens this run", tok(sc.tokens.tokens) + (inc.length ? "+" : ""), [incNote, `${tok(sc.tokens_per_landed_unit)} per landed unit`].filter(Boolean).join("; "), trips.tokens_per_unit && trips.tokens_per_unit.crossed, inc.length),
    ].join("");
    $("more-tiles").innerHTML = [
      tile("Work remaining", plural(e.remaining, "unit"), `${c.building || 0} building, ${c.review || 0} in review, ${c.paused || 0} paused, ${c.queued || 0} queued`),
      tile("Estimated finish", finish, finishN, false, excl.length),
      tile(`${sc.target_class || "Target"} share`, pct(sc.product_share), `target ${pct(sc.target_share)}`, trips.product_share && trips.product_share.crossed),
      tile("Tokens per landed unit", tok(sc.tokens_per_landed_unit) + (inc.length ? "+" : ""), [incNote, cur ? `checkpoint ${cur.id}: ${tok(cur.tokens_per_unit)}` : ""].filter(Boolean).join("; "), trips.tokens_per_unit && trips.tokens_per_unit.crossed, inc.length),
      tile("Output tokens", tok(sc.tokens.output) + (inc.length ? "+" : ""), [incNote, `${sc.tokens.calls.toLocaleString()} calls`, sc.tokens_openai && sc.tokens_openai.sessions ? `Claude only; OpenAI (Codex) apart: ${tok(sc.tokens_openai.tokens)} in ${sc.tokens_openai.sessions} sessions` : ""].filter(Boolean).join("; "), false, inc.length),
      tile("Wakes / rounds per unit", `${sc.master_wakes_per_unit == null ? "–" : sc.master_wakes_per_unit} / ${sc.rounds_per_unit == null ? "–" : sc.rounds_per_unit}`, `${sc.master_wakes} master wakes`),
      tile("Weekly meter", sc.meter ? sc.meter.weekly_pct + "%" : "–", sc.meter ? "read " + time(sc.meter.at) : "no reading yet", trips.weekly_meter && trips.weekly_meter.crossed),
      reg ? tile("Register", reg.error ? "error" : `${reg.opened} opened / ${reg.closed} closed`, reg.error ? reg.error : "read " + time(reg.at)) : "",
    ].join("");

    // Units in four groups.
    unitTable("g-now", groups.now, sc, now, "Nothing in progress. Units appear here while a live session works on them.");
    const unpickedRows = unpicked.map((x) => `<tr><td colspan="4"><b class="warnText">message not picked up</b> · ${esc(x.session)} (${esc(x.machine)}) · sent ${esc(time(x.sent_at))}</td></tr>`).join("");
    unitTable("g-attention", groups.attention, sc, now, "Nothing paused or waiting on the owner.", unpickedRows);
    unitTable("g-upnext", groups.upnext, sc, now, "Nothing queued.");
    unitTable("g-done", groups.done, sc, now, "Nothing landed yet.");
    $("now-count").textContent = groups.now.length ? `(${groups.now.length})` : "";
    $("attention-count").textContent = attentionN ? `(${attentionN})` : "";
    $("attention-box").hidden = !attentionN;
    const added = groups.upnext.filter((x) => x.added).length;
    $("upnext-count").textContent = groups.upnext.length ? `(${groups.upnext.length}${added ? `, ${added} added mid-run` : ""})` : "";
    $("done-count").textContent = `(${groups.done.length})`;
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
      `<div class="bar-row"><div>${esc(k)}</div><div><div class="bar${k === sc.target_class ? " target" : ""}" style="width:${(v / max) * 100}%"></div></div><div class="num">${v}</div></div>`).join("")
      + `<p class="sub">${esc(sc.target_class || "target")} share ${pct(sc.product_share)} of ${sc.landed} landed; target ${pct(sc.target_share)}.</p>`
      : `<p class="empty">Nothing landed yet.</p>`;

    // Tripwires: crossed ones stay in the banner and lead here; the rest are within limits.
    const fmtT = (t, v) => v == null ? "–" : t.id === "product_share" ? pct(v) : t.id === "weekly_meter" ? v + "%" : tok(v);
    const NAMES = { worker_context: "Worker context", master_context: "Master context", tokens_per_unit: "Tokens per landed unit (current checkpoint)", product_share: "Product share, last two checkpoints", weekly_meter: "Weekly meter" };
    const within = sc.tripwires.filter((t) => !t.crossed);
    $("tripwires").innerHTML = (crossed.map((t) => `<li class="crossed">Crossed: ${esc(t.label)} <span class="d">(now ${esc(fmtT(t, t.value))}, limit ${esc(fmtT(t, t.limit))})${t.detail && t.detail.length ? " · " + esc(t.detail.join("; ")) : ""}</span></li>`).join("")
      + (within.length ? `<li class="within"><b>Within limits</b><table>${within.map((t) => `<tr><td>${esc(NAMES[t.id] || t.id)}</td><td class="num">${esc(fmtT(t, t.value))}</td><td class="num small">limit ${esc(fmtT(t, t.limit))}</td></tr>`).join("")}</table></li>` : ""))
      || `<li class="empty">No tripwires configured.</li>`;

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
    if (sc.pass_error) errs.push("Last pass failed (showing the one before): " + sc.pass_error);
    if (g.live_error) errs.push("Live signal error: " + g.live_error);
    if (sc.plan && sc.plan.error) errs.push("Plan: " + sc.plan.error);
    errBox.hidden = !errs.length;
    errBox.textContent = errs.join(" · ");
  }

  // Row expand and retired-session toggles (delegated, so they survive re-renders).
  document.addEventListener("click", (ev) => {
    const exp = ev.target.closest && ev.target.closest("button.exp");
    if (exp) {
      const tr = exp.closest("tr.unit");
      const id = tr.dataset.id;
      const det = tr.nextElementSibling;
      if (open.has(id)) open.delete(id); else open.add(id);
      det.hidden = !open.has(id);
      exp.textContent = open.has(id) ? "▾" : "▸";
      exp.setAttribute("aria-expanded", String(open.has(id)));
      return;
    }
    const rt = ev.target.closest && ev.target.closest("button.ret-toggle");
    if (rt) {
      const m = rt.dataset.m;
      if (openMachines.has(m)) openMachines.delete(m); else openMachines.add(m);
      if (last) render(last.sc);
    }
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
      last = { sc, servedAt: sc.served_at, localAt: Date.now() };
      if (sc.pending) { $("subtitle").textContent = "Reading transcripts and git for the first time…"; next = 2000; }
      else {
        if (sc.snapshot_at !== shownAt) { render(sc); shownAt = sc.snapshot_at; }
        document.body.dataset.refreshedAt = sc.snapshot_at;
        // Check back soon after the next pass should finish; sooner while a pass runs.
        next = sc.pass_running || sc.from_previous_board ? 3000 : Math.min(refreshS * 1000, 10000);
      }
    } catch (err) {
      $("subtitle").textContent = "Could not read status: " + err.message;
    }
    timer = setTimeout(load, next);
    tick();
  }

  $("refresh").addEventListener("click", async () => {
    try { await fetch("/api/refresh", { cache: "no-store" }); } catch {}
    setTimeout(load, 500);
  });
  setInterval(tick, 1000);
  load();
})();
