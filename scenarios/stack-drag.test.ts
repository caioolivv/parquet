// SPDX-License-Identifier: GPL-3.0-or-later

// #250: the bar moves a tile with all of its tabs, including a hidden tab.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shapeOf, short, treeOn } from "./lib/assert.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

async function button(s: Session, pressed: boolean): Promise<void> {
  await s.eval(`const C = imports.gi.Clutter;
    global._testPtr.notify_button(imports.gi.GLib.get_monotonic_time(), C.BUTTON_PRIMARY,
      C.ButtonState.${pressed ? "PRESSED" : "RELEASED"}); 0`);
}

async function makeStack(s: Session, flags: string[] = []): Promise<WindowState[]> {
  const windows = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
  const [, , shown] = windows;
  await s.focus(shown.title);
  await s.keys("Super_L", "Shift_L", "Alt_L", "k");
  await s.waitFor(
    () => s.snapshot(),
    (snap) => shapeOf(treeOn(snap, shown.monitor), short) === "V(w1, S(w2, *w3))",
    { what: "the source stack" },
  );
  return (await s.settled()).sort((a, b) => a.title.localeCompare(b.title));
}

async function tabPoint(s: Session, tabId: number): Promise<[number, number]> {
  const tab = (await s.stackThumbnails()).find((x) => x.id === tabId)!.rect;
  return [Math.round(tab.x + tab.width * 0.8), Math.round(tab.y + tab.height / 2)];
}

async function pressTab(s: Session, tabId: number): Promise<[number, number]> {
  const [x, y] = await tabPoint(s, tabId);
  await s.pointTo(x, y);
  await s.waitFor(
    () =>
      s.eval<boolean>(
        `global.window_group.get_children().flatMap(a => a.get_children()).find(a => a.name === "parquet-stack:${tabId}")?.hover === true`,
      ),
    Boolean,
    { what: "pointer over the tab" },
  );
  await button(s, true);
  await s.waitFor(
    () => s.eval<boolean>(`global.stage.get_grab_actor()?.name === "parquet-stack-strip"`),
    Boolean,
    { what: "the bar holds the pointer" },
  );
  return [x, y];
}

async function startDrag(s: Session, tabId: number, window: WindowState): Promise<void> {
  const [x, y] = await pressTab(s, tabId);
  await s.pointTo(x - 20, y + 20);
  await s.waitFor(
    () => s.windows(),
    (all) => {
      const frame = all.find((w) => w.id === window.id)!.frame;
      return frame.x === window.frame.x - 20 && frame.y === window.frame.y + 20;
    },
    { what: "shown window follows the pointer offset on both axes" },
  );
}

for (const drop of ["swap", "split", "stack"] as const) {
  test(`stack drag: ${drop} moves both members`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [w1, w2, w3] = await makeStack(s, drop === "split" ? ["--slow-commit", "70"] : []);
      const target = w1.frame;
      const source = w3.frame;
      if (drop === "stack") await s.keys("Shift_L");
      await startDrag(s, drop === "swap" ? w3.id : w2.id, w3);
      if (drop === "stack")
        await s.eval(
          `global._testKb.notify_keyval(imports.gi.GLib.get_monotonic_time(), imports.gi.Clutter.KEY_Control_L, imports.gi.Clutter.KeyState.PRESSED); 0`,
        );
      await s.pointTo(target.x + target.width / 2, target.y + target.height * (drop === "split" ? 0.9 : 0.5));
      await s.waitFor(
        () => s.windows(),
        (all) => all.find((w) => w.id === w3.id)!.frame.x < source.x - 40,
        { what: "the whole stack is dragged to the target" },
      );
      await button(s, false);
      await s.waitForLog(/drag end/, 0);
      if (drop === "stack")
        await s.eval(
          `global._testKb.notify_keyval(imports.gi.GLib.get_monotonic_time(), imports.gi.Clutter.KEY_Control_L, imports.gi.Clutter.KeyState.RELEASED); 0`,
        );
      const expected =
        drop === "swap" ? "V(S(w2, *w3), w1)" : drop === "split" ? "H(w1, S(w2, *w3))" : "S(w1, w2, *w3)";
      await s.waitFor(
        () => s.snapshot(),
        (snap) => shapeOf(treeOn(snap, 0), short) === expected,
        { what: expected },
      );
      const final = await s.settled();
      assert.deepEqual(final.find((w) => w.id === w2.id)!.frame, final.find((w) => w.id === w3.id)!.frame);
      assert.equal(final.find((w) => w.id === w2.id)!.actor?.visible, false);
    });
  });
}

