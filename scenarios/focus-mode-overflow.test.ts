// SPDX-License-Identifier: GPL-3.0-or-later

// A strip with more windows than fit stops shrinking its thumbnails at half
// the thumbnail size, shows as many as fit and counts the rest in "+N" marks.
// The wheel and the keyboard selection scroll it, and a window out of sight is
// still promoted by focusing it (Alt+Tab, the dock). Fails if the thumbnails
// keep shrinking.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertFocusMode, center, selectedId, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { type Session, UUID, withSession } from "./lib/session.js";

// Half the thumbnail size the scenarios set (200px).
const FLOOR = 100;

async function strip(s: Session): Promise<number[]> {
  return (await s.snapshot()).focusMode![0].thumbnails.map((t) => t.id);
}

// The thumbnails drawn, first slot first.
async function shown(s: Session): Promise<number[]> {
  const order = await strip(s);
  return (await s.thumbnails()).map((t) => t.id).sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

// The "+N" marks' labels, empty when hidden.
function marks(s: Session): Promise<{ before: string; after: string }> {
  return s.eval(`(() => {
    const label = (which) => {
      const m = global.window_group.get_children().find(c => c.name === "parquet-mark:" + which);
      return m && m.visible ? m.label : "";
    };
    return { before: label("before"), after: label("after") };
  })()`);
}

// The thumbnails that take themselves for hovered.
function hovered(s: Session): Promise<number[]> {
  return s.eval(`global.window_group.get_children()
    .filter(c => (c.name ?? "").startsWith("parquet-thumb:") && c.hover)
    .map(c => Number(c.name.split(":")[1]))`);
}

async function first(s: Session): Promise<number> {
  return s.eval(
    `[...Main.extensionManager.lookup("${UUID}").stateObj.coordinator.focusMode.states.values()][0].first`,
  );
}

// One wheel notch at (x, y), from the virtual pointer.
async function wheel(s: Session, x: number, y: number, direction: "UP" | "DOWN"): Promise<void> {
  await s.pointTo(x, y);
  await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
    global._testPtr.notify_discrete_scroll(G.get_monotonic_time(), C.ScrollDirection.${direction}, C.ScrollSource.WHEEL);
    0`);
}

test("focus mode: a strip that does not fit stops shrinking, and scrolls", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setSetting("focus-mode-thumbnail-size", "i", 200);
    s.spawn("14", "100", "1");
    await s.waitForWindows(14);
    // Fourteen windows do not fit their tiles at their minimum size, so the
    // tiling's own invariants do not hold here: leaving the mode is checked
    // against where the windows were before it instead.
    const ws = await s.settled();
    await s.clearMinimizeBinding();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    const entering = await assertFocusMode(s, ws[0].id);
    for (const w of entering.filter((w) => w.id !== ws[0].id))
      assert.deepEqual(w.frame, ws.find((x) => x.id === w.id)!.frame, `${w.title} keeps its frame`);

    // Thumbnails no smaller than the floor, as many as fit, the rest counted.
    const order = await strip(s);
    assert.equal(order.length, 13);
    const thumbs = await s.thumbnails();
    for (const th of thumbs)
      assert.ok(th.rect.width >= FLOOR - 1, `thumbnail ${th.id} is ${th.rect.width}px`);
    const capacity = thumbs.length;
    assert.ok(capacity > 1 && capacity < 13, `${capacity} of 13 shown`);
    assert.deepEqual(await shown(s), order.slice(0, capacity), "the strip starts at its first slot");
    assert.deepEqual(await marks(s), { before: "", after: `+${13 - capacity}` });
    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (v) => v,
      { what: "the overview to open" },
    );
    await s.eval("Main.overview.hide(); 0");
    await s.waitFor(
      () => s.eval<boolean>("!Main.overview.visible && !Main.overview.animationInProgress"),
      (v) => v,
      { what: "the overview to close" },
    );
    await s.settled();
    assert.deepEqual(await shown(s), order.slice(0, capacity), "the overview preserves the visible slots");
    assert.deepEqual(await marks(s), { before: "", after: `+${13 - capacity}` });
    assert.ok(
      await s.eval<boolean>(
        'global.window_group.get_children().some(c => c.name === "parquet-mark:after" && c.is_mapped() && c.opacity === 255 && c.reactive)',
      ),
    );

    // A wheel notch down over the strip scrolls it one thumbnail along, and
    // back up again.
    const [x, y] = center(thumbs[0].rect);
    await wheel(s, x, y, "DOWN");
    await s.waitFor(
      () => shown(s),
      (ids) => ids.join() === order.slice(1, 1 + capacity).join(),
      {
        what: "the strip scrolled one along",
      },
    );
    assert.deepEqual(await marks(s), { before: "+1", after: `+${12 - capacity}` });
    const scrolled = await assertFocusMode(s, ws[0].id);
    for (const w of scrolled)
      assert.deepEqual(
        w.frame,
        entering.find((x) => x.id === w.id)!.frame,
        `${w.title} keeps its frame on scroll`,
      );
    // The highlight stays under the pointer: on the thumbnail that slid
    // there, not on the one that slid away.
    await s.waitFor(
      () => hovered(s),
      (ids) => ids.join() === String(order[1]),
      {
        what: "only the thumbnail under the pointer highlighted",
      },
    );
    await wheel(s, x, y, "UP");
    await s.waitFor(
      () => shown(s),
      (ids) => ids.join() === order.slice(0, capacity).join(),
      {
        what: "the strip scrolled back",
      },
    );

    // The selection walks past the last thumbnail shown, scrolling the strip
    // to keep it in sight.
    await s.keys("Super_L", "l");
    const start = await s.waitFor(
      () => selectedId(s),
      (id) => typeof id === "number",
      { what: "a selection" },
    );
    for (let i = order.indexOf(start as number) + 1; i <= capacity; i += 1) {
      await s.keys("Super_L", "j");
      await s.waitFor(
        () => selectedId(s),
        (id) => id === order[i],
        { what: `slot ${i} selected` },
      );
    }
    await s.waitFor(
      () => shown(s),
      (ids) => ids.includes(order[capacity]),
      { what: "the selection scrolled into sight" },
    );
    // During the selection, a scroll away from the strip does nothing, and
    // one over it scrolls it, the selection going to the thumbnail arriving
    // under the pointer.
    const before = await first(s);
    const selectedNow = await selectedId(s);
    await wheel(s, 600, 500, "UP");
    await s.waitFor(
      () => selectedId(s),
      (id) => id === selectedNow,
      { what: "the selection unchanged" },
    );
    assert.equal(await first(s), before, "a scroll away from the strip does not scroll it");
    await wheel(s, x, y, "UP");
    await s.waitFor(
      () => first(s),
      (f) => f === before - 1,
      { what: "the strip scrolled back one" },
    );
    await s.waitFor(
      () => selectedId(s),
      (id) => id === order[before - 1],
      {
        what: "the thumbnail under the pointer selected",
      },
    );
    await s.keys("Escape");
    await s.waitFor(
      () => selectedId(s),
      (id) => id === null,
      { what: "no selection" },
    );

    // A window out of sight, focused as Alt+Tab would, is promoted, and the
    // window it replaces takes its slot, in sight.
    const hidden = order[12];
    assert.ok(!(await shown(s)).includes(hidden), "the last window is out of sight");
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${hidden}).activate(global.get_current_time()); 0`);
    await waitForCentered(s, hidden);
    await assertFocusMode(s, hidden);
    const after = await strip(s);
    assert.equal(after[12], ws[0].id, "the window replaced takes the promoted one's slot");
    assert.ok((await shown(s)).includes(ws[0].id), "and is in sight");

    // Leaving the mode shows every window again where it was, those never
    // scrolled into sight included.
    await toggle(s);
    await waitForMode(s, false);
    const final = await s.settled();
    for (const w of final) {
      assert.ok(w.actor?.visible && w.actor.opacity === 255, `${w.title} shown`);
      const before = ws.find((x) => x.id === w.id)!;
      assert.deepEqual(w.frame, before.frame, `${w.title} back where it was`);
    }
  });
});

