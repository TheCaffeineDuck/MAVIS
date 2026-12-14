"use strict";
// The plugin ships for Claude Code and for OpenAI Codex: both manifests and both marketplaces must
// agree, or one app installs a different version (or nothing).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));

test("package.json and both plugin manifests carry the same name and version", () => {
  const pkg = read("package.json");
  const claude = read("plugins/mavis/.claude-plugin/plugin.json");
  const codex = read("plugins/mavis/.codex-plugin/plugin.json");
  assert.equal(claude.version, pkg.version, "Claude Code manifest version");
  assert.equal(codex.version, pkg.version, "Codex manifest version");
  assert.equal(claude.name, "mavis");
  assert.equal(codex.name, "mavis");
  assert.equal(codex.skills, "./skills/");
});

test("both marketplaces list mavis at a folder that holds its manifests and skills", () => {
  const cm = read(".claude-plugin/marketplace.json");
  const xm = read(".agents/plugins/marketplace.json");
  const c = cm.plugins.find((p) => p.name === "mavis");
  const x = xm.plugins.find((p) => p.name === "mavis");
  assert.ok(c && x, "mavis is listed in both");
  assert.equal(x.source.source, "local");
  assert.ok(x.policy && x.policy.installation && x.policy.authentication, "Codex entries need a policy");
  assert.ok(x.category, "Codex entries need a category");
  for (const rel of [c.source, x.source.path]) {
    const dir = path.join(ROOT, rel);
    assert.ok(fs.existsSync(path.join(dir, ".claude-plugin", "plugin.json")), rel + " has the Claude manifest");
    assert.ok(fs.existsSync(path.join(dir, ".codex-plugin", "plugin.json")), rel + " has the Codex manifest");
    for (const s of ["board", "run"]) assert.ok(fs.existsSync(path.join(dir, "skills", s, "SKILL.md")), rel + " has skill " + s);
  }
});