for (const off of [false, true]) {
  test(`stack drag: second monitor ${off ? "with tiling off" : "empty and tiled"}`, async (t) => {
    await withSession(t, { monitors: 2 }, async (s) => {
      await s.setAnimations(true);
      const [, hidden, shown] = await makeStack(s);
      const target = shown.monitor === 0 ? 1 : 0;
      const area = (await s.monitors())[target].workArea;
      if (off) {
        await s.setSetting("layout-mode-overrides", "a(iss)", [[0, `Meta-${target}`, "none"]]);
        await s.waitFor(
          () => s.snapshot(),
          (sn) => sn.noTiling?.some((k) => k.monitor === target) === true,
          { what: "tiling off on the target" },
        );
      }
      await startDrag(s, shown.id, shown);
      const x = Math.round(area.x + area.width * 0.8),
        y = Math.round(area.y + area.height * 0.25);
      await s.pointTo(x, y);
      const landed = await s.waitFor(
        () => s.windows(),
        (ws) => ws.find((w) => w.id === shown.id)?.monitor === target,
        { what: "the shown member reaches the second monitor" },
      );
      await button(s, false);
      await s.waitForLog(/drag end/, 0);
      const final = await s.settled();
      const a = final.find((w) => w.id === shown.id)!,
        b = final.find((w) => w.id === hidden.id)!;
      assert.equal(a.monitor, target);
      assert.equal(b.monitor, target);
      assert.deepEqual(b.frame, a.frame);
      assert.equal(b.actor?.visible, off);
      if (off) assert.deepEqual(a.frame, landed.find((w) => w.id === shown.id)!.frame);
      else assert.equal(shapeOf(treeOn(await s.snapshot(), target), short), "S(w2, *w3)");
    });
  });
}

test("stack drag: sub-threshold motion clicks the tab", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, hidden, shown] = await makeStack(s);
    const [x, y] = await pressTab(s, hidden.id);
    await s.pointTo(x + 3, y + 2);
    assert.deepEqual((await s.windows()).find((w) => w.id === shown.id)!.frame, shown.frame);
    await button(s, false);
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === hidden.id,
      { what: "clicked tab is shown" },
    );
    assert.equal(shapeOf(treeOn(await s.snapshot(), 0), short), "V(w1, S(*w2, w3))");
    const tab = (await s.stackThumbnails()).find((x) => x.id === shown.id)!.rect;
    await s.click(Math.round(tab.x + tab.width * 0.8), Math.round(tab.y + tab.height / 2));
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === shown.id,
      { what: "a quick click on the other tab is delivered" },
    );
    assert.equal(await s.eval("global.stage.get_grab_actor()?.name === 'parquet-stack-strip'"), false);
  });
});

