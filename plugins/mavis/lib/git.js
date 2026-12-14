"use strict";
// Read-only git evidence for the listener: branches, the integration and main commit graphs,
// worktrees, and the live signal. Never fetches, never writes. Results are cached briefly so the
// board's refresh does not run git on every request.
const { spawnSync, execSync } = require("child_process");

function git(root, args, opts = {}) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: opts.timeout || 60000, windowsHide: true });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

function isRepo(root) { return git(root, ["rev-parse", "--git-dir"]) != null; }

const REFS_ARGS = ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)", "refs/heads", "refs/remotes", "refs/tags"];

// Every local and remote branch: { name (without refs/heads or refs/remotes/<remote>), ref, sha, time }.
function listRefs(root, raw) {
  const out = raw != null ? raw : git(root, REFS_ARGS);
  if (out == null) return [];
  const refs = [];
  for (const line of out.split("\n")) {
    const [ref, sha, time] = line.split("\t");
    if (!ref || !sha) continue;
    if (/\/HEAD$/.test(ref)) continue;
    let name = ref, kind = "branch";
    if (ref.startsWith("refs/heads/")) name = ref.slice(11);
    else if (ref.startsWith("refs/remotes/")) name = ref.slice(13).replace(/^[^/]+\//, "");
    else if (ref.startsWith("refs/tags/")) { name = ref.slice(10); kind = "tag"; }
    refs.push({ ref, name, sha, time: Date.parse(time) || null, kind });
  }
  return refs;
}

function globToRe(g) {
  return new RegExp("^" + String(g).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
}

// Resolve a configured branch name or glob ("run/integration-*") to the newest matching ref.
// Local refs win over remote ones with the same name.
function resolveBranch(refs, spec) {
  if (!spec) return null;
  const re = globToRe(spec);
  const hits = refs.filter((r) => r.kind === "branch" && (re.test(r.name) || re.test(r.ref.replace(/^refs\/(heads|remotes)\//, ""))));
  if (!hits.length) return null;
  hits.sort((a, b) => (b.time || 0) - (a.time || 0) || (a.ref.startsWith("refs/heads/") ? -1 : 1));
  return hits[0];
}

function defaultMain(refs) {
  for (const n of ["main", "master", "trunk"]) {
    const r = refs.find((x) => x.kind === "branch" && x.name === n && x.ref.startsWith("refs/heads/")) || refs.find((x) => x.kind === "branch" && x.name === n);
    if (r) return r;
  }
  return null;
}

// Commit graph reachable from `tips` since `sinceMs` (with slack): Map sha -> { parents, time, subject }.
// `known`: tips already read; only commits not reachable from them are read (incremental).
function readGraph(root, tips, sinceMs, known, into) {
  const args = ["log", "--format=%H%x09%P%x09%cI%x09%s"];
  if (sinceMs) args.push("--since=" + new Date(sinceMs - 3 * 86400000).toISOString());
  args.push(...tips);
  if (known && known.length) args.push("--not", ...known);
  args.push("--");
  const out = git(root, args);
  const g = into || new Map();
  if (out == null) return g;
  for (const line of out.split("\n")) {
    const p = line.split("\t");
    if (p.length < 4) continue;
    g.set(p[0], { parents: p[1] ? p[1].split(" ") : [], time: Date.parse(p[2]), subject: p.slice(3).join("\t") });
  }
  return g;
}

// For a branch head, the first-parent chain from oldest to newest, and for every commit reachable
// (inside the graph) the index on that chain of the first chain commit that contains it.
function chainIndex(g, head) {
  const chain = [];
  let c = head;
  const seenChain = new Set();
  while (c && g.has(c) && !seenChain.has(c)) { seenChain.add(c); chain.push(c); c = g.get(c).parents[0]; }
  chain.reverse();
  const idx = new Map();
  chain.forEach((sha, i) => {
    const stack = [sha];
    while (stack.length) {
      const x = stack.pop();
      if (idx.has(x) || !g.has(x)) continue;
      idx.set(x, i);
      for (const p of g.get(x).parents) if (!idx.has(p)) stack.push(p);
    }
  });
  return { chain, idx };
}

function worktrees(root) {
  const out = git(root, ["worktree", "list", "--porcelain"]);
  if (out == null) return [];
  const list = [];
  let cur = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) { cur = { path: line.slice(9), branch: null }; list.push(cur); }
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
  }
  return list;
}

function remoteRepo(root) {
  const url = (git(root, ["remote", "get-url", "origin"]) || "").trim();
  const m = /github\.com[:/]([^/]+)\/([^/.]+?)(\.git)?$/.exec(url);
  return m ? m[1] + "/" + m[2] : null;
}

// Live signal -> list of { sha, time, label }. See docs/listener-design.md.
// gh api call. MAVIS_GH_SCRIPT (a node script standing in for gh) exists for the tests.
function ghApi(root, endpoint) {
  const o = { cwd: root, encoding: "utf8", timeout: 30000, windowsHide: true };
  const fake = process.env.MAVIS_GH_SCRIPT;
  return fake ? spawnSync(process.execPath, [fake, "api", endpoint], o) : spawnSync("gh", ["api", endpoint], o);
}

function liveSignals(root, live, refs, graph, main) {
  if (!live || !live.type) return { list: [], error: null };
  try {
    if (live.type === "commit_pattern") {
      const re = new RegExp(live.pattern);
      const list = [];
      for (const [sha, c] of graph) if (re.test(c.subject)) list.push({ sha, time: c.time, label: c.subject.slice(0, 80) });
      return { list, error: null };
    }
    if (live.type === "tag_pattern") {
      const re = new RegExp(live.pattern);
      const out = git(root, ["for-each-ref", "--format=%(refname:short)%09%(*objectname)%09%(objectname)%09%(creatordate:iso-strict)", "refs/tags"]) || "";
      const list = [];
      for (const line of out.split("\n")) {
        const [name, peeled, obj, time] = line.split("\t");
        if (name && re.test(name)) list.push({ sha: peeled || obj, time: Date.parse(time), label: "tag " + name });
      }
      return { list, error: null };
    }
    if (live.type === "github_deployments") {
      const repo = live.repo || remoteRepo(root);
      if (!repo) return { list: [], error: "no GitHub repo found for origin; set live.repo" };
      const q = live.environment ? "?environment=" + encodeURIComponent(live.environment) + "&per_page=100" : "?per_page=100";
      const r = ghApi(root, `repos/${repo}/deployments${q}`);
      if (r.error || r.status !== 0) return { list: [], error: "gh api failed: " + String((r.stderr || r.error || "")).trim().slice(0, 200) };
      const deps = JSON.parse(r.stdout || "[]");
      const list = [];
      for (const d of deps) {
        if (live.require_success !== false) {
          const s = ghApi(root, `repos/${repo}/deployments/${d.id}/statuses?per_page=20`);
          let ok = false, at = null;
          try { for (const st of JSON.parse(s.stdout || "[]")) if (st.state === "success") { ok = true; at = Date.parse(st.created_at); } } catch {}
          if (!ok) continue;
          list.push({ sha: d.sha, time: at || Date.parse(d.created_at), label: "deployment " + (d.environment || d.id) });
        } else list.push({ sha: d.sha, time: Date.parse(d.created_at), label: "deployment " + (d.environment || d.id) });
      }
      return { list, error: null };
    }
    if (live.type === "command") {
      const out = execSync(live.command, { cwd: root, timeout: 30000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const list = [];
      for (const line of out.split("\n")) {
        const [ref, time] = line.trim().split(/\s+/);
        if (!ref) continue;
        const sha = (git(root, ["rev-parse", "--verify", "--quiet", ref + "^{commit}"]) || "").trim();
        if (!sha) continue;
        list.push({ sha, time: time ? Date.parse(time) : (graph.get(sha) || {}).time || Date.now(), label: "command" });
      }
      return { list, error: null };
    }
    return { list: [], error: "unknown live.type " + live.type };
  } catch (e) { return { list: [], error: String(e.message || e).slice(0, 200) }; }
}

// Everything the listener needs from git in one snapshot. With `prev` (the last snapshot for the
// same settings), only what changed is read: when no ref moved, the commit graph and live signals
// are reused; when refs moved, only commits not reachable from the old tips are read. Live
// signals that call out (gh, a command) are re-run at most every `live.refresh_s` (default 60).
function snapshot(root, cfg, sinceMs, prev) {
  const key = JSON.stringify([cfg.branches, cfg.live, sinceMs]);
  if (prev && prev.key !== key) prev = null;
  if (!prev && !isRepo(root)) return { ok: false, refs: [], worktrees: [], key };
  const raw = git(root, REFS_ARGS);
  if (raw == null) return { ok: false, refs: [], worktrees: [], key };
  const b = cfg.branches || {};
  const now = Date.now();
  const liveTtl = ((cfg.live && cfg.live.refresh_s) || 60) * 1000;
  const callsOut = cfg.live && (cfg.live.type === "github_deployments" || cfg.live.type === "command");
  let snap;
  if (prev && prev.ok && prev.refsRaw === raw) {
    snap = { ...prev, incremental: "refs unchanged" };
  } else {
    const refs = listRefs(root, raw);
    const main = b.main ? resolveBranch(refs, b.main) : defaultMain(refs);
    const integration = b.integration ? resolveBranch(refs, b.integration) : null;
    const tips = [main, integration].filter(Boolean).map((r) => r.sha);
    let graph, incremental = "full";
    if (prev && prev.ok && prev.graph && prev.tips && prev.tips.length) {
      graph = new Map(prev.graph);
      const fresh = tips.filter((t) => !graph.has(t));
      if (fresh.length) readGraph(root, fresh, sinceMs, prev.tips.filter((t) => graph.has(t)), graph);
      incremental = "new commits only (" + fresh.length + " new tip" + (fresh.length === 1 ? "" : "s") + ")";
    } else graph = tips.length ? readGraph(root, tips, sinceMs) : new Map();
    snap = {
      ok: true, key, refsRaw: raw, refs, main, integration, graph, tips,
      integrationIdx: integration ? chainIndex(graph, integration.sha) : null,
      mainIdx: main ? chainIndex(graph, main.sha) : null,
      incremental,
      // A signal that calls out keeps its last answer until its refresh time.
      live: callsOut && prev && prev.ok ? prev.live : null, liveError: callsOut && prev ? prev.liveError : null, liveAt: callsOut && prev ? prev.liveAt : 0,
    };
  }
  const refsMoved = snap.incremental !== "refs unchanged";
  const due = snap.live == null || (callsOut ? now - (snap.liveAt || 0) >= liveTtl : refsMoved);
  if (due) {
    const live = liveSignals(root, cfg.live, snap.refs, snap.graph, snap.main);
    snap.live = live.list; snap.liveError = live.error; snap.liveAt = now;
  }
  snap.worktrees = worktrees(root);
  return snap;
}

// When (ms) a commit reached a branch: the time of the first first-parent commit containing it.
function reachedAt(g, ci, sha) {
  if (!ci || !ci.idx.has(sha)) return null;
  return g.get(ci.chain[ci.idx.get(sha)]).time;
}

// The earliest live signal whose commit contains `sha` (sha already on main or integration).
function liveAt(snap, sha) {
  if (!snap.live.length || !snap.mainIdx) return null;
  const at = snap.mainIdx.idx.get(sha);
  if (at == null) return null;
  let best = null;
  for (const s of snap.live) {
    const i = snap.mainIdx.idx.get(s.sha);
    if (i == null || i < at) continue;
    if (!best || s.time < best.time) best = s;
  }
  return best;
}

// Keeps the last snapshot so each board pass reads git incrementally.
class GitCache {
  constructor(root) { this.root = root; this.snap = null; }
  get(cfg, sinceMs) {
    this.snap = snapshot(this.root, cfg, sinceMs, this.snap);
    return this.snap;
  }
}

module.exports = { git, isRepo, listRefs, resolveBranch, defaultMain, readGraph, chainIndex, worktrees, liveSignals, snapshot, reachedAt, liveAt, GitCache, globToRe };
