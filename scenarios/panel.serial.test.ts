// SPDX-License-Identifier: GPL-3.0-or-later

// The top bar's button sets the current screen's mode, and picks a
// window with the pointer to edit its rules (the window that then asks is in
// rule-window.test.ts). It keeps the place it is given in the top bar.

import assert from "node:assert/strict";
import { test } from "node:test";

import { BUTTON, choose, menuItems as items, paints, ruleWindowShown, slowClick } from "./lib/pick.js";
import { type Session, withSession } from "./lib/session.js";

const tiled = async (s: Session, id: number): Promise<boolean> =>
  JSON.stringify((await s.snapshot()).trees).includes(`"id":${id}`);

test("panel: the top bar's button sets the screen's mode", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    await s.settled();

    await choose(s, "No Tiling");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => (snap.noTiling ?? []).length === 1,
      { what: "tiling off" },
    );
    await s.eval(`${BUTTON}.menu.close(); 0`);

    await choose(s, "Focus Mode");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => (snap.focusMode ?? []).length === 1 && (snap.noTiling ?? []).length === 0,
      { what: "focus mode" },
    );
    await s.eval(`${BUTTON}.menu.close(); 0`);

    await choose(s, "Tiling");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => (snap.focusMode ?? []).length === 0,
      { what: "tiling" },
    );
  });
});

test("panel: the button follows its setting", async (t) => {
  await withSession(t, {}, async (s) => {
    assert.equal(await s.eval<boolean>(`${BUTTON} !== undefined`), true);
    await s.setSetting("show-panel-indicator", "b", false);
    await s.waitFor(
      () => s.eval<boolean>(`${BUTTON} === undefined`),
      (gone) => gone,
      { what: "the button gone" },
    );
    await s.setSetting("show-panel-indicator", "b", true);
    await s.waitFor(
      () => s.eval<boolean>(`${BUTTON} !== undefined`),
      (back) => back,
      { what: "the button back" },
    );
  });
});

test("panel: the button stays where another extension moves it", async (t) => {
  await withSession(t, {}, async (s) => {
    const place = (): Promise<string> =>
      s.eval(`(() => {
      const c = ${BUTTON}.container, p = c.get_parent();
      const box = p === Main.panel._leftBox ? "left" : p === Main.panel._centerBox ? "center" : "right";
      return box + " " + p.get_children().indexOf(c); })()`);
    assert.equal(await place(), "right 0");

    // Move the button the way a top bar organizer does.
    await s.eval(`const c = ${BUTTON}.container;
      c.get_parent().remove_child(c);
      Main.panel._leftBox.insert_child_at_index(c, 0); 0`);
    const start = await paints(s);
    await s.waitFor(
      () => paints(s),
      (n) => n >= start + 3,
      { what: "frames after the button was moved" },
    );
    assert.equal(await place(), "left 0");
  });
});

test("panel: while picking, the window under the pointer is outlined", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    const [a, b] = await s.waitForWindows(2);
    const frames = await s.settled();
    const frameOf = (id: number): { x: number; y: number; width: number; height: number } =>
      frames.find((w) => w.id === id)!.frame;
    const outline = (): Promise<string> =>
      s.eval<string>(`(() => {
      const h = Main.uiGroup.get_children().find(c => c.name === "parquet-pick-highlight");
      if (!h || !h.visible) return "none";
      return [h.x, h.y, h.width, h.height].join(",");
    })()`);
    const rect = (r: { x: number; y: number; width: number; height: number }): string =>
      [r.x, r.y, r.width, r.height].join(",");
    const center = (r: { x: number; y: number; width: number; height: number }): [number, number] => [
      r.x + Math.round(r.width / 2),
      r.y + Math.round(r.height / 2),
    ];

    await s.eval(`${BUTTON}.menu.close(); 0`);
    const mark = s.logMark();
    await choose(s, "Pick a Window…");
    await s.waitForLog(/picking a window/, mark);
    await s.pointTo(...center(frameOf(a.id)));
    await s.waitFor(outline, (o) => o === rect(frameOf(a.id)), { what: "the first window outlined" });
    await s.pointTo(...center(frameOf(b.id)));
    await s.waitFor(outline, (o) => o === rect(frameOf(b.id)), { what: "the outline following the pointer" });

    await s.keys("Escape");
    await s.waitFor(
      () => s.eval<number>("Main.modalCount"),
      (n) => n === 0,
      { what: "the grab let go" },
    );
    assert.equal(await outline(), "none");
  });
});