for (const interrupt of ["close", "close shown", "open", "switch", "overview", "lock", "disable"] as const) {
  test(`stack drag: ${interrupt} cancels a held stack`, async (t) => {
    await withSession(t, {}, async (s) => {
      const [, hidden, shown] = await makeStack(s);
      await startDrag(s, shown.id, shown);
      const mark = s.logMark();
      switch (interrupt) {
        case "close":
          await s.closeWindow(hidden.id);
          break;
        case "close shown":
          await s.closeWindow(shown.id);
          break;
        case "open":
          s.spawn("1", "0", "1", "--first-index", "4");
          await s.waitForWindows(4);
          break;
        case "switch":
          await s.focus(hidden.title);
          break;
        case "overview":
          await s.eval("Main.overview.show(); 0");
          break;
        case "lock":
          await s.lock();
          break;
        case "disable":
          await s.eval(`Main.extensionManager.disableExtension("${UUID}"); 0`);
          break;
      }
      await s.waitForLog(/drag end/, mark);
      assert.equal(await s.eval("global.stage.get_grab_actor()?.name === 'parquet-stack-strip'"), false);
      assert.equal(
        await s.eval('Main.uiGroup.get_children().some(a => a.name === "parquet-drag-preview")'),
        false,
      );
      await button(s, false);
      if (interrupt === "overview") await s.eval("Main.overview.hide(); 0");
      if (interrupt === "lock") await s.unlock();
      if (interrupt !== "disable") await s.settled();
    });
  });
}

test("stack drag: a smaller monitor refuses the whole stack", async (t) => {
  await withSession(t, { monitors: 2, flags: ["size=1920x1080,800x720"] }, async (s) => {
    const [, hidden, shown] = await makeStack(s, ["--min-width", "900"]);
    const source = (await s.snapshot()).trees;
    const target = (await s.monitors()).find((m) => m.geometry.width === 800)!.workArea;
    await startDrag(s, shown.id, shown);
    const mark = s.logMark();
    await s.pointTo(target.x + target.width / 2, target.y + target.height / 2);
    await s.waitFor(
      () =>
        s.eval<boolean>(
          `Main.uiGroup.get_children().some(a => a.name === "parquet-drag-preview" && a.visible)`,
        ),
      Boolean,
      { what: "the drop preview" },
    );
    await button(s, false);
    await s.waitForLog(/refused drop stack/, mark);
    await s.waitForLog(/shake test-window/, mark);
    const final = await s.settled();
    assert.deepEqual((await s.snapshot()).trees, source);
    assert.deepEqual(final.find((w) => w.id === shown.id)!.frame, shown.frame);
    assert.equal(final.find((w) => w.id === hidden.id)!.actor?.visible, false);
  });
});

test("stack drag: pointer offset on a 125% monitor", async (t) => {
  await withSession(t, { monitors: 2, flags: ["size=1920x1080,1280x720"] }, async (s) => {
    await s.applyMonitors([
      { x: 0, y: 0, scale: 1.25, primary: true, connector: "Meta-0" },
      { x: 1536, y: 0, primary: false, connector: "Meta-1" },
    ]);
    await s.waitFor(
      () => s.monitors(),
      (mons) => mons[0].geometry.width === 1536,
      { what: "125% scale" },
    );
    const [, , shown] = await makeStack(s);
    await startDrag(s, shown.id, shown);
    await button(s, false);
    await s.waitForLog(/drag end/, 0);
    assert.deepEqual((await s.settled()).find((w) => w.id === shown.id)!.frame, shown.frame);
  });
});

