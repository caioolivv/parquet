// SPDX-License-Identifier: GPL-3.0-or-later

// #240, #247: tabs must stay on the bar when its holder follows another window
// with a different shadow margin.

import assert from "node:assert/strict";
import { test } from "node:test";

import { needs, withSession } from "./lib/session.js";
import {
  assertCopyPosition,
  assertMovingCopy,
  assertTabPositions,
  capture,
  closingPaints,
  join,
  openBlackBox,
  overview,
  overviewProbe,
  type Paint,
  waitTabs,
} from "./lib/stack-tabs-margin.js";
import { openInTurn } from "./lib/steps.js";

// Joining and leaving can resize the bar and change the tab slots. Their
// horizontal glides are intentional, but their vertical inset is constant.
function aligned(name: string, before: Paint, paints: Paint[]): string[] {
  assert.ok(before.bar);
  const inset = (before.tabs[0].rect.y - before.bar.y) / before.bar.height;
  return paints.flatMap((paint) =>
    paint.tabs.flatMap((tab) => {
      assert.ok(paint.bar);
      const expected = paint.bar.y + inset * paint.bar.height;
      return Math.abs(tab.rect.y - expected) > 1
        ? [`${name}: tab ${tab.id} at y=${tab.rect.y}, expected ${expected}`]
        : [];
    }),
  );
}

// The fade shrinks around the tab's center, which must stay at its last
// position inside the holder, including on the first paint outside it.
function fadingInPlace(name: string, actor: string, before: Paint, paints: Paint[]): string[] {
  let last = before.chrome.find((c) => c.name === actor)!.rect;
  const faults: string[] = [];
  let seen = false;
  for (const paint of paints) {
    const attached = paint.chrome.find((c) => c.name === actor);
    if (attached) last = attached.rect;
    const fading = paint.fading.find((c) => c.name === actor);
    if (!fading) continue;
    seen = true;
    for (const [axis, size] of [
      ["x", "width"],
      ["y", "height"],
    ] as const) {
      const expected = last[axis] + last[size] / 2;
      const actual = fading.rect[axis] + fading.rect[size] / 2;
      if (Math.abs(actual - expected) > 1) {
        faults.push(`${name}: fading ${actor} center on ${axis}: ${expected} → ${actual}`);
      }
    }
  }
  assert.ok(seen, `${name}: ${actor} painted during fade`);
  return faults;
}

test(
  "stack bar: tabs stay in place across different margins, slow client",
  { skip: !needs.command("blackbox-terminal").ok() && "needs Black Box" },
  async (t) => {
    await withSession(t, {}, (s) => assertTabPositions(s, ["--slow-commit", "150"]));
  },
);

