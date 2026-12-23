// SPDX-License-Identifier: GPL-3.0-or-later

// #81: the strip remains drawn while fading across the overview transition.

import assert from "node:assert/strict";
import { test } from "node:test";

import { toggle, waitForMode } from "./lib/focus.js";
import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

type Paint = {
  copy: boolean;
  opacity: number;
  scale: number;
  reactive: boolean;
  name: string;
  belowTray: boolean;
  drawn: boolean;
};

async function sample(s: Session, prefix: string): Promise<void> {
  await s.eval(`(() => {
    globalThis.__stripPaints = [];
    globalThis.__stripOpeningPaints = 0;
    globalThis.__stripPaintId = global.stage.connect("after-paint", () => {
      if (Main.overview.animationInProgress) __stripOpeningPaints++;
      for (const actor of [...global.window_group.get_children(), ...Main.uiGroup.get_children()]) {
        const name = actor.name ?? "";
        const copy = name.startsWith("parquet-overview-copy:");
        if (!(copy ? name.slice("parquet-overview-copy:".length) : name).startsWith(${JSON.stringify(prefix)})) continue;
        if (!actor.is_mapped()) continue;
        __stripPaints.push({copy, opacity: actor.opacity, scale: actor.scale_x, reactive: actor.reactive, name,
          // A clone of a box never laid out draws nothing.
          drawn: !copy || (actor.has_allocation() && actor.source.has_allocation() && actor.source.get_allocation_box().get_width() > 0 && actor.width > 0),
          belowTray: !copy || Main.uiGroup.get_children().indexOf(actor) < Main.uiGroup.get_children().indexOf(Main.messageTray)});
      }
    });
    return 0;
  })()`);
}

async function stop(s: Session): Promise<Paint[]> {
  return s.eval("global.stage.disconnect(__stripPaintId); __stripPaints");
}

async function overview(s: Session, open: boolean): Promise<void> {
  await s.eval(`Main.overview.${open ? "show" : "hide"}(); 0`);
  await s.waitFor(
    () => s.eval<boolean>(`Main.overview.visible === ${open} && !Main.overview.animationInProgress`),
    (v) => v,
    { what: `overview ${open ? "open" : "closed"}` },
  );
}

// The copies are drawn above the overview, and so above every window.
test("stack bar: a bar under a maximized window is not drawn over it as the overview opens", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(ws[1].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "stack tabs" },
    );
    await s.focus(ws[2].title);
    await s.eval("global.display.focus_window.maximize(); 0");
    await s.waitFor(
      () => s.eval<boolean>("global.display.focus_window.maximized_horizontally"),
      (v) => v,
      { what: "the window to maximize" },
    );
    await s.settled();
    await sample(s, "parquet-stack-strip");
    await overview(s, true);
    assert.deepEqual(
      (await stop(s)).filter((p) => p.copy),
      [],
      "no copy of the covered bar",
    );
    assert.ok((await s.eval<number>("__stripOpeningPaints")) > 0, "overview opening was painted");
  });
});

test("focus mode: picking a window in the overview has the strip opaque once the overview has closed", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    await overview(s, true);
    await sample(s, "parquet-thumb:");
    await s.eval(`Main.activateWindow(global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${ws[0].id})); 0`);
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible"),
      (v) => !v,
      { what: "the overview to close" },
    );
    await s.settled();
    const paints = await stop(s);
    assert.ok(
      paints.some((p) => p.copy && p.opacity > 0 && p.opacity < 255),
      "the strip fades in with the overview",
    );
    assert.ok(
      paints.every((p) => p.drawn),
      "each copy draws its thumbnail, the one just made included",
    );
    const copied = new Set(paints.filter((p) => p.copy && p.opacity > 0).map((p) => p.name));
    assert.ok(copied.size >= 2, `both thumbnails fade in with the overview, not only ${[...copied].join()}`);
    const real = paints.filter((p) => !p.copy);
    assert.ok(real.length > 0, "the strip is drawn");
    assert.deepEqual(
      real.filter((p) => p.opacity !== 255 || p.scale !== 1),
      [],
      "no thumbnail fades in late",
    );
    const { centered, thumbnails } = (await s.snapshot()).focusMode![0];
    assert.equal(centered.id, ws[0].id);
    assert.equal(thumbnails.length, 2);
  });
});

