// SPDX-License-Identifier: GPL-3.0-or-later
// The pure parts of scripts/release.mjs, unit-tested in release-lib.test.mjs.

export function parseVersion(text) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(text);
  return m ? m.slice(1).map(Number) : null;
}

export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

const UNRELEASED = "## Unreleased\n";

// Moves the entries under `## Unreleased` into a new `## <version> — <date>`
// section, leaving `## Unreleased` empty above it.
export function dateChangelog(changelog, version, date) {
  const start = changelog.indexOf(UNRELEASED);
  if (start < 0) throw new Error("CHANGELOG.md has no '## Unreleased' section");
  const bodyStart = start + UNRELEASED.length;
  const next = changelog.indexOf("\n## ", bodyStart);
  const body = changelog.slice(bodyStart, next < 0 ? undefined : next + 1);
  if (body.trim() === "") throw new Error("nothing under '## Unreleased' to release");
  if (changelog.includes(`\n## ${version} `)) throw new Error(`CHANGELOG.md already has ${version}`);
  return `${changelog.slice(0, bodyStart)}\n## ${version} — ${date}\n${body}${next < 0 ? "" : changelog.slice(next + 1)}`;
}

// The entries of `version`'s section, for its release notes.
export function releaseNotes(changelog, version) {
  const heading = changelog.indexOf(`\n## ${version} `);
  if (heading < 0) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const bodyStart = changelog.indexOf("\n", heading + 1) + 1;
  const next = changelog.indexOf("\n## ", bodyStart);
  return changelog.slice(bodyStart, next < 0 ? undefined : next).trim() + "\n";
}
