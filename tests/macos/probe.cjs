// CLEANUP (added 2026-12-28): remove once the slow tests on macOS are explained.
/* eslint-disable @typescript-eslint/no-require-imports */
const { syncBuiltinESMExports } = require("node:module");
const fs = require("node:fs");
const write = fs.writeFileSync;
const sums = {};
let calls = 0;
for (const [mod, names] of [
  ["node:fs", ["fsyncSync", "openSync", "renameSync", "writeFileSync", "rmSync", "cpSync"]],
  ["node:child_process", ["spawnSync", "execFileSync"]],
]) {
  const target = require(mod);
  for (const name of names) {
    const real = target[name];
    target[name] = function (...args) {
      const at = performance.now();
      try {
        return real.apply(this, args);
      } finally {
        const words = Array.isArray(args[1]) ? args[1] : [];
        const key =
          mod === "node:fs"
            ? name
            : `${String(args[0]).split("/").at(-1)} ${words.find((arg) => /^[a-z][a-z-]+$/.test(arg)) ?? ""}`;
        const sum = (sums[key] ??= [0, 0]);
        sum[0] += 1;
        sum[1] += performance.now() - at;
        if (++calls % 25 === 0)
          write(
            `${process.env.PROBE_DIR}/${process.pid}.txt`,
            Object.entries(sums)
              .filter(([, [, ms]]) => ms > 100)
              .map(
                ([key, [n, ms]]) =>
                  `PROBE ${process.pid} ${key} n=${n} each=${(ms / n).toFixed(1)} ms=${Math.round(ms)}\n`,
              )
              .join(""),
          );
      }
    };
  }
}
syncBuiltinESMExports();
