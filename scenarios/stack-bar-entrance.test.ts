// SPDX-License-Identifier: GPL-3.0-or-later

// The bar of a one-window tile that becomes a stack fades in as it rides down
// with its window (#206), and nothing that interrupts the fade draws it any
// stronger than it was. A bar brought back by leaving focus mode, or with
// animations off, does not fade.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";
import { pair, PROBE, type Sample, STACK, STOP } from "./lib/stack-bar-entrance.js";
import { openInTurn } from "./lib/steps.js";

// Three windows, the last one focused: w1 | (w2 / w3). A stack key up leaves
// the stack a neighbor to be resized against.
async function column(s: Session): Promise<void> {
  const [, , w3] = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
  await s.focus(w3.title);
  await s.settled();
}

const STACK_UP = ["Super_L", "Shift_L", "Alt_L", "k"];

// Makes a stack with `keys` with the shell's animations slowed, runs
// `interrupt` while the bar is part way in, and returns every paint.
async function interrupted(
  s: Session,
  interrupt: () => Promise<unknown>,
  keys: string[] = STACK,
): Promise<Sample[]> {
  await s.eval("imports.gi.St.Settings.get().slow_down_factor = 20; 0");
  await s.eval(PROBE);
  await s.keys(...keys);
  await s.waitFor(
    () => s.eval<number>("__parquetEntrance.at(-1)?.bar ?? 0"),
    (o) => o > 40 && o < 220,
    { what: "the bar part way in" },
  );
  await interrupt();
  await s.settled();
  return s.eval<Sample[]>(STOP);
}

// From the strongest paint of the fade on, nothing is drawn stronger.
function assertOnlyFades(paints: Sample[]): void {
  const drawn = paints.map((p) => Math.max(p.bar ?? 0, ...p.clones));
  const peak = drawn.indexOf(Math.max(...drawn));
  assert.ok(drawn[peak] > 40 && drawn[peak] < 220, `interrupted part way: ${JSON.stringify(drawn)}`);
  assert.ok(
    drawn.slice(peak + 1).every((o, i) => o <= drawn[peak + i]),
    `no flash: ${JSON.stringify(drawn)}`,
  );
}

test("stack bar: taken apart while fading in, it fades out from where it was", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    await pair(s);
    const paints = await interrupted(s, () => s.keys("Super_L", "Shift_L", "Alt_L", "h"));
    assertOnlyFades(paints);
  });
});

test("stack bar: the overview opening on a bar fading in does not flash it", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    await pair(s);
    const paints = await interrupted(s, async () => {
      await s.eval("Main.overview.show(); 0");
      await s.waitFor(
        () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
        (v) => v,
        { what: "the overview to open" },
      );
    });
    assertOnlyFades(paints);
    await s.eval("imports.gi.St.Settings.get().slow_down_factor = 1; Main.overview.hide(); 0");
    await s.waitFor(
      () => s.eval<boolean>("!Main.overview.visible && !Main.overview.animationInProgress"),
      (v) => v,
      { what: "the overview to close" },
    );
    await assertOpaque(s);
  });
});

async function assertOpaque(s: Session): Promise<void> {
  await s.waitFor(
    () =>
      s.eval<number>(`global.window_group.get_children().find(c =>
      c.name === "parquet-stack-strip" && c.is_mapped())?.get_paint_opacity() ?? -1`),
    (o) => o === 255,
    { what: "the bar shown at full opacity" },
  );
}

test("stack bar: a workspace switch shows a bar fading in as faint as it is", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    await pair(s);
    const paints = await interrupted(s, () =>
      s.eval("global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time()); 0"),
    );
    const first = paints.findIndex((p) => p.clones.length > 0);
    assert.ok(first > 0, "the slide drew the bar");
    const before = paints
      .slice(0, first)
      .filter((p) => p.bar !== null)
      .at(-1)!.bar!;
    const slid = paints[first].clones[0];
    assert.ok(Math.abs(slid - before) <= 20, `as faint as it was: ${before}, then ${slid}`);
    await s.eval(
      "imports.gi.St.Settings.get().slow_down_factor = 1; global.workspace_manager.get_workspace_by_index(0).activate(global.get_current_time()); 0",
    );
    await assertOpaque(s);
  });
});

test("stack bar: a resize of a bar fading in does not restart it", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    await column(s);
    const paints = await interrupted(s, () => s.keys("Super_L", "Control_L", "h"), STACK_UP);
    const drawn = paints.flatMap((p) => (p.bar === null ? [] : [p]));
    const opacities = drawn.map((p) => p.bar!);
    assert.ok(
      opacities.every((o, i) => i === 0 || o >= opacities[i - 1]),
      `never back: ${JSON.stringify(opacities)}`,
    );
    assert.equal(opacities.at(-1), 255, "and is opaque at the end");
    const last = drawn.at(-1)!;
    assert.ok(Math.abs(last.dx) <= 1 && Math.abs(last.dw) <= 1, `on its window: ${JSON.stringify(last)}`);
  });
});

for (const { name, animations } of [
  { name: "leaving focus mode", animations: true },
  { name: "with animations off", animations: false },
]) {
  test(`stack bar: no fade ${name}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(animations);
      await column(s);
      if (animations) {
        await s.keys(...STACK_UP);
        await s.settled();
        await s.keys("Shift_L", "Super_L", "f");
        await s.settled();
        await s.eval(PROBE);
        await s.keys("Shift_L", "Super_L", "f");
      } else {
        await s.eval(PROBE);
        await s.keys(...STACK_UP);
      }
      await s.waitFor(
        () => s.eval<number>("__parquetEntrance.filter(p => p.bar !== null).length"),
        (n) => n > 0,
        { what: "the bar drawn" },
      );
      await s.settled();
      const opacities = (await s.eval<Sample[]>(STOP)).flatMap((p) => (p.bar === null ? [] : [p.bar]));
      assert.ok(
        opacities.every((o) => o === 255),
        `opaque from its first paint: ${JSON.stringify(opacities)}`,
      );
    });
  });
}

test("stack bar: opacity recovers when a client misses the transition's commit timeout", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    await pair(s, ["--slow-commit", "250"]);
    const mark = s.logMark();
    await s.keys(...STACK);
    await s.waitForLog(/commit timeout for /, mark);
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "two stack tabs" },
    );
    await s.settled();
    await assertOpaque(s);
  });
});

test("stack bar: turning animations off during its fade makes it opaque", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    await pair(s);
    await interrupted(s, async () => {
      await s.setAnimations(false);
      const opacity = await s.eval<number>(`global.window_group.get_children().find(c =>
        c.name === "parquet-stack-strip" && c.is_mapped())?.get_paint_opacity() ?? -1`);
      assert.equal(opacity, 255, "opaque as soon as animations are off");
    });
    await assertOpaque(s);
  });
});
