// SPDX-License-Identifier: GPL-3.0-or-later

// The top bar's button sets the current screen's mode, and picks a
// window with the pointer to stop or start tiling it, in a dialog. It keeps
// the place it is given in the top bar.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";

const BUTTON = `Main.panel.statusArea["parquet"]`;

// The menu's item labels, opening it as a click would (which rebuilds it).
function items(s: Session): Promise<string[]> {
  return s.eval(`const m = ${BUTTON}.menu; if (!m.isOpen) m.open();
    m._getMenuItems().map(i => i.label?.text ?? "").filter(t => t !== "")`);
}

async function choose(s: Session, label: string): Promise<void> {
  await s.waitFor(
    () => items(s),
    (labels) => labels.includes(label),
    { what: `"${label}" in the menu` },
  );
  await s.eval(
    `${BUTTON}.menu._getMenuItems().find(i => i.label?.text === ${JSON.stringify(label)}).activate(null); 0`,
  );
}

// The open pick dialog's buttons, or null while there is none.
const DIALOG = `Main.layoutManager.modalDialogGroup.get_children()
  .find(d => d.name === "parquet-pick-dialog" && d.visible)`;

function dialogButtons(s: Session): Promise<string[] | null> {
  return s.eval(`(() => { const d = ${DIALOG};
    return d ? d.dialogLayout.buttonLayout.get_children().map(b => b.label) : null; })()`);
}

async function press(s: Session, label: string): Promise<void> {
  await s.waitFor(
    () => dialogButtons(s),
    (labels) => labels?.includes(label) ?? false,
    { what: `"${label}" in the dialog` },
  );
  await s.eval(`${DIALOG}.dialogLayout.buttonLayout.get_children()
    .find(b => b.label === ${JSON.stringify(label)}).emit("clicked", 1); 0`);
  await s.waitFor(
    () => dialogButtons(s),
    (labels) => labels === null,
    { what: "the dialog closed" },
  );
}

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

// The stage's painted frames, counted from the first call on.
function paints(s: Session): Promise<number> {
  return s.eval<number>(`if (global._pr70Paints === undefined) {
      global._pr70Paints = 0; global.stage.connect("after-paint", () => { global._pr70Paints += 1; });
    } global.stage.queue_redraw(); global._pr70Paints`);
}

// A click a few frames after the move, since a press sent right after it goes
// where the pointer was, outside the pick's grab (Session.click sends it at
// once). See docs/mutter.md, "Focus and keyboard grabs".
async function slowClick(s: Session, x: number, y: number): Promise<void> {
  await s.pointTo(x, y);
  const start = await paints(s);
  await s.waitFor(
    () => paints(s),
    (n) => n >= start + 3,
    { what: "frames after the move" },
  );
  await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
    global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.PRESSED);
    global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED); 0`);
}

// Picks the window whose frame center is (x, y).
async function pick(s: Session, x: number, y: number): Promise<void> {
  const mark = s.logMark();
  await choose(s, "Pick a Window…");
  await s.waitForLog(/picking a window/, mark);
  await slowClick(s, x, y);
  await s.waitForLog(/picked /, mark);
}

test("panel: a picked window stops tiling, and tiles again", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    const [a] = await s.waitForWindows(2);
    const target = (await s.settled()).find((w) => w.id === a.id)!;
    const center = (r: { x: number; y: number; width: number; height: number }): [number, number] => [
      r.x + Math.round(r.width / 2),
      r.y + Math.round(r.height / 2),
    ];

    await s.eval(`${BUTTON}.menu.close(); 0`);
    await pick(s, ...center(target.frame));
    await press(s, "This Window");
    await s.waitFor(
      () => tiled(s, a.id),
      (yes) => !yes,
      { what: "the window out of the layout" },
    );
    const rules = await s.eval<string[]>(`Main.extensionManager.lookup("parquet@caioolivv.github.io").stateObj
      .getSettings().get_strv("blacklist-wm-classes")`);
    assert.equal(rules.length, 1);
    assert.ok(rules[0].endsWith(`:${target.title}`), rules[0]);

    // Picked again, it is listed: tile it again. The other window has taken
    // the screen, so this one is brought on top first.
    await s.focus(target.title);
    const left = (await s.settled()).find((w) => w.id === a.id)!;
    await s.eval(`${BUTTON}.menu.close(); 0`);
    await pick(s, ...center(left.frame));
    await press(s, "Tile Again");
    await s.waitFor(
      () => tiled(s, a.id),
      (yes) => yes,
      { what: "the window back in the layout" },
    );

    // Escape picks nothing, and lets go.
    await s.eval(`${BUTTON}.menu.close(); 0`);
    const mark = s.logMark();
    await choose(s, "Pick a Window…");
    await s.waitForLog(/picking a window/, mark);
    await s.keys("Escape");
    await s.waitFor(
      () => s.eval<number>("Main.modalCount"),
      (n) => n === 0,
      { what: "the grab let go" },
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

test("panel: the button keeps its place when another item is added", async (t) => {
  await withSession(t, {}, async (s) => {
    const place = (): Promise<string> =>
      s.eval(`(() => {
      const c = ${BUTTON}.container, p = c.get_parent();
      const box = p === Main.panel._leftBox ? "left" : p === Main.panel._centerBox ? "center" : "right";
      return box + " " + p.get_children().indexOf(c); })()`);
    await s.setSetting("panel-indicator-box", "s", "left");
    await s.setSetting("panel-indicator-position", "i", 1);
    await s.waitFor(place, (p) => p === "left 1", { what: "the button second on the left" });

    // An item added before it, as another extension would, or Top Bar
    // Organizer sorting the section: the button goes back to its place.
    await s.eval(`const b = new ${BUTTON}.constructor(0, "test-other", true);
      b.add_child(new (imports.gi.St.Label)({ text: "x" }));
      Main.panel.addToStatusArea("test-other", b, 0, "left"); 0`);
    await s.waitFor(place, (p) => p === "left 1", { what: "the button back in second place" });
    await s.eval(`Main.panel.statusArea["test-other"].destroy(); 0`);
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
    await press(s, "Cancel");
  });
});
