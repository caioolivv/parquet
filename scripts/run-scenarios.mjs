// SPDX-License-Identifier: GPL-3.0-or-later
// Runs the built scenario tests (PR-69): `npm run test:scenarios`.
//
// Files run in parallel, SCENARIO_JOBS at a time (each scenario has its own
// sandboxed session), then the *.serial.test.ts files one at a time: those
// trace frames or time things in milliseconds, which load from the other
// sessions would skew. SCENARIO_JOBS=1 runs everything one file at a time.
//
//   SCENARIO=<regex>        only the tests whose name matches
//   SCENARIO_FILES=a,b,...  only the files whose name contains one of these

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const DIR = "build/scenarios/scenarios";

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

// Returns whether the group passed. An empty group must not reach node, which
// would then look for test files itself.
function run(label, group, concurrency) {
  if (group.length === 0) return true;
  process.stdout.write(`\n=== ${label}: ${group.length} files, ${concurrency} at a time\n`);
  const args = ["--test", `--test-concurrency=${concurrency}`, "--test-timeout=180000"];
  if (process.env.SCENARIO) args.push(`--test-name-pattern=${process.env.SCENARIO}`);
  args.push(...group.map((f) => join(DIR, f)));
  return spawnSync(process.execPath, args, { stdio: "inherit" }).status === 0;
}

const isSerial = (f) => f.endsWith(".serial.test.js");
const start = Date.now();
const parallel = run("parallel group", files.filter((f) => !isSerial(f)), jobs);
const serial = run("serial group", files.filter(isSerial), 1);
process.stdout.write(
  `\nscenarios: parallel group ${parallel ? "passed" : "FAILED"}, serial group ` +
    `${serial ? "passed" : "FAILED"}, ${Math.round((Date.now() - start) / 1000)}s\n`,
);
process.exit(parallel && serial ? 0 : 1);
