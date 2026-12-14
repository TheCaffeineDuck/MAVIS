"use strict";
// Transcripts on a remote machine, read over SSH. Nothing needs to be installed there: MAVIS's
// reader (lib/tally.js) is sent over the connection and run with the remote's `node`.
//
// - The board keeps one SSH session open per machine (RemoteReader). The reader on the remote keeps
//   its state, so each refresh reads only what changed there.
// - `mavis status` makes one call (fetchRemoteSync): `node -` with the reader on stdin.
// - With `remote.tally_file`, that file is read instead (written on the remote by
//   `mavis tally --write`).
//
// A failed read never throws. It returns { machine, error, cause, sessions: [] }, where `error` is a
// readable cause (timeout, ssh not found, auth refused, host not found, node not found...).
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const TALLY_SRC = path.join(__dirname, "tally.js");
const EXTRA_PATH = "/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin";

function sq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

// ssh binary and leading arguments: remote.ssh_bin is a path or an argv array (tests use a stand-in).
function sshBin(r) {
  const b = r.ssh_bin || "ssh";
  return Array.isArray(b) ? { cmd: b[0], pre: b.slice(1) } : { cmd: b, pre: [] };
}

function sshOpts(r, persistent) {
  const opts = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=" + (r.connect_timeout_s || 10)];
  if (persistent) opts.push("-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4");
  if (r.ssh_options) opts.push(...r.ssh_options);
  return opts;
}

// One-shot: `node -` reads the reader from stdin.
function sshArgs(name, r, sinceMs) {
  const node = r.node || "node";
  const remoteCmd = `export PATH="$PATH:${EXTRA_PATH}"; MAVIS_REMOTE_TALLY=1 MAVIS_REMOTE_EVENTS=1 ${node} - ${sq(r.path || ".")} ${sinceMs != null ? sinceMs : "-"} - ${sq(name)}`;
  return sshOpts(r, false).concat([r.ssh, remoteCmd]);
}

// Persistent: a small loader reads "<length>\n<reader source>" from stdin, runs it, then hands the
// rest of stdin (one JSON request per line) to its serve().
const LOADER = 'let c=[],L=null;process.stdin.on("data",function h(d){c.push(d);let b=Buffer.concat(c);'
  + 'if(L===null){const i=b.indexOf(10);if(i<0)return;L=Number(b.slice(0,i).toString());b=b.slice(i+1);c=[b];}'
  + 'if(b.length<L)return;process.stdin.removeListener("data",h);const m={exports:{}};'
  + 'new Function("require","module","exports","__filename","__dirname",b.slice(0,L).toString())(require,m,m.exports,"tally.js",process.cwd());'
  + 'm.exports.serve(b.slice(L));});';

function serveArgs(r) {
  const node = r.node || "node";
  const b64 = Buffer.from(LOADER).toString("base64");
  const remoteCmd = `export PATH="$PATH:${EXTRA_PATH}"; ${node} -e 'eval(Buffer.from("${b64}","base64").toString())' mavis-serve`;
  return sshOpts(r, true).concat([r.ssh, remoteCmd]);
}

// A readable cause for a failed SSH read.
function explain(host, f) {
  const e = String(f.stderr || "").trim();
  // EPIPE: ssh started but exited before reading the reader script sent on its input (for
  // example, the login was refused). Explain it from ssh's own output like any other exit.
  if (f.spawnError && f.spawnError.code !== "EPIPE") {
    if (f.spawnError.code === "ENOENT") return `ssh not found: "${f.cmd}" is not on PATH (set remote.ssh_bin to the ssh program)`;
    return `could not start ssh: ${f.spawnError.message}`;
  }
  if (f.timedOut) return `timeout: no answer from ${host} in ${f.timeoutS}s`;
  if (/Permission denied|Too many authentication failures|Authentication failed/i.test(e)) return `auth refused by ${host}: the SSH key was not accepted (BatchMode allows no password prompt)`;
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(e)) return `host key check failed for ${host} (connect once by hand to accept the key)`;
  if (/Could not resolve hostname|Name or service not known|nodename nor servname|No such host/i.test(e)) return `host not found: ${host}`;
  if (/Connection refused/i.test(e)) return `unreachable: ${host} refused the connection`;
  if (/timed out/i.test(e)) return `unreachable: connection to ${host} timed out`;
  if (/No route to host|Network is unreachable|Connection reset|Broken pipe|closed by remote host/i.test(e)) return `unreachable: ${host} (${firstLine(e)})`;
  if (f.code === 127 || /node: (command )?not found|command not found: node|No such file or directory.*node/i.test(e)) return `node not found on ${host} (set remote.node to its path)`;
  if (f.signal) return `ssh stopped by ${f.signal}${e ? ": " + firstLine(e) : ""}`;
  if (f.code == null) return `ssh ended with no exit code${e ? ": " + firstLine(e) : ""}`;
  return `ssh exit ${f.code}${e ? ": " + e.slice(0, 300) : " with no error output"}`;
}
const firstLine = (s) => String(s).split(/\r?\n/).find((l) => l.trim()) || "";

function failed(name, cause, extra) {
  return { machine: name, error: cause, sessions: [], totals: null, ...(extra || {}) };
}

function readTallyFile(root, r) {
  const p = path.isAbsolute(r.tally_file) ? r.tally_file : path.join(root, r.tally_file);
  const data = JSON.parse(fs.readFileSync(p, "utf8"));
  data.source = "file:" + p;
  return data;
}

