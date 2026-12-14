"use strict";
const fs = require("fs");
const path = require("path");
const http = require("http");
const os = require("os");
const { spawn } = require("child_process");
const C = require("./config");
const Q = require("./queue");
const { tallyProject, transcriptDirs } = require("./tally");

const HELP = `mavis - live board for a Claude Code master session and its workers

MAVIS reads the session transcripts Claude Code already writes, plus git, and works out the
sessions, units, statuses, review rounds and token use by itself. Nothing has to call it.

Usage: mavis <command> [args] [--project <dir>] [--config <file>]

Watch
  board [--port N] [--foreground]        start the board (background) and print its URL
  board stop [--port N --yes]            stop the board started for this project and state
                                         folder; another board of the project (other
                                         --state-dir) is left running unless named by
                                         --port with --yes
  status [--json]                        scorecard, units and tripwires in the terminal
  units [--json]                         derived units with status, rounds and evidence
  tally [--since ISO] [--until ISO] [--dir PATH ...] [--json] [--write] [--machine M]
                                         raw usage tally of this project's transcripts
  Options for board, status and units:
    --since ISO        read transcripts from this time (default: the start of the newest
                       master session in the last 24 hours; config run.since, run.lookback_h)
    --no-overrides     ignore .mavis/state/queue.json and show only what was derived
    --no-remote        skip remote machines        --no-git   skip git evidence
    --state-dir DIR    where the board keeps board.json and board.log (default .mavis/state)

Setup (optional)
  init [--force]                         write a starter .mavis/config.json and .mavis/.gitignore
  run start <run-id> [--at ISO] [--force]  name a run and fix its start time

Overrides (by hand; a field set here wins over the derived value and is marked on the board)
  add <id> [--title T] [--class C] [--machine M] [--origin plan|owner|agent] [--status S]
           [--top | --index N | --before ID | --after ID] [--checkpoint K]
  move <id> --top | --bottom | --index N | --before ID | --after ID
  update <id> [--status S] [--title T] [--class C] [--machine M|null] [--origin O] [--checkpoint K|null]
              [--started-at ISO] [--merged-at ISO] [--live-at ISO] [--done-at ISO] [--at ISO]
              [--review N|+N] [--fix N|+N] [--doc N|+N] [--merge N|+N]
  round <id> <review|fix|doc|merge> [--by N]   adjust a derived round count (default +1)
  unset <id> [field ...]                 drop overrides so the derived values show again
  list                                   print the override file
  session register [id] --role master|worker [--machine M] [--label L]
  session retire [id]
  meter <weekly-pct> [--at ISO]          record a weekly plan meter reading
  checkpoint <id> [--at ISO]             close a checkpoint window

Statuses: queued building review merged live cancelled.
`;

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      let k = a.slice(2), v = true;
      const eq = k.indexOf("=");
      if (eq >= 0) { v = k.slice(eq + 1); k = k.slice(0, eq); }
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) v = argv[++i];
      k = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (opt[k] !== undefined) opt[k] = [].concat(opt[k], v); else opt[k] = v;
    } else pos.push(a);
  }
  return { pos, opt };
}

function out(s) { process.stdout.write(s + "\n"); }
function fail(msg) { const e = new Error(msg); e.userError = true; throw e; }

function posOf(opt) {
  if (opt.top) return { top: true };
  if (opt.bottom) return {};
  if (opt.index !== undefined) return { index: Number(opt.index) };
  if (opt.before) return { before: String(opt.before) };
  if (opt.after) return { after: String(opt.after) };
  return null;
}

