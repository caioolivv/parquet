// SPDX-License-Identifier: GPL-3.0-or-later

// #251: the menu a right-click on a title bar opens has a checked "Float" item
// under "Always on Top", which floats and tiles the window as Super+Backspace
// does. It is greyed where that would do nothing, and only windows Parquet
// manages have it (the dialog's scenario passes without the item too).

import assert from "node:assert/strict";
import { test } from "node:test";

import { centered, rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

interface MenuItem {
  label: string;
  checked: boolean;
  sensitive: boolean;
  rect: Rect;
}

// The items of the open window menu, in order; none when no menu is open.
const menu = (s: Session): Promise<MenuItem[]> =>
  s.eval<MenuItem[]>(`(() => {
    const all = (a) => [a, ...a.get_children().flatMap(all)];
    return Main.layoutManager.uiGroup.get_children()
      .filter(a => a.visible && a.has_style_class_name?.("window-menu"))
      .flatMap(all)
      .filter(a => a.has_style_class_name?.("popup-menu-item") && typeof a.label?.text === "string")
      .map(a => {
        const [x, y] = a.get_transformed_position(), [width, height] = a.get_transformed_size();
        // 2 is PopupMenu.Ornament.CHECK.
        return { label: a.label.text, checked: a._ornament === 2, sensitive: a.sensitive,
          rect: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } };
      });
  })()`);

const waitMenu = (s: Session, open: boolean): Promise<MenuItem[]> =>
  s.waitFor(
    () => menu(s),
    (items) => items.length > 0 === open,
    { what: `the window menu ${open ? "open" : "closed"}` },
  );

// With the button held for a moment, as a hand does.
async function rightClick(s: Session, x: number, y: number): Promise<void> {
  await s.pointTo(x, y);
  await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
    const send = (state) => global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_SECONDARY, state);
    send(C.ButtonState.PRESSED);
    G.timeout_add(G.PRIORITY_DEFAULT, 80, () => { send(C.ButtonState.RELEASED); return G.SOURCE_REMOVE; });
    0`);
}

// By a right-click on the title bar, or by the shell's shortcut where there is
// none to click.
async function openMenu(s: Session, w: WindowState, how: "click" | "keys" = "click"): Promise<MenuItem[]> {
  await s.focus(w.title);
  const [now] = (await s.settled()).filter((x) => x.id === w.id);
  if (how === "keys") await s.keys("Alt_L", "space");
  // Clear of the notification the sandbox shows at the top middle.
  else await rightClick(s, now.frame.x + 400, now.frame.y + 18);
  return waitMenu(s, true);
}

async function choose(s: Session, label: string): Promise<void> {
  // Once the menu has come to rest, or the click lands where the item was.
  let last = "";
  const items = await s.waitFor(
    () => menu(s),
    (found) => {
      const at = JSON.stringify(found.map((i) => i.rect));
      const still = at === last && found.some((i) => i.label === label && i.rect.width > 0);
      last = at;
      return still;
    },
    { what: "the menu at rest" },
  );
  const { rect: at } = items.find((i) => i.label === label)!;
  // Under the pointer the item takes the key focus, and Return activates it: a
  // virtual button's click on a menu item is now and then ignored under load.
  await s.pointTo(at.x + at.width / 2, at.y + at.height / 2);
  await s.waitFor(
    () => s.eval<string | null>("global.stage.get_key_focus()?.label?.text ?? null"),
    (focused) => focused === label,
    { what: `${label} to have the key focus` },
  );
  await s.keys("Return");
  await waitMenu(s, false);
}

async function close(s: Session): Promise<void> {
  await s.keys("Escape");
  await waitMenu(s, false);
}

const float = (items: MenuItem[]): MenuItem | undefined => items.find((i) => i.label === "Float");

const floating = (s: Session, id: number, wanted: boolean): Promise<unknown> =>
  s.waitFor(
    () => s.snapshot(),
    (sn) => sn.floating.some((f) => f.id === id) === wanted,
    { what: `window ${id} ${wanted ? "floating" : "tiled"}` },
  );

test("float menu: the item under Always on Top floats the window and tiles it back, checked while it floats", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left, right] = (await openInTurn(s, 2)).sort((a, b) => a.frame.x - b.frame.x);
    const [{ workArea }] = await s.monitors();

    let items = await openMenu(s, right);
    const labels = items.map((i) => i.label);
    assert.equal(labels.indexOf("Float"), labels.indexOf("Always on Top") + 1, labels.join(", "));
    assert.equal(float(items)?.checked, false);
    assert.equal(float(items)?.sensitive, true);
    await choose(s, "Float");
    await floating(s, right.id, true);
    const floated = (await s.settled()).find((w) => w.id === right.id)!;
    assert.equal(rect(floated.frame), rect(centered({ width: 640, height: 400 }, workArea)));
    assert.deepEqual(await checkInvariants(s), []);

    items = await openMenu(s, floated);
    assert.equal(float(items)?.checked, true);
    await choose(s, "Float");
    await floating(s, right.id, false);
    const back = await s.settled();
    assert.equal(rect(back.find((w) => w.id === right.id)!.frame), rect(right.frame), "back in its tile");
    assert.equal(rect(back.find((w) => w.id === left.id)!.frame), rect(left.frame));
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("float menu: the focused window of focus mode floats from it", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    await s.keys("Shift_L", "Super_L", "f");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => (sn.focusMode?.length ?? 0) === 1,
      { what: "focus mode" },
    );
    await openMenu(s, ws[2]);
    await choose(s, "Float");
    await floating(s, ws[2].id, true);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("float menu: greyed for a full-screen window and with tiling off", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w] = await openInTurn(s, 2);
    const meta = `global.get_window_actors().map(a => a.meta_window).find(x => x.get_id() === ${w.id})`;
    await s.focus(w.title);
    await s.eval(`${meta}.make_fullscreen(); 0`);
    await s.waitFor(
      () => s.eval<boolean>(`${meta}.is_fullscreen()`),
      (full) => full,
      { what: "full screen" },
    );
    assert.equal(float(await openMenu(s, w, "keys"))?.sensitive, false, "full screen");
    await close(s);

    await s.eval(`${meta}.unmake_fullscreen(); 0`);
    await s.settled();
    await s.keys("Shift_L", "Super_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => (sn.noTiling?.length ?? 0) === 1,
      { what: "tiling off" },
    );
    assert.equal(float(await openMenu(s, w, "keys"))?.sensitive, false, "tiling off");
    await close(s);
  });
});

test("float menu: a dialog, which Parquet leaves alone, has no item", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("--dialog", "modal", "--maximize-at", "0", "--dialog-at", "300");
    await s.waitForWindows(2, "test-dialog");
    const dialog = await s.window("test-dialog child");
    const items = await openMenu(s, dialog, "keys");
    assert.ok(items.some((i) => i.label === "Close"));
    assert.equal(float(items), undefined);
    await close(s);
  });
});

test("float menu: gone once the extension is off, and an item left open does nothing", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w] = await openInTurn(s, 2);
    await openMenu(s, w);
    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(
      () => s.extensionState(),
      (state) => state !== 1,
      { what: "the extension off" },
    );
    await choose(s, "Float");
    const after = await openMenu(s, w);
    assert.ok(after.some((i) => i.label === "Close"));
    assert.equal(float(after), undefined);
    await close(s);
  });
});
