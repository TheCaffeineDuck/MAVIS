"use strict";
// The listener: derives sessions, units, statuses and rounds from what sessions did.
// Pure apart from the inputs it is given (transcript records, a git snapshot, the plan and the
// override file). See docs/listener-design.md for the evidence behind each rule.
const { reachedAt, liveAt } = require("./git");

const STAGES = ["queued", "building", "review", "merged", "live"];
// "done" (finished with no branch) ranks with merged when a v0.1 floor is compared.
const rank = (s) => (s === "done" ? 3 : STAGES.indexOf(s));
const MACHINE_LABEL = /(?:^|[ \t>*_`|])Machine\s*:\s*\**`?([\w.\-]+)/m;
const ROUNDS = ["review", "fix", "doc", "merge"];
const READ_ONLY_TYPES = new Set(["explore", "plan", "claude-code-guide", "statusline-setup", "web-fetch"]);
const UNIT_LABEL = /^[ \t>*_`-]*Unit\s*:\s*\**`?([A-Za-z0-9][\w.\-/#]*[A-Za-z0-9])/m;
const KIND_LABEL = /(?:^|[ \t>*_`|])Kind\s*:\s*\**`?([A-Za-z-]+)/m;
const CLASS_LABEL = /(?:^|[ \t>*_`|])Class\s*:\s*\**`?([A-Za-z][\w-]*)/m;
const BRANCH_LABEL = /^[ \t>*_`-]*Branch\s*:\s*\**`?([\w.\-/]+)/m;

const DEFAULT_UNIT_PATTERN = "(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+)(?![A-Za-z0-9_]|-[A-Za-z0-9])";

const iso = (t) => (t ? new Date(t).toISOString() : null);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const firstLine = (s) => String(s || "").split(/\r?\n/).find((l) => l.trim()) || "";
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Kind of work a message or brief asks for: its Kind: label, else the words on the line that
// names the unit (else the first line).
function kindIn(text, unitId) {
  const k = KIND_LABEL.exec(text || "");
  if (k) return kindOf("Kind: " + k[1]);
  const lines = String(text || "").split(/\r?\n/);
  const line = (unitId && lines.find((l) => l.includes(unitId))) || firstLine(text);
  return kindOf(line, unitId);
}

function kindOf(text, unitId) {
  let s = String(text || "");
  if (unitId) s = s.split(unitId).join(" ");
  const k = KIND_LABEL.exec(s);
  const w = (k ? k[1] : s).toLowerCase();
  if (/\breview(er|ing)?\b|\bre-?check\b/.test(w)) return "review";
  if (/\bfix(es|ing)?\b|\bfix\d|\bfix-/.test(w)) return "fix";
  if (/\bdocs?\b/.test(w)) return "doc";
  if (/\bmerge\b/.test(w)) return "merge";
  return "build";
}

// Unit id finder. Order: a `Unit:` line; a known id as a whole token in the short fields; the
// configured pattern in the short fields. Returns null when nothing matches.
function makeIdFinder(known, pattern) {
  const sorted = [...known].sort((a, b) => b.length - a.length);
  const tokenRe = sorted.length ? new RegExp("(?<![A-Za-z0-9_-])(" + sorted.map(escRe).join("|") + ")(?![A-Za-z0-9_]|-[A-Za-z0-9])") : null;
  const patRe = pattern ? new RegExp(pattern, "g") : null;
  // A pattern match names the unit only where a unit name sits: first word of the field (after a
  // "Name:" or "Master → x:" prefix) or right after a work word ("Build X", "review unit X").
  // Ids mentioned in passing ("product: rule S-3106 and NEW-D") are not units.
  const LEAD = /(?:^|[:>→\-–—]\s*|\b(?:unit|units|build|review|fix|doc|docs|merge|land|ship|rerun|next|start|resume|continue)\s*:?\s*)[\s*_`"'(\[]*$/i;
  return function find(full, short) {
    const m = UNIT_LABEL.exec(full || "");
    if (m) return { id: m[1], how: "label" };
    for (const s of short) {
      if (!s) continue;
      if (tokenRe) { const t = tokenRe.exec(s); if (t) return { id: t[1], how: "known" }; }
      if (patRe) {
        patRe.lastIndex = 0;
        let p;
        while ((p = patRe.exec(s))) {
          if (LEAD.test(s.slice(0, p.index))) return { id: p[1] || p[0], how: "pattern" };
          if (p[0] === "") patRe.lastIndex++;
        }
      }
    }
    return null;
  };
}

const DEFAULT_RUNNER_PATTERN = "^MAC RUNNER";
const runnerCache = new Map();
function runnerRe(cfg) {
  const p = cfg.runner_prompt_pattern === false ? null : (cfg.runner_prompt_pattern || DEFAULT_RUNNER_PATTERN);
  if (!p) return null;
  if (!runnerCache.has(p)) { let re = null; try { re = new RegExp(p, "m"); } catch {} runnerCache.set(p, re); }
  return runnerCache.get(p);
}

function machineForHost(cfg, host) {
  if (!host) return cfg.local_machine;
  for (const [name, m] of Object.entries(cfg.machines || {})) {
    if (name === host || (m && m.remote && (m.remote.ssh === host || m.remote.host === host))) return name;
  }
  return host;
}

// Which unit (if any) a branch name belongs to: the longest unit id whose slug sits in the name
// between separators.
function unitForBranch(name, units) {
  const n = String(name).toLowerCase();
  let best = null;
  for (const id of units) {
    const s = slug(id);
    if (!s || s.length < 3) continue;
    const re = new RegExp("(^|[^a-z0-9])" + escRe(s) + "($|[^a-z0-9])");
    if (re.test(n) && (!best || s.length > slug(best).length)) best = id;
  }
  return best;
}

// Branch names created or pushed by a git command.
function branchesInCommand(cmd) {
  const out = [];
  const add = (b) => { if (b && !/^-/.test(b) && !/^(HEAD|origin|main|master)$/.test(b)) out.push(b.replace(/^origin\//, "").replace(/^refs\/heads\//, "")); };
  let m;
  const res = [
    /\bcheckout\s+(?:-q\s+)?-[bB]\s+([\w.\-/]+)/g, /\bswitch\s+(?:-q\s+)?-[cC]\s+([\w.\-/]+)/g,
    /\bworktree\s+add\b[^;&|\n]*?\s-[bB]\s+([\w.\-/]+)/g, /\bpush\b(?:\s+-[-\w]+)*\s+origin\s+(?:HEAD:)?([\w.\-/]+)/g,
  ];
  for (const re of res) while ((m = re.exec(cmd))) add(m[1].replace(/^[^:]+:/, ""));
  return out;
}

function derive(input) {
  const { cfg, machines, queue, plan, snap, now: nowIn, noOverrides } = input;
  const now = nowIn || Date.now();
  const q = noOverrides ? null : queue;

  // 1. Sessions
  const S = [];
  const byCli = new Map();
  for (const md of machines || []) {
    for (const rec of md.sessions || []) {
      const s = { key: md.machine + ":" + rec.id, id: rec.id, machine: md.machine, rec, role: null, label: null, parent: null, units: new Set(), workerName: null };
      S.push(s);
      if (!byCli.has(rec.id)) byCli.set(rec.id, s);
    }
  }
  // OpenAI Codex sessions (lib/codex.js): workers by nature, never masters. They carry no
  // dispatches or messages; each is tied to a unit by its first prompt's Unit: line or its branch.
  for (const r of input.codex || []) {
    const rec = { id: r.id, title: null, first: r.first, last: r.last, events: [], subs: [], entrypoint: "codex", firstPrompt: r.firstPrompt };
    const s = { key: (r.machine || cfg.local_machine) + ":" + r.id, id: r.id, machine: r.machine || cfg.local_machine, rec, role: "worker", provider: "openai", codex: r, label: null, parent: null, units: new Set(), workerName: "codex " + (r.branch || r.id.slice(0, 8)) };
    S.push(s);
  }
  const evs = (s) => s.rec.events || [];
  const hostNote = new Map();
  for (const s of S) for (const e of evs(s)) if (e.k === "host_note") hostNote.set(e.local, e.cli);

  // Workers started with start_session, linked by the host note (local id -> CLI id) or by title.
  const localTo = new Map(); // local id -> session
  const localTitle = new Map();
  const starts = [];
  for (const s of S) for (const e of evs(s)) {
    if (e.k === "start" && !e.error) starts.push({ owner: s, e });
    if ((e.k === "send" || e.k === "start") && e.local && e.title) localTitle.set(e.local, e.title);
  }
  // What the dispatching session itself recorded about each worker it started: its machine
  // (from start_session's host), name and title. This holds even when the worker's own
  // transcripts cannot be read (a remote machine that failed).
  const startedBy = new Map(); // local id -> { owner, machine, name, title }
  for (const { owner, e } of starts) {
    const machine = machineForHost(cfg, e.host);
    if (e.local) startedBy.set(e.local, { owner, machine, name: e.name || null, title: e.title || null });
    let w = e.local && hostNote.has(e.local) ? byCli.get(hostNote.get(e.local)) : null;
    if (!w) w = S.find((x) => x !== owner && x.rec.title === e.title && x.machine === machine && (x.rec.first == null || x.rec.first >= e.t - 60000));
    if (!w) w = S.find((x) => x !== owner && x.rec.title === e.title);
    e._machine = machine;
    if (!w) continue;
    w.role = "worker"; w.parent = owner.key; w.workerName = e.name || e.title; w.machine = w.machine || machine;
    if (e.local) localTo.set(e.local, w);
    owner._dispatcher = true;
  }
  for (const s of S) {
    const p = s.rec.parent;
    if (!s.role && p && p.via === "launch" && p.id && p.id !== s.id && byCli.has(p.id)) { s.role = "worker"; s.parent = byCli.get(p.id).key; byCli.get(p.id)._dispatcher = true; }
  }
  for (const [local, title] of localTitle) if (!localTo.has(local)) { const w = S.find((x) => x.rec.title === title && x.role === "worker"); if (w) localTo.set(local, w); }

  // Roles set by hand (`mavis session register`, `mavis session retire`) win over every derived
  // rule, so they also decide which session is the current master and which masters are retired.
  const regs = (q && Array.isArray(q.sessions) ? q.sessions : []).filter((r) => r && r.id);
  for (const s of S) {
    if (s.provider === "openai") continue; // a Codex session is never a master, whatever is registered
    const v = regs.find((r) => s.id.toLowerCase().startsWith(String(r.id).toLowerCase()));
    if (!v) continue;
    if (v.role === "master" || v.role === "worker") { s.role = v.role; s.roleSet = true; }
    if (v.retired_at) s.regRetired = true;
  }
  // A headless runner (`claude -p`, often on another machine) is a worker, never a master: its
  // first prompt is a brief and it runs its own subagent, which otherwise looks like a master's
  // work. Known by its transcript's entrypoint (sdk-*) or by its first prompt
  // (runner_prompt_pattern, default "^MAC RUNNER"; false turns the prompt check off).
  for (const s of S) {
    s.headless = /^sdk-/i.test(String(s.rec.entrypoint || "")) || !!(runnerRe(cfg) && runnerRe(cfg).test(String(s.rec.firstPrompt || "")));
    if (!s.role && s.headless) s.role = "worker";
  }

  // 2. Unit ids
  const planItems = (plan && plan.items) || [];
  const qItems = (q && q.items) || [];
  const explicit = new Set();
  const allDispatchTexts = [];
  for (const s of S) {
    for (const e of evs(s)) if (e.k === "agent" || e.k === "start" || e.k === "send") allDispatchTexts.push(e.prompt || e.text || "");
    for (const sub of s.rec.subs || []) for (const e of sub.events || []) if (e.k === "agent") allDispatchTexts.push(e.prompt || "");
  }
  for (const t of allDispatchTexts) { const m = UNIT_LABEL.exec(t); if (m) explicit.add(m[1]); }
  const known = new Set([...planItems.map((x) => x.id), ...qItems.map((x) => x.id), ...explicit]);
  // unit_pattern: a regex string, or false to turn id matching off. Default: upper-case ids with
  // at least one hyphen (AUTH-FIX, TEST-FLAKES-5).
  const pattern = cfg.unit_pattern === false ? null : (cfg.unit_pattern || DEFAULT_UNIT_PATTERN);
  const find = makeIdFinder(known, pattern);
  const unitsCfg = cfg.units || {};
  let patternHits = 0;
  if (pattern) {
    const hit = (short) => { const f = find("", short); return f && f.how === "pattern"; };
    for (const s of S) {
      for (const e of evs(s)) {
        const short = e.k === "agent" ? [e.desc] : e.k === "start" ? [e.title, firstLine(e.prompt)] : e.k === "send" ? [firstLine(e.text)] : [];
        if (short.length && hit(short)) patternHits++;
      }
      for (const sub of s.rec.subs || []) for (const e of sub.events || []) if (e.k === "agent" && e.desc && hit([e.desc])) patternHits++;
    }
  }
  // With no ids anywhere, every subagent description (or worker session title) is a unit.
  const fromDesc = unitsCfg.from_descriptions != null ? !!unitsCfg.from_descriptions : (explicit.size === 0 && !planItems.length && !qItems.length && patternHits === 0);

  // 3. Dispatches
  const D = [];
  const activity = [];
  const subIndex = new Map(); // agentId -> { session, sub }
  for (const s of S) for (const sub of s.rec.subs || []) subIndex.set(sub.agentId, { s, sub });
  const doneIds = new Map(); // agentId -> time its hand-back or completion notice arrived
  for (const s of S) for (const e of evs(s)) if (e.k === "agent_done" && (!doneIds.has(e.id) || e.t < doneIds.get(e.id))) doneIds.set(e.id, e.t);

  function addAgent(s, e, viaSub) {
    const type = String(e.type || "");
    const readOnly = READ_ONLY_TYPES.has(type.toLowerCase());
    const f = readOnly ? null : find(e.prompt, [e.desc]);
    let unit = f ? f.id : null, how = f ? f.how : null;
    if (!unit && fromDesc && !readOnly && e.desc) { unit = e.desc.trim(); how = "description"; }
    const sub = e.agentId ? subIndex.get(e.agentId) : null;
    const metaDone = !!(sub && sub.sub.meta && sub.sub.meta.finished);
    const done = !!(e.done || (e.agentId && doneIds.has(e.agentId)) || metaDone);
    // When it returned: the sync result, the hand-back notice, or the subagent's last entry.
    const doneAt = !done ? null : e.doneAt || (e.agentId && doneIds.get(e.agentId)) || (metaDone && sub.sub.last) || e.t;
    const kl = KIND_LABEL.exec(e.prompt || "");
    const d = { via: "agent", unit, how, kind: kl ? kindOf("Kind: " + kl[1]) : kindOf(type + " " + (e.desc || ""), unit), t: e.t, doer: s, type, desc: e.desc, agentId: e.agentId, done, doneAt, tokens: sub ? sub.sub.tokens : 0, prompt: e.prompt, viaSub };
    if (unit) D.push(d); else activity.push({ t: e.t, session: s.key, what: `${type} subagent: ${e.desc || firstLine(e.prompt).slice(0, 80)}`, done });
  }
  for (const s of S) {
    for (const e of evs(s)) {
      if (e.k === "agent") addAgent(s, e, false);
      else if (e.k === "start" && !e.error) {
        const w = e.local ? localTo.get(e.local) : null;
        const f = find(e.prompt, [e.title, ...String(e.prompt || "").split(/\r?\n/).slice(0, 3)]);
        let unit = f ? f.id : null, how = f ? f.how : null;
        if (!unit && fromDesc && e.title) { unit = e.title; how = "title"; }
        const d = { via: "start", title: e.title, unit, how, kind: kindIn(e.prompt, unit), t: e.t, doer: w || null, doerName: e.name || e.title, machine: (w && w.machine) || e._machine, to: e.local, from: s, prompt: e.prompt };
        if (unit) D.push(d); else activity.push({ t: e.t, session: s.key, what: `started session ${e.title}` });
      } else if (e.k === "send") {
        const w = localTo.get(e.to) || byCli.get(e.to) || S.find((x) => x.workerName === e.to || x.rec.title === e.to) || null;
        // A session this one started is its worker: writing to it is a dispatch, even when the
        // worker wrote first (it reported on an earlier unit) or its transcript is not visible.
        const st = startedBy.get(e.to);
        const mine = !!(st && st.owner === s);
        // A worker writing to the session that started it is reporting, not dispatching.
        if (!mine && s.role === "worker" && (!w || w.key === s.parent || w.role !== "worker")) continue;
        // Writing back to a session that messaged this one is a reply, even when that session's
        // transcript is not visible here (a master on another machine).
        if (!mine && evs(s).some((p) => p.k === "peer" && p.from === e.to && p.t <= e.t)) continue;
        const f = find(e.text, [firstLine(e.text)]);
        const name = w ? (w.workerName || w.rec.title) : st ? (st.name || st.title) : (e.title || e.to);
        // Machine: the worker's own transcripts, else what the master recorded when it started
        // the worker, else a "Machine:" line in the brief.
        const ml = MACHINE_LABEL.exec(e.text || "");
        const machine = (w && w.machine) || (st && st.machine) || (ml ? machineForHost(cfg, ml[1]) : null);
        if (f) D.push({ via: "send", unit: f.id, how: f.how, kind: kindIn(e.text, f.id), t: e.t, doer: w, doerName: name, machine, to: e.to, from: s, prompt: e.text });
        else activity.push({ t: e.t, session: s.key, what: `message to ${name}: ${firstLine(e.text).slice(0, 100)}` });
      }
    }
    for (const sub of s.rec.subs || []) for (const e of sub.events || []) if (e.k === "agent") addAgent(s, e, true);
  }
  // Codex sessions: a Unit: line in the first user message, else the branch it worked on (a unit
  // id in the branch name, else what follows codex/ in a codex/<unit> branch).
  for (const s of S) {
    if (s.provider !== "openai") continue;
    const r = s.codex;
    let unit = null, how = null;
    const ul = UNIT_LABEL.exec(r.firstPrompt || "");
    if (ul) { unit = ul[1]; how = "label"; }
    if (!unit && r.branch) {
      const ids = [...new Set([...known, ...D.map((d) => d.unit)])];
      unit = unitForBranch(r.branch, ids);
      if (!unit) { const cb = /^codex\/(.+)$/.exec(r.branch); if (cb) unit = cb[1]; }
      if (unit) how = "branch";
    }
    if (!unit) { activity.push({ t: r.first, session: s.key, what: `codex session${r.branch ? " on " + r.branch : ""}: ${firstLine(r.firstPrompt).slice(0, 80)}` }); continue; }
    const brief = (r.branch ? "Branch: " + r.branch + "\n" : "") + (r.firstPrompt || "");
    D.push({ via: "codex", unit, how, kind: kindIn(r.firstPrompt, unit), t: r.first, doer: s, machine: s.machine, prompt: brief, openaiTokens: r.usage ? Number(r.usage.total_tokens) || 0 : 0 });
  }
  // Claude Code workers that nothing here dispatched (a headless `claude -p` started from a shell,
  // often over ssh on another machine): a Unit: line in the worker's own first prompt, as for
  // Codex. A dispatch already tied to the session (a start, a message, its own subagent) wins.
  for (const s of S) {
    if (s.provider === "openai" || !(s.headless || s.role === "worker")) continue;
    if (D.some((d) => d.doer === s)) continue;
    const ul = UNIT_LABEL.exec(s.rec.firstPrompt || "");
    if (!ul) continue;
    D.push({ via: "brief", unit: ul[1], how: "label", kind: kindIn(s.rec.firstPrompt, ul[1]), t: s.rec.first, doer: s, machine: s.machine, prompt: s.rec.firstPrompt });
  }
  D.sort((a, b) => a.t - b.t);

  // A message or start that asked a worker for a round is absorbed when the worker then ran a
  // subagent for the same unit and kind (before the next request to it for that unit).
  for (const d of D) {
    if (d.via === "agent" || !d.doer) continue;
    const next = D.find((x) => x !== d && x.via !== "agent" && x.doer === d.doer && x.unit === d.unit && x.t > d.t);
    const lim = next ? next.t : Infinity;
    if (D.some((x) => x.via === "agent" && x.doer === d.doer && x.unit === d.unit && x.kind === d.kind && x.t >= d.t && x.t < lim)) d.absorbed = true;
  }

  // When a dispatch finished (ms), or null while it is open. A subagent: when it returned. A
  // worker session (start or message): when the worker reported back naming the unit, or, when
  // its transcript is readable here, when it next finished a turn (its own subagents for the unit
  // are dispatches of their own and must be finished too).
  const reportsTo = new Map(); // dispatching session key -> [{ from, t, text }]
  for (const s of S) reportsTo.set(s.key, evs(s).filter((e) => e.k === "peer" || e.k === "host_note"));
  function finishedAt(d) {
    if (d.via === "agent") return d.done ? d.doneAt || d.t : null;
    // A worker that read its own brief has finished when its headless process has exited.
    if (d.via === "brief") return d.doer && d.doer.headless && d.doer.rec.exited ? d.doer.rec.last || d.t : null;
    const list = (d.from && reportsTo.get(d.from.key)) || [];
    const ids = new Set([d.to, d.doer && d.doer.id].filter(Boolean));
    for (const [local, w] of localTo) if (w === d.doer) ids.add(local);
    const re = new RegExp("(?<![A-Za-z0-9_-])" + escRe(d.unit) + "(?![A-Za-z0-9_])");
    let best = null;
    for (const e of list) {
      if (e.t <= d.t) continue;
      if (e.k === "peer" && ids.has(e.from) && re.test(e.text || "")) { best = best == null ? e.t : Math.min(best, e.t); }
      if (e.k === "host_note" && d.doer && (ids.has(e.local) || e.cli === d.doer.id)) { best = best == null ? e.t : Math.min(best, e.t); }
    }
    return best;
  }

  // 4. Units
  const U = new Map();
  const unit = (id) => {
    if (!U.has(id)) U.set(id, { id, title: null, class: null, origin: null, machine: null, status: "queued", added_at: null, started_at: null, merged_at: null, live_at: null, done_at: null, checkpoint: null, rounds: { review: 0, fix: 0, doc: 0, merge: 0 }, branches: new Set(), sessions: new Set(), names: new Set(), machineWeight: 0, evidence: [], tokens: 0, current: null, how: null, overrides: [], legacy: [], planned: false, cancelled: false, live_label: null });
    return U.get(id);
  };
  planItems.forEach((p) => { const u = unit(p.id); u.title = p.title; u.class = p.class || null; u.planned = true; u.origin = "plan"; if (p.cancelled) { u.cancelled = true; u.evidence.push("plan marks it cancelled"); } });
  for (const d of D) {
    const u = unit(d.unit);
    if (!u.how) u.how = d.how;
    if (!u.title) u.title = titleFor(d);
    if (!u.added_at || d.t < u.added_at) u.added_at = d.t;
    if (!u.started_at || d.t < u.started_at) u.started_at = d.t;
    const doer = d.doer;
    if (doer) { u.sessions.add(doer.key); doer.units.add(d.unit); }
    else if (d.doerName) u.names.add(d.doerName);
    // Machine: where the unit was sent. A dispatch to a worker (start or message) decides it; a
    // worker's own subagent comes next; a subagent the master ran itself (a consult, a product
    // question) only when nothing else names a machine. The latest of the strongest kind wins.
    const m = d.machine || (doer && doer.machine);
    const weight = d.via !== "agent" ? 3 : doer && doer.role === "worker" ? 2 : 1;
    if (m && weight >= u.machineWeight) { u.machine = m; u.machineWeight = weight; }
    u.current = { kind: d.kind, t: d.t, via: d.via, done: !!d.done };
    if (d.via === "agent") u.tokens += d.tokens || 0;
    if (d.via === "codex") u.tokens_openai = (u.tokens_openai || 0) + (d.openaiTokens || 0);
    if (d.kind !== "build" && (d.via === "agent" || !d.absorbed)) u.rounds[d.kind] = (u.rounds[d.kind] || 0) + 1;
    const bl = BRANCH_LABEL.exec(d.prompt || "");
    if (bl) u.branches.add(bl[1].replace(/^origin\//, ""));
  }
  const unitIds = [...U.keys()];

  // Branches. A name that carries a unit id belongs to that unit (longest id wins). Otherwise it
  // belongs to the unit whose brief named it (Branch: line) or whose subagent created or pushed it.
  const hinted = new Map(); // branch -> unit
  for (const [id, u] of U) for (const b of u.branches) if (!hinted.has(b)) hinted.set(b, id);
  for (const s of S) {
    for (const sub of s.rec.subs || []) {
      const d = D.find((x) => x.via === "agent" && x.agentId === sub.agentId);
      if (!d) continue;
      const names = [];
      for (const e of sub.events || []) if (e.k === "git") names.push(...branchesInCommand(e.cmd));
      if (sub.meta && sub.meta.worktreeBranch) names.push(sub.meta.worktreeBranch);
      for (const b of names) if (!hinted.has(b)) hinted.set(b, d.unit);
    }
  }
  // A branch a worker names in a report on one unit ("Build DONE on branch cart-2"). A remote
  // worker's branch may never reach this checkout, and a unit with a branch is never "done".
  const REPORT_BRANCH = /(?<![A-Za-z])branch(?:\s+name)?\s*[:=]?\s*`?([A-Za-z0-9][\w./-]*[\w])`?/gi;
  const unitRes = unitIds.map((id) => [id, new RegExp("(?<![A-Za-z0-9_-])" + escRe(id) + "(?![A-Za-z0-9_])")]);
  for (const s of S) for (const e of evs(s)) {
    if (e.k !== "peer" && e.k !== "send") continue;
    const text = e.text || "";
    if (!/branch/i.test(text)) continue;
    const named = unitRes.filter(([, re]) => re.test(text)).map(([id]) => id);
    if (named.length !== 1) continue;
    for (const mm of text.matchAll(REPORT_BRANCH)) {
      const b = mm[1].replace(/^origin\//, "");
      if (/^(main|master|HEAD)$/.test(b) || /^(is|was|and|the|for|to|on|of|name)$/i.test(b)) continue;
      if (!hinted.has(b)) hinted.set(b, named[0]);
    }
  }
  const ownerOf = (name, recent) => unitForBranch(name, unitIds) || hinted.get(name) || null;
  for (const u of U.values()) u.branches = new Set();
  for (const [b] of hinted) { const o = ownerOf(b); if (o && U.has(o)) U.get(o).branches.add(b); }

  // 5. Git evidence
  const since = input.since || 0;
  const tips = new Map(); // unit -> [{ name, sha, time }]
  const addTip = (id, name, sha, time) => {
    if (!tips.has(id)) tips.set(id, []);
    const list = tips.get(id);
    if (!list.some((x) => x.sha === sha && x.name === name)) list.push({ name, sha, time: time || 0 });
    U.get(id).branches.add(name);
  };
  if (snap && snap.ok) {
    for (const r of snap.refs) {
      if (r.kind !== "branch") continue;
      const id = hinted.has(r.name) || (r.time || 0) >= since - 3600000 ? ownerOf(r.name) : null;
      if (id) addTip(id, r.name, r.sha, r.time);
    }
    // Merge commits name branches that may since have been deleted.
    for (const [, c] of snap.graph) {
      const m = /^Merge (?:remote-tracking )?branch '(?:origin\/)?([^']+)'/.exec(c.subject) || /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(c.subject);
      if (!m || c.parents.length < 2) continue;
      const id = hinted.has(m[1]) || c.time >= since - 3600000 ? ownerOf(m[1]) : null;
      const p = snap.graph.get(c.parents[1]);
      if (id) addTip(id, m[1], c.parents[1], p ? p.time : c.time);
    }
    for (const wt of snap.worktrees) {
      if (!wt.branch) continue;
      const id = ownerOf(wt.branch);
      if (id) U.get(id).evidence.push("worktree " + wt.branch);
    }
  }

  // Commits the integration (or main) branch took on purpose: its first-parent line and the
  // other parents of the merge commits on it.
  const onPurpose = new Set();
  if (snap && snap.ok) for (const ci of [snap.integrationIdx, snap.mainIdx]) {
    if (!ci) continue;
    for (const sha of ci.chain) { onPurpose.add(sha); const c = snap.graph.get(sha); if (c) c.parents.slice(1).forEach((p) => onPurpose.add(p)); }
  }
  const mergedOnPurpose = (sha) => onPurpose.has(sha);
  // A branch whose tip is a merge commit on the integration (or main) line was cut from that line
  // and holds no work of its own yet.
  const chainMerge = (sha) => {
    if (!snap || !snap.ok) return false;
    const c = snap.graph.get(sha);
    if (!c || c.parents.length < 2) return false;
    return [snap.integrationIdx, snap.mainIdx].some((ci) => ci && ci.idx.has(sha));
  };

  for (const [id, u] of U) {
    let stage = 0;
    if (u.started_at) stage = 1;
    // The unit's work: branch tips committed after it was first dispatched. Claude Code's own
    // subagent worktree branches (worktree-agent-*) count only when there is nothing else.
    let t = (tips.get(id) || []).filter((x) => (!u.started_at || !x.time || x.time >= u.started_at - 2 * 60000) && !chainMerge(x.sha));
    const named = t.filter((x) => !/^worktree-agent-/.test(x.name));
    if (named.length) t = named;
    if (t.length && !u.started_at) { stage = Math.max(stage, 1); u.evidence.push("branch " + t[0].name); }
    // Review while a review (or merge) round is the latest work, or a doc round follows a review;
    // a fix or build round after a review is building again.
    const ck = u.current ? u.current.kind : null;
    if (ck === "review" || ck === "merge" || (u.rounds.review > 0 && (ck === "doc" || ck == null))) stage = Math.max(stage, 2);
    if (snap && snap.ok && t.length) {
      const into = snap.integrationIdx || snap.mainIdx;
      const reach = (x) => reachedAt(snap.graph, into, x.sha) || (snap.integrationIdx ? reachedAt(snap.graph, snap.mainIdx, x.sha) : null);
      // A branch is merged when the integration (or main) branch took it on purpose: a merge
      // commit on its first-parent line has the tip as a parent, or the tip is on that line
      // (fast-forward). Commits that arrived inside another unit's branch only count when nothing
      // was merged on purpose. The latest explicit merge wins (a -fix branch after the first one).
      const ok = (x) => { const a = reach(x); return a != null && !(u.started_at && a < u.started_at) ? a : null; };
      const explicit = t.filter((x) => ok(x) != null && mergedOnPurpose(x.sha));
      const pick = explicit.length ? explicit.sort((a, b) => ok(b) - ok(a))[0] : t.filter((x) => ok(x) != null).sort((a, b) => ok(a) - ok(b))[0];
      const newest = pick || t.slice().sort((a, b) => (b.time || 0) - (a.time || 0))[0];
      const at = pick ? ok(pick) : null;
      if (at != null) {
        stage = 3; u.merged_at = at;
        u.evidence.push(`${newest.name} ${explicit.length ? "merged into" : "reached"} ${(snap.integration || snap.main).name}`);
        const later = t.find((x) => x !== newest && (x.time || 0) > at && ok(x) == null);
        if (later) u.evidence.push(`newer ${later.name} not merged`);
        const lv = liveAt(snap, newest.sha);
        if (lv) {
          stage = 4; u.live_at = lv.time; u.live_label = lv.label; u.evidence.push("live: " + lv.label);
          const cp = cfg.live && cfg.live.checkpoint_pattern ? new RegExp(cfg.live.checkpoint_pattern).exec(lv.label) : null;
          if (cp) u.checkpoint = cp[1] || cp[0];
        }
      }
    }
    u.status = STAGES[stage];
    // Done: work that never gets a branch (research, docs-only, a ruling). Every dispatch for it
    // has returned (subagent finished, or the worker reported back on the unit), and no branch
    // is known for it. A later dispatch that is still open makes it building or review again.
    if (stage < 3 && !u.branches.size) {
      const ds = D.filter((x) => x.unit === id);
      const fins = ds.map(finishedAt);
      if (ds.length && fins.every((x) => x != null)) {
        u.status = "done"; u.done_at = Math.max(...fins);
        u.evidence.push(ds.length === 1 ? "its one dispatch returned; no branch" : `all ${ds.length} dispatches returned; no branch`);
      }
    }
    if (u.cancelled && stage < 3) u.status = "cancelled";
  }

  // 6. Origin and class
  const humans = [];
  for (const s of S) for (const e of evs(s)) if (e.k === "human") humans.push({ s, e });
  for (const [id, u] of U) {
    if (!u.origin) {
      const re = new RegExp("(?<![A-Za-z0-9_-])" + escRe(id) + "(?![A-Za-z0-9_])");
      u.origin = humans.some((h) => re.test(h.e.text)) ? "owner" : "agent";
    }
    if (!u.class) u.class = classify(cfg, id, [...u.branches]);
    if (!u.class) {
      // A "Class: x" label in a brief for this unit (the first one found).
      for (const d of D) {
        if (d.unit !== id || !d.prompt) continue;
        const c = CLASS_LABEL.exec(d.prompt);
        if (c) { u.class = c[1].toLowerCase(); break; }
      }
    }
    if (!u.class && unitsCfg.default_class) u.class = unitsCfg.default_class;
  }

  // 7. Overrides from .mavis/state/queue.json
  if (q) for (const it of qItems) {
    const u = unit(it.id);
    const list = Array.isArray(it.overrides) ? it.overrides : null;
    if (list) {
      for (const f of list) {
        if (f.startsWith("rounds.")) { const r = f.slice(7); u.rounds[r] = (it.rounds && it.rounds[r]) || 0; u.overrides.push(f); continue; }
        if (f in it) { u[f] = timeField(f) ? (it[f] ? Date.parse(it[f]) : null) : it[f]; u.overrides.push(f); }
      }
      if (f_status(list) && it.status === "cancelled") u.cancelled = true;
      for (const [r, n] of Object.entries(it.rounds_adjust || {})) {
        if (list.includes("rounds." + r)) continue;
        u.rounds[r] = Math.max(0, (u.rounds[r] || 0) + Number(n || 0));
        if (n) u.overrides.push("rounds." + r);
      }
      for (const f of ["title", "class", "origin", "machine", "checkpoint"]) if (!list.includes(f) && u[f] == null && it[f] != null) u[f] = it[f];
    } else {
      // v0.1 queue file: seeds and floors.
      for (const f of ["title", "class", "origin"]) if (it[f] != null && it[f] !== u[f]) { u[f] = it[f]; u.legacy.push(f); }
      if (it.checkpoint != null) u.checkpoint = it.checkpoint;
      if (!u.machine && it.machine) u.machine = it.machine;
      if (it.status === "cancelled") { if (u.status !== "cancelled") u.legacy.push("status"); u.status = "cancelled"; }
      // A recorded merge or live beats a derived "done" (same rank, but it names a merge).
      else if (rank(it.status) > rank(u.status) || (u.status === "done" && (it.status === "merged" || it.status === "live"))) { u.status = it.status; u.legacy.push("status"); }
      for (const f of ["added_at", "started_at", "merged_at", "live_at"]) {
        const v = it[f] ? Date.parse(it[f]) : null;
        if (v && !u[f] && (f !== "merged_at" || STAGES.indexOf(u.status) >= 3) && (f !== "live_at" || u.status === "live")) { u[f] = v; u.legacy.push(f); }
      }
      for (const r of ROUNDS) { const v = (it.rounds && it.rounds[r]) || 0; if (v > (u.rounds[r] || 0)) { u.rounds[r] = v; if (!u.legacy.includes("rounds")) u.legacy.push("rounds"); } }
    }
    if (!u.added_at && it.added_at) u.added_at = Date.parse(it.added_at);
  }

  // Order: override file order, then plan order (the master's queue). A unit in neither sits
  // right after the unit it grew from (A03-QUOTE-SEED-fix1 after A03-QUOTE-SEED, which sits
  // after A03-QUOTE), else after everything, by first dispatch.
  const order = [];
  const seen = new Set();
  const push = (id) => { if (U.has(id) && !seen.has(id)) { seen.add(id); order.push(id); } };
  qItems.forEach((it) => push(it.id));
  planItems.forEach((p) => push(p.id));
  const descends = (id, p) => id.length > p.length + 1 && id.startsWith(p) && /[-_.]/.test(id[p.length]);
  for (const u of [...U.values()].sort((a, b) => (a.added_at || Infinity) - (b.added_at || Infinity))) {
    if (seen.has(u.id)) continue;
    let parent = null;
    for (const id of order) if (descends(u.id, id) && (!parent || id.length > parent.length)) parent = id;
    seen.add(u.id);
    if (!parent) { order.push(u.id); continue; }
    let at = order.indexOf(parent);
    while (at + 1 < order.length && descends(order[at + 1], parent)) at++;
    order.splice(at + 1, 0, u.id);
  }

  // 8. Roles and the run window. Hand-set roles and headless runners were settled above. With
  // master_machines set, a session on any other machine is never a master.
  const masterMachines = Array.isArray(cfg.master_machines) && cfg.master_machines.length ? new Set(cfg.master_machines) : null;
  for (const s of S) {
    if (s.role) continue;
    const hasHuman = evs(s).some((e) => e.k === "human");
    if (s._dispatcher || (hasHuman && D.some((d) => d.via === "agent" && d.doer === s))) s.role = masterMachines && !masterMachines.has(s.machine) ? "worker" : "master";
    else if (D.some((d) => (d.doer === s && d.via !== "agent") || (d.via !== "agent" && d.from === s))) s.role = s.role || "worker";
    else s.role = "session";
  }
  // 9. Restarts. The current master is the run's most recently started master; older masters of
  // the same run are retired (their history and tokens stay in the run). A master belongs to the
  // run when the window was set for the run, or when it worked on a unit the run's later masters
  // also worked on. A session is live only if it made a call since the current master started
  // and within the idle cutoff (cfg.idle_after_min, default 30); a session past the cutoff is idle.
  const masters = S.filter((s) => s.role === "master" && s.rec.first != null).sort((a, b) => b.rec.first - a.rec.first);
  // A master retired by hand is never the current one.
  const current = masters.find((m) => !m.regRetired) || null;
  const unitsOf = (m) => D.filter((d) => d.from === m || d.doer === m).map((d) => d.unit);
  const runMasters = current ? [current] : [];
  const runUnits = new Set(current ? unitsOf(current) : []);
  for (const m of masters.filter((x) => x !== current)) {
    const us = unitsOf(m);
    if (input.runExplicit || us.some((x) => runUnits.has(x))) { runMasters.push(m); us.forEach((x) => runUnits.add(x)); }
  }
  const runStart = runMasters.length ? Math.min(...runMasters.map((m) => m.rec.first)) : null;
  const masterStart = current ? current.rec.first : null;
  for (const m of masters) if (m !== current) m.retired = true;
  for (const s of S) if (s.regRetired) s.retired = true;
  const idleMs = (cfg && cfg.idle_after_min != null ? Number(cfg.idle_after_min) : 30) * 60000;
  const latest = (times) => times.reduce((a, t) => (t != null && (a == null || t > a) ? t : a), null);
  for (const s of S) {
    // Its subagents' calls count as its own: a session waiting on a running subagent is not idle.
    // Files changing in a running subagent's worktree count too (one long tool call makes none).
    s.lastCall = latest([s.rec.last, ...(s.rec.subs || []).map((x) => x.last)]);
    s.treeAt = latest((s.rec.subs || []).map((x) => x.tree_at));
    const last = latest([s.lastCall, s.treeAt]);
    const since = !s.retired && (masterStart == null || (last != null && last >= masterStart));
    s.idle = since && idleMs > 0 && (last == null || now - last > idleMs);
    s.live = since && !s.idle;
    // A headless runner whose process has exited is ended at once, not live until the idle
    // cutoff and then idle. Interactive sessions also write the exit mark when the app parks
    // them, and can be resumed, so for them it means nothing.
    if (s.headless && s.rec.exited) { s.exited = true; s.live = false; s.idle = false; }
  }

  // Unit liveness. A unit is building or review while any live session works on it, and paused
  // at its last stage only when none does. A session works on a unit when (a) the unit's latest
  // dispatch came after the current master started and its doer is live (or, when the doer's
  // transcript is not known here, the session that sent it is); (b) the unit is the latest one
  // the session took on as doer (a worker or runner on its current unit, whenever it started);
  // or (c) the session has a subagent for the unit that has not returned.
  const lastD = new Map();
  const lastByDoer = new Map();
  for (const d of D) { lastD.set(d.unit, d); if (d.doer) lastByDoer.set(d.doer, d); }
  const alive = (d) => (d.doer ? !!d.doer.live : !!(d.from && d.from.live));
  for (const [id, u] of U) {
    if (u.status !== "building" && u.status !== "review") continue;
    if (u.overrides.includes("status") || u.legacy.includes("status")) continue;
    const d = lastD.get(id);
    const who = d && (d.doer || d.from || null);
    const latestLive = !!d && (masterStart == null || d.t >= masterStart) && (!who || alive(d));
    const live = latestLive || D.some((x) => x.unit === id && alive(x) && ((x.doer && lastByDoer.get(x.doer) === x) || (x.via === "agent" && !x.done)));
    // Work picked up again after a restart is timed from when it was picked up.
    if (live && masterStart != null && u.started_at && u.started_at < masterStart) { const r = D.find((x) => x.unit === id && x.t >= masterStart); if (r) u.resumed_at = r.t; }
    if (!live) { u.paused_stage = u.status; u.status = "paused"; u.evidence.unshift(d ? `paused: last worked on ${iso(d.t)}${who ? " by " + (who.workerName || who.rec.title || who.id.slice(0, 8)) : ""}, before the current master started or by a session that has ended or gone idle` : "paused: no dispatch seen"); }
  }

  // Machines with live sessions; a machine whose transcripts cannot be read here still counts
  // when a live session sent it work that is in progress.
  const liveMachines = new Set(S.filter((s) => s.live && s.machine).map((s) => s.machine));
  for (const u of U.values()) if ((u.status === "building" || u.status === "review") && u.machine) liveMachines.add(u.machine);

  // Added mid-run: not in the plan as it stood when the run started (or not in the plan at all).
  const addedCut = input.runSince != null ? input.runSince : runStart;
  const baseline = input.planAt && addedCut != null ? input.planAt(addedCut) : null;
  const planIds = new Set(planItems.map((p) => p.id));
  for (const u of U.values()) {
    const inBase = baseline ? baseline.has(u.id) : planIds.has(u.id);
    u.added = !inBase && (baseline != null || (addedCut != null && u.added_at != null && u.added_at > addedCut));
  }

  // Needs attention: the latest worker reply on a unit still open says it is blocked or waiting
  // on the owner.
  const ATTN = /\b(blocked|waiting (?:on|for) (?:the )?(?:owner|you|your)|needs? (?:the owner'?s?|your) (?:yes|ok|answer|decision|call)|owner'?s? (?:yes|call|decision) needed)\b/i;
  const openStates = new Set(["queued", "building", "review", "paused"]);
  if (current) {
    for (const e of evs(current)) {
      if (e.k !== "peer") continue;
      const ids = unitIds.filter((id) => new RegExp("(?<![A-Za-z0-9_-])" + escRe(id) + "(?![A-Za-z0-9_]|-[A-Za-z0-9])").test(firstLine(e.text)));
      for (const id of ids) {
        const u = U.get(id);
        if (!u || !openStates.has(u.status)) continue;
        const d = lastD.get(id);
        if (d && d.t > e.t) continue;
        if (!u._attnT || e.t > u._attnT) { u._attnT = e.t; u.attention = ATTN.test(e.text || "") ? firstLine(e.text).slice(0, 200) : null; }
      }
    }
  }

  const sessKey = new Map(S.map((s) => [s.key, s]));
  const label = (s) => s.workerName || s.rec.title || s.id.slice(0, 8);

  // Messages not picked up: an owner or master message to a worker, sent since the current master
  // started, with no call by the worker's main session for pickup_after_min (default 5) after it.
  // Both ends are read: the sender's record (a queued message may not be in the worker's
  // transcript yet) and the worker's. One entry per worker, timed from its oldest such message;
  // its next call clears it.
  const sent = new Map(); // worker -> [times]
  const addSent = (w, t) => { if (w && w.role === "worker") { if (!sent.has(w)) sent.set(w, []); sent.get(w).push(t); } };
  for (const s of S) for (const e of evs(s)) {
    if (e.k === "human") addSent(s, e.t);
    else if (e.k === "peer") {
      const from = localTo.get(e.from) || byCli.get(e.from);
      if (!from || from.role === "master") addSent(s, e.t);
    } else if (s.role === "master" && !e.error) {
      if (e.k === "send") addSent(localTo.get(e.to) || byCli.get(e.to) || S.find((x) => x.workerName === e.to || x.rec.title === e.to), e.t);
      else if (e.k === "start" && e.local) addSent(localTo.get(e.local), e.t);
    }
  }
  const pickupMs = (cfg && cfg.pickup_after_min != null ? Number(cfg.pickup_after_min) : 5) * 60000;
  const unpicked = [];
  for (const [w, times] of sent) {
    const calls = w.rec.mainCalls;
    if (!calls || !(pickupMs > 0)) continue;
    const lastCall = calls.reduce((a, b) => Math.max(a, b), -Infinity);
    const waiting = times.filter((t) => t > lastCall && (masterStart == null || t >= masterStart));
    if (!waiting.length) continue;
    const t = Math.min(...waiting);
    // Judge only as far as the worker's machine has been read: an old remote read cannot show
    // that no call followed.
    const md = machines.find((m) => m.machine === w.machine);
    const asOf = Math.min(now, input.until != null ? input.until : now, md && md.at ? Date.parse(md.at) : now);
    if (asOf - t >= pickupMs) unpicked.push({ id: w.id, session: label(w), machine: w.machine, sent_at: iso(t) });
  }
  unpicked.sort((a, b) => a.sent_at.localeCompare(b.sent_at));

  // The sessions that worked on a unit: its workers (named even when their transcripts are not
  // readable here); the master only when no worker took it.
  const sessionsOf = (u) => {
    const all = [...u.sessions].map((k) => sessKey.get(k)).filter(Boolean);
    const workers = all.filter((s) => s.role === "worker").map(label);
    for (const n of u.names) if (!workers.includes(n)) workers.push(n);
    return workers.length ? workers : all.map(label);
  };
  const items = order.map((id) => {
    const u = U.get(id);
    return {
      id: u.id, title: u.title || u.id, class: u.class || null, machine: u.machine || null, status: u.status, origin: u.origin || "agent",
      added_at: iso(u.added_at), started_at: iso(u.started_at), merged_at: iso(u.merged_at), live_at: iso(u.live_at), done_at: iso(u.done_at), checkpoint: u.checkpoint == null ? null : u.checkpoint,
      rounds: u.rounds, branches: [...u.branches].slice(0, 6), sessions: sessionsOf(u),
      current_round: u.current ? u.current.kind : null, paused_stage: u.paused_stage || null, resumed_at: iso(u.resumed_at), added: !!u.added, attention: u.attention || null, ...(input.debug ? { dispatches: D.filter((x) => x.unit === u.id).map((x) => ({ at: iso(x.t), via: x.via, kind: x.kind, how: x.how, absorbed: !!x.absorbed, doer: x.doer ? label(x.doer) : x.doerName || null, type: x.type, desc: x.desc })) } : {}), tokens: u.tokens, tokens_openai: u.tokens_openai || 0, live_label: u.live_label || null,
      overrides: u.overrides, legacy: u.legacy, evidence: u.evidence.slice(0, 6), identified_by: u.how || (u.planned ? "plan" : u.overrides.length || u.legacy.length ? "override" : null),
    };
  });

  // 9. Events timeline: owner messages and worker replies.
  const events = [];
  for (const s of S) for (const e of evs(s)) {
    if (e.k === "human" && s.role === "master") events.push({ t: e.t, kind: "owner", session: label(s), text: e.text.slice(0, 300), units: idsMentioned(e.text, unitIds) });
    else if (e.k === "peer" && s.role === "master" && (String(e.from).startsWith("local_") || byCli.has(e.from))) {
      const w = localTo.get(e.from) || byCli.get(e.from);
      events.push({ t: e.t, kind: "reply", session: w ? label(w) : (e.name || e.from), text: firstLine(e.text).slice(0, 300), units: idsMentioned(firstLine(e.text), unitIds) });
    }
  }
  events.sort((a, b) => b.t - a.t);

  const sessions = S.map((s) => ({
    key: s.key, id: s.id, machine: s.machine, role: s.role, provider: s.provider || "anthropic", label: label(s), title: s.rec.title || null,
    parent: s.parent ? label(sessKey.get(s.parent)) : null, units: [...s.units],
    first_at: iso(s.rec.first), last_at: iso(s.lastCall), files_at: iso(s.treeAt), active: s.lastCall != null && now - s.lastCall < 10 * 60000,
    live: !!s.live, retired: !!s.retired, idle: !!s.idle, exited: !!s.exited, state: s === current ? "current master" : s.retired ? "retired" : s.live ? "live" : s.idle ? "idle" : "ended",
    subagents_running: (s.rec.subs || []).filter((x) => !(x.meta && x.meta.finished) && x.last != null && now - x.last < 10 * 60000).length,
  }));

  return {
    items, sessions, events: events.slice(0, 200).map((e) => ({ ...e, at: iso(e.t) })),
    activity: activity.sort((a, b) => b.t - a.t).slice(0, 200).map((a) => ({ ...a, at: iso(a.t), session: sessKey.get(a.session) ? label(sessKey.get(a.session)) : a.session })),
    run_start: runStart, from_descriptions: fromDesc, unpicked,
    restart: {
      current_master: current ? { id: current.id, label: label(current), machine: current.machine, started_at: iso(current.rec.first), last_at: iso(current.rec.last) } : null,
      retired_masters: runMasters.slice(1).map((m) => ({ id: m.id, label: label(m), started_at: iso(m.rec.first), last_at: iso(m.rec.last) })),
      master_started_at: iso(masterStart),
      live_machines: [...liveMachines].sort(),
      live_sessions: S.filter((s) => s.live).length,
    },
    git: snap && snap.ok ? { main: snap.main && snap.main.name, integration: snap.integration && snap.integration.name, live_signals: snap.live.length, live_error: snap.liveError || null } : { main: null, integration: null, live_signals: 0, live_error: snap ? "not a git repository" : null },
  };
}

const TITLE_LABEL = /^[ \t>*_`-]*Title\s*:\s*(.+)$/m;
const GENERIC = /^(build|review|re-?review|fix|docs?|merge|prod|walk|run|unit|pass|round|\d+|[\s:—–|#-])*$/i;
// A unit's title: a Title: line, else the subagent description with the id taken out when what
// is left says something, else nothing (the board then shows the id).
function titleFor(d) {
  if (d.how === "description" || d.how === "title") return d.unit;
  const t = TITLE_LABEL.exec(d.prompt || "");
  if (t) return t[1].trim().slice(0, 140);
  if (d.via === "agent" && d.desc && d.kind === "build") {
    const rest = d.desc.split(d.unit).join(" ").replace(/\s+/g, " ").replace(/^[\s:—–|-]+|[\s:—–|-]+$/g, "");
    if (rest && !GENERIC.test(rest)) return rest.slice(0, 140);
  }
  return null;
}

function timeField(f) { return /_at$/.test(f); }
function f_status(list) { return list.includes("status"); }

function idsMentioned(text, ids) {
  const out = [];
  for (const id of ids) {
    if (id.length < 3 || /\s/.test(id)) continue;
    if (new RegExp("(?<![A-Za-z0-9_-])" + escRe(id) + "(?![A-Za-z0-9_]|-[A-Za-z0-9])").test(text)) out.push(id);
  }
  return out.slice(0, 8);
}

// class_rules: [{ branch: "<regex>", class }, { id: "<regex>", class }]; first match wins.
function classify(cfg, id, branches) {
  for (const r of cfg.class_rules || []) {
    try {
      if (r.id && new RegExp(r.id).test(id)) return r.class;
      if (r.branch && branches.some((b) => new RegExp(r.branch).test(b))) return r.class;
    } catch {}
  }
  return null;
}

module.exports = { derive, kindOf, makeIdFinder, unitForBranch, branchesInCommand, classify, slug, STAGES };
