// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { fmt, N_ } from "../src/model/Format.js";

test("fmt fills its placeholders in order, and leaves extra ones", () => {
  assert.equal(fmt("Workspace %d, Monitor %d", 1, 2), "Workspace 1, Monitor 2");
  assert.equal(fmt("%s is also “%s”", "Super+H", "Focus"), "Super+H is also “Focus”");
  assert.equal(fmt("%s and %s", "a"), "a and %s");
  assert.equal(N_("text"), "text");
});
