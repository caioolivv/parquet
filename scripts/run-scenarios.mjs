// SPDX-License-Identifier: GPL-3.0-or-later
// Runs the built scenario tests: `npm run test:scenarios`.
//
// Files run in parallel, SCENARIO_JOBS at a time (each scenario has its own
// sandboxed session), the longest of the last run first, so that none is left
// to finish alone. Then the *.serial.test.ts files: those measure timing or
// need a phase that load from the other sessions could hide. Only
// their sessions' starts run in parallel, SCENARIO_JOBS at a time; each
// scenario then runs alone, beside shells with nothing to do (see
// scripts/scenario-turns.mjs). SCENARIO_JOBS=1 runs everything one at a time.
//
//   SCENARIO=<regex>        only the tests whose name matches
//   SCENARIO_FILES=a,b,...  only the files whose name contains one of these
//   SCENARIO_VERBOSE=1      the full report on stdout instead of the summary
//
// By default stdout gets one line per failed, todo or skipped scenario (with a
// failure's message) and the counts; the full report always goes to REPORT, to
// grep or read in part.

import { createWriteStream, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

import { serveTurns } from "./scenario-turns.mjs";

const DIR = "build/scenarios/scenarios";
// Milliseconds each file took, from the runs before.
const DURATIONS = "build/scenario-durations.json";
const REPORT = "build/scenario-report.txt";
const verbose = Boolean(process.env.SCENARIO_VERBOSE);
// A failure's message lines shown in the summary; the report has them all.
const MESSAGE_LINES = 12;

const jobs = process.env.SCENARIO_JOBS
  ? Number(process.env.SCENARIO_JOBS)
  : Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
if (!Number.isInteger(jobs) || jobs < 1) {
  process.stderr.write(`SCENARIO_JOBS must be a positive integer: ${process.env.SCENARIO_JOBS}\n`);
  process.exit(2);
}

// Names that stand for several files in SCENARIO_FILES.
const ALIASES = {
  // Those that read what is painted or time it, outside the serial group.
  paints: [
    "animations-off",
    "enable-disable",
    "focus-border-motion",
    "focus-mode-animation",
    "focus-mode-overview",
    "focus-mode-spawn",
    "late-commit",
    "maximized",
    "rule-float",
    "panel",
    "presize",
    "refusal-shake",
    "resize-hold",
    "spawn-flash",
    "spawn-opacity",
    "stack-bar",
    "stack-tabs-margin",
    "transition-flash",
    "transition-interrupted",
    "transition-taken-over",
    "unmaximize",
  ],
};
const wanted = (process.env.SCENARIO_FILES ?? "")
  .split(",")
  .filter(Boolean)
  .flatMap((w) => ALIASES[w] ?? [w]);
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
mkdirSync(dirname(REPORT), { recursive: true });
const reportFile = createWriteStream(REPORT);

function messageOf(error) {
  const e = error?.cause ?? error;
  const lines = String(e?.message ?? e).split("\n");
  const shown = lines.slice(0, MESSAGE_LINES).map((l) => `    ${l}`);
  if (lines.length > MESSAGE_LINES)
    shown.push(`    … ${lines.length - MESSAGE_LINES} more lines in ${REPORT}`);
  return shown.join("\n");
}

// One line per scenario that did not simply pass, then the counts.
function summarize(stream, label) {
  const counts = { pass: 0, fail: 0, todo: 0, skip: 0 };
  const file = (d) => (d.file ? d.file.slice(d.file.lastIndexOf("/") + 1).replace(/\.js$/, ".ts") : "");
  const note = (d, failed) => {
    if (d.nesting !== 0 || d.details?.type === "suite") return;
    if (d.todo !== undefined) {
      counts.todo++;
      process.stdout.write(`⚠ todo (${failed ? "fails" : "passes"}): ${d.name} [${file(d)}]\n`);
    } else if (d.skip !== undefined) counts.skip++;
    else if (failed) {
      counts.fail++;
      process.stdout.write(`✖ ${d.name} [${file(d)}]\n${messageOf(d.details?.error)}\n`);
    } else counts.pass++;
  };
  stream.on("test:pass", (d) => note(d, false));
  stream.on("test:fail", (d) => note(d, true));
  return () =>
    `${label}: ${counts.pass} pass, ${counts.fail} fail, ${counts.todo} todo, ${counts.skip} skipped`;
}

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
    else if (!process.env.SCENARIO)
      durations[s.file.slice(s.file.lastIndexOf("/") + 1)] = Math.round(s.duration_ms);
  });
  const counts = summarize(stream, label);
  const report = stream.compose(spec);
  report.pipe(reportFile, { end: false });
  if (verbose) report.pipe(process.stdout, { end: false });
  await new Promise((ok, fail) => report.on("end", ok).on("error", fail));
  if (!verbose) process.stdout.write(`${counts()}\n`);
  return passed;
}

const isSerial = (f) => f.endsWith(".serial.test.js");
const start = Date.now();
const TARGET_SECONDS = 480;
const budgeted =
  !wanted.length &&
  !process.env.SCENARIO &&
  jobs === 8 &&
  ![
    "COST_MEASURE",
    "POWER_MEASURE",
    "FUZZ_SEEDS",
    "FUZZ_STEPS",
    "FUZZ_FOCUS",
    "FUZZ_STACK",
    "UNMAXIMIZE_GAPS",
  ].some((key) => process.env[key] !== undefined);
// A file never timed goes first: it may be a long one.
const longestFirst = files
  .filter((f) => !isSerial(f))
  .sort((a, b) => (durations[b] ?? Infinity) - (durations[a] ?? Infinity) || a.localeCompare(b));
const parallelStart = performance.now();
const parallel = await runGroup("parallel group", longestFirst, jobs, `${jobs} at a time`);

const parallelSeconds = (performance.now() - parallelStart) / 1000;
const serialFiles = files.filter(isSerial);
const turns = await serveTurns(jobs);
process.env.SCENARIO_TURNS = turns.path;
// Every file's process starts now, rather than during another's scenario.
const serialStart = performance.now();
const serial = await runGroup(
  "serial group",
  serialFiles,
  Math.max(1, serialFiles.length),
  "one scenario at a time",
);
const serialSeconds = (performance.now() - serialStart) / 1000;
turns.close();

mkdirSync(dirname(DURATIONS), { recursive: true });
writeFileSync(DURATIONS, JSON.stringify(durations, null, 1) + "\n");
process.stdout.write(
  `\nscenarios: parallel group ${parallel ? "passed" : "FAILED"}, serial group ` +
    `${serial ? "passed" : "FAILED"}, ${Math.round((Date.now() - start) / 1000)}s ` +
    `(parallel ${parallelSeconds.toFixed(1)}s, serial ${serialSeconds.toFixed(1)}s)` +
    `${budgeted ? ` / ${TARGET_SECONDS}s target` : ""}; full report in ${REPORT}\n`,
);
// Exit once the report is on disk.
reportFile.end(() => process.exit(parallel && serial ? 0 : 1));
