// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { type MutterValues, planRestore, planTurnOff, type UserValue } from "../src/model/MutterSettings.js";

const values = (auto: UserValue, edge: UserValue, writable = true): MutterValues => ({
  "auto-maximize": { value: auto, writable },
  "edge-tiling": { value: edge, writable },
});

describe("planTurnOff", () => {
  test("saves each value, unset apart from true and false, and turns both off", () => {
    assert.deepEqual(planTurnOff({}, values(null, true)), {
      saved: { "auto-maximize": null, "edge-tiling": true },
      off: ["auto-maximize", "edge-tiling"],
    });
    assert.deepEqual(planTurnOff({}, values(false, null)).saved, {
      "auto-maximize": false,
      "edge-tiling": null,
    });
  });

  test("never overwrites a saved value, nor turns off again one turned back on", () => {
    const saved = { "auto-maximize": null, "edge-tiling": true };
    assert.deepEqual(planTurnOff(saved, values(false, true)), { saved, off: [] });
  });

  test("takes only the one not saved yet", () => {
    assert.deepEqual(planTurnOff({ "auto-maximize": true }, values(false, true)), {
      saved: { "auto-maximize": true, "edge-tiling": true },
      off: ["edge-tiling"],
    });
  });

  test("leaves a locked setting alone", () => {
    assert.deepEqual(planTurnOff({}, values(null, null, false)), { saved: {}, off: [] });
  });
});

describe("planRestore", () => {
  const saved = { "auto-maximize": null, "edge-tiling": true };

  test("gives back what is still off", () => {
    assert.deepEqual(planRestore(saved, values(false, false)), [
      { key: "auto-maximize", value: null },
      { key: "edge-tiling", value: true },
    ]);
  });

  test("leaves one changed since, turned on or reset", () => {
    assert.deepEqual(planRestore(saved, values(true, null)), []);
  });

  test("leaves one never taken, and a locked one", () => {
    assert.deepEqual(planRestore({}, values(false, false)), []);
    assert.deepEqual(planRestore(saved, values(false, false, false)), []);
  });
});
