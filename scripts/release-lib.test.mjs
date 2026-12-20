// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compareVersions, dateChangelog, parseVersion, releaseNotes } from "./release-lib.mjs";

const LOG = "# Changelog\n\nIntro.\n\n## Unreleased\n\n- b\n- a\n\n## 0.1.0 — 2026-12-19\n\n- old\n";

describe("release-lib", () => {
  it("parses only plain major.minor.patch", () => {
    assert.deepEqual(parseVersion("0.12.3"), [0, 12, 3]);
    for (const bad of ["1.0", "1.0.0-beta", "01.0.0", "v1.0.0"]) assert.equal(parseVersion(bad), null, bad);
  });

  it("compares numerically", () => {
    assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
    assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  });

  it("dates the unreleased entries and leaves the section empty", () => {
    const out = dateChangelog(LOG, "0.2.0", "2027-01-05");
    assert.equal(out, "# Changelog\n\nIntro.\n\n## Unreleased\n\n## 0.2.0 — 2027-01-05\n\n- b\n- a\n\n## 0.1.0 — 2026-12-19\n\n- old\n");
    assert.deepEqual(releaseNotes(out, "0.2.0"), "- b\n- a\n");
    assert.deepEqual(releaseNotes(out, "0.1.0"), "- old\n");
  });

  it("dates a changelog with no earlier release", () => {
    const out = dateChangelog("# C\n\n## Unreleased\n\n- x\n", "0.1.0", "2026-12-19");
    assert.equal(out, "# C\n\n## Unreleased\n\n## 0.1.0 — 2026-12-19\n\n- x\n");
  });

  it("refuses an empty release or a repeated version", () => {
    assert.throws(() => dateChangelog("## Unreleased\n\n## 0.1.0 — d\n\n- x\n", "0.2.0", "d"), /nothing/);
    assert.throws(() => dateChangelog(LOG, "0.1.0", "d"), /already/);
  });
});
