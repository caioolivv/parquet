// SPDX-License-Identifier: GPL-3.0-or-later

// #205: a change the layout has no room for shakes the window's actor
// briefly, leaving the model and frame alone. Samples are taken per paint, so
// that a restarted shake or an offset left behind cannot hide. Without the
// shake, every test here that expects one fails.
// Serial: the shake lasts 200ms, and its length, delay and interruptions are timed.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shapeOf, short, treeOn } from "./lib/assert.js";
import {
  actorOf,
  assertStill,
  atRest,
  interrupt,
  openTallBesideTwo,
  probe,
  type Sample,
  shakesSince,
  STACK_LEFT,
  stopProbe,
  UNSTACK,
  watchMove,
} from "./lib/refusal-shake.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn, putOnRight } from "./lib/steps.js";

function assertShake(samples: Sample[], stack = false): void {
  const moving = samples.filter((p) => Math.abs(p.x) > 0.1);
  assert.ok(moving.length >= 4, "the refused window visibly shook");
  assert.ok(moving.some((p) => p.x > 1) && moving.some((p) => p.x < -1), "shook both ways");
  assert.ok(
    moving.every((p) => Math.abs(p.x) <= 6 && p.y === 0),
    "only a few pixels sideways",
  );
  assert.ok(moving.at(-1)!.ms - moving[0].ms < 240, "one short shake");
  assert.ok(
    samples.every((p) => p.border === null || p.border === p.x),
    `the focus border follows the window: ${JSON.stringify(samples.filter((p) => p.border !== p.x).slice(0, 4))}`,
  );
  if (stack)
    assert.ok(
      samples.every((p) => Math.abs(p.bar - p.x) < 0.1),
      "the stack bar follows the window",
    );
  assert.equal(samples.at(-1)!.x, 0, "no offset left");
}

// How long after the refusal the shake started, from the log's timestamps.
function startDelayMs(s: Session, mark: number): number {
  const at = (re: RegExp): number => {
    const line = s.logSince(mark).find((l) => re.test(l));
    const [, h, m, sec] = /(\d\d):(\d\d):(\d\d\.\d{3})/.exec(line ?? "") ?? [];
    return (Number(h) * 3600 + Number(m) * 60 + Number(sec)) * 1000;
  };
  return at(/shake test-window/) - at(/refused /);
}

const MOVE_DOWN = ["Super_L", "Alt_L", "j"];

