// SPDX-License-Identifier: GPL-3.0-or-later

// Switching workspaces draws no hidden window: neither a stack's hidden
// members nor the windows behind focus mode's thumbnails. The shell's slide
// draws a clone of every window on the workspace, and a clone paints its
// source even while the source is hidden, so without the fix they are drawn
// for the whole slide, over the shown window when Mutter stacks them above
// it (#78). Sampled every paint, in the slide's layers and the window group.

import assert from "node:assert/strict";
import { test } from "node:test";

import { toggle, waitForMode } from "./lib/focus.js";
import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

interface Samples {
  // Paints with the slide on screen.
  slidePaints: number;
  // Paints where the slide drew a shown window's clone.
  shownInSlide: number;
  // Each hidden window drawn, where and at which paint.
  hiddenPainted: string[];
}

// Samples every paint: a hidden window is drawn when its actor is visible in
// the window group, or its clone is visible in a layer of the slide
// (workspaceAnimation.js: MonitorGroup, style class workspace-animation).
async function startSampling(s: Session, hidden: number[], shown: number[]): Promise<void> {
  await s.eval(`(() => {
    const Clutter = imports.gi.Clutter, Meta = imports.gi.Meta;
    const hidden = new Set(${JSON.stringify(hidden)}), shown = new Set(${JSON.stringify(shown)});
    const f = global._hiddenSwitchSamples = { slidePaints: 0, shownInSlide: 0, hiddenPainted: [] };
    let paint = 0;
    global._hiddenSwitchPaint = global.stage.connect("after-paint", () => {
      paint++;
      for (const a of global.window_group.get_children()) {
        if (a instanceof Meta.WindowActor && a.visible && hidden.has(a.meta_window.get_id()))
          f.hiddenPainted.push(a.meta_window.get_title() + " in the window group at paint " + paint);
      }
      const slides = Main.uiGroup.get_children().filter((c) => c.has_style_class_name?.("workspace-animation"));
      if (slides.length === 0) return;
      f.slidePaints++;
      let shownSeen = false;
      for (const slide of slides) {
        for (const group of slide._workspaceGroups ?? []) {
          for (const c of group.get_children()) {
            if (!(c instanceof Clutter.Clone) || !(c.source instanceof Meta.WindowActor) || !c.visible) continue;
            const id = c.source.meta_window.get_id();
            if (hidden.has(id)) f.hiddenPainted.push(c.source.meta_window.get_title() + " in the slide at paint " + paint);
            if (shown.has(id)) shownSeen = true;
          }
        }
      }
      if (shownSeen) f.shownInSlide++;
    });
    return true;
  })()`);
}

async function stopSampling(s: Session): Promise<Samples> {
  return s.eval<Samples>(`(() => {
    global.stage.disconnect(global._hiddenSwitchPaint);
    return global._hiddenSwitchSamples;
  })()`);
}

// Activates workspace `index` and waits for its slide to end.
async function switchTo(s: Session, index: number): Promise<void> {
  await s.eval(
    `global.workspace_manager.get_workspace_by_index(${index}).activate(global.get_current_time()); 0`,
  );
  await s.waitFor(
    () =>
      s.eval<boolean>(`global.workspace_manager.get_active_workspace_index() === ${index} &&
        !Main.uiGroup.get_children().some((c) => c.has_style_class_name?.("workspace-animation"))`),
    (done) => done,
    { what: `the slide to workspace ${index + 1} to end` },
  );
}

// Switches away and back with the sampler on, and checks that no hidden
// window was drawn while the slide drew the shown ones.
async function switchAwayAndBack(s: Session, hidden: number[], shown: number[]): Promise<void> {
  await startSampling(s, hidden, shown);
  await switchTo(s, 1);
  await switchTo(s, 0);
  const f = await stopSampling(s);
  assert.deepEqual(f.hiddenPainted.slice(0, 5), [], `hidden windows drawn ${f.hiddenPainted.length} times`);
  // Precondition, last: both slides were drawn, the shown windows in them.
  assert.ok(f.slidePaints >= 10, `the slides drew ${f.slidePaints} paints`);
  assert.ok(f.shownInSlide >= 10, `shown windows in the slide for ${f.shownInSlide} paints`);
}

// Mutter's stacking, bottom first, as window ids.
async function stackingOrder(s: Session): Promise<number[]> {
  return s.eval<number[]>("global.get_window_actors().map((a) => a.meta_window.get_id())");
}

test("stacking: a workspace switch draws none of a stack's hidden windows", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w1.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === w2.id)?.actor?.visible === false,
      { what: "w2 hidden in w1's stack" },
    );
    // Cycling shows w2 without raising it over w1, now hidden: the case
    // where a drawn hidden window covers the shown one.
    await s.keys("Super_L", "bracketright");
    await s.waitFor(
      () => s.settled(),
      (ws) =>
        ws.find((w) => w.id === w1.id)?.actor?.visible === false &&
        ws.find((w) => w.id === w2.id)?.actor?.visible === true,
      { what: "w2 shown, w1 hidden" },
    );
    const order = await stackingOrder(s);

    await switchAwayAndBack(s, [w1.id], [w2.id]);
    // Precondition, last: the hidden window was stacked over the shown one.
    assert.ok(order.indexOf(w1.id) > order.indexOf(w2.id), "w1 stacked above w2 before the switch");
  });
});

test("focus mode: a workspace switch draws none of the windows behind thumbnails", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 3);
    await toggle(s);
    await waitForMode(s, true);
    const ws = await s.settled();
    const hidden = ws.filter((w) => w.actor?.visible === false).map((w) => w.id);
    const shown = ws.filter((w) => w.actor?.visible === true).map((w) => w.id);

    await switchAwayAndBack(s, hidden, shown);
    // Precondition, last: two windows behind thumbnails, one centered.
    assert.equal(hidden.length, 2, "two windows hidden behind thumbnails");
    assert.equal(shown.length, 1, "one window centered");
  });
});
