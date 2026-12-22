// SPDX-License-Identifier: GPL-3.0-or-later

// A window released by a never-tile rule leaves the layout as if it had been
// floated by hand (#180): centered at its own size, animated on the way, and
// on top, though it may not have the focus. Serial: it traces every paint.

import assert from "node:assert/strict";
import { test } from "node:test";

import { centered, NATURAL, rect } from "./lib/assert.js";
import { toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { parseTrace } from "./lib/trace.js";

const SPEEDS = [
  { client: "a window", flags: [] },
  { client: "a slow client's window", flags: ["--slow-commit", "90"] },
];

async function setRules(s: Session, ...titles: string[]): Promise<void> {
  await s.setSetting(
    "blacklist-wm-classes",
    "as",
    titles.map((title) => `gjs:${title}`),
  );
}

// Adds a rule for `w` and waits until it is out of the layout.
async function release(s: Session, w: WindowState): Promise<void> {
  await setRules(s, w.title);
  await s.waitFor(
    () => s.snapshot(),
    (sn) => !sn.tiles.some((tile) => tile.id === w.id),
    { what: `${w.title} released` },
  );
  await s.settled();
}

// Every window but the released one, which the layout no longer places.
async function assertRestInvariant(s: Session, released: WindowState): Promise<void> {
  const others = (await checkInvariants(s)).filter((v) => !v.includes(`(${released.id})`));
  assert.deepEqual(others, []);
}

const topmost = (s: Session): Promise<number> =>
  s.eval(`Number(global.display.sort_windows_by_stacking(
    global.get_window_actors().map(a => a.meta_window)).at(-1).get_id())`);

// Where `id` was drawn at each paint, as itself or as its snapshot.
function widthsDrawn(lines: string[], id: number): number[] {
  return parseTrace(lines)
    .filter((e) => e.id === id && e.opacity > 0 && (e.layer === "actor" || e.layer === "clone"))
    .map((e) => (e.layer === "actor" ? (e.at ?? e.drawn) : e.drawn).width);
}

function assertAnimated(widths: number[], from: Rect, to: Rect): void {
  const drawn = widths.join(" ");
  const [low, high] = [from.width, to.width].sort((a, b) => a - b);
  const between = new Set(widths.filter((w) => w > low + 4 && w < high - 4));
  assert.ok(Math.abs(widths[0] - from.width) <= 60, `starts where it was (${from.width}): ${drawn}`);
  assert.ok(between.size >= 3, `drawn on its way from ${from.width} to ${to.width}: ${drawn}`);
  assert.ok(Math.abs(widths.at(-1)! - to.width) <= 2, `ends at its own size: ${drawn}`);
}

for (const { client, flags } of SPEEDS) {
  test(`never tile: ${client} released from its tile floats as by hand`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [other, w] = (await openInTurn(s, 2, flags)).sort((a, b) => a.title.localeCompare(b.title));
      await s.focus(other.title);
      await s.settled();
      const [{ workArea }] = await s.monitors();
      const target = centered(NATURAL, workArea);

      await s.traceStart();
      await release(s, w);
      const widths = widthsDrawn(await s.traceStop(), w.id);

      assert.equal(rect((await s.window(w.title)).frame), rect(target), "centered at its own size");
      assertAnimated(widths, w.frame, target);
      assert.equal(await topmost(s), w.id, "raised, though another window has the focus");
      assert.equal(await s.focusedId(), other.id, "the focus stays");
      assert.equal(
        (await s.window(other.title)).frame.width,
        workArea.width - 16,
        "the tile takes the monitor",
      );
      await assertRestInvariant(s, w);

      await setRules(s);
      await s.waitFor(
        () => s.snapshot(),
        (sn) => sn.tiles.length === 2,
        { what: "it to tile again" },
      );
      await s.settled();
      assert.deepEqual(await checkInvariants(s), [], "tiled again");

      await s.focus(w.title);
      await s.keys("Super_L", "BackSpace");
      await s.waitFor(
        () => s.snapshot(),
        (sn) => sn.floating.some((f) => f.id === w.id),
        { what: "it floated by hand" },
      );
      await s.settled();
      assert.equal(rect((await s.window(w.title)).frame), rect(target), "its own size is still known");
    });
  });

  test(`never tile: ${client} released from a thumbnail floats over the centered one`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const ws = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
      await s.focus(ws[0].title);
      await toggle(s);
      await waitForMode(s, true);
      await waitForCentered(s, ws[0].id);
      await s.settled();
      const thumb = (await s.thumbnails()).find((th) => th.id === ws[1].id)!.rect;
      const [{ workArea }] = await s.monitors();
      const target = centered(NATURAL, workArea);

      await s.traceStart();
      await release(s, ws[1]);
      const widths = widthsDrawn(await s.traceStop(), ws[1].id);

      const now = await s.window(ws[1].title);
      assert.equal(rect(now.frame), rect(target), "centered at its own size");
      assert.ok(now.actor?.visible, "shown");
      assertAnimated(widths, thumb, target);
      assert.equal(await topmost(s), ws[1].id, "above the centered window");
      await waitForMode(s, true);
      await assertRestInvariant(s, ws[1]);
    });
  });
}

