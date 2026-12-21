// SPDX-License-Identifier: GPL-3.0-or-later

// Where a scenario's time goes. With SCENARIO_TIMING=<absolute dir>,
// each scenario writes one JSON file there: one file each, so parallel runs
// cannot interleave, and outside the scenario's own directory, which is removed
// when it passes. scripts/scenario-timing.mjs summarizes them.

import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export type Timing = {
  file: string;
  name: string;
  failed: boolean;
  // Milliseconds. `startReady` is up to the script's "ready:", `startOverview`
  // the wait for the overview to finish hiding after it.
  startReady: number;
  startOverview: number;
  body: number;
  teardown: number;
  // The script's own waits, from the start of `start`.
  script: Record<string, number>;
  // Calls into the session, by kind.
  calls: Record<string, { n: number; ms: number }>;
  // Polls made by waitFor, and how long the frames had to be still for each
  // settled() to return.
  polls: number;
  settled: number[];
};

export function newTiming(name: string): Timing {
  return {
    file: basename(process.argv[1] ?? "", ".test.js"),
    name,
    failed: false,
    startReady: 0,
    startOverview: 0,
    body: 0,
    teardown: 0,
    script: {},
    calls: {},
    polls: 0,
    settled: [],
  };
}

export function countCall(t: Timing, kind: string, ms: number): void {
  const c = (t.calls[kind] ??= { n: 0, ms: 0 });
  c.n += 1;
  c.ms += ms;
}

// Takes the "timing: <what> <ms>" lines `start` prints on stderr.
export function parseScriptTiming(t: Timing, stderr: string): void {
  for (const m of stderr.matchAll(/^timing: (\w+) (\d+)$/gm)) t.script[m[1]] = Number(m[2]);
}

export function writeTiming(t: Timing): void {
  const dir = process.env.SCENARIO_TIMING;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const slug = t.name.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 60);
  writeFileSync(join(dir, `${t.file}--${slug}.json`), JSON.stringify(t) + "\n");
}