function ping(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/ping", timeout: 1500 }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Start the background board so it outlives the session that started it. On Windows a detached
// child still belongs to the job object of the process that spawned it, and Claude Code runs each
// session's commands in a job that is closed with the session, which took the board down with it.
// So on Windows the board is created through WMI (Win32_Process.Create): the process then belongs
// to no job of ours. WMI cannot redirect output or pass our environment, so the board gets its log
// path as --log and the variables it needs through a one-shot --env-file. If WMI is not usable the
// board starts the old way and a warning says it will stop when this session closes.
const KEEP_ENV = /^(PATH|HOME|USERPROFILE|CLAUDE_CONFIG_DIR|SSH_AUTH_SOCK|GIT_SSH|GIT_SSH_COMMAND|MAVIS_.*)$/i;
const winQuote = (a) => {
  if (a && !/[\s"]/.test(a)) return a;
  let s = '"', bs = 0;
  for (const ch of a) {
    if (ch === "\\") { bs++; continue; }
    s += "\\".repeat(ch === '"' ? bs * 2 + 1 : bs) + ch; bs = 0;
  }
  return s + "\\".repeat(bs * 2) + '"';
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

function launchBoard(args, root, P) {
  const log = path.join(P.state, "board.log");
  if (process.platform === "win32" && !process.env.MAVIS_NO_WMI) {
    const envFile = path.join(P.state, `board.env.${process.pid}.json`);
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (KEEP_ENV.test(k)) env[k.toUpperCase()] = v;
    fs.writeFileSync(envFile, JSON.stringify(env));
    const cmd = [process.execPath, ...args, "--log", log, "--env-file", envFile].map(winQuote).join(" ");
    const ps = "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0};" +
      "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:MAVIS_LAUNCH_CMD; CurrentDirectory=$env:MAVIS_LAUNCH_CWD; ProcessStartupInformation=$si};" +
      "Write-Output (\"$($r.ReturnValue) $($r.ProcessId)\")";
    const r = require("child_process").spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      env: { ...process.env, MAVIS_LAUNCH_CMD: cmd, MAVIS_LAUNCH_CWD: root }, encoding: "utf8", windowsHide: true, timeout: 30000,
    });
    const m = /^(\d+) (\d+)/m.exec(r.stdout || "");
    if (m && m[1] === "0" && Number(m[2]) > 0) {
      const pid = Number(m[2]);
      return { pid, exited: () => !alive(pid) };
    }
    try { fs.unlinkSync(envFile); } catch {}
    process.stderr.write("warning: could not start the board outside this session (WMI: " + ((r.stderr || "").trim().split("\n")[0] || (r.error && r.error.message) || "return " + (m ? m[1] : "none")) + "); it will stop when this session closes\n");
  }
  const logFd = fs.openSync(log, "a");
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", logFd, logFd], windowsHide: true });
  child.unref();
  return { pid: child.pid, exited: () => child.exitCode !== null };
}

// Foreground board started by launchBoard: take the environment it handed over, and write output
// and fatal errors to the log, since a WMI-created process has no stdout to redirect.
function adoptLaunch(opt) {
  if (opt.envFile) {
    try { Object.assign(process.env, JSON.parse(fs.readFileSync(String(opt.envFile), "utf8"))); } catch {}
    try { fs.unlinkSync(String(opt.envFile)); } catch {}
  }
  if (opt.log) {
    const fd = fs.openSync(String(opt.log), "a");
    const write = (chunk) => { try { fs.writeSync(fd, typeof chunk === "string" ? chunk : Buffer.from(chunk)); } catch {} return true; };
    process.stdout.write = write; process.stderr.write = write;
    process.on("uncaughtException", (e) => { write(new Date().toISOString() + " board crashed: " + (e && e.stack || e) + "\n"); process.exit(1); });
  }
}
const sameRoot = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

async function boardCmd(root, P, cfg, opt, sub, listenOpts) {
  const info = fs.existsSync(P.board) ? JSON.parse(fs.readFileSync(P.board, "utf8")) : null;
  // This invocation's board: same project and same state folder. A board too old to report its
  // state folder counts only when board.json names its pid.
  const mine = (p) => !!p && sameRoot(p.root, root) && (p.stateDir ? sameRoot(p.stateDir, P.state) : !!info && p.pid === info.pid);
  const base = Number(opt.port || cfg.board.port || 4377);
  const writeInfo = (port, pid) => {
    fs.mkdirSync(P.state, { recursive: true });
    fs.writeFileSync(P.board, JSON.stringify({ port, pid, root, url: `http://localhost:${port}/`, started_at: new Date().toISOString() }, null, 2));
  };
  if (sub === "stop") {
    // Stop only the board started for this project and state folder. board.json can be missing
    // (state folder cleared while the board ran), so also look on the ports; a board of the same
    // project with another state folder (a replay, a scratch board) is someone else's and is
    // left running unless it is named by --port and confirmed with --yes.
    const found = [], others = [];
    const ports = new Set();
    if (info && info.port) ports.add(Number(info.port));
    for (let port = base; port < base + 20; port++) ports.add(port);
    for (const port of ports) {
      const p = await ping(port);
      if (!p || !sameRoot(p.root, root) || found.some((f) => f.pid === p.pid) || others.some((f) => f.pid === p.pid)) continue;
      if (mine(p)) found.push({ port, pid: p.pid });
      else if (opt.yes && opt.port && Number(opt.port) === port) found.push({ port, pid: p.pid, other: p.stateDir || "unknown" });
      else others.push({ port, pid: p.pid, stateDir: p.stateDir || null });
    }
    if (info) {
      const p = await ping(info.port);
      if (!p || p.pid !== info.pid || found.some((f) => f.pid === info.pid)) { try { fs.unlinkSync(P.board); } catch {} }
    }
    for (const f of found) { try { process.kill(f.pid); } catch {} }
    const lines = [found.length ? "stopped board on port " + found.map((f) => f.port + (f.other ? ` (state ${f.other})` : "")).join(", ") : "no board running for this state folder (" + P.state + ")"];
    for (const o of others) lines.push(`left running: board on port ${o.port} for state folder ${o.stateDir || "unknown (older board)"}; to stop it: mavis board stop --port ${o.port} --yes`);
    return out(lines.join("\n"));
  }
  if (opt.foreground) {
    adoptLaunch(opt);
    const { listen } = require("./server");
    const port = Number(opt.port || cfg.board.port || 4377);
    const srv = await listen(root, port, { ...listenOpts, stateDir: P.state });
    writeInfo(port, process.pid);
    out(`MAVIS board: http://localhost:${port}/`);
    const bye = () => { try { const cur = JSON.parse(fs.readFileSync(P.board, "utf8")); if (cur.pid === process.pid) fs.unlinkSync(P.board); } catch {} srv.close(); process.exit(0); };
    process.on("SIGINT", bye); process.on("SIGTERM", bye);
    return new Promise(() => {});
  }
  if (info) {
    const p = await ping(info.port);
    if (mine(p)) return out(`MAVIS board: http://localhost:${info.port}/`);
  }
  for (let port = base; port < base + 20; port++) {
    const p = await ping(port);
    if (mine(p)) { writeInfo(port, p.pid); return out(`MAVIS board: http://localhost:${port}/`); }
    if (p) continue; // another project's board, or this project's with another state folder
    fs.mkdirSync(P.state, { recursive: true });
    const pass = ["--port", String(port), "--project", root];
    const flag = (k) => "--" + k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    for (const k of ["config", "since", "stateDir"]) if (opt[k]) pass.push(flag(k), k === "since" ? String(opt[k]) : path.resolve(String(opt[k])));
    for (const k of ["noOverrides", "noRemote", "noGit"]) if (opt[k]) pass.push(flag(k));
    const child = launchBoard([path.join(__dirname, "cli.js"), "board", "--foreground", ...pass], root, P);
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const q = await ping(port);
      if (q && q.pid === child.pid) return out(`MAVIS board: http://localhost:${port}/`);
      if (child.exited()) break;
    }
  }
  fail("could not start the board; see " + path.join(P.state, "board.log"));
}

function fmtTok(n) { if (n == null) return "-"; if (n >= 1e9) return (n / 1e9).toFixed(2) + "B"; if (n >= 1e6) return (n / 1e6).toFixed(1) + "M"; if (n >= 1e3) return Math.round(n / 1e3) + "k"; return String(n); }

function printStatus(sc) {
  out(`Run ${sc.run} (from ${sc.started_at}${sc.config_found ? "" : ", no config"}${sc.overrides_file ? ", with overrides" : ""})`);
  out(`Items: ${Object.entries(sc.counts).map(([k, v]) => k + " " + v).join(", ") || "none"}`);
  out(`Landed: ${sc.landed} (${Object.entries(sc.landed_by_class).map(([k, v]) => k + " " + v).join(", ")}); ${sc.target_class || "target"} share ${sc.product_share == null ? "-" : Math.round(sc.product_share * 100) + "%"} (target ${Math.round(sc.target_share * 100)}%)`);
  const ex = sc.estimate.excluded_machines || [];
  out(`Estimated finish: ${sc.estimate.finish_low || "-"} to ${sc.estimate.finish_high || "-"} (${sc.estimate.remaining} remaining${ex.length ? `; leaves out ${ex.join(", ")}: no live session, ${sc.estimate.waiting} waiting` : ""})`);
  if (sc.restart && sc.restart.current_master) out(`Master: ${sc.restart.current_master.label} (${sc.restart.current_master.id.slice(0, 8)}) since ${sc.restart.current_master.started_at}${sc.restart.retired_masters.length ? `; retired: ${sc.restart.retired_masters.map((m) => m.id.slice(0, 8)).join(", ")}` : ""}`);
  out(`Tokens: ${fmtTok(sc.tokens.tokens)} total, ${fmtTok(sc.tokens.cache_read)} cache read, ${fmtTok(sc.tokens.output)} output, ${sc.tokens.calls} calls; per landed unit ${fmtTok(sc.tokens_per_landed_unit)}`);
  if (sc.tokens_openai && sc.tokens_openai.sessions) out(`OpenAI (Codex) tokens, kept apart: ${fmtTok(sc.tokens_openai.tokens)} total, ${fmtTok(sc.tokens_openai.cache_read)} cached input, ${fmtTok(sc.tokens_openai.output)} output, ${sc.tokens_openai.sessions} sessions`);
  out(`Master wakes per unit: ${sc.master_wakes_per_unit ?? "-"}; rounds per unit: ${sc.rounds_per_unit ?? "-"}; weekly meter: ${sc.meter ? sc.meter.weekly_pct + "%" : "-"}`);
  for (const s of sc.sessions) out(`  ${String(s.role + (s.provider === "openai" ? " openai" : "")).padEnd(12)} ${String(s.label || "").slice(0, 24).padEnd(24)} ${String(s.id).slice(0, 8)} ${String(s.machine).padEnd(10)} ctx now ${fmtTok(s.ctx_current)} max ${fmtTok(s.ctx_max)} calls ${s.calls}${s.retired_at ? " (retired)" : s.state ? " (" + s.state + ")" : ""}${s.found ? "" : " (no transcript)"}`);
  const crossed = sc.tripwires.filter((t) => t.crossed);
  out(crossed.length ? "TRIPWIRES CROSSED: " + crossed.map((t) => `${t.id} (${t.detail.join("; ")})`).join(" | ") : "Tripwires: none crossed");
  for (const e of sc.tally_errors) out(`  tally error on ${e.machine}: ${e.error}`);
}

function printUnits(sc) {
  out(`Units (${sc.items.length}):`);
  for (const it of sc.items) {
    const r = Object.entries(it.rounds || {}).filter(([, v]) => v).map(([k, v]) => k + " " + v).join(", ");
    const ov = (it.overrides || []).length ? " [override: " + it.overrides.join(", ") + "]" : "";
    const lg = (it.legacy || []).length ? " [from queue.json: " + it.legacy.join(", ") + "]" : "";
    out(`  ${it.id.padEnd(28)} ${it.status.padEnd(9)} ${String(it.class || "-").padEnd(9)} ${String(it.machine || "-").padEnd(10)} ${r || "no rounds"}${it.merged_at ? " merged " + it.merged_at : ""}${it.live_at ? " live " + it.live_at : ""}${it.done_at && !it.merged_at ? " done " + it.done_at : ""}${ov}${lg}`);
  }
  if (sc.git && sc.git.live_error) out("  live signal error: " + sc.git.live_error);
  if (sc.plan && sc.plan.error) out("  plan error: " + sc.plan.error);
}

async function main(argv) {
  const { pos, opt } = parseArgs(argv);
  const cmd = pos[0];
  if (!cmd || cmd === "help" || opt.help) return out(HELP);
  const root = C.findProjectRoot(opt.project || process.cwd());
  const P = C.paths(root);
  const cfg = C.loadConfig(root, opt.config);
  if (opt.stateDir) { P.state = path.resolve(String(opt.stateDir)); P.board = path.join(P.state, "board.json"); }
  const listenOpts = { config: opt.config, noOverrides: !!opt.noOverrides, noRemote: !!opt.noRemote, noGit: !!opt.noGit, since: opt.since ? Date.parse(opt.since) : undefined };
  if (opt.since && Number.isNaN(listenOpts.since)) fail("--since is not an ISO time: " + opt.since);
  const id = pos[1] !== undefined ? String(pos[1]) : undefined;
  const fields = (extra) => ({ ...extra, pos: posOf(opt) || undefined });

  switch (cmd) {
    case "init": {
      fs.mkdirSync(P.mavis, { recursive: true });
      if (fs.existsSync(P.config) && !opt.force) out("config exists: " + P.config);
      else { fs.writeFileSync(P.config, JSON.stringify({ ...C.TEMPLATE, project: path.basename(root) }, null, 2) + "\n"); out("wrote " + P.config); }
      const gi = path.join(P.mavis, ".gitignore");
      if (!fs.existsSync(gi)) { fs.writeFileSync(gi, "state/\n"); out("wrote " + gi); }
      return;
    }
    case "run": {
      if (pos[1] !== "start" || !pos[2]) fail("usage: mavis run start <run-id>");
      return Q.withLock(P.lock, () => {
        const old = Q.readQueue(P.queue);
        if (old && !opt.force && old.run === pos[2]) fail(`run ${pos[2]} already started; pass --force to replace it`);
        if (old) {
          const dir = path.join(P.state, "archive");
          fs.mkdirSync(dir, { recursive: true });
          const dest = path.join(dir, `queue-${String(old.run).replace(/[^A-Za-z0-9._-]/g, "_")}-${Date.now()}.json`);
          fs.copyFileSync(P.queue, dest);
          out("archived previous run to " + dest);
        }
        Q.writeQueue(P.queue, Q.newQueue(String(pos[2]), opt.at));
        out(`started run ${pos[2]}: ${P.queue}`);
      });
    }
    case "board": return boardCmd(root, P, cfg, opt, pos[1], listenOpts);
    case "add": {
      const r = Q.mutate(P.queue, P.lock, (q) => Q.addItem(q, fields({ id, title: opt.title, class: opt.class, machine: opt.machine, origin: opt.origin, status: opt.status, checkpoint: opt.checkpoint, added_at: opt.addedAt, at: opt.at }), cfg), { create: true });
      return out(`added ${r.item.id} at position ${r.index + 1}`);
    }
    case "move": {
      if (!id) fail("usage: mavis move <id> --top|--bottom|--index N|--before ID|--after ID");
      const p = posOf(opt); if (!p) fail("say where: --top, --bottom, --index N, --before ID or --after ID");
      const idx = Q.mutate(P.queue, P.lock, (q) => Q.moveItem(q, id, p), { create: true });
      return out(`moved ${id} to position ${idx + 1}`);
    }
    case "update": {
      if (!id) fail("usage: mavis update <id> [--status S] ...");
      const f = { title: opt.title, class: opt.class, machine: opt.machine, checkpoint: opt.checkpoint, origin: opt.origin, status: opt.status, at: opt.at,
        added_at: opt.addedAt, started_at: opt.startedAt, merged_at: opt.mergedAt, live_at: opt.liveAt, done_at: opt.doneAt, review: opt.review, fix: opt.fix, doc: opt.doc, merge: opt.merge };
      for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k]; else if (f[k] === true) fail("--" + k + " needs a value");
      const it = Q.mutate(P.queue, P.lock, (q) => Q.updateItem(q, id, f, cfg), { create: true });
      return out(`updated ${it.id}: ${it.status}, rounds ${JSON.stringify(it.rounds)}`);
    }
    case "round": {
      const kind = pos[2];
      if (!id || !Q.ROUNDS.includes(kind)) fail("usage: mavis round <id> <review|fix|doc|merge> [--by N]");
      const by = Number(opt.by || 1);
      const it = Q.mutate(P.queue, P.lock, (q) => Q.updateItem(q, id, { [kind]: (by >= 0 ? "+" : "") + by }, cfg), { create: true });
      return out(`${it.id} rounds ${JSON.stringify(it.rounds)}`);
    }
    case "unset": {
      if (!id) fail("usage: mavis unset <id> [field ...]");
      const it = Q.mutate(P.queue, P.lock, (q) => Q.unsetItem(q, id, pos.slice(2)));
      return out(`${it.id}: overrides now ${it.overrides.length ? it.overrides.join(", ") : "none"}`);
    }
    case "units": {
      const { collectSync } = require("./collect");
      const sc = collectSync(root, { ...listenOpts, noRegister: true });
      if (opt.json) return out(JSON.stringify(sc.items, null, 2));
      return printUnits(sc);
    }
    case "list": {
      const q = Q.readQueue(P.queue); if (!q) fail("no override file (" + P.queue + ")");
      out(`run ${q.run}, ${q.items.length} items`);
      q.items.forEach((it, i) => out(`${String(i + 1).padStart(3)}. ${it.id.padEnd(28)} ${it.status.padEnd(9)} ${String(it.class).padEnd(9)} ${String(it.machine || "-").padEnd(10)} ${it.title}${Array.isArray(it.overrides) ? "  [set: " + (it.overrides.join(", ") || "none") + "]" : "  [v0.1 record]"}`));
      return;
    }
    case "session": {
      const sub = pos[1];
      const sid = pos[2] || process.env.CLAUDE_CODE_SESSION_ID;
      if (sub === "register") {
        const s = Q.mutate(P.queue, P.lock, (q) => Q.registerSession(q, { id: sid, role: opt.role, machine: opt.machine || cfg.local_machine, label: opt.label, at: opt.at }), { create: true });
        return out(`registered ${s.role} ${s.id} on ${s.machine}`);
      }
      if (sub === "retire") {
        if (!sid) fail("usage: mavis session retire <id>");
        const s = Q.mutate(P.queue, P.lock, (q) => Q.retireSession(q, sid, opt.at));
        return out(`retired ${s.id}`);
      }
      return fail("usage: mavis session register|retire [id]");
    }
    case "meter": {
      if (id === undefined) fail("usage: mavis meter <weekly-pct>");
      const r = Q.mutate(P.queue, P.lock, (q) => Q.addMeter(q, String(id).replace(/%$/, ""), opt.at), { create: true });
      return out(`meter ${r.weekly_pct}% at ${r.at}`);
    }
    case "checkpoint": {
      if (!id) fail("usage: mavis checkpoint <id>");
      const c = Q.mutate(P.queue, P.lock, (q) => Q.addCheckpoint(q, id, opt.at), { create: true });
      return out(`checkpoint ${c.id} closed at ${c.at}`);
    }
    case "status": {
      const { collectSync } = require("./collect");
      const sc = collectSync(root, { ...listenOpts, noRegister: !!opt.noRegister });
      if (opt.json) return out(JSON.stringify(sc, null, 2));
      printStatus(sc);
      return printUnits(sc);
    }
    case "tally": {
      const dirs = opt.dir ? [].concat(opt.dir) : transcriptDirs(root);
      const r = tallyProject(root, { dirs, since: opt.since ? Date.parse(opt.since) : null, until: opt.until ? Date.parse(opt.until) : null, machine: opt.machine || cfg.local_machine, withCalls: !!opt.write });
      if (opt.write) {
        fs.mkdirSync(P.state, { recursive: true });
        const f = path.join(P.state, `tally-${r.machine}.json`);
        fs.writeFileSync(f, JSON.stringify(r));
        return out("wrote " + f);
      }
      if (opt.json) return out(JSON.stringify(r, null, 2));
      out(`dirs: ${dirs.join(", ") || "(none found)"}`);
      for (const s of r.sessions.sort((a, b) => b.main.cacheRead - a.main.cacheRead)) out(`${s.id.slice(0, 8)} calls ${s.main.calls} out ${fmtTok(s.main.output)} cr ${fmtTok(s.main.cacheRead)} cw ${fmtTok(s.main.cacheWrite)} ctx avg ${fmtTok(s.main.ctxAvg)} max ${fmtTok(s.main.ctxMax)} | subagents ${s.subagents} calls ${s.sub.calls} cr ${fmtTok(s.sub.cacheRead)}`);
      const t = r.totals;
      return out(`total: ${t.sessions} sessions, ${t.calls} calls, output ${fmtTok(t.output)}, cache read ${fmtTok(t.cacheRead)}, cache write ${fmtTok(t.cacheWrite)}, input ${fmtTok(t.input)}`);
    }
    default: fail("unknown command: " + cmd + " (mavis help)");
  }
}

module.exports = { main, parseArgs, winQuote };

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => { process.stderr.write("mavis: " + (e.userError ? e.message : e.message || e) + "\n"); process.exit(1); });
}
