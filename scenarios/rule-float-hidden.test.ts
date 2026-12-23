// Issue #77: a float rule reaches windows that focus mode or a stack has
// hidden, and they must be shown again.
import assert from "node:assert/strict";
import { test } from "node:test";

import { centered, NATURAL, rect } from "./lib/assert.js";
import { toggle, waitForMode } from "./lib/focus.js";
import { type Session, UUID, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const hiddenTitles = (s: Session): Promise<string[]> =>
  s.eval(`global.get_window_actors().filter(a => !a.visible).map(a => a.meta_window.get_title())`);

const floatAll = async (s: Session): Promise<void> => {
  const wmClass = await s.eval<string>(`global.get_window_actors()[0].meta_window.get_wm_class()`);
  await s.setSetting("float-list-wm-classes", "as", [wmClass]);
  await s.waitFor(
    () => s.snapshot(),
    (snap) => snap.tiles.length === 0,
  );
  await s.settled();
};

// The windows `hidden` named, floated, are shown, stay shown when one of
// them is activated, and after the extension is disabled. Every window floated
// is at its own size, one in the middle and the rest around it.
const assertShown = async (s: Session, hidden: string[]): Promise<void> => {
  assert.deepEqual(await hiddenTitles(s), [], "floated windows left invisible");
  const [{ workArea }] = await s.monitors();
  const floated = await s.settled();
  for (const w of floated) {
    const size = [w.frame.width, w.frame.height];
    assert.deepEqual(size, [NATURAL.width, NATURAL.height], `${w.title} at its own size`);
  }
  const places = floated.map((w) => rect(w.frame));
  assert.equal(new Set(places).size, places.length, "no two on top of each other");
  assert.ok(places.includes(rect(centered(NATURAL, workArea))), "one in the middle");
  await s.focus(hidden[0]);
  assert.deepEqual(await hiddenTitles(s), [], "invisible once activated");
  await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
  await s.waitFor(
    () => s.extensionState(),
    (st) => st !== 1,
    { what: "the extension disabled" },
  );
  await s.settled();
  assert.deepEqual(await hiddenTitles(s), [], "invisible after disable");
};

test("rules: a float rule shows focus mode's thumbnail windows", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 3);
    await toggle(s);
    await waitForMode(s, true);
    await s.waitFor(
      () => s.thumbnails(),
      (l) => l.length === 2,
    );
    const hidden = await hiddenTitles(s);
    assert.equal(hidden.length, 2, "two windows hidden behind thumbnails");

    await floatAll(s);
    await assertShown(s, hidden);
  });
});

test("rules: a float rule shows a stack's covered window", async (t) => {
  await withSession(t, {}, async (s) => {
    const windows = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(windows[2].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    const hidden = await s.waitFor(
      () => hiddenTitles(s),
      (l) => l.length === 1,
    );
    await s.settled();

    await floatAll(s);
    await assertShown(s, hidden);
  });
});

// Focus mode leaves a stack's hidden window to the stack: the rule lets go of
// windows held by each.
test("rules: a float rule shows a stack's covered window and a thumbnail's in focus mode", async (t) => {
  await withSession(t, {}, async (s) => {
    const windows = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(windows[2].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => hiddenTitles(s),
      (l) => l.length === 1,
    );
    await s.focus(windows[0].title);
    await s.settled();
    await toggle(s);
    await waitForMode(s, true);
    const hidden = await s.waitFor(
      () => hiddenTitles(s),
      (l) => l.length === 2,
      { what: "the stack's covered window and a thumbnail's hidden" },
    );
    await s.settled();

    await floatAll(s);
    await assertShown(s, hidden);
  });
});