for (const slow of [false, true]) {
  const client = slow ? ", slow client" : "";
  const flags = slow ? ["--slow-commit", "150"] : [];
  const skip = !needs.command("blackbox-terminal").ok() && "needs Black Box";
  test(
    `stack bar: tabs stay aligned as a different-margin window joins, leaves and closes${client}`,
    { skip },
    async (t) => {
      await withSession(t, {}, async (s) => {
        await s.setAnimations(true);
        const [a, b] = (await openInTurn(s, 2, flags)).sort((a, b) => a.title.localeCompare(b.title));
        await join(s, b, a);
        await waitTabs(s, 2);
        await s.settled();
        const x = await openBlackBox(s, 3);
        const faults: string[] = [];
        let previous = [a.id, b.id];
        for (const [name, count, action] of [
          ["join", 3, (): Promise<void> => join(s, x, b)],
          ["leave", 2, (): Promise<void> => s.keys("Super_L", "Shift_L", "Alt_L", "l")],
          ["rejoin", 3, (): Promise<void> => join(s, x, b)],
          ["float", 2, (): Promise<void> => s.keys("Super_L", "BackSpace")],
          [
            "unfloat and rejoin",
            3,
            async (): Promise<void> => {
              await s.keys("Super_L", "BackSpace");
              await s.waitFor(
                () => s.snapshot(),
                (snap) => !snap.floating.some((f) => f.id === x.id),
                { what: "window retiled" },
              );
              await s.settled();
              await join(s, x, b);
            },
          ],
          [
            "workspace",
            2,
            async (): Promise<void> => {
              await s.eval(`global.display.focus_window.change_workspace_by_index(1, false); 0`);
            },
          ],
          [
            "return",
            3,
            async (): Promise<void> => {
              await s.eval(
                `global.get_window_actors().find(a => Number(a.meta_window.get_id()) === ${x.id}).meta_window.change_workspace_by_index(0, false); 0`,
              );
              await s.waitFor(
                () => s.windows(),
                (ws) => ws.find((w) => w.id === x.id)?.workspace === 0,
                { what: "window returned" },
              );
              await s.settled();
              await join(s, x, b);
            },
          ],
          ["close", 2, (): Promise<void> => s.closeWindow(x.id)],
        ] as const) {
          const next = count === 3 ? [a.id, b.id, x.id] : [a.id, b.id];
          const { before, paints } = await capture(
            s,
            previous,
            next,
            async () => {
              await action();
              await waitTabs(s, count);
            },
            { allowHidden: name === "workspace", glides: !slow },
          );
          previous = next;
          faults.push(...aligned(name, before, paints));
          if (count === 2) faults.push(...fadingInPlace(name, `parquet-stack:${x.id}`, before, paints));
        }
        const dissolved = await capture(s, previous, [], async () => {
          await s.keys("Super_L", "Shift_L", "Alt_L", "l");
          await waitTabs(s, 0);
        });
        assert.deepEqual(
          dissolved.before.chrome.map((c) => c.name).sort(),
          ["parquet-stack-bar", ...previous.map((id) => `parquet-stack:${id}`)].sort(),
          "the bar and both tabs are there to fade",
        );
        for (const actor of dissolved.before.chrome) {
          faults.push(...fadingInPlace("dissolve", actor.name, dissolved.before, dissolved.paints));
        }
        assert.deepEqual(faults, []);
      });
    },
  );
  test(`stack bar: a tab fades in place on a drag to another stack${client}`, { skip }, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [a, b] = (await openInTurn(s, 2, flags)).sort((a, b) => a.title.localeCompare(b.title));
      await join(s, b, a);
      await waitTabs(s, 2);
      await s.settled();
      const x = await openBlackBox(s, 3);
      await join(s, x, b);
      await waitTabs(s, 3);
      await s.settled();
      s.spawn("1", "0", "1", "--first-index", "4", ...flags);
      await s.waitForWindows(3);
      await s.settled();
      await s.focus(x.title);
      const windows = await s.settled();
      const from = windows.find((w) => w.id === x.id)!.frame;
      const to = windows.find((w) => w.id !== a.id && w.id !== b.id && w.id !== x.id)!.frame;
      const { before, paints } = await capture(
        s,
        [a.id, b.id, x.id],
        [a.id, b.id],
        async () => {
          const mark = s.logMark();
          await s.drag(
            x.id,
            [from.x + Math.round(from.width / 2), from.y + 12],
            [to.x + Math.round(to.width / 2), to.y + Math.round(to.height / 2)],
            { ctrl: true },
          );
          await s.waitForLog(/drag end: .* -> stack/, mark);
          await waitTabs(s, 4);
        },
        { glides: !slow },
      );
      assert.deepEqual(fadingInPlace("drag", `parquet-stack:${x.id}`, before, paints), []);
    });
  });
  test(`stack bar: overflow marks fade in place when the bar goes away${client}`, async (t) => {
    await withSession(t, { flags: ["size=640x480"] }, async (s) => {
      await s.setAnimations(true);
      const [a, b, c] = (await openInTurn(s, 4, flags)).sort((a, b) => a.title.localeCompare(b.title));
      for (const window of [b, c]) {
        const from = (await s.window(window.title)).frame;
        const to = (await s.window(a.title)).frame;
        const mark = s.logMark();
        await s.drag(
          window.id,
          [from.x + Math.round(from.width / 2), from.y + 12],
          [to.x + Math.round(to.width / 2), to.y + Math.round(to.height / 2)],
          { ctrl: true },
        );
        await s.waitForLog(/drag end: .* -> stack/, mark);
        await s.settled();
      }
      await waitTabs(s, 1);
      const { before, paints } = await capture(s, [c.id], [], async () => {
        await s.setSetting("default-layout-mode", "s", "focus");
        await waitTabs(s, 0);
      });
      assert.ok(
        before.chrome.some((c) => c.name.startsWith("parquet-mark:")),
        "overflow mark drawn",
      );
      assert.deepEqual(
        before.chrome.flatMap((c) => fadingInPlace("bar removed", c.name, before, paints)),
        [],
      );
    });
  });
}

test(
  "stack bar: overview copy follows a moving bar with shadow margins",
  { skip: !needs.command("blackbox-terminal").ok() && "needs Black Box" },
  async (t) => {
    await withSession(t, {}, (s) => assertMovingCopy(s, []));
  },
);

for (const slow of [false, true]) {
  const client = slow ? ", slow client" : "";
  const flags = slow ? ["--slow-commit", "150"] : [];
  const skip = !needs.command("blackbox-terminal").ok() && "needs Black Box";
  test(`stack bar: overview copy of a bar made while overview is open${client}`, { skip }, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [w] = await openInTurn(s, 1, flags);
      const x = await openBlackBox(s, 2);
      await join(s, x, w);
      await waitTabs(s, 2);
      await s.settled();
      await s.setSetting("default-layout-mode", "s", "focus");
      await s.waitFor(
        () =>
          s.eval<boolean>('!global.window_group.get_children().some(a => a.name === "parquet-stack-strip")'),
        (v) => v,
        { what: "bar removed in focus mode" },
      );
      await s.settled();
      await overview(s);
      await s.setSetting("default-layout-mode", "s", "tiling");
      await s.waitFor(
        () =>
          s.eval<boolean>(
            'global.window_group.get_children().some(a => a.name === "parquet-stack-strip" && a.visible)',
          ),
        (v) => v,
        { what: "bar created in overview" },
      );
      assert.equal(
        await s.eval<boolean>(
          'global.window_group.get_children().find(a => a.name === "parquet-stack-strip").has_allocation()',
        ),
        false,
        "bar not yet allocated",
      );
      await overviewProbe(s);
      await s.eval("Main.overview.hide(); 0");
      assertCopyPosition(await closingPaints(s));
    });
  });
}