test("stack drag: the bar padding is a handle and Alt leaves the drop unchanged", async (t) => {
  await withSession(t, {}, async (s) => {
    const [target, , shown] = await makeStack(s);
    const tab = (await s.stackThumbnails()).find((a) => a.id === shown.id)!.rect;
    const x = tab.x + tab.width + 1,
      y = tab.y + Math.round(tab.height / 2);
    await s.pointTo(x, y);
    await s.waitFor(
      () =>
        s.eval<string>(
          `global.stage.get_actor_at_pos(imports.gi.Clutter.PickMode.REACTIVE, ${x}, ${y}).name`,
        ),
      (name) => name === "parquet-stack-bar",
      { what: "pointer over the bar padding" },
    );
    await button(s, true);
    await s.waitFor(
      () => s.eval<boolean>(`global.stage.get_grab_actor()?.name === "parquet-stack-strip"`),
      Boolean,
      { what: "the bar holds the pointer" },
    );
    await s.pointTo(x - 20, y + 20);
    await s.waitFor(
      () => s.windows(),
      (ws) => ws.find((w) => w.id === shown.id)!.frame.x === shown.frame.x - 20,
      { what: "the padding moves the stack" },
    );
    await s.eval(
      `global._testKb.notify_keyval(imports.gi.GLib.get_monotonic_time(), imports.gi.Clutter.KEY_Alt_L, imports.gi.Clutter.KeyState.PRESSED); 0`,
    );
    await s.pointTo(target.frame.x + target.frame.width / 2, target.frame.y + target.frame.height / 2);
    await button(s, false);
    await s.waitForLog(/drag end/, 0);
    await s.eval(
      `global._testKb.notify_keyval(imports.gi.GLib.get_monotonic_time(), imports.gi.Clutter.KEY_Alt_L, imports.gi.Clutter.KeyState.RELEASED); 0`,
    );
    assert.equal(shapeOf(treeOn(await s.snapshot(), 0), short), "V(S(w2, *w3), w1)");
  });
});

test("stack drag: a touch on an inactive tab still shows it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, hidden] = await makeStack(s);
    const { rect } = (await s.stackThumbnails()).find((a) => a.id === hidden.id)!;
    await s.eval(`const C = imports.gi.Clutter;
      global._stackTouch = global.stage.context.get_backend().get_default_seat().create_virtual_device(C.InputDeviceType.TOUCHSCREEN_DEVICE); 0`);
    await s.waitFor(
      () =>
        s.eval<boolean>(
          `global.stage.context.get_backend().get_default_seat().list_devices().some(d => d.get_device_type() === imports.gi.Clutter.InputDeviceType.TOUCHSCREEN_DEVICE)`,
        ),
      Boolean,
      { what: "the virtual touchscreen" },
    );
    await s.eval(`const now = () => imports.gi.GLib.get_monotonic_time();
      global._stackTouch.notify_touch_down(now(), 0, ${Math.round(rect.x + rect.width * 0.8)}, ${Math.round(rect.y + rect.height / 2)});
      global._stackTouch.notify_touch_up(now(), 0); 0`);
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === hidden.id,
      { what: "touched tab shown" },
    );
  });
});

test("stack drag: Ctrl refuses the merge when a hidden member cannot fit", async (t) => {
  await withSession(t, { monitors: 2, flags: ["size=1920x1080,800x720"] }, async (s) => {
    const [, hidden, shown] = await makeStack(s, ["--min-width", "900"]);
    s.spawn("1", "0", "1", "--first-index", "4");
    const target = (await s.waitForWindows(4)).find((w) => w.title.endsWith("w4"))!;
    await s.settled();
    await s.eval(
      `global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${target.id}).move_to_monitor(1); 0`,
    );
    await s.waitFor(
      () => s.windows(),
      (ws) => ws.find((w) => w.id === target.id)?.monitor === 1,
      { what: "a tile on the smaller monitor" },
    );
    await s.focus(shown.title);
    const windows = await s.settled();
    const before = (await s.snapshot()).trees;
    const frame = windows.find((w) => w.id === target.id)!.frame;
    const source = windows.find((w) => w.id === shown.id)!;
    await startDrag(s, shown.id, source);
    await s.eval(
      `global._testKb.notify_keyval(imports.gi.GLib.get_monotonic_time(), imports.gi.Clutter.KEY_Control_L, imports.gi.Clutter.KeyState.PRESSED); 0`,
    );
    const mark = s.logMark();
    await s.pointTo(frame.x + frame.width / 2, frame.y + frame.height / 2);
    await button(s, false);
    await s.waitForLog(/refused drop stack/, mark);
    await s.eval(
      `global._testKb.notify_keyval(imports.gi.GLib.get_monotonic_time(), imports.gi.Clutter.KEY_Control_L, imports.gi.Clutter.KeyState.RELEASED); 0`,
    );
    await s.waitForLog(/shake test-window/, mark);
    const final = await s.settled();
    assert.deepEqual((await s.snapshot()).trees, before);
    assert.deepEqual(final.find((w) => w.id === shown.id)!.frame, source.frame);
    assert.equal(final.find((w) => w.id === hidden.id)!.actor?.visible, false);
  });
});

