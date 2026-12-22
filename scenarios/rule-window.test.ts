// SPDX-License-Identifier: GPL-3.0-or-later

// Picking a window opens a window of the extension's own, in another process,
// that edits the never-tile and float lists: for every window of the app or
// only those with the title. It is driven here by its mnemonics. #80.

import assert from "node:assert/strict";
import { test } from "node:test";

import { centered, NATURAL, rect } from "./lib/assert.js";
import { center, toggle, waitForMode } from "./lib/focus.js";
import {
  answer,
  BUTTON,
  choose,
  frames,
  pick,
  ruleWindow,
  ruleWindowGone,
  ruleWindowShown,
  slowClick,
} from "./lib/pick.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

type Lists = { never: string[]; float: string[] };

// The two lists, the float list's defaults left out.
function lists(s: Session): Promise<Lists> {
  return s.eval(`(() => {
    const settings = Main.extensionManager.lookup("${UUID}").stateObj.getSettings();
    return { never: settings.get_strv("blacklist-wm-classes"),
      float: settings.get_strv("float-list-wm-classes").filter(e => e.startsWith("gjs")) };
  })()`);
}

async function listsBecome(s: Session, expected: Lists): Promise<void> {
  await s.waitFor(
    () => lists(s),
    (now) => JSON.stringify(now) === JSON.stringify(expected),
    { what: `the lists to be ${JSON.stringify(expected)}` },
  );
}

// Which of the two keys hold a value of the user's own.
function written(s: Session): Promise<{ never: boolean; float: boolean }> {
  return s.eval(`(() => {
    const settings = Main.extensionManager.lookup("${UUID}").stateObj.getSettings();
    return { never: settings.get_user_value("blacklist-wm-classes") !== null,
      float: settings.get_user_value("float-list-wm-classes") !== null };
  })()`);
}

const topmost = (s: Session): Promise<number> =>
  s.eval(`Number(global.display.sort_windows_by_stacking(
    global.get_window_actors().map(a => a.meta_window)).at(-1).get_id())`);

const tiledIds = async (s: Session): Promise<number[]> => (await s.snapshot()).tiles.map((t) => t.id).sort();

async function tiled(s: Session, ids: number[]): Promise<void> {
  const expected = JSON.stringify([...ids].sort());
  await s.waitFor(
    () => tiledIds(s),
    (now) => JSON.stringify(now) === expected,
    { what: `the tiled windows to be ${expected}` },
  );
}

// Brings the window on top, then picks it at its center.
async function pickWindow(s: Session, window: WindowState): Promise<void> {
  await s.focus(window.title);
  const { x, y, width, height } = (await s.settled()).find((w) => w.id === window.id)!.frame;
  await pick(s, x + Math.round(width / 2), y + Math.round(height / 2));
}

const byTitle = (ws: WindowState[], n: number): WindowState => ws.find((w) => w.title.endsWith(`w${n}`))!;

test("rule window: never tiles every window of the app, then tiles them again", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    await pickWindow(s, ws[0]);
    let window = await ruleWindowShown(s);
    // Never tiled itself, and no leaf of any tree.
    assert.ok(!JSON.stringify((await s.snapshot()).trees).includes(`"id":${window.id}`));
    await answer(s, window, "n", "a");
    await listsBecome(s, { never: ["gjs"], float: [] });
    await tiled(s, []);

    // Picked again, its rule is preselected: only the behavior is changed.
    await pickWindow(s, ws[0]);
    window = await ruleWindowShown(s);
    await answer(s, window, "t", "a");
    await listsBecome(s, { never: [], float: [] });
    await tiled(
      s,
      ws.map((w) => w.id),
    );
  });
});

