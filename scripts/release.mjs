#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Versioning (see CLAUDE.md, "Versions and releases").
//
//   node scripts/release.mjs bump X.Y.Z   for a release PR: sets package.json's
//       version and moves CHANGELOG.md's Unreleased entries under X.Y.Z, dated
//       today. X.Y.Z must be above the current version, or equal to it when
//       that version was never tagged (the first release).
//   node scripts/release.mjs notes X.Y.Z  prints X.Y.Z's changelog entries
//       (used by the release workflow).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareVersions, dateChangelog, parseVersion, releaseNotes } from "./release-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFileSync(join(root, f), "utf8");
const [command, version] = process.argv.slice(2);

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!version || !parseVersion(version)) fail("usage: release.mjs bump|notes X.Y.Z");

if (command === "notes") {
  process.stdout.write(releaseNotes(read("CHANGELOG.md"), version));
} else if (command === "bump") {
  const pkg = JSON.parse(read("package.json"));
  const tagged = execFileSync("git", ["tag", "--list", `v${pkg.version}`], { cwd: root }).toString().trim() !== "";
  const order = compareVersions(version, pkg.version);
  if (order < 0 || (order === 0 && tagged)) fail(`${version} is not above ${pkg.version}${tagged ? " (tagged)" : ""}`);
  pkg.version = version;
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  const lock = JSON.parse(read("package-lock.json"));
  lock.version = version;
  if (lock.packages?.[""]) lock.packages[""].version = version;
  writeFileSync(join(root, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
  const today = new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD, local time
  writeFileSync(join(root, "CHANGELOG.md"), dateChangelog(read("CHANGELOG.md"), version, today));
  console.log(`${version}: package.json, package-lock.json and CHANGELOG.md updated`);
} else {
  fail("usage: release.mjs bump|notes X.Y.Z");
}