for (const slow of [false, true]) {
  const client = slow ? ["--slow-commit", "70"] : [];
  const kind = slow ? "slow" : "normal";

  test(`refusal shake: repeated unstack, chrome and interruptions (${kind} client)`, async (t) => {
    await withSession(t, {}, async (s) => {
      const [, w2] = (await openInTurn(s, 2, ["--min-width", "1200", ...client])).sort((a, b) =>
        a.title.localeCompare(b.title),
      );
      await s.focus(w2.title);
      await s.keys("Super_L", "Shift_L", "Alt_L", "k");
      await s.waitFor(
        async () => shapeOf(treeOn(await s.snapshot(), 0), short),
        (v) => v === "S(w1, *w2)",
      );
      await atRest(s);
      const before = await s.windows();
      const trees = (await s.snapshot()).trees;
      const mark = s.logMark();
      await probe(s, w2.id);
      await s.keySequence([UNSTACK, UNSTACK], 85);
      await s.waitForLog(/refused unstack right/, mark);
      await atRest(s);
      assertShake(await stopProbe(s), true);
      assert.equal(shakesSince(s, mark).length, 1, "a repeat does not restart the shake");
      assert.deepEqual((await s.snapshot()).trees, trees);
      const after = await s.windows();
      for (const w of before) assert.deepEqual(after.find((x) => x.id === w.id)?.frame, w.frame);

      await s.setAnimations(false);
      await probe(s, w2.id);
      await s.keys(...UNSTACK);
      await atRest(s);
      assertStill(await stopProbe(s), "animations off");
      await s.setAnimations(true);

      const cut = async (action: string, what: string): Promise<void> => {
        const offsets = await interrupt(s, w2.id, UNSTACK, action);
        assert.equal(offsets.after, 0, `${what} ends the shake at once`);
      };
      if (!slow) {
        await cut("Main.overview.show()", "the overview");
        await s.waitFor(
          () => s.eval<boolean>("!Main.overview.animationInProgress"),
          (v) => v,
        );
        await s.eval("Main.overview.hide(); 0");
        await s.waitFor(
          () => s.eval<boolean>("!Main.overview.visible"),
          (v) => v,
        );
        await s.focus(w2.title);
        await atRest(s);

        await cut(
          "global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time())",
          "a workspace switch",
        );
        await s.eval(
          "global.workspace_manager.get_workspace_by_index(0).activate(global.get_current_time()); 0",
        );
        await s.focus(w2.title);
        await atRest(s);

        await cut(`Main.sessionMode.pushMode("unlock-dialog")`, "the lock screen");
        await s.unlock();
        await s.focus(w2.title);
        await atRest(s);
      }
      // Disabling is asynchronous: the offset is read as the state changes.
      await interrupt(
        s,
        w2.id,
        UNSTACK,
        `Main.extensionManager.connect("extension-state-changed", (_, e) => {
          if (e.uuid === "${UUID}" && e.state === 2) globalThis.shakeDisabled ??= actor.translation_x;
        });
        Main.extensionManager.disableExtension("${UUID}")`,
      );
      await s.waitFor(
        () => s.eval<number | null>("globalThis.shakeDisabled ?? null"),
        (v) => v !== null,
        { what: "the extension to be disabled" },
      );
      assert.equal(await s.eval("shakeDisabled"), 0, "disable ends the shake");
    });
  });

  test(`refusal shake: a refused stack, move and rotate (${kind} client)`, async (t) => {
    await withSession(t, {}, async (s) => {
      s.spawn("2", "300", "1", "--min-height", "980", ...client);
      await s.waitForWindows(2);
      const [, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
      await s.focus(right.title);
      await atRest(s);
      const trees = (await s.snapshot()).trees;

      for (const [chord, refusal] of [
        [STACK_LEFT, /refused stack left/],
        [["Super_L", "Alt_L", "j"], /refused move down/],
        [["Super_L", "e"], /refused rotate/],
      ] as const) {
        const mark = s.logMark();
        await probe(s, right.id);
        await s.keys(...chord);
        await s.waitForLog(refusal, mark);
        await atRest(s);
        assertShake(await stopProbe(s));
        assert.deepEqual((await s.snapshot()).trees, trees);
      }
    });
  });
}

test("refusal shake: a real move, a maximize or a close ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "300", "1", "--min-height", "980");
    await s.waitForWindows(2);
    const [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    await s.focus(right.title);
    await atRest(s);

    // The first command refuses; the second moves the same window.
    await watchMove(s, right.id);
    await s.keySequence([STACK_LEFT, ["Super_L", "Alt_L", "h"]], 85);
    await atRest(s);
    assert.ok((await s.window(right.title)).frame.x < (await s.window(left.title)).frame.x);
    assert.deepEqual(await s.eval("shakeMove"), { shook: true, atMove: 0 });
    assert.equal((await s.window(right.title)).actor?.translationX, 0);

    await s.focus(right.title);
    await atRest(s);
    // The window is on the left now, so a move down is what does not fit. A
    // maximize lands on the client's commit: the offset is read there.
    await interrupt(
      s,
      right.id,
      ["Super_L", "Alt_L", "j"],
      `const w = actor.meta_window;
      const id = w.connect("notify::maximized-horizontally", () => {
        globalThis.shakeMaximized = actor.translation_x;
        w.disconnect(id);
      });
      w.maximize()`,
    );
    await s.waitFor(
      () => s.eval<number | null>("globalThis.shakeMaximized ?? null"),
      (v) => v !== null,
      { what: "the window to be maximized" },
    );
    assert.equal(await s.eval("shakeMaximized"), 0, "a maximize ends the shake");
    await atRest(s);
    await s.eval(`${actorOf(right.id)}.meta_window.unmaximize(); 0`);
    await atRest(s);

    await s.eval(`(() => {
      const actor = ${actorOf(right.id)};
      actor.meta_window.connect("unmanaged", () => { globalThis.shakeClosed = actor.translation_x; });
      return 0;
    })()`);
    await interrupt(s, right.id, ["Super_L", "Alt_L", "j"], "actor.meta_window.delete(0)");
    await s.waitForWindows(1);
    await atRest(s);
    assert.equal(await s.eval("shakeClosed"), 0, "closed where it belongs");
  });
});