// A window out of sight that maximizes is promoted and keeps its maximized
// frame, so it is never placed at the centered frame. Its promotion must not
// leave pending the reveal it would have had there: the next placement would
// take it up, and un-maximizing would hold the window hidden until it
// redrew, under the un-maximize transition.
test("focus mode: a window out of sight that maximizes is not hidden when it un-maximizes", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setSetting("focus-mode-thumbnail-size", "i", 200);
    s.spawn("14", "100", "1");
    await s.waitForWindows(14);
    const ws = await s.settled();
    await s.clearMinimizeBinding();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);

    const order = await strip(s);
    const parked = order[order.length - 1];
    assert.ok(!(await shown(s)).includes(parked), "the last window is out of sight");
    const title = ws.find((w) => w.id === parked)!.title;
    const call = (method: string): Promise<unknown> =>
      s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${parked}).${method}(); 0`);
    await call("maximize");
    await waitForCentered(s, parked);
    await s.waitFor(
      () => s.window(title),
      (w) => w.maximized,
      { what: `${title} maximized` },
    );
    await s.settled();

    const mark = s.logMark();
    await call("unmaximize");
    await s.waitFor(
      () => s.window(title),
      (w) => !w.maximized,
      { what: `${title} un-maximized` },
    );
    await s.settled();
    const held = s.tilingLog(mark).filter((l) => l.includes(`holding ${title} hidden`));
    assert.deepEqual(held, [], `${title} is not held hidden as it un-maximizes`);
    await assertFocusMode(s, parked);
  });
});