test("rule window: a rule for one title is added, changed and removed", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    const [w1, w2] = [byTitle(ws, 1), byTitle(ws, 2)];
    const rule = `gjs:${w1.title}`;

    await pickWindow(s, w1);
    await answer(s, await ruleWindowShown(s), "o", "n", "a");
    await listsBecome(s, { never: [rule], float: [] });
    await tiled(s, [w2.id]);

    // Never tile to open floating: the window is managed again, as floating.
    // It stays above the neighbor, which has the focus once the rule window
    // closes.
    await s.focus(w2.title);
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${w1.id}).raise(); 0`);
    const [{ workArea }] = await s.monitors();
    const float = centered(NATURAL, workArea);
    await pick(s, ...center(float));
    await answer(s, await ruleWindowShown(s), "f", "a");
    await listsBecome(s, { never: [], float: [rule] });
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.floating.some((f) => f.id === w1.id),
      { what: "the released window floating" },
    );
    await tiled(s, [w2.id]);
    const again = (await s.settled()).find((w) => w.id === w1.id)!;
    assert.equal(await topmost(s), w1.id, "the picked window on top");
    assert.equal(rect(again.frame), rect(float), "at its own size");

    // And the rule removed, which leaves the open window as it is.
    await pickWindow(s, w1);
    await answer(s, await ruleWindowShown(s), "t", "a");
    await listsBecome(s, { never: [], float: [] });
    await tiled(s, [w2.id]);
  });
});

test("rule window: open floating floats the picked window and the next, not the others", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    await pickWindow(s, ws[0]);
    await answer(s, await ruleWindowShown(s), "f", "a");
    await listsBecome(s, { never: [], float: ["gjs"] });
    await tiled(s, [ws[1].id]);
    const [{ workArea }] = await s.monitors();
    const picked = (await s.settled()).find((w) => w.id === ws[0].id)!;
    assert.equal(rect(picked.frame), rect(centered(NATURAL, workArea)), "centered at its own size");

    s.spawn("1", "0", "1", "--first-index", "3");
    const all = await s.waitForWindows(3);
    const next = byTitle(all, 3);
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.floating.some((f) => f.id === next.id),
      { what: "the next window floating" },
    );
  });
});

// The thumbnail's window is hidden when it is floated.
for (const [behavior, key] of [
  ["open floating", "f"],
  ["never tile", "n"],
]) {
  test(`rule window: ${behavior} takes a picked thumbnail's window out of focus mode`, async (t) => {
    await withSession(t, {}, async (s) => {
      await openInTurn(s, 3);
      await toggle(s);
      await waitForMode(s, true);
      await s.settled();
      const [thumb] = await s.thumbnails();
      await pick(s, ...center(thumb.rect));
      await answer(s, await ruleWindowShown(s), "o", key, "a");
      await s.waitFor(
        () => tiledIds(s),
        (ids) => ids.length === 2 && !ids.includes(thumb.id),
        { what: "the picked window out of the layout" },
      );
      const window = (await s.settled()).find((w) => w.id === thumb.id)!;
      const [{ workArea }] = await s.monitors();
      assert.deepEqual(rect(window.frame), rect(centered(NATURAL, workArea)), "centered at its own size");
      assert.ok(window.actor?.visible, "shown");
      assert.equal(await topmost(s), thumb.id, "on top");
      assert.ok(!(await s.thumbnails()).some((th) => th.id === thumb.id), "its thumbnail gone");
    });
  });
}

test("rule window: only a list that changes is written", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w] = await openInTurn(s, 1);
    await pickWindow(s, w);
    const window = await ruleWindowShown(s);
    // Apply is off while nothing would change, so the window stays.
    await s.keys("Alt_L", "a");
    await frames(s, 10);
    assert.equal((await ruleWindow(s))?.pid, window.pid);
    // The float list keeps following its default, which a release can change.
    await answer(s, window, "n", "a");
    await listsBecome(s, { never: ["gjs"], float: [] });
    assert.deepEqual(await written(s), { never: true, float: false });
  });
});

