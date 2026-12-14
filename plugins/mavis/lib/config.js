"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULTS = {
  project: null,
  local_machine: null, // defaults to os.hostname()
  classes: [],
  target_class: null,
  target_share: 0.5,
  machines: {},        // name -> { slots, remote?: { ssh, path, node?, tally_file?, refresh_s? } }
  fallback_pace_min: {}, // class -> minutes per unit until 3 units of that class have landed
  default_pace_min: 60,
  pickup_after_min: 5, // a message to a worker with no call after this long needs attention (0: off)
  idle_after_min: 30,  // a session with no call for this long is idle (0: no cutoff)
  tripwires: {
    worker_context: null,
    master_context: null,
    tokens_per_unit: null,
    weekly_meter_warn: null,
  },
  board: { port: 4377, refresh_s: 30 },
  register: null,      // { command, cwd?, refresh_s? }
  // Listener settings. All optional: with none of them MAVIS still shows sessions, units found in
  // dispatches, statuses and token use. See README "Configuration".
  run: {},             // { since?: ISO, lookback_h?: 24, name?: string }
  plan: null,          // { path, format?: markdown|table|json, section?, items?, id_pattern?, class_pattern?, ... }
  unit_pattern: null,  // regex for unit ids (null: upper-case hyphenated ids like AUTH-FIX; false: off)
  units: {},           // { from_descriptions?: bool, default_class?: string }
  runner_prompt_pattern: null, // first-prompt regex for headless runners (null: "^MAC RUNNER"; false: off)
  master_machines: null,       // machine names that may hold a master (null: any)
  codex_dirs: null,            // OpenAI Codex rollout folders (null: ~/.codex/sessions; false: off)
  class_rules: [],     // [{ branch: regex, class } | { id: regex, class }]; first match wins
  branches: {},        // { main?: name, integration?: name or glob }
  live: null,          // { type: commit_pattern|tag_pattern|github_deployments|command, ... }
};

// Walk up from `start` to the first folder holding .mavis/, else the git root, else start.
function findProjectRoot(start) {
  let dir = path.resolve(start || process.cwd());
  let gitRoot = null;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".mavis"))) return dir;
    if (!gitRoot && fs.existsSync(path.join(dir, ".git"))) gitRoot = dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return gitRoot || path.resolve(start || process.cwd());
}

function paths(root) {
  const m = path.join(root, ".mavis");
  return {
    root,
    mavis: m,
    config: path.join(m, "config.json"),
    state: path.join(m, "state"),
    queue: path.join(m, "state", "queue.json"),
    board: path.join(m, "state", "board.json"),
    lock: path.join(m, "state", "queue.lock"),
  };
}

function merge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) out[k] = merge(base[k], v);
    else out[k] = v;
  }
  return out;
}

// `file` overrides .mavis/config.json (mavis --config <file>).
function loadConfig(root, file) {
  const p = paths(root);
  const f = file ? path.resolve(file) : p.config;
  let raw = {};
  if (fs.existsSync(f)) {
    try { raw = JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { throw new Error("cannot read " + f + ": " + e.message); }
  } else if (file) throw new Error("config file not found: " + f);
  const cfg = merge(DEFAULTS, raw);
  if (!cfg.local_machine) cfg.local_machine = os.hostname();
  if (!cfg.machines[cfg.local_machine]) cfg.machines[cfg.local_machine] = { slots: 1 };
  cfg._exists = fs.existsSync(f);
  cfg._file = fs.existsSync(f) ? f : null;
  return cfg;
}

// Written by `mavis init`. Every key is optional; delete what you do not need.
const TEMPLATE = {
  project: "my-project",
  classes: [],
  target_class: null,
  target_share: 0.5,
  branches: { main: "main", integration: null },
  live: null,
  plan: null,
  unit_pattern: null,
  class_rules: [],
  tripwires: {
    worker_context: 150000,
    master_context: 300000,
    tokens_per_unit: null,
    weekly_meter_warn: null,
  },
  board: { port: 4377, refresh_s: 30 },
};

module.exports = { DEFAULTS, TEMPLATE, findProjectRoot, paths, loadConfig, merge };
