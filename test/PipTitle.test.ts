// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { isPipTitle } from "../src/model/PipTitle.js";

test("pip title: the built-in titles, whole", () => {
  for (const title of ["Picture-in-Picture", "Picture in picture", "Picture-in-picture", "TelegramDesktop"]) {
    assert.ok(isPipTitle(title, "x"), title);
    assert.ok(!isPipTitle(`${title} 2`, "x"), `${title} with more after it`);
    assert.ok(!isPipTitle(`My ${title}`, "x"), `${title} with more before it`);
  }
});

test("pip title: the translated name", () => {
  assert.ok(isPipTitle("Incrustation vidéo", "Incrustation vidéo"));
  assert.ok(!isPipTitle("Incrustation vidéo", "Picture-in-Picture"));
});

test("pip title: the suffixes", () => {
  assert.ok(isPipTitle("A video - PiP", "x"));
  assert.ok(isPipTitle("A video - YouTube", "x"));
  assert.ok(!isPipTitle("A video - YouTube — Mozilla Firefox", "x"));
  assert.ok(!isPipTitle("YouTube", "x"));
  assert.ok(!isPipTitle("", "x"));
});
