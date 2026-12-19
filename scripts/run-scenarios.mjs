// SPDX-License-Identifier: GPL-3.0-or-later
// Runs the built scenario tests (PR-69): `npm run test:scenarios`.
//
// Files run in parallel, SCENARIO_JOBS at a time (each scenario has its own
// sandboxed session), the longest of the last run first, so that none is left
// to finish alone. Then the *.serial.test.ts files: those trace frames or time
// things in milliseconds, which load from the other sessions would skew. Only
// their sessions' starts run in parallel, SCENARIO_JOBS at a time; each
// scenario then runs alone, beside shells with nothing to do (see
// scripts/scenario-turns.mjs). SCENARIO_JOBS=1 runs everything one at a time.
//
//   SCENARIO=<regex>        only the tests whose name matches
//   SCENARIO_FILES=a,b,...  only the files whose name contains one of these

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

import { serveTurns } from "./scenario-turns.mjs";

const DIR = "build/scenarios/scenarios";
// Milliseconds each file took, from the runs before.
const DURATIONS = "build/scenario-durations.json";

const jobs = process.env.SCENARIO_JOBS
  ? Number(process.env.SCENARIO_JOBS)
  : Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
if (!Number.isInteger(jobs) || jobs < 1) {
  process.stderr.write(`SCENARIO_JOBS must be a positive integer: ${process.env.SCENARIO_JOBS}\n`);
  process.exit(2);
}

const wanted = (process.env.SCENARIO_FILES ?? "").split(",").filter(Boolean);
const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".test.js"))
  .filter((f) => wanted.length === 0 || wanted.some((w) => f.includes(w)))
  .sort();
if (files.length === 0) {
  process.stderr.write(`no scenario file matches SCENARIO_FILES=${process.env.SCENARIO_FILES}\n`);
  process.exit(2);
}

function readDurations() {
  try {
    return JSON.parse(readFileSync(DURATIONS, "utf8"));
  } catch {
    return {};
  }
}
const durations = readDurations();

// Resolves to whether the group passed.
async function runGroup(label, group, concurrency, detail) {
  if (group.length === 0) return true;
  process.stdout.write(`\n=== ${label}: ${group.length} files, ${detail}\n`);
  let passed = false;
  const stream = run({
    files: group.map((f) => resolve(DIR, f)),
    concurrency,
    timeout: 180000,
    ...(process.env.SCENARIO ? { testNamePatterns: [new RegExp(process.env.SCENARIO)] } : {}),
  });
  stream.on("test:summary", (s) => {
    // One per file, then one for them all.
    if (s.file === undefined) passed = s.success;
    else if (!process.env.SCENARIO) durations[s.file.slice(s.file.lastIndexOf("/") + 1)] = Math.round(s.duration_ms);
  });
  const report = stream.compose(spec);
  report.pipe(process.stdout, { end: false });
  await new Promise((ok, fail) => report.on("end", ok).on("error", fail));
  return passed;
}

const isSerial = (f) => f.endsWith(".serial.test.js");
const start = Date.now();
// A file never timed goes first: it may be a long one.
const longestFirst = files
  .filter((f) => !isSerial(f))
  .sort((a, b) => (durations[b] ?? Infinity) - (durations[a] ?? Infinity) || a.localeCompare(b));
const parallel = await runGroup("parallel group", longestFirst, jobs, `${jobs} at a time`);

const serialFiles = files.filter(isSerial);
const turns = await serveTurns(jobs);
process.env.SCENARIO_TURNS = turns.path;
// Every file's process starts now, rather than during another's scenario.
const serial = await runGroup("serial group", serialFiles, Math.max(1, serialFiles.length), "one scenario at a time");
turns.close();

mkdirSync(dirname(DURATIONS), { recursive: true });
writeFileSync(DURATIONS, JSON.stringify(durations, null, 1) + "\n");
process.stdout.write(
  `\nscenarios: parallel group ${parallel ? "passed" : "FAILED"}, serial group ` +
    `${serial ? "passed" : "FAILED"}, ${Math.round((Date.now() - start) / 1000)}s\n`,
);
process.exit(parallel && serial ? 0 : 1);
