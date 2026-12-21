// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { AppSizes, isGame, MAX_APPS } from "../src/model/AppSizes.js";

test("an app's size is the last one learned", () => {
  const sizes = new AppSizes();
  assert.equal(sizes.sizeOf("a"), null);
  assert.equal(sizes.learn("a", { width: 640, height: 400 }), true);
  assert.equal(sizes.learn("a", { width: 640, height: 400 }), false, "nothing new to save");
  assert.equal(sizes.learn("a", { width: 700, height: 400 }), true);
  assert.deepEqual(sizes.sizeOf("a"), { width: 700, height: 400 });
});

test("a size that is none, or no app, is not learned", () => {
  const sizes = new AppSizes();
  assert.equal(sizes.learn("a", { width: 0, height: 400 }), false);
  assert.equal(sizes.learn("a", { width: 640, height: Number.NaN }), false);
  assert.equal(sizes.learn("", { width: 640, height: 400 }), false);
  assert.equal(sizes.sizeOf("a"), null);
});

test("sizes and late dialogs survive a save and a load", () => {
  const sizes = new AppSizes();
  sizes.learn("a", { width: 640, height: 400 });
  sizes.learn("__proto__", { width: 10, height: 20 });
  assert.equal(sizes.noteLateDialog("a"), true);
  assert.equal(sizes.noteLateDialog("a"), false);
  assert.equal(sizes.noteLateDialog("unknown"), false);
  const next = new AppSizes();
  next.load(sizes.serialize());
  assert.deepEqual(next.sizeOf("a"), { width: 640, height: 400 });
  assert.deepEqual(next.sizeOf("__proto__"), { width: 10, height: 20 });
  assert.equal(next.opensLateDialogs("a"), true);
  assert.equal(next.learn("a", { width: 1, height: 1 }), true);
  assert.equal(next.opensLateDialogs("a"), true, "a new size keeps the mark");
});

test("damaged files are ignored, entry by entry", () => {
  for (const text of ["", "{", "null", "[]", "3", '"x"']) {
    const sizes = new AppSizes();
    sizes.load(text);
    assert.equal(sizes.serialize(), "{}", JSON.stringify(text));
  }
  const sizes = new AppSizes();
  sizes.load(
    '{"a":{"width":"640","height":400},"b":null,"c":5,"d":{"width":1,"height":2},"e":{"width":-1,"height":2}}',
  );
  assert.equal(sizes.serialize(), '{"d":{"width":1,"height":2}}');
});

test("what was learned before the file loaded wins over it", () => {
  const sizes = new AppSizes();
  sizes.learn("a", { width: 5, height: 5 });
  sizes.load('{"a":{"width":1,"height":1,"lateDialogs":true},"b":{"width":2,"height":2}}');
  assert.deepEqual(sizes.sizeOf("a"), { width: 5, height: 5 });
  assert.equal(sizes.opensLateDialogs("a"), true);
  assert.deepEqual(sizes.sizeOf("b"), { width: 2, height: 2 });
});

test("the least recently used app is dropped past the cap", () => {
  const sizes = new AppSizes();
  for (let i = 0; i < MAX_APPS; i += 1) sizes.learn(`app${i}`, { width: 100, height: 100 });
  sizes.sizeOf("app0");
  sizes.learn("new", { width: 100, height: 100 });
  assert.notEqual(sizes.sizeOf("app0"), null, "used a moment ago");
  assert.equal(sizes.sizeOf("app1"), null);
});

test("games are recognized by their id", () => {
  assert.equal(isGame(["steam_app_570"]), true);
  assert.equal(isGame(["", "gamescope"]), true);
  assert.equal(isGame(["steam"]), false);
  assert.equal(isGame(["org.example.gamescope-settings"]), false);
  assert.equal(isGame([]), false);
});
