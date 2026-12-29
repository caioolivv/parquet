// SPDX-License-Identifier: GPL-3.0-or-later

// A window whose client's maximum size is smaller than its tile keeps the
// tile and sits in the middle of it (#109). Stacks: max-size-stack.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertCommittedInTime, rect, tileFor } from "./lib/assert.js";
import { toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { assertCentered, byName, LIMITED, relayoutInPlace, SLOW } from "./lib/max-size.js";
import { type Rect, withSession } from "./lib/session.js";
import { closeAndSettle, openInTurn } from "./lib/steps.js";
import { movesAwayFromTarget, parseTrace } from "./lib/trace.js";

test("max size: a window that cannot fill its tile is centered as it and its neighbors open and close", async (t) => {
  await withSession(t, {}, async (s) => {
    let ws = await openInTurn(s, 1, ["--fixed"]);
    const id = ws[0].id;
    await assertCentered(s, ws[0], "alone");

    s.spawn("1", "0", "1", "--first-index", "2");
    await s.waitForWindows(2);
    ws = await s.settled();
    await assertCentered(s, byName(ws, "w1"), "beside another");
    const before = ws.map((w) => rect(w.frame));
    await relayoutInPlace(s);
    assert.deepEqual(
      (await s.windows()).map((w) => rect(w.frame)),
      before,
      "a second relayout moves nothing",
    );

    await s.focus(byName(ws, "w1").title);
    const ring = await s.waitFor(
      () =>
        s.eval<Rect>(`(() => {
          const e = global.window_group.get_children().find(c => c.name === "parquet-focus-border")
            .get_first_child().get_transformed_extents();
          return { x: e.get_x(), y: e.get_y(), width: e.get_width(), height: e.get_height() };
        })()`),
      (r) => r.width > 0,
      { what: "the focus border" },
    );
    const { frame } = byName(ws, "w1");
    const rim = frame.x - ring.x;
    assert.ok(Math.abs(rim) <= 6, `the border is around the window: ${rect(ring)}, ${rect(frame)}`);
    assert.ok(Math.abs(ring.width - frame.width - 2 * rim) <= 1, "and as wide as it");

    await closeAndSettle(s, byName(ws, "w2").id);
    const [left] = await s.settled();
    assert.equal(left.id, id);
    await assertCentered(s, left, "alone again");
  });
});

test("max size: a window limited on one axis fills its tile on the other", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 1, ["--max-size", "500x0"]);
    const room = await assertCentered(s, ws[0], "limited in width");
    assert.ok(ws[0].frame.width < 600, `limited in width: ${rect(ws[0].frame)}`);
    assert.equal(ws[0].frame.height, room.height, "as tall as its tile");
  });
});

