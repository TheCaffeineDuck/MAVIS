#!/usr/bin/env node
"use strict";
// A stand-in for ssh in tests (remote.ssh_bin = [node, this file, mode, ...]).
//   deny          prints what OpenSSH prints when the key is refused, exits 255
//   hang          never answers (for the timeout)
//   nonode        the remote shell has no node, exits 127
//   ok <config>   runs the remote command on this machine, with CLAUDE_CONFIG_DIR=<config>
// The ssh options and host are ignored; the remote command is the last argument.
const { spawn } = require("child_process");

const [mode, config] = process.argv.slice(2);
const remoteCmd = process.argv[process.argv.length - 1];

// node --test also loads this file; with no mode it does nothing.
if (!mode) process.exit(0);

if (mode === "deny") {
  process.stderr.write("mac-1: Permission denied (publickey).\r\n");
  process.exit(255);
}
if (mode === "hang") setInterval(() => {}, 1000);
else if (mode === "nonode") {
  process.stderr.write("bash: line 1: node: command not found\n");
  process.exit(127);
} else if (mode === "ok") {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config };
  let args;
  const serve = /eval\(Buffer\.from\("([A-Za-z0-9+/=]+)","base64"\)\.toString\(\)\)/.exec(remoteCmd);
  if (serve) args = ["-e", `eval(Buffer.from("${serve[1]}","base64").toString())`, "mavis-serve"];
  else {
    const one = /node - '([^']*)' (\S+) - '([^']*)'/.exec(remoteCmd);
    if (!one) { process.stderr.write("fake-ssh: unknown remote command\n"); process.exit(2); }
    args = ["-", one[1], one[2], "-", one[3]];
    env.MAVIS_REMOTE_TALLY = "1";
    env.MAVIS_REMOTE_EVENTS = "1";
  }
  const ch = spawn(process.execPath, args, { env, stdio: "inherit", windowsHide: true });
  ch.on("exit", (code) => process.exit(code == null ? 1 : code));
} else {
  process.stderr.write("fake-ssh: unknown mode\n");
  process.exit(2);
}