for (const stack of [false, true]) {
  for (const slow of [false, true]) {
    test(`${stack ? "stack bar" : "focus mode"}: overview fades both ways${slow ? " with slow clients" : ""}`, async (t) => {
      await withSession(t, {}, async (s) => {
        const ws = (await openInTurn(s, 3, slow ? ["--slow-commit", "70"] : [])).sort((a, b) =>
          a.title.localeCompare(b.title),
        );
        if (stack || slow) {
          await s.focus(ws[1].title);
          await s.keys("Super_L", "Shift_L", "Alt_L", "h");
          await s.waitFor(
            () => s.stackThumbnails(),
            (tabs) => tabs.length === 2,
            { what: "stack tabs" },
          );
        }
        if (!stack) {
          await toggle(s);
          await waitForMode(s, true);
        }
        await s.settled();
        const prefix = stack ? "parquet-stack-strip" : "parquet-thumb:";
        const noCopies = async (): Promise<void> => {
          assert.equal(
            await s.eval<number>(
              'Main.uiGroup.get_children().filter(c => (c.name ?? "").startsWith("parquet-overview-copy:")).length',
            ),
            0,
          );
        };
        await sample(s, prefix);
        await overview(s, true);
        const opening = await stop(s);
        assert.ok(
          opening.some((p) => p.copy && p.opacity > 0 && p.opacity < 255 && p.scale < 1 && p.scale > 0.85),
          "mapped intermediate fade-out",
        );
        assert.ok(
          opening.every((p) => !p.copy || p.belowTray),
          "copies stay under notifications",
        );
        assert.ok(
          opening.every((p) => !p.copy || !p.reactive),
          "copies take no input",
        );
        await noCopies();

        await sample(s, prefix);
        await overview(s, false);
        await s.settled();
        const closing = await stop(s);
        assert.ok(
          closing.some((p) => p.copy && p.opacity > 0 && p.opacity < 255 && p.scale > 0.85 && p.scale < 1),
          "mapped intermediate fade-in",
        );
        assert.ok(
          closing.every((p) => !p.copy || (p.belowTray && !p.reactive)),
          "copies stay under notifications and take no input",
        );
        assert.ok(
          closing.every((p) => p.copy || (p.opacity === 255 && p.scale === 1)),
          "the real strip takes over at rest: the fade does not outlast the overview",
        );
        await noCopies();
        assert.ok(closing.at(-1)?.opacity === 255 && closing.at(-1)?.scale === 1);
        if (!stack) assert.ok(closing.at(-1)?.reactive);

        const landed = async (): Promise<void> => {
          const ready = await s.eval<boolean>(`(() => {
            const actors = global.window_group.get_children().filter(c => (c.name ?? "").startsWith(${JSON.stringify(prefix)}) && c.is_mapped());
            return actors.length === ${stack ? 1 : 2} && actors.every(c =>
              c.opacity === 255 && c.scale_x === 1 && c.scale_y === 1 &&
              ${stack ? 'c.get_children().some(a => a.name === "parquet-stack-bar" && a.reactive)' : "c.reactive"});
          })()`);
          assert.ok(ready, "real strip opaque and reactive");
        };
        await landed();

        assert.ok(
          await s.eval<boolean>(
            "Main.overview.show(); const opening = Main.overview.animationInProgress; Main.overview.hide(); opening",
          ),
        );
        await overview(s, false);
        await s.settled();
        await noCopies();
        await landed();

        await overview(s, true);
        await s.eval(
          "global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time()); 0",
        );
        await overview(s, false);
        await s.settled();
        assert.equal(
          await s.eval<number>(
            `global.window_group.get_children().filter(c => (c.name ?? "").startsWith(${JSON.stringify(prefix)}) && c.is_mapped()).length`,
          ),
          0,
        );
        await s.eval(
          "global.workspace_manager.get_workspace_by_index(0).activate(global.get_current_time()); 0",
        );
        await s.settled();

        await landed();
        await s.setAnimations(false);
        await sample(s, prefix);
        await overview(s, true);
        await overview(s, false);
        await s.settled();
        const disabled = await stop(s);
        assert.ok(disabled.length > 0);
        assert.ok(
          disabled.every((p) => !p.copy && p.opacity === 255 && p.scale === 1),
          "no fade with animations off",
        );
        await noCopies();
        await landed();
      });
    });
  }
}
