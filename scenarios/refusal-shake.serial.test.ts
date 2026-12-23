// SPDX-License-Identifier: GPL-3.0-or-later

// #205: a change the layout has no room for shakes the window's actor
// briefly, leaving the model and frame alone. Samples are taken per paint, so
// that a restarted shake or an offset left behind cannot hide. Without the
// shake, every test here that expects one fails.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shapeOf, short, treeOn } from "./lib/assert.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn, putOnRight } from "./lib/steps.js";

type Sample = { ms: number; x: number; y: number; border: number | null; bar: number };

const actorOf = (id: number): string =>
  `global.get_window_actors().find(a => Number(a.meta_window.get_id()) === ${id})`;

async function probe(s: Session, id: number): Promise<void> {
  await s.eval(`(() => {
    const actor = ${actorOf(id)};
    const children = global.window_group.get_children();
    const border = children.find(a => a.name === "parquet-focus-border");
    const bar = children.find(a => a.name === "parquet-stack-strip")
      ?.get_children().find(a => a.name === "parquet-stack-bar");
    // How far the bar is drawn from the window, against where it stood at rest.
    const apart = () => bar.get_transformed_position()[0] - actor.get_transformed_position()[0];
    const rest = bar ? apart() : 0;
    const now = () => imports.gi.GLib.get_monotonic_time() / 1000;
    const start = now();
    globalThis.shakeSamples = [];
    globalThis.shakeProbeId = global.stage.connect("after-paint", () => {
      // A maximized or full screen window has no border drawn to follow it.
      shakeSamples.push({ ms: now() - start, x: actor.translation_x, y: actor.translation_y,
        border: border?.visible ? border.translation_x : null, bar: bar ? actor.translation_x + apart() - rest : 0 });
    });
    return 0;
  })()`);
}

async function stopProbe(s: Session): Promise<Sample[]> {
  return s.eval<Sample[]>("global.stage.disconnect(shakeProbeId); shakeSamples");
}

function assertStill(samples: Sample[], why: string): void {
  assert.ok(
    samples.every((p) => p.x === 0),
    why,
  );
}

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

async function atRest(s: Session): Promise<void> {
  await s.settled();
  await s.waitFor(
    () => s.cost(),
    (c) => c.report?.pending === 0,
    { what: "no work armed after shaking" },
  );
}

const shakesSince = (s: Session, mark: number): string[] =>
  s.logSince(mark).filter((l) => /shake test-window/.test(l));