function parseOut(out, name) {
  const data = JSON.parse(out);
  data.machine = name;
  data.source = "ssh";
  return data;
}

function fetchRemoteSync(root, name, r, sinceMs) {
  if (r.tally_file) { try { return readTallyFile(root, r); } catch (e) { return failed(name, "tally file: " + e.message); } }
  const { cmd, pre } = sshBin(r);
  const timeoutS = r.timeout_s || 120;
  const res = spawnSync(cmd, pre.concat(sshArgs(name, r, sinceMs)), { input: fs.readFileSync(TALLY_SRC), maxBuffer: 256 * 1024 * 1024, timeout: timeoutS * 1000, windowsHide: true });
  const timedOut = !!(res.error && res.error.code === "ETIMEDOUT");
  if ((res.error && !timedOut) || timedOut || res.status !== 0) {
    return failed(name, explain(r.ssh, { cmd, code: res.status, signal: res.signal, stderr: res.stderr, timedOut, timeoutS, spawnError: timedOut ? null : res.error }));
  }
  try { return parseOut(res.stdout.toString("utf8"), name); } catch (e) { return failed(name, "bad answer from the remote reader: " + e.message); }
}

// One SSH session per machine, kept open. fetch() sends one request and resolves with the
// machine's tally (or a failed result). Requests run one at a time. If the session dies, the next
// fetch opens a new one.
class RemoteReader {
  constructor(root, name, r) {
    this.root = root; this.name = name; this.r = r;
    this.child = null; this.buf = ""; this.err = ""; this.waiting = null; this.n = 0;
    this.opened = 0;
  }
  open() {
    const { cmd, pre } = sshBin(this.r);
    this.cmd = cmd;
    this.buf = ""; this.err = "";
    let ch;
    try { ch = spawn(cmd, pre.concat(serveArgs(this.r)), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); } catch (e) { this.spawnError = e; return null; }
    this.child = ch; this.opened++;
    // Events from a session that was already dropped (timed out) are ignored.
    ch.stdout.on("data", (d) => { if (this.child !== ch) return; this.buf += d.toString("utf8"); this.lines(); });
    ch.stderr.on("data", (d) => { if (this.child !== ch) return; this.err = (this.err + d.toString("utf8")).slice(-4000); });
    ch.on("error", (e) => { if (this.child !== ch) return; this.spawnError = e; this.ended({ spawnError: e }); });
    ch.on("close", (code, signal) => { if (this.child !== ch) return; this.ended({ code, signal }); });
    ch.stdin.on("error", () => {});
    const src = fs.readFileSync(TALLY_SRC);
    ch.stdin.write(Buffer.byteLength(src) + "\n");
    ch.stdin.write(src);
    return ch;
  }
  lines() {
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.ready) { this.node = msg.node; continue; }
      const w = this.waiting;
      if (!w || msg.id !== w.id) continue;
      this.finish(msg.ok ? Object.assign(msg.data, { machine: this.name, source: "ssh" }) : failed(this.name, "remote reader: " + msg.error));
    }
  }
  finish(result) {
    const w = this.waiting;
    if (!w) return;
    this.waiting = null;
    clearTimeout(w.timer);
    result.fetch_ms = Date.now() - w.t0;
    w.resolve(result);
  }
  ended(f) {
    const ch = this.child;
    this.child = null;
    if (ch && !ch.killed) { try { ch.kill(); } catch {} }
    if (this.waiting) this.finish(failed(this.name, explain(this.r.ssh, { cmd: this.cmd, stderr: this.err, ...f, timedOut: this.waiting.timedOut, timeoutS: this.waiting.timeoutS })));
  }
  fetch(sinceMs) {
    if (this.r.tally_file) {
      try { return Promise.resolve(readTallyFile(this.root, this.r)); } catch (e) { return Promise.resolve(failed(this.name, "tally file: " + e.message)); }
    }
    if (this.waiting) return this.waiting.promise;
    if (!this.child && !this.open()) return Promise.resolve(failed(this.name, explain(this.r.ssh, { cmd: this.cmd, spawnError: this.spawnError })));
    const id = ++this.n;
    const timeoutS = this.r.timeout_s || 120;
    const w = { id, t0: Date.now(), timeoutS };
    w.promise = new Promise((resolve) => { w.resolve = resolve; });
    w.timer = setTimeout(() => { w.timedOut = true; this.ended({ timedOut: true }); }, timeoutS * 1000);
    this.waiting = w;
    const req = { id, project: this.r.path || ".", since: sinceMs, machine: this.name, events: true };
    try { this.child.stdin.write(JSON.stringify(req) + "\n"); } catch (e) { this.ended({ spawnError: e }); }
    return w.promise;
  }
  close() {
    const ch = this.child; this.child = null;
    if (ch) { try { ch.stdin.end(); } catch {} try { ch.kill(); } catch {} }
    // A read still in flight ends now (its timer would otherwise keep the process alive).
    if (this.waiting) this.finish(failed(this.name, "closed before the read finished"));
  }
}

// One-shot async read (kept for callers that do not hold a RemoteReader).
function fetchRemote(root, name, r, sinceMs) {
  const rr = new RemoteReader(root, name, r);
  return rr.fetch(sinceMs).then((d) => { rr.close(); return d; });
}

module.exports = { fetchRemote, fetchRemoteSync, RemoteReader, sshArgs, serveArgs, explain, LOADER };
