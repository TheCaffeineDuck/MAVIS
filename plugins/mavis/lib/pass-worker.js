"use strict";
// The board's pass, run in a worker thread so reading transcripts and git never blocks the
// server (or the SSH reads, which the main thread drains). Each message from the main thread runs
// one pass and answers with the scorecard as a JSON string.
const { parentPort, workerData } = require("worker_threads");
const { Collector } = require("./collect");

const col = new Collector(workerData.root, workerData.opts || {});
parentPort.on("message", (m) => {
  try {
    const sc = col.pass(m.remotes, m.register);
    parentPort.postMessage({ ok: true, body: JSON.stringify(sc), ms: sc.pass.ms, refresh_s: sc.refresh_s, window_since: sc.window_since });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String((e && e.stack) || e) });
  }
});