for (const [client, flags] of [
  ["a window", LIMITED],
  ["a slow window", [...LIMITED, ...SLOW]],
] as const) {
  test(`max size: ${client} is never drawn off the middle of its tile as it opens`, async (t) => {
    await withSession(t, {}, async (s) => {
      await openInTurn(s, 1);
      // Held back until its client has answered, its surface is what is hidden.
      await s.eval(`globalThis.__parquetOpen = [];
        globalThis.__parquetOpenId = global.stage.connect("after-paint", () => {
          const a = global.get_window_actors().find(a => / w2 /.test(a.meta_window.get_title() ?? ""));
          if (!a || !a.is_mapped() || a.opacity === 0 || a.get_first_child().opacity === 0) return;
          const f = a.meta_window.get_frame_rect();
          __parquetOpen.push({ x: f.x + a.translation_x, y: f.y + a.translation_y,
            width: f.width, height: f.height });
        }); 0`);
      // Smaller than its maximum, so that it has a resize to answer.
      s.spawn("1", "0", "1", "--first-index", "2", "--size", "300x200", ...flags);
      await s.waitForWindows(2);
      const w = byName(await s.settled(), "w2");
      const seen = await s.eval<Rect[]>("global.stage.disconnect(__parquetOpenId); __parquetOpen");
      await assertCentered(s, w, "opened");
      assert.ok(seen.length > 3, "it was seen opening");
      assert.deepEqual([...new Set(seen.map(rect))], [rect(w.frame)], "only ever at its place");
    });
  });

  test(`max size: ${client} moves from the middle of one tile to the middle of the next`, async (t) => {
    await withSession(t, {}, async (s) => {
      let ws = await openInTurn(s, 2, [], [...flags]);
      const w = byName(ws, "w2");
      await assertCentered(s, w, "before");
      await s.focus(w.title);
      const mark = s.logMark();
      await s.traceStart();
      await s.keys("Super_L", "Shift_L", w.frame.x > 900 ? "h" : "l");
      await s.waitFor(
        () => s.window(w.title),
        (x) => x.frame.x !== w.frame.x,
        { what: "the move" },
      );
      ws = await s.settled();
      const lines = await s.traceStop();
      const after = byName(ws, "w2");
      await assertCentered(s, after, "after");
      assert.deepEqual(movesAwayFromTarget(lines), [], "drawn only toward its new place");
      const drawn = parseTrace(lines)
        .filter((e) => e.id === w.id && e.layer === "actor" && e.opacity > 0)
        .map((e) => e.at ?? e.drawn);
      const [low, high] = [w.frame.x, after.frame.x].sort((a, b) => a - b);
      assert.ok(drawn.filter((r) => r.x > low + 4 && r.x < high - 4).length >= 3, "seen on its way");
      const off = drawn.filter((r) => r.x < low - 4 || r.x > high + 4 || Math.abs(r.y - w.frame.y) > 4);
      assert.deepEqual(off.map(rect), [], `never off the way from ${rect(w.frame)} to ${rect(after.frame)}`);
      assertCommittedInTime(s.tilingLog(mark));
    });
  });
}

test("max size: a resize from the keyboard keeps the window centered", async (t) => {
  await withSession(t, {}, async (s) => {
    let ws = await openInTurn(s, 2, [], LIMITED);
    await s.focus(byName(ws, "w2").title);
    let room = await assertCentered(s, byName(ws, "w2"), "before");
    for (const key of ["l", "l", "h"]) {
      await s.keys("Super_L", "Control_L", key);
      ws = await s.settled();
      const next = await assertCentered(s, byName(ws, "w2"), `after ${key}`);
      assert.notEqual(next.width, room.width, "the tile was resized");
      room = next;
    }
  });
});

test("max size: dragging the window's edge moves the split by as much, from where it was", async (t) => {
  await withSession(t, {}, async (s) => {
    let ws = await openInTurn(s, 2, [], LIMITED);
    const w = byName(ws, "w2");
    const room = await assertCentered(s, w, "before");
    const onRight = room.x > 900;
    // The edge next to the split, pushed into the window.
    const edge = onRight ? w.frame.x : w.frame.x + w.frame.width - 1;
    const y = w.frame.y + 200;
    const by = onRight ? 80 : -80;
    const mark = s.logMark();
    await s.eval(`globalThis.__parquetSplit = [];
      globalThis.__parquetSplitId = global.stage.connect("after-paint", () => {
        const w1 = global.get_window_actors().find(a => / w1$/.test(a.meta_window.get_title())).meta_window;
        const f = w1.get_frame_rect();
        __parquetSplit.push(${onRight} ? f.x + f.width : f.x);
      }); 0`);
    await s.drag(w.id, [edge, y], [edge + by, y], { op: onRight ? "RESIZING_W" : "RESIZING_E" });
    await s.waitForLog(/resize end/, mark);
    ws = await s.settled();
    const splits = await s.eval<number[]>("global.stage.disconnect(__parquetSplitId); __parquetSplit");
    const w1 = byName(ws, "w1");
    const end = onRight ? w1.frame.x + w1.frame.width : w1.frame.x;
    assert.ok(
      Math.abs(end - splits[0] - by) <= 10,
      `the split went from ${splits[0]} to ${end}, not by ${by}`,
    );
    for (const at of splits) {
      assert.ok((at - splits[0]) * Math.sign(by) >= -2, `the split went the other way: ${splits.join(" ")}`);
      assert.ok(Math.abs(at - splits[0]) <= Math.abs(by) + 10, `the split jumped: ${splits.join(" ")}`);
    }
    await assertCentered(s, byName(ws, "w2"), "after");
  });
});

