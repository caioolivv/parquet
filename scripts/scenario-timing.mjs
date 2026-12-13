// SPDX-License-Identifier: GPL-3.0-or-later
// Summarises the files a SCENARIO_TIMING=<dir> run left (PR-69):
//   node scripts/scenario-timing.mjs <dir>

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) {
  process.stderr.write("usage: scenario-timing.mjs <dir>\n");
  process.exit(2);
}
const all = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));

const total = (t) => t.startReady + t.startOverview + t.body + t.teardown;
const sum = (list, f) => list.reduce((a, t) => a + f(t), 0);
const s = (ms) => (ms / 1000).toFixed(1);
// A reader that stops early (`| head`) is not an error.
process.stdout.on("error", (e) => process.exit(e.code === "EPIPE" ? 0 : 1));
const out = (line) => process.stdout.write(line + "\n");

out(`${all.length} scenarios, ${all.filter((t) => t.failed).length} failed`);
out(`total ${s(sum(all, total))}s: start ${s(sum(all, (t) => t.startReady))}s, ` +
  `overview ${s(sum(all, (t) => t.startOverview))}s, body ${s(sum(all, (t) => t.body))}s, ` +
  `teardown ${s(sum(all, (t) => t.teardown))}s`);
for (const k of new Set(all.flatMap((t) => Object.keys(t.script)))) {
  const l = all.filter((t) => k in t.script);
  out(`  start: ${k} at ${Math.round(sum(l, (t) => t.script[k]) / l.length)}ms on average`);
}
for (const k of new Set(all.flatMap((t) => Object.keys(t.calls)))) {
  const n = sum(all, (t) => t.calls[k]?.n ?? 0);
  const ms = sum(all, (t) => t.calls[k]?.ms ?? 0);
  out(`  calls: ${k} ${n} times, ${s(ms)}s, ${Math.round(ms / n)}ms each`);
}
const settled = all.flatMap((t) => t.settled).sort((a, b) => a - b);
if (settled.length > 0) {
  const at = (q) => Math.round(settled[Math.floor(q * (settled.length - 1))]);
  out(`  polls ${sum(all, (t) => t.polls)}; settled() still window: ` +
    `min ${at(0)}ms, median ${at(0.5)}ms, max ${at(1)}ms over ${settled.length}`);
}

out("\nslowest scenarios (s): total = start + overview + body + teardown");
for (const t of [...all].sort((a, b) => total(b) - total(a)).slice(0, 15)) {
  out(`  ${s(total(t))} = ${s(t.startReady)} + ${s(t.startOverview)} + ${s(t.body)} + ${s(t.teardown)}  ${t.file}: ${t.name}`);
}

out("\nby file (s), the critical path once files run in parallel");
const files = Map.groupBy(all, (t) => t.file);
for (const [file, list] of [...files].sort((a, b) => sum(b[1], total) - sum(a[1], total))) {
  out(`  ${s(sum(list, total)).padStart(6)}  ${file} (${list.length})`);
}