for (const [limit, args] of [
  ["the largest ratio", []],
  ["a minimum size", ["--min-width", "800"]],
] as const) {
  test(`refusal shake: a resize shortcut at ${limit} shakes, a pointer resize does not`, async (t) => {
    await withSession(t, {}, async (s) => {
      const [first] = await openInTurn(s, 1);
      s.spawn("1", "0", "1", "--first-index", "2", ...args);
      const windows = await s.waitForWindows(2);
      const [left] = await putOnRight(s, windows.find((w) => w.id !== first.id)!.title);
      await s.focus(left.title);
      await atRest(s);
      let width = (await s.window(left.title)).frame.width;
      for (let i = 0; ; i++) {
        assert.ok(i < 12, "the resize reaches its limit");
        await s.keys("Super_L", "Control_L", "l");
        await atRest(s);
        const next = (await s.window(left.title)).frame.width;
        if (next === width) break;
        width = next;
      }

      const trees = (await s.snapshot()).trees;
      await probe(s, left.id);
      await s.keys("Super_L", "Control_L", "l");
      await atRest(s);
      assertShake(await stopProbe(s));
      assert.deepEqual((await s.snapshot()).trees, trees);

      const { frame } = await s.window(left.title);
      const y = frame.y + Math.floor(frame.height / 2);
      const mark = s.logMark();
      await s.drag(left.id, [frame.x + frame.width - 1, y], [1900, y], { op: "RESIZING_E" });
      await s.waitForLog(/resize end/, mark);
      await atRest(s);
      assert.equal(shakesSince(s, mark).length, 0, "no shake after a pointer resize at its limit");
    });
  });
}

test("refusal shake: a client that resizes in steps, maximized or full screen, shakes at once", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "0", "1", "--min-height", "980");
    await s.waitForWindows(1);
    s.spawn("--stepped", "2");
    await s.waitForWindows(2);
    const [, right] = await putOnRight(s, "test-window r1 w2 stepped");
    await s.focus(right.title);
    await atRest(s);
    const { frame } = await s.window(right.title);
    assert.ok(frame.width < 940 || frame.height < 1028, "short of its tile, as the setup needs");

    const refuse = async (what: string): Promise<void> => {
      const mark = s.logMark();
      await probe(s, right.id);
      await s.keys(...MOVE_DOWN);
      await s.waitForLog(/refused move down/, mark);
      await atRest(s);
      assertShake(await stopProbe(s));
      assert.ok(startDelayMs(s, mark) < 100, `${what} shakes without waiting`);
    };
    await refuse("a window short of its tile");

    for (const [enter, leave, what] of [
      ["maximize", "unmaximize", "a maximized window"],
      ["make_fullscreen", "unmake_fullscreen", "a full screen window"],
    ] as const) {
      await s.eval(`${actorOf(right.id)}.meta_window.${enter}(); 0`);
      await atRest(s);
      await refuse(what);
      await s.eval(`${actorOf(right.id)}.meta_window.${leave}(); 0`);
      await atRest(s);
    }
  });
});

test("refusal shake: a refused swap and a refused stack drop", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2] = await openTallBesideTwo(s);
    await s.focus(w1.title);
    await atRest(s);
    const trees = (await s.snapshot()).trees;

    let mark = s.logMark();
    await probe(s, w1.id);
    await s.keys("Super_L", "Shift_L", "l");
    await s.waitForLog(/refused swap right/, mark);
    await atRest(s);
    assertShake(await stopProbe(s));

    mark = s.logMark();
    const middle = (w: WindowState): [number, number] => [
      w.frame.x + Math.floor(w.frame.width / 2),
      w.frame.y + Math.floor(w.frame.height / 2),
    ];
    await s.drag(w1.id, [middle(w1)[0], w1.frame.y + 12], middle(w2), { ctrl: true });
    await s.waitForLog(/refused drop: no room for/, mark);
    await s.waitForLog(/shake test-window/, mark);
    await atRest(s);
    assert.equal(shakesSince(s, mark).length, 1);
    assert.ok(shakesSince(s, mark)[0].includes(w1.title));
    assert.deepEqual((await s.snapshot()).trees, trees);
    assert.equal((await s.window(w1.title)).actor?.translationX, 0);
  });
});

// The shake must still be running when the focus-mode move commits.
test("refusal shake: entering focus mode ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1] = await openTallBesideTwo(s);
    await s.focus(w1.title);
    await atRest(s);
    await watchMove(s, w1.id);
    await s.keySequence(
      [
        ["Super_L", "Shift_L", "l"],
        ["Super_L", "Shift_L", "f"],
      ],
      85,
    );
    await atRest(s);
    assert.deepEqual(await s.eval("shakeMove"), { shook: true, atMove: 0 });
    assert.equal((await s.window(w1.title)).actor?.translationX, 0);
  });
});
