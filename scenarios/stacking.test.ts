// SPDX-License-Identifier: GPL-3.0-or-later

// Stacks: several windows share one tile, one shown at a time, with a tab strip
// along its top. Super+Shift+Alt+H/J/K/L stacks onto a neighbor, Super+] and
// Super+[ cycle, the stack keys take a window out, and a drop in a tile's center
// with Ctrl held stacks. Most cannot fail on a parent without stacks (the
// chords do nothing); the directional focus one is noted there.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shapeOf, short, treeOn } from "./lib/assert.js";
import { toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

async function waitForShape(s: Session, shape: string): Promise<void> {
  await s.waitFor(
    async () => shapeOf(treeOn(await s.snapshot(), 0), short),
    (now) => now === shape,
    { what: `the tree to be ${shape}` },
  );
}

const byTitle = (ws: WindowState[], suffix: string): WindowState => ws.find((w) => w.title.endsWith(suffix))!;

// Every member of a stack sits at the shown one's frame, only that one drawn.
function assertStack(ws: WindowState[], shown: WindowState, hidden: WindowState[]): void {
  const now = (w: WindowState): WindowState => ws.find((x) => x.id === w.id)!;
  assert.ok(now(shown).actor?.visible, `${shown.title} is shown`);
  for (const h of hidden) {
    assert.equal(now(h).actor?.visible, false, `${h.title} is hidden`);
    assert.deepEqual(now(h).frame, now(shown).frame, `${h.title} shares ${shown.title}'s frame`);
  }
}

function inside(inner: Rect, outer: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

test("stacking: the stack keys stack a window onto its neighbor, and Super+] and Super+[ cycle it", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    const [w1, w2] = (await s.waitForWindows(2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.settled();
    await waitForShape(s, "V(w1, w2)");
    const [mon] = await s.monitors();

    await s.focus(w1.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await waitForShape(s, "S(w2, *w1)");
    let ws = await s.settled();
    assertStack(ws, w1, [w2]);
    assert.equal(await s.focusedId(), w1.id, "the stacked window keeps focus");
    // The tile is the whole work area now, its strip along the top.
    const frame = byTitle(ws, "w1").frame;
    assert.ok(frame.width > mon.workArea.width * 0.9, "the stack takes the whole monitor");
    const tabs = await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.length === 2,
      { what: "two stack tabs" },
    );
    for (const tab of tabs) {
      assert.ok(tab.visible, "tab shown");
      assert.ok(tab.rect.y + tab.rect.height <= frame.y, "the strip is above the windows");
      assert.ok(inside(tab.rect, mon.workArea), "the strip is on the work area");
    }
    const [left, right] = [tabs.find((x) => x.id === w2.id)!.rect, tabs.find((x) => x.id === w1.id)!.rect];
    assert.ok(left.x < right.x, "tabs in the stack's order");
    // The tabs share the strip's whole length, the tile's width less the
    // bar's padding (BAR_PADDING_PX in src/model/TabStyle.ts).
    const padding = 3;
    assert.equal(left.x, frame.x + padding, "the first tab starts at the tile's left edge");
    assert.equal(
      right.x + right.width,
      frame.x + frame.width - padding,
      "the last tab ends at its right edge",
    );
    assert.ok(Math.abs(left.width - right.width) <= 1, "the tabs are equally wide");

    await s.keys("Super_L", "bracketright");
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === w2.id,
      { what: "w2 focused" },
    );
    await waitForShape(s, "S(*w2, w1)");
    ws = await s.settled();
    assertStack(ws, w2, [w1]);

    // Wraps around: from the last, the next is the first.
    await s.keys("Super_L", "bracketright");
    await waitForShape(s, "S(w2, *w1)");
    await s.keys("Super_L", "bracketleft");
    await waitForShape(s, "S(*w2, w1)");
    assert.equal(await s.focusedId(), w2.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: focusing a hidden window of a stack shows it, and closing the shown one shows another", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    const [w1, w2, w3] = ws;
    // w1 | (w2 / w3): stack w3 onto w2, then w1 onto that stack.
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await waitForShape(s, "V(w1, S(w2, *w3))");
    await s.focus(w1.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await waitForShape(s, "S(w2, w3, *w1)");

    // Alt+Tab, the dock, an app raising itself: all activate the window.
    await s.focus(w2.title);
    await waitForShape(s, "S(*w2, w3, w1)");
    assertStack(await s.settled(), w2, [w1, w3]);

    // Mutter gives focus to the window used most recently, w1, hidden in the
    // same stack (see docs/mutter.md, "Focus and keyboard grabs"): the stack
    // shows it.
    await s.closeWindow(w2.id);
    await waitForShape(s, "S(w3, *w1)");
    assertStack(await s.settled(), w1, [w3]);
    assert.equal(await s.focusedId(), w1.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: a stack key takes the shown window out at the screen edge", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    const [w1] = (await s.waitForWindows(2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.settled();
    await s.focus(w1.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await waitForShape(s, "S(w2, *w1)");

    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await waitForShape(s, "V(w2, w1)");
    const ws = await s.settled();
    for (const w of ws) assert.ok(w.actor?.visible, `${w.title} shown`);
    assert.deepEqual(await s.stackThumbnails(), [], "no strip without a stack");
    assert.equal(await s.focusedId(), w1.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: a stack key extracts beside its own stack even with a neighbor", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, , w3] = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await waitForShape(s, "V(w1, S(w2, *w3))");
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await waitForShape(s, "V(w1, V(w3, w2))");
    const ws = await s.settled();
    for (const w of ws) assert.ok(w.actor?.visible);
    assert.equal(await s.focusedId(), w3.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: a move key carries the stack round its sibling at an edge", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, w2, w3] = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await waitForShape(s, "V(w1, S(w2, *w3))");
    await s.keys("Super_L", "Alt_L", "j");
    await waitForShape(s, "H(w1, S(w2, *w3))");
    assertStack(await s.settled(), w3, [w2]);
    assert.equal(await s.focusedId(), w3.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: a move key carries the stack beside a non-sibling", async (t) => {
  await withSession(t, {}, async (s) => {
    // V(w1, H(w2, V(w3, w4))) -> V(w1, H(w2, S(w3, *w4))).
    const [, , w3, w4] = (await openInTurn(s, 4)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w4.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await waitForShape(s, "V(w1, H(w2, S(w3, *w4)))");
    await s.keys("Super_L", "Alt_L", "h");
    await waitForShape(s, "V(H(w1, S(w3, *w4)), w2)");
    assertStack(await s.settled(), w4, [w3]);
    assert.equal(await s.focusedId(), w4.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: directional focus from a neighbor lands on the window a stack shows", async (t) => {
  // Without stacks it fails only through the missing keys; the lookup itself sees one
  // frame per tile, the shown window's, by construction (flattenToFrames).
  await withSession(t, {}, async (s) => {
    await s.clearMinimizeBinding();
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    const [w1, w2, w3] = ws;
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await waitForShape(s, "V(w1, S(w2, *w3))");
    await s.focus(w2.title);
    await waitForShape(s, "V(w1, S(*w2, w3))");
    await s.focus(w1.title);
    await s.keys("Super_L", "l");
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === w2.id,
      { what: "the shown window focused" },
    );
    assert.ok((await s.window(w2.title)).actor?.visible);
  });
});

test("stacking: a Ctrl drop in a tile's center stacks the window, a plain drop still swaps, and a floating window stacks too", async (t) => {
  await withSession(t, {}, async (s) => {
    const at = await openInTurn(s, 3);
    const ws = [...at].sort((a, b) => a.title.localeCompare(b.title));
    const [w1, w2, w3] = ws;
    await waitForShape(s, "V(w1, H(w2, w3))");
    const grip = (w: WindowState): [number, number] => {
      const f = at.find((x) => x.id === w.id)!.frame;
      return [f.x + Math.round(f.width / 2), f.y + 12];
    };
    const middle = (w: WindowState): [number, number] => {
      const f = at.find((x) => x.id === w.id)!.frame;
      return [f.x + Math.round(f.width / 2), f.y + Math.round(f.height / 2)];
    };

    // A plain drop on the middle of a tile swaps.
    let mark = s.logMark();
    await s.drag(w1.id, grip(w1), middle(w2));
    await s.waitForLog(/drag end: .* -> swap/, mark);
    await waitForShape(s, "V(w2, H(w1, w3))");
    const swapped = await s.settled();

    // With Ctrl held, the same drop stacks: w2 joins w3's tile.
    mark = s.logMark();
    const f2 = swapped.find((x) => x.id === w2.id)!.frame;
    const f3 = swapped.find((x) => x.id === w3.id)!.frame;
    await s.drag(
      w2.id,
      [f2.x + Math.round(f2.width / 2), f2.y + 12],
      [f3.x + Math.round(f3.width / 2), f3.y + Math.round(f3.height / 2)],
      { ctrl: true },
    );
    await s.waitForLog(/drag end: .* -> stack/, mark);
    await waitForShape(s, "H(w1, S(w3, *w2))");
    const stacked = await s.settled();
    assertStack(stacked, w2, [w3]);
    assert.deepEqual(await checkInvariants(s), []);

    // A floating window drops only with Ctrl held; in a tile's center it
    // stacks.
    await s.focus(w1.title);
    await s.keys("Super_L", "BackSpace");
    await waitForShape(s, "S(w3, *w2)");
    const floated = await s.settled();
    const f1 = floated.find((x) => x.id === w1.id)!.frame;
    const fs = floated.find((x) => x.id === w2.id)!.frame;
    mark = s.logMark();
    await s.drag(
      w1.id,
      [f1.x + Math.round(f1.width / 2), f1.y + 12],
      [fs.x + Math.round(fs.width / 2), fs.y + Math.round(fs.height / 2)],
      { ctrl: true },
    );
    await s.waitForLog(/drag end: .* -> stack/, mark);
    await waitForShape(s, "S(w3, w2, *w1)");
    assertStack(await s.settled(), w1, [w2, w3]);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: hidden windows stay hidden across a workspace switch, and its strip goes and comes with it", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    const [w1, w2] = (await s.waitForWindows(2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.settled();
    await s.focus(w1.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await waitForShape(s, "S(w2, *w1)");
    await s.settled();

    await s.eval("global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time()); 0");
    await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.every((x) => !x.visible),
      { what: "the strip hidden" },
    );
    await s.eval("global.workspace_manager.get_workspace_by_index(0).activate(global.get_current_time()); 0");
    await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.length === 2 && th.every((x) => x.visible),
      { what: "the strip back" },
    );
    assertStack(await s.settled(), w1, [w2]);
  });
});

test("stacking: a stack survives a lock/unlock cycle, its hidden window still hidden", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    const [w1, w2] = (await s.waitForWindows(2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.settled();
    await s.focus(w1.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await waitForShape(s, "S(w2, *w1)");
    await s.settled();

    await s.lock();
    const locked = await s.windows();
    assert.equal(
      locked.find((w) => w.id === w2.id)?.actor?.visible,
      false,
      "the hidden window stays hidden while locked",
    );
    await s.unlock();
    await waitForShape(s, "S(w2, *w1)");
    await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.length === 2 && th.every((x) => x.visible),
      { what: "the strip back" },
    );
    assertStack(await s.settled(), w1, [w2]);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: focus mode with a stack thumbnails its hidden windows too, and disable shows every window", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    const [w1, w2, w3] = ws;
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await waitForShape(s, "V(w1, S(w2, *w3))");
    await s.focus(w1.title);
    await s.settled();

    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    // Every window of the stack is a thumbnail, hidden itself, and no stack
    // strip is drawn over focus mode.
    const thumbs = (await s.thumbnails()).map((th) => th.id).sort();
    assert.deepEqual(thumbs, [w2.id, w3.id].sort());
    assert.equal((await s.window(w2.title)).actor?.visible, false, "the hidden window stays hidden");
    assert.deepEqual(await s.stackThumbnails(), [], "no stack strip in focus mode");

    await toggle(s);
    await waitForMode(s, false);
    await waitForShape(s, "V(w1, S(w2, *w3))");
    assertStack(await s.settled(), w3, [w2]);
    await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.length === 2,
      { what: "the strip back" },
    );

    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(
      () => s.extensionState(),
      (st) => st !== 1,
      { what: "the extension disabled" },
    );
    for (const w of await s.settled()) assert.ok(w.actor?.visible, `${w.title} shown after disable`);
    assert.deepEqual(await s.stackThumbnails(), [], "no strip after disable");
  });
});

// Cycling a stack whose window focus mode centers: a relayout that runs before
// focus mode knows of the new window would center another window for a
// moment, make the new one a thumbnail and promote it back, rebuilding the
// other window's thumbnail on the way.
test("stacking: cycling a stack in focus mode centers the next window straight away", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    const [w1, w2, w3] = ws;
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await waitForShape(s, "V(w1, S(w2, *w3))");
    // w1 used after w2, so a relayout that lost the centered window would
    // pick w1 for it.
    await s.focus(w1.title);
    await s.focus(w3.title);
    await s.settled();
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    assert.deepEqual(
      (await s.thumbnails()).map((th) => th.id).sort(),
      [w1.id, w2.id].sort(),
      "w1 and the stack's hidden w2 are the thumbnails",
    );

    await s.keys("Super_L", "bracketright");
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === w2.id,
      { what: "w2 focused" },
    );
    await waitForCentered(s, w2.id);
    await s.settled();
    assert.deepEqual(
      (await s.thumbnails()).map((th) => th.id).sort(),
      [w1.id, w3.id].sort(),
      "w3 swapped into w2's slot",
    );
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// Stacking a window onto a tile narrower than its minimum width must refit the
// splits as a move does, or be refused: the window would take the tile anyway,
// and, refusing it, be drawn over its neighbor.
test("stacking: stacking a window onto a tile too small for it makes room for it", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3, [], ["--min-width", "1200"])).sort((a, b) =>
      a.title.localeCompare(b.title),
    );
    const [w1, , w3] = ws;
    await s.focus(w3.title);
    const mark = s.logMark();
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await s.waitForLog(/joins .* stack|refused stack/, mark);
    const after = await s.settled();
    const f3 = after.find((w) => w.id === w3.id)!.frame;
    const f1 = after.find((w) => w.id === w1.id)!.frame;
    assert.ok(f3.width >= 1200, `w3 keeps its minimum width: ${f3.width}`);
    assert.deepEqual(
      await checkInvariants(s),
      [],
      `no window drawn over another (w1 ${JSON.stringify(f1)}, w3 ${JSON.stringify(f3)})`,
    );
  });
});

// The refusal, and its undo: a window whose frame is 1019px tall at least
// (a 980px minimum for the client) cannot join a stack on a 1032px work
// area, since the bar takes about 42px of it. The
// command does nothing: both windows stay where they were.
test("stacking: stacking is refused, with nothing changed, when the window cannot fit under the bar", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "300", "1", "--min-height", "980");
    const ws = (await s.waitForWindows(2)).sort((a, b) => a.title.localeCompare(b.title));
    const before = await s.settled();
    const [, w2] = ws;
    const shape = await s.snapshot().then((snap) => shapeOf(treeOn(snap, 0), short));
    await s.focus(w2.title);
    const mark = s.logMark();
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await s.waitForLog(/joins .* stack|refused stack/, mark);
    assert.ok(
      s.logSince(mark).some((l) => /refused stack left/.test(l)),
      "the stack was refused",
    );
    await waitForShape(s, shape);
    const after = await s.settled();
    for (const w of before) {
      assert.deepEqual(after.find((x) => x.id === w.id)?.frame, w.frame, `${w.title} did not move`);
    }
    assert.deepEqual(await s.stackThumbnails(), [], "no stack bar");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// Float and un-float are a round trip, for a stack's window too: it goes back
// into the stack, not beside it, split from its neighbor.
test("stacking: floating a stack's window and un-floating it puts it back in its stack", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    const [, w2, w3] = ws;
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await waitForShape(s, "V(w1, S(w2, *w3))");
    const before = await s.settled();

    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.floating.some((f) => f.id === w3.id),
      { what: "w3 floating" },
    );
    await waitForShape(s, "V(w1, w2)");
    await s.settled();
    await s.focus(w3.title);
    await s.keys("Super_L", "BackSpace");
    await waitForShape(s, "V(w1, S(w2, *w3))");
    const after = await s.settled();
    assertStack(after, w3, [w2]);
    assert.deepEqual(
      after.find((w) => w.id === w3.id)?.frame,
      before.find((w) => w.id === w3.id)?.frame,
      "w3 back at its frame",
    );
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// A stack's shown window starts below its strip, a strip and a gap inside
// its tile. A drag of its top edge must set the split from the tile's top, not
// the window's, or on release the window jumps back down by the strip.
test("stacking: dragging a stack's top edge leaves its window where the pointer left it", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 4)).sort((a, b) => a.title.localeCompare(b.title));
    const [, , , w4] = ws;
    await waitForShape(s, "V(w1, H(w2, V(w3, w4)))");
    await s.focus(w4.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await waitForShape(s, "V(w1, H(w2, S(w3, *w4)))");
    const before = byTitle(await s.settled(), "w4").frame;

    const from: [number, number] = [before.x + Math.round(before.width / 2), before.y - 1];
    const to: [number, number] = [from[0], from[1] - 150];
    const mark = s.logMark();
    await s.drag(w4.id, from, to, { op: "RESIZING_N" });
    await s.waitForLog(/resize end/, mark);
    const after = await s.settled();
    const top = byTitle(after, "w4").frame.y;
    assert.ok(
      Math.abs(top - (before.y - 150)) <= 12,
      `the window's top edge stays near the pointer: ${top}, expected about ${before.y - 150}`,
    );
    assert.ok(
      byTitle(after, "w2").frame.y + byTitle(after, "w2").frame.height < top - 28,
      "the window above gave way to the strip too",
    );
    assertStack(after, byTitle(after, "w4"), [byTitle(after, "w3")]);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: a stack's tile keeps room for its tab bar above a window's minimum height", async (t) => {
  await withSession(t, {}, async (s) => {
    // w4 cannot be under 400px tall. Stacked, its tile needs 400px plus the
    // bar: without counting the bar, w2 grows until w4 is asked for less
    // than its minimum, and w4, refusing, runs off the bottom of the monitor.
    const ws = (await openInTurn(s, 4, [], ["--min-height", "400"])).sort((a, b) =>
      a.title.localeCompare(b.title),
    );
    const [, w2, , w4] = ws;
    await waitForShape(s, "V(w1, H(w2, V(w3, w4)))");
    await s.focus(w4.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await waitForShape(s, "V(w1, H(w2, S(w3, *w4)))");
    const frameOf = (at: WindowState[], w: WindowState): Rect => at.find((x) => x.id === w.id)!.frame;
    const stacked = frameOf(await s.settled(), w2);
    const [mon] = await s.monitors();

    await s.focus(w2.title);
    for (let i = 0; i < 12; i++) await s.keys("Super_L", "Control_L", "j");
    const after = await s.settled();
    const f4 = frameOf(after, w4),
      f2 = frameOf(after, w2);
    assert.ok(f2.height > stacked.height, `w2 grew: ${stacked.height} -> ${f2.height}`);
    assert.ok(f4.height >= 400, `w4 keeps its minimum height: ${f4.height}`);
    assert.ok(
      f4.y + f4.height <= mon.workArea.y + mon.workArea.height,
      `w4 stays on the work area: bottom ${f4.y + f4.height}, work area ends at ${mon.workArea.y + mon.workArea.height}`,
    );
    const tabs = await s.stackThumbnails();
    for (const tab of tabs.filter((x) => x.visible)) {
      assert.ok(tab.rect.y >= f2.y + f2.height, "the tab bar stays below w2");
      assert.ok(tab.rect.y + tab.rect.height <= f4.y, "the tab bar stays above w4");
    }
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// One wheel notch (UP, DOWN) or sideways scroll (LEFT, RIGHT) at (x, y).
async function scroll(
  s: Session,
  x: number,
  y: number,
  direction: "UP" | "DOWN" | "LEFT" | "RIGHT",
): Promise<void> {
  await s.pointTo(x, y);
  await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
    global._testPtr.notify_discrete_scroll(G.get_monotonic_time(), C.ScrollDirection.${direction}, C.ScrollSource.WHEEL);
    0`);
}

// The label of an overflow mark, "" when it is hidden.
function markLabel(s: Session, which: "before" | "after"): Promise<string> {
  return s.eval<string>(`const all = (a) => [a, ...a.get_children().flatMap(all)];
    const m = all(global.window_group).find((a) => a.get_name() === "parquet-mark:${which}");
    m && m.visible ? m.label : ""`);
}

test("stacking: a stack's tabs past their minimum width scroll, wheel and sideways, and a click shows a window", async (t) => {
  await withSession(t, { flags: ["size=640x480"] }, async (s) => {
    const ws = (await openInTurn(s, 4)).sort((a, b) => a.title.localeCompare(b.title));
    const [w1, w2, w3] = ws;
    let now = await s.settled();
    // w2 then w3 dropped with Ctrl on the middle of w1, which keeps the left
    // half: three windows in a tile too narrow for three tabs.
    for (const w of [w2, w3]) {
      const from = byTitle(now, w.title.slice(-2)).frame;
      const to = byTitle(now, "w1").frame;
      const mark = s.logMark();
      await s.drag(
        w.id,
        [from.x + Math.round(from.width / 2), from.y + 12],
        [to.x + Math.round(to.width / 2), to.y + Math.round(to.height / 2)],
        { ctrl: true },
      );
      await s.waitForLog(/drag end: .* -> stack/, mark);
      now = await s.settled();
    }
    const stack = (): Promise<string> => s.snapshot().then((snap) => shapeOf(treeOn(snap, 0), short));
    await s.waitFor(stack, (x) => x.includes("S(w1, w2, *w3)"), { what: "w1, w2 and w3 stacked, w3 shown" });

    // One tab fits, the shown window's, with the other two counted before it.
    const one = await s.waitFor(
      () => s.stackThumbnails(),
      (x) => x.length === 1,
      { what: "a single tab" },
    );
    assert.equal(one[0].id, w3.id, "the shown window's tab is in sight");
    assert.equal(await markLabel(s, "before"), "+2");
    assert.equal(await markLabel(s, "after"), "");
    const [x, y] = [
      one[0].rect.x + Math.round(one[0].rect.width / 2),
      one[0].rect.y + Math.round(one[0].rect.height / 2),
    ];
    // The only tab left: one fading out after a scroll is still on the stage
    // for a moment, and takes no clicks.
    const inSight = (id: number) => async (): Promise<boolean> => {
      const tabs = await s.stackThumbnails();
      return tabs.length === 1 && tabs[0].id === id;
    };

    // A wheel notch up scrolls back one, a sideways scroll left one more.
    await scroll(s, x, y, "UP");
    await s.waitFor(inSight(w2.id), Boolean, { what: "w2's tab scrolled into sight" });
    await scroll(s, x, y, "LEFT");
    await s.waitFor(inSight(w1.id), Boolean, { what: "w1's tab scrolled into sight" });
    assert.equal(await markLabel(s, "before"), "");
    assert.equal(await markLabel(s, "after"), "+2");
    await scroll(s, x, y, "RIGHT");
    await s.waitFor(inSight(w2.id), Boolean, { what: "w2's tab back in sight" });

    // Clicking a tab shows its window; scrolling did not.
    assert.ok((await stack()).includes("S(w1, w2, *w3)"), "scrolling changed nothing shown");
    await s.click(x, y);
    await s.waitFor(stack, (shape) => shape.includes("S(w1, *w2, w3)"), { what: "w2 shown" });
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === w2.id,
      { what: "w2 focused" },
    );
    assertStack(await s.settled(), byTitle(await s.settled(), "w2"), [
      byTitle(now, "w1"),
      byTitle(now, "w3"),
    ]);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("stacking: a new tab bar height applies to a stack at once", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    const [w1] = (await s.waitForWindows(2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.settled();
    await s.focus(w1.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await waitForShape(s, "S(w2, *w1)");
    await s.settled();
    const [tab] = await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.length === 2,
      { what: "two stack tabs" },
    );
    const before = byTitle(await s.settled(), "w1").frame;

    await s.setSetting("stack-tab-height", "i", 48);
    await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.length === 2 && th[0].rect.height > tab.rect.height,
      {
        what: `tabs taller than ${tab.rect.height}px`,
        timeoutMs: 4000,
      },
    );
    const after = byTitle(await s.settled(), "w1").frame;
    assert.ok(after.y > before.y && after.height < before.height, "the windows moved down to make room");
  });
});