test("never tile: a maximized window is un-maximized, as when floated", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const ws = await openInTurn(s, 2);
    const w = ws.find((x) => x.title.includes("w2"))!;
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${w.id}).maximize(); 0`);
    await s.waitFor(
      () => s.window(w.title),
      (x) => x.maximized,
      { what: "it maximized" },
    );
    await s.settled();
    const [{ workArea }] = await s.monitors();
    await release(s, w);
    const now = await s.waitFor(
      () => s.window(w.title),
      (x) => !x.maximized && x.frame.width === NATURAL.width,
      { what: "it un-maximized at its own size" },
    );
    assert.equal(rect(now.frame), rect(centered(NATURAL, workArea)));
    await assertRestInvariant(s, w);
  });
});

test("never tile: a full-screen window and a floating one stay where they are", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(ws[1].title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === ws[1].id),
      { what: "w2 to float" },
    );
    await s.settled();
    await s.eval(`const find = id => global.get_window_actors().map(a => a.meta_window)
        .find(w => Number(w.get_id()) === id);
      find(${ws[1].id}).move_frame(true, 40, 60);
      find(${ws[2].id}).make_fullscreen(); 0`);
    const [{ workArea }] = await s.monitors();
    await s.waitFor(
      () => s.window(ws[2].title),
      (w) => w.frame.width === workArea.width && w.frame.height > workArea.height,
      { what: "w3 full screen" },
    );
    const before = await s.settled();

    await setRules(s, ws[1].title, ws[2].title);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.length === 1 && sn.floating.length === 0,
      { what: "both released" },
    );
    const after = await s.settled();
    for (const { id, title } of [ws[1], ws[2]]) {
      const frameIn = (list: WindowState[]): string => rect(list.find((w) => w.id === id)!.frame);
      assert.equal(frameIn(after), frameIn(before), `${title} stays`);
    }
  });
});

// Its clone would be drawn over the workspace the user is on.
for (const { where, hide } of [
  { where: "on another workspace", hide: "w.change_workspace_by_index(1, true)" },
  { where: "minimized", hide: "w.minimize()" },
  { where: "maximized on another workspace", hide: "w.maximize(); w.change_workspace_by_index(1, true)" },
]) {
  test(`never tile: a window ${where} is released without being drawn`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [other, w] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
      await s.eval(`(() => {
        const w = global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${w.id});
        ${hide};
        return 0;
      })()`);
      await s.focus(other.title);
      await s.waitFor(
        () => s.window(w.title),
        (x) => !x.actor?.visible,
        { what: "it hidden" },
      );
      await s.settled();
      const [{ workArea }] = await s.monitors();

      await s.traceStart();
      await setRules(s, w.title);
      await s.waitFor(
        () => s.window(w.title),
        (x) => rect(x.frame) === rect(centered(NATURAL, workArea)),
        { what: "it centered at its own size" },
      );
      await s.settled();
      assert.deepEqual(widthsDrawn(await s.traceStop(), w.id), [], "never drawn");
      await assertRestInvariant(s, w);
    });
  });
}

test("never tile: a window closed while it floats away leaves nothing behind", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const ws = await openInTurn(s, 2, ["--slow-commit", "90"]);
    const w = ws.find((x) => x.title.includes("w2"))!;
    await setRules(s, w.title);
    await s.closeWindow(w.id);
    const [left] = await s.settled();
    const [{ workArea }] = await s.monitors();
    assert.equal(left.frame.width, workArea.width - 16, "the other window takes the monitor");
    assert.deepEqual(await checkInvariants(s), []);
  });
});
