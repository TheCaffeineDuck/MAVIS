"use strict";
// Optional plan source: queue order and units not yet dispatched. Formats: a markdown list or
// headings, a markdown table, or JSON. Configured in .mavis/config.json under "plan".
const fs = require("fs");
const path = require("path");
const { globToRe, git } = require("./git");

const DEFAULT_ID = "[A-Z][A-Z0-9]*(?:[-_.][A-Z0-9]+)+|[A-Z]{2,}[0-9]*";
const CANCEL = /\b(cancelled|canceled|dropped|won't do|wontfix)\b|~~/i;

// Resolve a path that may hold a glob in its file name ("docs/pm/queue-*.md"): newest match wins.
function resolvePlanFile(root, p) {
  const abs = path.resolve(root, p);
  if (!/[*?]/.test(path.basename(abs))) return fs.existsSync(abs) ? abs : null;
  const dir = path.dirname(abs);
  const re = globToRe(path.basename(abs));
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => re.test(n)); } catch { return null; }
  if (!names.length) return null;
  names.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
  return path.join(dir, names[0]);
}

function parseMarkdown(text, pc) {
  const idRe = new RegExp("^(?:\\d+[.)]\\s+)?(?:\\[[ xX]\\]\\s+)?(?:\\*\\*|`)?(" + (pc.id_pattern || DEFAULT_ID) + ")(?:\\*\\*|`)?(?=$|[\\s:—–\\-|,(])\\s*[:—–\\-|]?\\s*(.*)$");
  const clsRe = pc.class_pattern ? new RegExp(pc.class_pattern, "i") : null;
  const items = [];
  let inSection = !pc.section;
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const h = /^(#{1,6})\s+(.*)$/.exec(raw);
    const li = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*)$/.exec(raw);
    if (h && pc.section) {
      const lvl = h[1].length;
      if (h[2].trim().toLowerCase() === String(pc.section).toLowerCase()) { inSection = lvl; cur = null; continue; }
      if (typeof inSection === "number" && lvl <= inSection) { inSection = false; cur = null; }
    }
    if (!inSection) continue;
    let body = null;
    if (h && (!pc.items || pc.items === "headings" || pc.items === "both")) body = h[2];
    else if (li && !/^\s/.test(raw) && (!pc.items || pc.items === "list" || pc.items === "both")) body = raw.replace(/^\s*(?:[-*+])\s+/, "");
    if (body != null) {
      const m = idRe.exec(body.trim());
      if (m) {
        cur = { id: m[1], title: m[2].replace(/\*\*/g, "").trim() || m[1], class: null, cancelled: CANCEL.test(body) };
        items.push(cur);
        continue;
      }
      if (h) cur = null;
    }
    if (cur && clsRe && !cur.class) { const c = clsRe.exec(raw); if (c) cur.class = c[1].toLowerCase(); }
  }
  return items;
}

function parseTable(text, pc) {
  const rows = text.split(/\r?\n/).filter((l) => /^\s*\|/.test(l));
  if (rows.length < 2) return [];
  const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  const head = cells(rows[0]).map((c) => c.toLowerCase().replace(/\*/g, ""));
  const col = (name, fallback) => { const i = head.indexOf(String(name || fallback).toLowerCase()); return i; };
  const ci = col(pc.id_column, "id"), ti = col(pc.title_column, "title"), si = col(pc.status_column, "status"), ki = col(pc.class_column, "class");
  if (ci < 0) return [];
  const items = [];
  for (const r of rows.slice(1)) {
    if (/^\s*\|?\s*:?-{2,}/.test(r)) continue;
    const c = cells(r);
    const id = (c[ci] || "").replace(/[`*]/g, "").trim();
    if (!id) continue;
    items.push({ id, title: ti >= 0 ? c[ti] : id, class: ki >= 0 && c[ki] ? c[ki].toLowerCase() : null, cancelled: si >= 0 && CANCEL.test(c[si] || "") });
  }
  return items;
}

function parseJson(text) {
  const j = JSON.parse(text);
  const arr = Array.isArray(j) ? j : (j.items || j.units || []);
  return arr.filter((x) => x && x.id).map((x) => ({ id: String(x.id), title: x.title || String(x.id), class: x.class || null, cancelled: /cancel/i.test(x.status || "") }));
}

function readPlan(root, pc) {
  if (!pc || !pc.path) return { items: [], file: null, error: null };
  const file = resolvePlanFile(root, pc.path);
  if (!file) return { items: [], file: null, error: "plan file not found: " + pc.path };
  try {
    const text = fs.readFileSync(file, "utf8");
    const fmt = pc.format || (file.endsWith(".json") ? "json" : "markdown");
    const items = fmt === "json" ? parseJson(text) : fmt === "table" ? parseTable(text, pc) : parseMarkdown(text, pc);
    const seen = new Set();
    return { items: items.filter((it) => !seen.has(it.id) && seen.add(it.id)), file, error: null };
  } catch (e) { return { items: [], file, error: String(e.message || e) }; }
}

// The plan's unit ids as they stood at time `at` (ms): the plan file's last commit at or before
// then, else its first commit (a plan written just after the run started). Null when the file is
// not in git. Cached per file, commit list and time.
const baseCache = new Map();
function planIdsAt(root, pc, file, at) {
  if (!file) return null;
  const rel = path.relative(root, file).split(path.sep).join("/");
  const log = git(root, ["log", "--format=%H %ct", "--", rel]);
  if (!log || !log.trim()) return null;
  const commits = log.trim().split(/\r?\n/).map((l) => { const [sha, ct] = l.split(" "); return { sha, t: Number(ct) * 1000 }; });
  const pick = commits.find((c) => c.t <= at) || commits[commits.length - 1];
  const key = rel + "\u0000" + pick.sha;
  if (baseCache.has(key)) return baseCache.get(key);
  const text = git(root, ["show", pick.sha + ":" + rel]);
  if (text == null) return null;
  let items = [];
  try {
    const fmt = pc.format || (file.endsWith(".json") ? "json" : "markdown");
    items = fmt === "json" ? parseJson(text) : fmt === "table" ? parseTable(text, pc) : parseMarkdown(text, pc);
  } catch { return null; }
  const ids = new Set(items.map((x) => x.id));
  baseCache.set(key, ids);
  return ids;
}

module.exports = { planIdsAt, readPlan, parseMarkdown, parseTable, parseJson, resolvePlanFile, DEFAULT_ID };