// Runs `action` in the shell while the window is mid-shake, and returns the
// window's offset just before and just after it.
async function interrupt(
  s: Session,
  id: number,
  chord: string[],
  action: string,
): Promise<{ before: number; after: number }> {
  await s.eval(`(() => {
    const actor = ${actorOf(id)};
    const GLib = imports.gi.GLib;
    globalThis.shakeCut = null;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3, () => {
      const before = actor.translation_x;
      if (Math.abs(before) <= 1) return true;
      ${action};
      shakeCut = { before, after: actor.translation_x };
      return false;
    });
    return 0;
  })()`);
  await s.keys(...chord);
  return (await s.waitFor(
    () => s.eval<{ before: number; after: number } | null>("shakeCut"),
    (v) => v !== null,
    { what: "a shake to interrupt" },
  ))!;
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
// Records whether the window shook, and its offset as it is next moved or
// resized.
async function watchMove(s: Session, id: number): Promise<void> {
  await s.eval(`(() => {
    const actor = ${actorOf(id)};
    const w = actor.meta_window;
    globalThis.shakeMove = { shook: false, atMove: null };
    const paint = global.stage.connect("after-paint", () => {
      if (Math.abs(actor.translation_x) > 1) shakeMove.shook = true;
    });
    const moved = () => {
      shakeMove.atMove = actor.translation_x;
      ids.forEach(i => w.disconnect(i));
      global.stage.disconnect(paint);
    };
    const ids = [w.connect("position-changed", moved), w.connect("size-changed", moved)];
    return 0;
  })()`);
}

const UNSTACK = ["Super_L", "Shift_L", "Alt_L", "l"];
const STACK_LEFT = ["Super_L", "Shift_L", "Alt_L", "h"];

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

test("refusal shake: a command with nothing to do stays still", async (t) => {
  await withSession(t, {}, async (s) => {
    const [first] = await openInTurn(s, 1);
    const mark = s.logMark();
    await probe(s, first.id);
    for (const chord of [
      ["Super_L", "Alt_L", "h"],
      ["Super_L", "Control_L", "l"],
      ["Super_L", "Control_L", "j"],
      STACK_LEFT,
    ]) {
      await s.keys(...chord);
      await atRest(s);
    }
    assertStill(await stopProbe(s), "a lone tile has no neighbour and no split");

    s.spawn("1", "0", "1", "--first-index", "2");
    const windows = await s.waitForWindows(2);
    const [left] = await putOnRight(s, windows.find((w) => w.id !== first.id)!.title);
    await s.focus(left.title);
    await atRest(s);
    await probe(s, left.id);
    // Side by side: there is no split a vertical resize could move.
    await s.keys("Super_L", "Control_L", "j");
    await atRest(s);
    assertStill(await stopProbe(s), "no split along that axis");
    assert.equal(shakesSince(s, mark).length, 0);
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

test("refusal shake: a slow client's refused drop shakes once after it is back", async (t) => {
  await withSession(t, {}, async (s) => {
    const [top, bottom] = (await openInTurn(s, 2, ["--min-width", "1200", "--slow-commit", "70"])).sort(
      (a, b) => a.frame.y - b.frame.y,
    );
    await atRest(s);
    const trees = (await s.snapshot()).trees;
    const from: [number, number] = [
      bottom.frame.x + Math.floor(bottom.frame.width / 2),
      bottom.frame.y + Math.floor(bottom.frame.height / 2),
    ];
    const to: [number, number] = [
      top.frame.x + Math.floor(top.frame.width * 0.9),
      top.frame.y + Math.floor(top.frame.height / 2),
    ];
    const mark = s.logMark();
    await s.drag(bottom.id, from, to);
    await s.waitForLog(/refused drop/, mark);
    await s.waitForLog(/shake test-window/, mark);
    await atRest(s);
    const logs = s.logSince(mark);
    const end = logs.findIndex((l) => /drag end: .* -> split-insert/.test(l));
    const shakes = shakesSince(s, mark);
    assert.equal(shakes.length, 1);
    assert.ok(end >= 0 && logs.indexOf(shakes[0]) > end, "the shake follows the drop");
    assert.ok(shakes[0].includes(bottom.title), "only the dragged window shakes");
    assert.deepEqual((await s.snapshot()).trees, trees);
    const back = await s.window(bottom.title);
    assert.deepEqual(back.frame, bottom.frame);
    assert.equal(back.actor?.translationX, 0);
  });
});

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

// w1, too tall for half the screen, beside w2 over w3.
async function openTallBesideTwo(s: Session): Promise<WindowState[]> {
  s.spawn("1", "0", "1", "--min-height", "980");
  await s.waitForWindows(1);
  for (let i = 2; i <= 3; i++) {
    await s.settled();
    s.spawn("1", "0", "1", "--first-index", String(i));
    await s.waitForWindows(i);
  }
  const ws = (await s.settled()).sort((a, b) => a.title.localeCompare(b.title));
  await s.waitFor(
    async () => shapeOf(treeOn(await s.snapshot(), 0), short),
    (v) => v.replace("*", "") === "V(w1, H(w2, w3))",
  );
  return ws;
}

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

test("refusal shake: a grab ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1] = await openTallBesideTwo(s);
    await s.focus(w1.title);
    await atRest(s);
    const { frame } = await s.window(w1.title);
    const [x, y] = [frame.x + 200, frame.y + 12];
    // A press to grab with, before the shake that the grab interrupts.
    await s.pointTo(x, y);
    await s.eval(`const C = imports.gi.Clutter;
      global._testPtr.notify_button(imports.gi.GLib.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.PRESSED);
      0`);
    const offsets = await interrupt(
      s,
      w1.id,
      ["Super_L", "Shift_L", "l"],
      `const C = imports.gi.Clutter, Meta = imports.gi.Meta;
      const sprite = global.stage.get_context().get_backend().get_pointer_sprite(global.stage);
      globalThis.shakeGrabbed = actor.meta_window.begin_grab_op(Meta.GrabOp.MOVING, sprite,
        global.get_current_time(), new imports.gi.Graphene.Point({ x: ${x}, y: ${y} }))`,
    );
    assert.equal(await s.eval("shakeGrabbed"), true, "the grab started");
    assert.equal(offsets.after, 0, "a grab ends the shake at once");
    await s.eval(`const C = imports.gi.Clutter;
      global._testPtr.notify_button(imports.gi.GLib.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED);
      0`);
    await atRest(s);
  });
});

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

test("refusal shake: a refused drop from a monitor with tiling off shakes where it stays", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [first, second] = await openInTurn(s, 2, ["--min-width", "1200"]);
    const home = first.monitor;
    await s.focus(second.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === second.id)!.monitor !== home,
      { what: "the second window to cross over" },
    );
    await s.keys("Shift_L", "Super_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.noTiling?.length === 1,
      { what: "tiling off on the second monitor" },
    );
    await atRest(s);

    const dragged = await s.window(second.title);
    const { frame } = await s.window(first.title);
    const mark = s.logMark();
    await s.drag(
      dragged.id,
      [dragged.frame.x + Math.floor(dragged.frame.width / 2), dragged.frame.y + 10],
      [frame.x + Math.floor(frame.width * 0.95), frame.y + Math.floor(frame.height / 2)],
      { ctrl: true },
    );
    await s.waitForLog(/refused drop/, mark);
    await s.waitForLog(/shake test-window/, mark);
    await atRest(s);
    assert.equal(shakesSince(s, mark).length, 1);
    assert.ok(shakesSince(s, mark)[0].includes(second.title));
    const left = await s.window(second.title);
    assert.equal(left.actor?.translationX, 0);
    assert.ok(!(await s.snapshot()).tiles.some((x) => x.id === second.id), "left floating");
  });
});

test("refusal shake: cycling the stack ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, w2] = (await openInTurn(s, 2, ["--min-width", "1200"])).sort((a, b) =>
      a.title.localeCompare(b.title),
    );
    await s.focus(w2.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      async () => shapeOf(treeOn(await s.snapshot(), 0), short),
      (v) => v === "S(w1, *w2)",
    );
    await atRest(s);
    // The offset as the window is hidden, and at the first paint after.
    await s.eval(`(() => {
      const actor = ${actorOf(w2.id)};
      globalThis.shakeHidden = null;
      const id = actor.connect("notify::visible", () => {
        if (actor.visible) return;
        actor.disconnect(id);
        const before = actor.translation_x;
        const paint = global.stage.connect("after-paint", () => {
          global.stage.disconnect(paint);
          shakeHidden = { shaking: before !== 0, after: actor.translation_x };
        });
      });
      return 0;
    })()`);
    await s.keySequence([UNSTACK, ["Super_L", "bracketright"]], 85);
    await atRest(s);
    assert.deepEqual(await s.eval("shakeHidden"), { shaking: true, after: 0 });
  });
});