// GTK 3 declares a larger maximum while maximized, as it then has no shadow, so
// the place to restore to is worked out from the wrong one: like any maximum
// that changes later, it counts from the next relayout.
test("max size: a window maximized and restored moves the split from where it is, and is centered again at the next relayout", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2, [], LIMITED);
    const w = byName(ws, "w2");
    await assertCentered(s, w, "before");
    for (const on of [true, false]) {
      await s.eval(`global.get_window_actors().map(a => a.meta_window)
        .find(w => Number(w.get_id()) === ${w.id}).${on ? "maximize" : "unmaximize"}(); 0`);
      await s.waitFor(
        () => s.window(w.title),
        (x) => x.maximized === on,
        { what: on ? "the maximize" : "the restore" },
      );
      await s.settled();
    }
    // Mostly not in the middle yet, by when the client answered; its edge moves
    // the split from where it is either way.
    const off = await s.window(w.title);
    const split = async (): Promise<number> => (await s.window("test-window r1 w1")).frame.width;
    const before = await split();
    const y = off.frame.y + 200;
    const mark = s.logMark();
    await s.drag(w.id, [off.frame.x, y], [off.frame.x + 80, y], { op: "RESIZING_W" });
    await s.waitForLog(/resize end/, mark);
    await s.settled();
    const by = (await split()) - before;
    assert.ok(Math.abs(by - 80) <= 5, `the split moved by ${by}, not by 80`);
    await assertCentered(s, await s.window(w.title), "after the drag");
  });
});

test("max size: focus mode centers the window in its place, and the tile takes it back", async (t) => {
  await withSession(t, {}, async (s) => {
    let ws = await openInTurn(s, 2, [], LIMITED);
    const w = byName(ws, "w2");
    await s.focus(w.title);
    await toggle(s);
    await waitForMode(s, true);
    await waitForCentered(s, w.id);
    ws = await s.settled();
    await assertCentered(s, byName(ws, "w2"), "in focus mode");
    await s.focus(byName(ws, "w1").title);
    await waitForCentered(s, byName(ws, "w1").id);
    await s.settled();
    await s.focus(w.title);
    await waitForCentered(s, w.id);
    await assertCentered(s, byName(await s.settled(), "w2"), "centered again");
    await toggle(s);
    await waitForMode(s, false);
    ws = await s.settled();
    assert.equal(rect(byName(ws, "w2").frame), rect(w.frame), "back in the middle of its tile");
  });
});

test("max size: the overview, another workspace and a float leave the window centered", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2, [], LIMITED);
    const w = byName(ws, "w2");
    await assertCentered(s, w, "before");
    const inPlace = async (what: string): Promise<void> => {
      await s.settled();
      assert.equal(rect((await s.window(w.title)).frame), rect(w.frame), what);
    };

    const overview = (open: boolean): Promise<unknown> =>
      s.waitFor(
        () => s.eval<boolean[]>("[Main.overview.visible, Main.overview.animationInProgress]"),
        ([visible, moving]) => visible === open && !moving,
        { what: `the overview ${open ? "open" : "closed"}` },
      );
    await s.eval("Main.overview.show(); 0");
    await overview(true);
    await s.eval("Main.overview.hide(); 0");
    await overview(false);
    await inPlace("after the overview");

    for (const index of [1, 0]) {
      await s.eval(
        `global.workspace_manager.get_workspace_by_index(${index}).activate(global.get_current_time()); 0`,
      );
      await s.waitFor(
        () => s.eval<number>("global.workspace_manager.get_active_workspace_index()"),
        (i) => i === index,
        { what: `workspace ${index + 1}` },
      );
      await s.settled();
    }
    await inPlace("after another workspace");

    await s.focus(w.title);
    for (const floating of [true, false]) {
      await s.keys("Super_L", "BackSpace");
      await s.waitFor(
        async () => tileFor(await s.snapshot(), w.id) === undefined,
        (now) => now === floating,
        { what: floating ? "the float" : "the tile" },
      );
      await s.settled();
    }
    await inPlace("floated and back");
  });
});
