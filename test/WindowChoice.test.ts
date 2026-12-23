// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyChoice,
  type Behavior,
  type Choice,
  currentChoice,
  type Effects,
  effectsOf,
  offeredChoices,
  parseChoice,
} from "../src/model/WindowChoice.js";

const IDS = ["org.mozilla.firefox", "firefox"];
const TITLE = "Library";
const rules = (...entries: string[]): readonly string[] => entries;

test("the current choice is the app's rule over the title's", () => {
  const current = (r: readonly string[]): Choice => currentChoice(r, IDS, TITLE);
  assert.deepEqual(current(rules("code")), { behavior: "tile", scope: "app" });
  assert.deepEqual(current(rules("firefox:Library")), { behavior: "float", scope: "title" });
  assert.deepEqual(current(rules("firefox:Library", "Firefox")), { behavior: "float", scope: "app" });
});

test("a choice for the app writes its rule and drops the app's rules for the window", () => {
  const before = rules("gimp", "firefox:Library", "firefox:Other", ":Library", "zoom");
  assert.deepEqual(applyChoice(before, IDS, TITLE, { behavior: "float", scope: "app" }), [
    "gimp",
    "firefox:Other",
    ":Library",
    "zoom",
    "org.mozilla.firefox",
  ]);
  assert.deepEqual(applyChoice(before, IDS, TITLE, { behavior: "tile", scope: "app" }), [
    "gimp",
    "firefox:Other",
    ":Library",
    "zoom",
  ]);
});

test("a choice for the title leaves the app's rule alone", () => {
  const change = (r: readonly string[], behavior: Behavior): readonly string[] =>
    applyChoice(r, IDS, TITLE, { behavior, scope: "title" });
  assert.deepEqual(change(rules(), "float"), ["org.mozilla.firefox:Library"]);
  assert.deepEqual(change(rules("firefox:Library"), "tile"), []);
  assert.deepEqual(change(rules("firefox", "firefox:Library"), "float"), ["firefox", "firefox:Library"]);
});

test("the preselected choice changes nothing", () => {
  const before = rules("firefox", "firefox:Library");
  assert.equal(applyChoice(before, IDS, TITLE, { behavior: "float", scope: "app" }), before);
});

test("a rule for the whole app limits what a title can be", () => {
  const offers = (r: readonly string[], title: string | null = TITLE): Behavior[] =>
    offeredChoices(r, IDS, title).title;
  assert.deepEqual(offers(rules()), ["tile", "float"]);
  assert.deepEqual(offers(rules("firefox")), ["float"]);
  assert.deepEqual(offers(rules("firefox:Library")), ["tile", "float"]);
  assert.deepEqual(offers(rules(), null), []);
});

test("a window with no identifier a rule can hold only loses its title's rule", () => {
  assert.deepEqual(offeredChoices(rules(), ["a:b"], TITLE), { app: [], title: [] });
  assert.deepEqual(offeredChoices(rules(":Library"), [], TITLE), { app: [], title: ["tile", "float"] });
  assert.deepEqual(applyChoice(rules(":Library"), [], TITLE, { behavior: "tile", scope: "title" }), []);
});

test("an answer outside the offered choices is refused", () => {
  const offers = offeredChoices(rules("firefox"), IDS, TITLE);
  const reply =
    '(gjs:2): Gtk-DEBUG: realized\n{"behavior":"tile","scope":"app","x":1}\n(gjs:2): GLib-DEBUG: bye\n';
  assert.deepEqual(parseChoice(reply, offers), {
    behavior: "tile",
    scope: "app",
  });
  for (const reply of [
    "",
    "nonsense",
    "null",
    '"float"',
    '{"behavior":"tile","scope":"title"}',
    '{"behavior":"never","scope":"app"}',
    '{"behavior":"float","scope":"all"}',
  ]) {
    assert.equal(parseChoice(reply, offers), null, reply);
  }
});

test("a choice for the app keeps a title's rule of every app", () => {
  const change = (r: readonly string[], behavior: Behavior): readonly string[] =>
    applyChoice(r, IDS, TITLE, { behavior, scope: "app" });
  assert.deepEqual(change(rules(":Library"), "float"), [":Library", "org.mozilla.firefox"]);
  assert.deepEqual(change(rules(":Library", "firefox"), "tile"), [":Library"]);
});

test("a title under a rule for the whole app that already floats it writes nothing", () => {
  const before = rules("firefox");
  assert.equal(applyChoice(before, IDS, TITLE, { behavior: "float", scope: "title" }), before);
});

test("each choice says whether it writes, and what it does to a rule of every app's", () => {
  const effects = (r: readonly string[]): Effects => effectsOf(r, IDS, TITLE, offeredChoices(r, IDS, TITLE));
  const global = effects(rules(":Library"));
  assert.deepEqual(global["title:float"], { changes: false, overridden: false, shared: false });
  assert.deepEqual(global["title:tile"], { changes: true, overridden: false, shared: true });
  assert.deepEqual(global["app:tile"], { changes: false, overridden: true, shared: false });
  assert.deepEqual(global["app:float"], { changes: true, overridden: false, shared: false });
  assert.equal(effects(rules("firefox"))["title:float"]?.changes, false);
});