test("stack drag: the window title bar still moves just the shown member on an edge drop", async (t) => {
  await withSession(t, {}, async (s) => {
    const [target, hidden, shown] = await makeStack(s);
    await s.drag(
      shown.id,
      [shown.frame.x + Math.round(shown.frame.width / 2), shown.frame.y + 18],
      [
        target.frame.x + Math.round(target.frame.width / 2),
        target.frame.y + Math.round(target.frame.height * 0.1),
      ],
    );
    await s.waitForLog(/drag end: .* -> split-insert/, 0);
    await s.waitFor(
      () => s.snapshot(),
      (snap) => shapeOf(treeOn(snap, 0), short) === "V(H(w3, w1), w2)",
      { what: "only the shown window was split out" },
    );
    assert.equal((await s.settled()).find((w) => w.id === hidden.id)!.actor?.visible, true);
  });
});

test("stack drag: the pointer can reach a monitor with tiling off before the window does", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [, hidden, shown] = await makeStack(s);
    const target = shown.monitor === 0 ? 1 : 0;
    const area = (await s.monitors())[target].workArea;
    await s.setSetting("layout-mode-overrides", "a(iss)", [[0, `Meta-${target}`, "none"]]);
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.noTiling?.some((k) => k.monitor === target) === true,
      { what: "tiling off on the target" },
    );
    await startDrag(s, shown.id, shown);
    await s.pointTo(area.x + 8, area.y + area.height / 2);
    const held = await s.waitFor(
      () => s.windows(),
      (ws) => ws.find((w) => w.id === shown.id)!.frame.x > shown.frame.x + 20,
      { what: "the pointer crossed the monitor edge" },
    );
    assert.equal(held.find((w) => w.id === shown.id)!.monitor, shown.monitor);
    await button(s, false);
    await s.waitForLog(/drag end/, 0);
    const final = await s.settled();
    for (const id of [hidden.id, shown.id]) {
      const window = final.find((w) => w.id === id)!;
      assert.equal(window.monitor, target);
      assert.ok(window.actor?.visible);
    }
    assert.deepEqual(
      final.find((w) => w.id === hidden.id)!.frame,
      final.find((w) => w.id === shown.id)!.frame,
    );
  });
});

// The button takes its click through a gesture and lets the press bubble to
// the tab, which must not hold the stack for it.
for (const which of ["hidden", "shown"] as const) {
  test(`stack drag: the close button of the ${which} tab closes its window`, async (t) => {
    await withSession(t, {}, async (s) => {
      const [, hidden, shown] = await makeStack(s);
      const { id } = which === "hidden" ? hidden : shown;
      const at = await s.eval<[number, number]>(`const tab = global.window_group.get_children()
        .flatMap(a => a.get_children()).find(a => a.name === "parquet-stack:${id}");
        const button = tab.get_children().find(a => a instanceof imports.gi.St.Button);
        const [x, y] = button.get_transformed_position();
        [x + button.width / 2, y + button.height / 2]`);
      await s.click(...at);
      await s.waitFor(
        () => s.windows(),
        (all) => all.length === 2 && !all.some((w) => w.id === id),
        { what: "the closed tab's window to go" },
      );
      await s.settled();
    });
  });
}