// Headless Mutter draws no pointer and reports no cursor, so this reads the
// cursor type of the actor the stage finds under the pointer, which is what
// Mutter shows. Clutter.CursorType.INHERIT is 0.
test("panel: while picking, the pointer keeps its normal cursor", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "100", "1");
    const [a] = await s.waitForWindows(1);
    const frame = (await s.settled()).find((w) => w.id === a.id)!.frame;
    const [x, y] = [frame.x + Math.round(frame.width / 2), frame.y + Math.round(frame.height / 2)];
    const underPointer = (): Promise<string> =>
      s.eval<string>(`(() => {
      const [px, py] = global.get_pointer();
      let actor = global.stage.get_actor_at_pos(2, px, py); // PickMode.REACTIVE
      while (actor && actor.cursor_type === 0) actor = actor.get_parent();
      return actor ? actor.name + ":" + actor.cursor_type : "none";
    })()`);
    const letGo = (): Promise<number> => s.eval<number>("Main.modalCount");

    await s.eval(`${BUTTON}.menu.close(); 0`);
    for (const ending of ["Escape", "click"]) {
      const mark = s.logMark();
      await choose(s, "Pick a Window…");
      await s.waitForLog(/picking a window/, mark);
      await s.pointTo(x, y);
      await s.waitFor(
        () =>
          s.eval<boolean>(
            `!!global.stage.get_actor_at_pos(2, ${x}, ${y}) && global.get_pointer()[0] === ${x}`,
          ),
        (over) => over,
        { what: "the pointer over the picker" },
      );
      assert.equal(await underPointer(), "none", `while picking, ${ending}`);
      if (ending === "Escape") await s.keys("Escape");
      // A click off every window picks nothing, so no dialog follows it.
      else await slowClick(s, 5, 5);
      await s.waitFor(letGo, (n) => n === 0, { what: "the grab let go" });
      assert.equal(await underPointer(), "none", `after ${ending}`);
    }
  });
});

test("panel: picking leaves the overview, which draws windows elsewhere", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "100", "1");
    await s.waitForWindows(1);
    await s.settled();
    await s.eval(`Main.overview.show(); 0`);
    await s.waitFor(
      () => s.eval<boolean>(`Main.overview.visibleTarget && !Main.overview.animationInProgress`),
      (shown) => shown,
      { what: "the overview shown" },
    );
    const mark = s.logMark();
    await choose(s, "Pick a Window…");
    await s.waitForLog(/picking a window/, mark);
    await s.waitFor(
      () => s.eval<boolean>(`Main.overview.visible`),
      (visible) => !visible,
      { what: "the overview gone" },
    );
    await s.keys("Escape");
    await s.waitFor(
      () => s.eval<number>("Main.modalCount"),
      (n) => n === 0,
      { what: "the grab let go" },
    );
  });
});

test("panel: a focused window that is not tiled still names the screen", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "100", "1");
    const [a, b] = await s.waitForWindows(2);
    await s.settled();
    await s.eval(
      `global.get_window_actors().map(x => x.meta_window).find(w => w.get_id() === ${b.id}).move_to_monitor(1); 0`,
    );
    await s.settled();
    await s.focus(b.title);
    const wmClass = await s.eval<string>(`global.display.focus_window.get_wm_class()`);
    await s.setSetting("blacklist-wm-classes", "as", [`${wmClass}:${b.title}`]);
    await s.waitFor(
      () => tiled(s, b.id),
      (yes) => !yes,
      { what: "the window out of the layout" },
    );
    await s.focus(a.title);
    await s.focus(b.title);

    await s.waitFor(
      () => items(s),
      (labels) => labels.includes("No Tiling"),
      { what: "the menu" },
    );
    const header = await s.eval<string>(`${BUTTON}.menu._getMenuItems()[0].label.text`);
    assert.equal(header, "Workspace 1, Monitor 2");
    await choose(s, "No Tiling");
    await s.eval(`${BUTTON}.menu.close(); 0`);

    // The icon follows focus to and from the unmanaged window.
    const icon = (): Promise<string> =>
      s.eval<string>(`${BUTTON}.get_first_child().gicon.to_string().split("/").pop()`);
    await s.focus(a.title);
    await s.waitFor(icon, (name) => name === "tiling-mode-symbolic.svg", { what: "the first screen's icon" });
    await s.focus(b.title);
    await s.waitFor(icon, (name) => name === "tiling-off-symbolic.svg", { what: "the second screen's icon" });
    // The name alone passes when the path is wrong and St draws nothing.
    assert.ok(
      await s.eval<boolean>(`${BUTTON}.get_first_child().gicon.get_file().query_exists(null)`),
      "the icon's file exists",
    );
  });
});

const outlineRect = (s: Session): Promise<string> =>
  s.eval<string>(`(() => {
  const h = Main.uiGroup.get_children().find(c => c.name === "parquet-pick-highlight");
  return h?.visible ? [h.x, h.y, h.width, h.height].join(",") : "none"; })()`);

test("panel: a focus mode thumbnail can be picked", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    await s.settled();
    await choose(s, "Focus Mode");
    await s.eval(`${BUTTON}.menu.close(); 0`);
    const [thumb] = await s.waitFor(
      () => s.thumbnails(),
      (list) => list.length === 1 && list[0].visible,
      { what: "a thumbnail" },
    );
    await s.settled();
    const { x, y, width, height } = (await s.thumbnails())[0].rect;
    const title = await s.eval<string>(`global.get_window_actors().map(a => a.meta_window)
      .find(w => w.get_id() === ${thumb.id}).get_title()`);

    const mark = s.logMark();
    await choose(s, "Pick a Window…");
    await s.waitForLog(/picking a window/, mark);
    await s.pointTo(x + Math.round(width / 2), y + Math.round(height / 2));
    await s.waitFor(
      () => outlineRect(s),
      (o) => o !== "none",
      { what: "the thumbnail outlined" },
    );
    await slowClick(s, x + Math.round(width / 2), y + Math.round(height / 2));
    await s.waitForLog(new RegExp(`picked ${title}`), mark);
    await ruleWindowShown(s);
    await s.keys("Escape");
  });
});
