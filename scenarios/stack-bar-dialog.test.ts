// SPDX-License-Identifier: GPL-3.0-or-later

// #209: the stack bar stays highlighted while a dialog of its shown window
// has the focus. The last test passes without the fix: it keeps a hidden
// member's dialog from counting. No slow client: nothing here waits for a
// commit, the bar only changes color with the focus.

import assert from "node:assert/strict";
import { test } from "node:test";

import { schemeFor, tabPalette, type TabPalette } from "../src/model/TabStyle.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const CHILD = "test-dialog child";

async function checkBar(s: Session, palette: TabPalette, focus: number, lit: boolean): Promise<void> {
  await s.waitFor(
    () =>
      s.eval<{ focus: number; color: string; tabs: number[] }>(`const strip = global.window_group
        .get_children().find(c => c.name === "parquet-stack-strip" && c.is_mapped());
        const children = strip.get_children().filter(c => c.is_mapped());
        const bar = children.find(c => c.name === "parquet-stack-bar");
        ({ focus: Number(global.display.focus_window?.get_id()),
           color: bar.get_theme_node().get_background_color().to_string(),
           tabs: children.filter(c => c.name?.startsWith("parquet-stack:")).map(c => c.opacity) })`),
    (v) =>
      v.focus === focus &&
      v.color === (lit ? palette.bar : palette.backdropBar) + "ff" &&
      v.tabs.length === 2 &&
      v.tabs.every((o) => o === (lit ? 255 : 128)),
    { what: `the bar ${lit ? "highlighted" : "dimmed"} with window ${focus} focused` },
  );
}

interface Stacked {
  palette: TabPalette;
  // In a tile of its own, and the other window of the parent's stack.
  neighbor: WindowState;
  member: WindowState;
  parent: WindowState;
}

// The dialog client's parent window stacked onto the second window. Its child opens
// later, once the test has had time to get here.
async function stackDialogParent(s: Session, mode: string): Promise<Stacked> {
  const [neighbor, member] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
  s.spawn("--dialog", mode, "--maximize-at", "0", "--dialog-at", "5000", "--parent-delay", "2000");
  const [parent] = await s.waitForWindows(1, "test-dialog parent");
  await s.settled();
  await s.focus(parent.title);
  await s.keys("Super_L", "Shift_L", "Alt_L", "k");
  await s.waitFor(
    () => s.stackThumbnails(),
    (tabs) => tabs.length === 2 && tabs.some((tab) => tab.id === member.id),
    { what: "the parent stacked onto the second window" },
  );
  await s.settled();
  const scheme = await s.eval<string>(
    `new imports.gi.Gio.Settings({schema_id: "org.gnome.desktop.interface"}).get_string("color-scheme")`,
  );
  const palette = tabPalette(schemeFor(scheme));
  await checkBar(s, palette, parent.id, true);
  return { palette, neighbor, member, parent };
}

async function waitForChild(s: Session, parentId: number): Promise<WindowState> {
  const [child] = await s.waitForWindows(1, CHILD);
  return s.waitFor(
    () => s.window(child.title),
    (w) => w.transientFor === parentId,
    { what: "the child to have its parent" },
  );
}

for (const [name, mode] of [
  ["a dialog", "modal"],
  ["a nested dialog", "nested"],
]) {
  test(`stack bar: stays highlighted for ${name}`, async (t) => {
    await withSession(t, {}, async (s) => {
      const { palette, neighbor, parent } = await stackDialogParent(s, mode);
      const child = await waitForChild(s, parent.id);
      await checkBar(s, palette, child.id, true);
      if (mode === "nested") {
        const [grandchild] = await s.waitForWindows(1, "test-dialog grandchild");
        await checkBar(s, palette, grandchild.id, true);
        await s.closeWindow(grandchild.id);
        await checkBar(s, palette, child.id, true);
      }
      await s.focus(neighbor.title);
      await checkBar(s, palette, neighbor.id, false);
      await s.focus(child.title);
      await checkBar(s, palette, child.id, true);
      await s.closeWindow(child.id);
      await checkBar(s, palette, parent.id, true);
    });
  });
}

// A child that names its parent only after it has the focus, without which it
// would be tiled: keep it out of the layout.
async function stackLateParent(s: Session): Promise<Stacked> {
  await s.setSetting("float-list-wm-classes", "as", [`:${CHILD} (late parent)`]);
  return stackDialogParent(s, "late-nonmodal");
}

// Naming a parent redraws nothing, so the bar is only checked after the
// dialog is focused again.
test("stack bar: highlights for a dialog given its parent late once it is focused again", async (t) => {
  await withSession(t, {}, async (s) => {
    const { palette, neighbor, parent } = await stackLateParent(s);
    const [early] = await s.waitForWindows(1, CHILD);
    assert.equal(early.transientFor, null, "child opened with its parent already set");
    await checkBar(s, palette, early.id, false);
    const child = await waitForChild(s, parent.id);
    await s.focus(neighbor.title);
    await checkBar(s, palette, neighbor.id, false);
    await s.focus(child.title);
    await checkBar(s, palette, child.id, true);
    await s.closeWindow(child.id);
    await checkBar(s, palette, parent.id, true);
  });
});

test("stack bar: a hidden member's dialog does not highlight it", async (t) => {
  await withSession(t, {}, async (s) => {
    // A dialog that takes the focus shows its window. One that names its
    // parent afterwards does not, which leaves that window hidden.
    const { palette, member, parent } = await stackLateParent(s);
    await s.focus(member.title);
    await s.settled();
    await checkBar(s, palette, member.id, true);
    const child = await waitForChild(s, parent.id);
    // Naming a parent redraws nothing: a relayout draws the bar again.
    await s.setSetting("gap-inner", "i", 20);
    await s.settled();
    await checkBar(s, palette, child.id, false);
    assert.equal((await s.window(parent.title)).actor?.visible, false, "the child's parent is shown");
  });
});
