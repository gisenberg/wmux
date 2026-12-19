// Experiment-only: event-loop stall attribution for the E2E fixture server.
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";

const log = (message) => process.stderr.write(`[wmux-diag ${new Date().toISOString()}] ${message}\n`);
const recent = [];
const remember = (entry) => {
  recent.push(entry);
  if (recent.length > 200) recent.shift();
};

const timedNames = ["fsyncSync", "writeFileSync", "copyFileSync", "renameSync", "openSync", "closeSync", "readFileSync", "rmSync", "chmodSync"];
for (const name of timedNames) {
  const original = fs[name];
  const timed = function timedSync(...args) {
    const started = performance.now();
    try {
      return original.apply(this, args);
    } finally {
      const elapsed = performance.now() - started;
      if (elapsed >= 100) {
        const target = typeof args[0] === "string" ? args[0] : typeof args[0] === "number" ? `fd ${args[0]}` : "";
        const entry = `${name}(${target}) ${elapsed.toFixed(0)}ms`;
        remember({ at: performance.now(), entry });
        log(`slow sync fs: ${entry}`);
      }
    }
  };
  fs[name] = Object.assign(timed, original);
}

syncBuiltinESMExports();

const originalEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function timedEmit(event, request, response) {
  if (event === "request" && response && typeof response.on === "function") {
    const started = performance.now();
    response.on("finish", () => {
      const elapsed = performance.now() - started;
      if (elapsed >= 500) log(`slow request: ${request.method} ${request.url?.split("?")[0]} ${elapsed.toFixed(0)}ms`);
    });
  }
  return originalEmit.apply(this, arguments);
};

const intervalMs = 50;
let expected = performance.now() + intervalMs;
setInterval(() => {
  const now = performance.now();
  const lag = now - expected;
  if (lag >= 300) {
    const windowStart = now - lag - intervalMs;
    const causes = recent.filter((item) => item.at >= windowStart).map((item) => item.entry);
    const cpu = process.cpuUsage();
    log(`event loop stalled ${lag.toFixed(0)}ms; sync fs in window: ${causes.length ? causes.join(", ") : "none"}; cpu user=${(cpu.user / 1e6).toFixed(1)}s sys=${(cpu.system / 1e6).toFixed(1)}s rss=${(process.memoryUsage().rss / 2 ** 20).toFixed(0)}MiB`);
  }
  expected = now + intervalMs;
}, intervalMs).unref();
log("stall diagnostics active");
