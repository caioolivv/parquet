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
  type RuleLists,
} from "../src/model/WindowChoice.js";

const IDS = ["org.mozilla.firefox", "firefox"];
const TITLE = "Library";
const lists = (never: string[] = [], float: string[] = []): RuleLists => ({ never, float });

test("the current choice is never over float, and the app over the title", () => {
  const current = (l: RuleLists): Choice => currentChoice(l, IDS, TITLE);
  assert.deepEqual(current(lists(["gimp"], ["code"])), { behavior: "tile", scope: "app" });
  assert.deepEqual(current(lists([], ["firefox:Library"])), { behavior: "float", scope: "title" });
  assert.deepEqual(current(lists([":library"], ["firefox"])), { behavior: "never", scope: "title" });
  assert.deepEqual(current(lists(["firefox:Library", "Firefox"])), { behavior: "never", scope: "app" });
});

test("a choice for the app writes its rule and drops the app's rules for the window", () => {
  const before = lists(["gimp", "firefox:Library", "firefox:Other"], [":Library", "zoom"]);
  assert.deepEqual(applyChoice(before, IDS, TITLE, { behavior: "float", scope: "app" }), {
    never: ["gimp", "firefox:Other"],
    float: [":Library", "zoom", "org.mozilla.firefox"],
  });
  assert.deepEqual(applyChoice(before, IDS, TITLE, { behavior: "tile", scope: "app" }), {
    never: ["gimp", "firefox:Other"],
    float: [":Library", "zoom"],
  });
});

test("a choice for the title leaves the app's rule alone", () => {
  const change = (l: RuleLists, behavior: Behavior): RuleLists =>
    applyChoice(l, IDS, TITLE, { behavior, scope: "title" });
  assert.deepEqual(change(lists(), "never"), lists(["org.mozilla.firefox:Library"]));
  assert.deepEqual(change(lists(["firefox:Library"]), "float"), lists([], ["org.mozilla.firefox:Library"]));
  assert.deepEqual(
    change(lists([], ["firefox"]), "never"),
    lists(["org.mozilla.firefox:Library"], ["firefox"]),
  );
  assert.deepEqual(change(lists(["firefox:Library"], ["firefox"]), "float"), lists([], ["firefox"]));
});

test("the preselected choice changes nothing", () => {
  const before = lists(["firefox", "firefox:Library"]);
  assert.equal(applyChoice(before, IDS, TITLE, { behavior: "never", scope: "app" }), before);
});

test("a rule for the whole app limits what a title can be", () => {
  const offers = (l: RuleLists, title: string | null = TITLE): Behavior[] =>
    offeredChoices(l, IDS, title).title;
  assert.deepEqual(offers(lists()), ["tile", "float", "never"]);
  assert.deepEqual(offers(lists([], ["firefox"])), ["float", "never"]);
  assert.deepEqual(offers(lists(["firefox"], ["firefox"])), ["never"]);
  assert.deepEqual(offers(lists(["firefox:Library"])), ["tile", "float", "never"]);
  assert.deepEqual(offers(lists(), null), []);
});

test("a window with no identifier a rule can hold only loses its title's rule", () => {
  assert.deepEqual(offeredChoices(lists(), ["a:b"], TITLE), { app: [], title: [] });
  assert.deepEqual(offeredChoices(lists([":Library"]), [], TITLE), { app: [], title: ["tile", "never"] });
  assert.deepEqual(
    applyChoice(lists([":Library"]), [], TITLE, { behavior: "tile", scope: "title" }),
    lists(),
  );
});

test("an answer outside the offered choices is refused", () => {
  const offers = offeredChoices(lists(["firefox"]), IDS, TITLE);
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
    '"never"',
    '{"behavior":"tile","scope":"title"}',
    '{"behavior":"never","scope":"all"}',
  ]) {
    assert.equal(parseChoice(reply, offers), null, reply);
  }
});

test("a choice for the app keeps a title's rule of every app", () => {
  const change = (l: RuleLists, behavior: Behavior): RuleLists =>
    applyChoice(l, IDS, TITLE, { behavior, scope: "app" });
  assert.deepEqual(change(lists([":Library"]), "never"), lists([":Library", "org.mozilla.firefox"]));
  assert.deepEqual(change(lists([":Library", "firefox"]), "tile"), lists([":Library"]));
  assert.deepEqual(change(lists([], [":Library"]), "never"), lists(["org.mozilla.firefox"], [":Library"]));
});

test("a title under a rule for the whole app that already does the choice writes nothing", () => {
  const change = (l: RuleLists, behavior: Behavior): RuleLists =>
    applyChoice(l, IDS, TITLE, { behavior, scope: "title" });
  for (const [l, behavior] of [
    [lists(["firefox"]), "never"],
    [lists(["firefox"], ["firefox:Library"]), "never"],
    [lists([], ["firefox"]), "float"],
  ] as const) {
    assert.equal(change(l, behavior), l);
  }
});

test("each choice says whether it writes, and what it does to a rule of every app's", () => {
  const effects = (l: RuleLists): Effects => effectsOf(l, IDS, TITLE, offeredChoices(l, IDS, TITLE));
  const global = effects(lists([":Library"]));
  assert.deepEqual(global["title:never"], { changes: false, overridden: false, shared: false });
  assert.deepEqual(global["title:float"], { changes: true, overridden: false, shared: true });
  assert.deepEqual(global["title:tile"], { changes: true, overridden: false, shared: true });
  assert.deepEqual(global["app:tile"], { changes: false, overridden: true, shared: false });
  assert.deepEqual(global["app:float"], { changes: true, overridden: true, shared: false });
  assert.deepEqual(global["app:never"], { changes: true, overridden: false, shared: false });
  assert.equal(effects(lists(["firefox"]))["title:never"]?.changes, false);
});