test("rule window: a crash is logged", async (t) => {
  await withSession(t, { allowProblems: [/the rule window ended in an error/] }, async (s) => {
    const [w] = await openInTurn(s, 1);
    await pickWindow(s, w);
    const window = await ruleWindowShown(s);
    const mark = s.logMark();
    await s.eval(`imports.gi.Gio.Subprocess.new(["kill", "-KILL", "${window.pid}"], 0); 0`);
    await s.waitForLog(/the rule window ended in an error/, mark);
    await ruleWindowGone(s, window.pid);
  });
});

test("rule window: Escape writes nothing, and a second pick replaces the window", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    await pickWindow(s, ws[0]);
    const first = await ruleWindowShown(s);
    await pickWindow(s, ws[1]);
    const second = await ruleWindowShown(s);
    assert.notEqual(second.pid, first.pid);
    await ruleWindowGone(s, first.pid);
    await s.keys("Escape");
    await ruleWindowGone(s, second.pid);
    assert.deepEqual(await lists(s), { never: [], float: [] });
  });
});

test("rule window: the pick goes on when the top bar's button is hidden", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w] = await openInTurn(s, 1);
    const mark = s.logMark();
    await choose(s, "Pick a Window…");
    await s.waitForLog(/picking a window/, mark);
    await s.setSetting("show-panel-indicator", "b", false);
    await s.waitFor(
      () => s.eval<boolean>(`${BUTTON} === undefined`),
      (gone) => gone,
      { what: "the button gone" },
    );
    const { x, y, width, height } = w.frame;
    await slowClick(s, x + Math.round(width / 2), y + Math.round(height / 2));
    await answer(s, await ruleWindowShown(s), "n", "a");
    await listsBecome(s, { never: ["gjs"], float: [] });
  });
});

test("rule window: closes with the picked window", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w] = await openInTurn(s, 1);
    await pickWindow(s, w);
    const window = await ruleWindowShown(s);
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => w.get_id() === ${w.id}).delete(global.get_current_time()); 0`);
    await ruleWindowGone(s, window.pid);
    assert.deepEqual(await lists(s), { never: [], float: [] });
  });
});

test("rule window: closes when the session locks", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w] = await openInTurn(s, 1);
    await pickWindow(s, w);
    const window = await ruleWindowShown(s);
    await s.lock();
    await ruleWindowGone(s, window.pid);
    await s.unlock();
    await frames(s, 3);
    assert.deepEqual(await lists(s), { never: [], float: [] });
  });
});

test("rule window: closes when the extension is disabled", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w] = await openInTurn(s, 1);
    await pickWindow(s, w);
    const window = await ruleWindowShown(s);
    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await ruleWindowGone(s, window.pid);
  });
});

// Picks what is at the window's center and closes the explanation shown.
async function explained(s: Session, window: WindowState, explanation: RegExp): Promise<void> {
  const mark = s.logMark();
  const { x, y, width, height } = window.frame;
  await pick(s, x + Math.round(width / 2), y + Math.round(height / 2));
  await s.waitForLog(explanation, mark);
  await answer(s, await ruleWindowShown(s), "c");
  assert.deepEqual(await lists(s), { never: [], float: [] });
}

test("rule window: a dialog is only explained", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("--dialog", "modal", "--maximize-at", "0", "--dialog-at", "300");
    const dialog = await s.waitFor(
      async () => (await s.windows()).find((w) => w.title === "test-dialog child"),
      (w) => w !== undefined,
      { what: "the dialog" },
    );
    await s.settled();
    await explained(s, await s.window(dialog!.title), /asking about it: Dialogs are never tiled/);
  });
});

test("rule window: a window on the built-in list is only explained", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "0", "1", "--app-id", "xdg-desktop-portal");
    await s.waitForWindows(1);
    const [w] = await s.settled();
    await explained(s, w, /asking about it: This window is never tiled: it is on the built-in list/);
  });
});