// Activating the shown window gives the focus to its dialog.
test("stack drag: a stack whose shown window has a modal dialog", async (t) => {
  await withSession(t, {}, async (s) => {
    const [neighbor, member] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    s.spawn("--dialog", "modal", "--maximize-at", "0", "--dialog-at", "5000", "--parent-delay", "2000");
    const [parent] = await s.waitForWindows(1, "test-dialog parent");
    await s.settled();
    await s.focus(parent.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2 && tabs.some((tab) => tab.id === member.id),
      { what: "the parent stacked onto the second window" },
    );
    await s.waitForWindows(1, "test-dialog child");
    await s.settled();
    await s.focus(neighbor.title);
    const shown = (await s.window(parent.title))!;
    await startDrag(s, parent.id, shown);
    const area = neighbor.frame;
    await s.pointTo(area.x + area.width / 2, area.y + area.height / 2);
    await button(s, false);
    await s.waitForLog(/drag end/, 0);
    const final = await s.settled();
    const tile = final.find((w) => w.id === parent.id)!.frame;
    assert.ok(tile.x < final.find((w) => w.id === neighbor.id)!.frame.x, "the stack took the left tile");
    assert.deepEqual(final.find((w) => w.id === member.id)!.frame, tile);
  });
});

// Such a window is on every workspace, and its tile stays where it was.
for (const how of ["sticky", "secondary monitor"] as const) {
  test(`stack drag: a tab still clicks after a workspace switch, ${how}`, async (t) => {
    await withSession(t, { monitors: how === "sticky" ? 1 : 2 }, async (s) => {
      if (how !== "sticky") {
        await s.eval(`new imports.gi.Gio.Settings({schema_id: "org.gnome.mutter"})
          .set_boolean("workspaces-only-on-primary", true); 0`);
        const primary = await s.eval<number>("global.display.get_primary_monitor()");
        const { workArea } = (await s.monitors())[1 - primary];
        await s.pointTo(workArea.x + 200, workArea.y + 200);
      }
      const [, hidden, shown] = await makeStack(s);
      if (how === "sticky")
        await s.eval(`for (const a of global.get_window_actors())
          if ([${hidden.id}, ${shown.id}].includes(Number(a.meta_window.get_id()))) a.meta_window.stick(); 0`);
      await s.eval(`global.workspace_manager.append_new_workspace(false, global.get_current_time());
        global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time()); 0`);
      await s.settled();
      await s.click(...(await tabPoint(s, hidden.id)));
      await s.waitFor(
        () => s.focusedId(),
        (id) => id === hidden.id,
        { what: "the clicked tab to show" },
      );
    });
  });
}

test("stack drag: a window opening during a click on a tab leaves the click", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, hidden] = await makeStack(s);
    await pressTab(s, hidden.id);
    s.spawn("1", "0", "1", "--first-index", "4");
    await s.waitForWindows(4);
    await button(s, false);
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === hidden.id,
      { what: "the clicked tab to show" },
    );
    await s.settled();
  });
});

test("stack drag: Escape puts the stack back", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, , shown] = await makeStack(s);
    const before = (await s.snapshot()).trees;
    await startDrag(s, shown.id, shown);
    const mark = s.logMark();
    await s.keys("Escape");
    await s.waitForLog(/drag end/, mark);
    await button(s, false);
    const final = await s.settled();
    assert.deepEqual((await s.snapshot()).trees, before);
    assert.deepEqual(final.find((w) => w.id === shown.id)!.frame, shown.frame);
  });
});

// Both clicks are queued before the shell handles the first one. Passes without
// the guard against a second press too: the shell still hears the release.
test("stack drag: a queued double click releases the pointer", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, hidden] = await makeStack(s);
    const [x, y] = await tabPoint(s, hidden.id);
    await s.pointTo(x, y);
    await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      for (let i = 0; i < 2; i++)
        for (const state of ["PRESSED", "RELEASED"])
          global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState[state]);
      0`);
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === hidden.id,
      { what: "the clicked tab to show" },
    );
    await s.waitFor(
      () => s.eval<boolean>("global.stage.get_grab_actor()?.name === 'parquet-stack-strip'"),
      (held) => !held,
      { what: "the pointer to be free" },
    );
    await s.settled();
  });
});
