// SPDX-License-Identifier: GPL-3.0-or-later

// What the user set up survives the shell turning the extension off and on
// in one go, as it does when an extension enabled before it is disabled, or
// the screen locks with one there (docs/mutter.md, "Shell internals"), #107.
// A real extension is put ahead of Parquet, written to the sandbox's own /tmp,
// and the shell's own code does the rest. Turning Parquet itself off and on
// still starts afresh: that test passes on the fix's parent too, and is there
// to keep it so. The others fail there.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shapeOf, short, treeOn } from "./lib/assert.js";
import { assertFocusMode, toggle, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const DUMMY = "dummy@parquet.test";

type Picture = { tree: string; floating: number[]; focus: string };

// The tree on monitor 0, the floating windows and focus mode, in one line each.
async function picture(s: Session): Promise<Picture> {
  const snap = await s.snapshot();
  const focus = (snap.focusMode ?? []).map(
    (f) => `${short(f.centered.title)} | ${f.thumbnails.map((w) => short(w.title)).join(",")}`,
  );
  return {
    tree: shapeOf(treeOn(snap, 0), short),
    floating: snap.floating.map((w) => w.id).sort(),
    focus: focus.join("; "),
  };
}

async function waitForState(s: Session, state: number, what: string): Promise<void> {
  await s.waitFor(
    () => s.eval<number>(`Main.extensionManager.lookup("${UUID}").state`),
    (st) => st === state,
    { what },
  );
}

// Enables an extension that does nothing ahead of Parquet: Parquet is turned
// off while it is loaded, and on after, so it comes later in the shell's order.
async function putExtensionAhead(s: Session): Promise<void> {
  await s.eval(`Main.extensionManager.disableExtension("${UUID}"); 0`);
  await waitForState(s, 2, "Parquet off");
  await s.eval(`const dir = Gio.File.new_for_path("/tmp/parquet-dummy/${DUMMY}");
    dir.make_directory_with_parents(null);
    const versions = Main.extensionManager.lookup("${UUID}").metadata["shell-version"];
    const write = (name, text) => dir.get_child(name)
      .replace_contents(new TextEncoder().encode(text), null, false, 0, null);
    write("metadata.json", JSON.stringify({ uuid: "${DUMMY}", name: "Dummy", description: "-",
      "shell-version": versions }));
    write("extension.js", "exp" + "ort default class { enable() {} disable() {} }");
    // 2: ExtensionType.PER_USER.
    const ext = Main.extensionManager.createExtensionObject("${DUMMY}", dir, 2);
    Main.extensionManager.loadExtension(ext).then(() => Main.extensionManager.enableExtension("${DUMMY}"));
    0`);
  await s.waitFor(
    () => s.eval<number | null>(`Main.extensionManager.lookup("${DUMMY}")?.state ?? null`),
    (st) => st === 1,
    { what: "the other extension on" },
  );
  await s.eval(`Main.extensionManager.enableExtension("${UUID}"); 0`);
  await waitForState(s, 1, "Parquet on");
  const order = await s.eval<string>(`Main.extensionManager._extensionOrder.join(",")`);
  assert.equal(order, `${DUMMY},${UUID}`, "the other extension comes first");
}

// Four windows: w1's split moved, w4 stacked onto w3, w2 floating, and focus
// mode on with w1 centered.
async function setUp(s: Session): Promise<Picture> {
  const ws = await openInTurn(s, 4);
  const title = (n: number): string => ws.find((w) => short(w.title) === `w${n}`)!.title;
  await s.focus(title(4));
  await s.keys("Super_L", "Shift_L", "Alt_L", "h");
  await s.waitFor(
    () => picture(s),
    (p) => p.tree.includes("S("),
    { what: "w4 stacked" },
  );
  await s.focus(title(1));
  await s.keys("Super_L", "Control_L", "l");
  await s.waitFor(
    () => picture(s),
    (p) => /^V@/.test(p.tree),
    { what: "w1's split moved" },
  );
  await s.focus(title(2));
  await s.keys("Super_L", "BackSpace");
  await s.waitFor(
    () => picture(s),
    (p) => p.floating.length === 1,
    { what: "w2 floating" },
  );
  await s.focus(title(1));
  await toggle(s);
  await waitForMode(s, true);
  await s.settled();
  const before = await picture(s);
  assert.match(before.tree, /^V@0\.\d+\(w1, S\(w3, \*w4\)\)$/, "the state set up");
  assert.equal(before.focus, "w1 | w4,w3", "the stack's hidden window is a thumbnail too");
  return before;
}

test("enable/disable: focus mode, splits, a float and a stack survive another extension being disabled", async (t) => {
  await withSession(t, {}, async (s) => {
    await putExtensionAhead(s);
    const before = await setUp(s);
    const floatFrame = (ws: WindowState[]): Rect => ws.find((w) => w.id === before.floating[0])!.frame;
    const floatBefore = floatFrame(await s.windows());
    const mark = s.logMark();

    await s.eval(`Main.extensionManager.disableExtension("${DUMMY}"); 0`);
    await s.waitForLog(/Re-enable extension parquet/, mark);
    await waitForState(s, 1, "Parquet back on");

    await s.waitFor(
      () => picture(s),
      (p) => JSON.stringify(p) === JSON.stringify(before),
      { what: `the tree, floats and focus mode as before: ${JSON.stringify(before)}` },
    );
    assert.deepEqual(floatFrame(await s.settled()), floatBefore, "the float stays where it was");
    const snap = await s.snapshot();
    await assertFocusMode(s, snap.focusMode![0].centered.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("enable/disable: a kept-maximized window stays maximized across a re-enable", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, w2] = await openInTurn(s, 2);
    await s.focus(w2.title);
    await s.keys("Super_L", "Up");
    await s.waitFor(
      () => s.window(w2.title),
      (w) => w.maximized,
      { what: `${w2.title} maximized` },
    );
    // What the shell does to an extension enabled after the one it disables.
    await s.eval(`const e = Main.extensionManager.lookup("${UUID}").stateObj; e.disable(); e.enable(); 0`);
    const ws = await s.settled();
    assert.equal(ws.find((w) => w.id === w2.id)!.maximized, true, `${w2.title} still maximized`);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("enable/disable: focus mode comes back on unlock after a lock re-enabled the extension", async (t) => {
  await withSession(t, {}, async (s) => {
    await putExtensionAhead(s);
    const before = await setUp(s);
    const mark = s.logMark();

    // Locking disables the other extension, which lists only `user`.
    await s.lock();
    await s.waitForLog(/Re-enable extension parquet/, mark);
    await waitForMode(s, false);
    await s.unlock();

    await waitForMode(s, true);
    await s.waitFor(
      () => picture(s),
      (p) => JSON.stringify(p) === JSON.stringify(before),
      { what: `the tree, floats and focus mode as before: ${JSON.stringify(before)}` },
    );
    const snap = await s.snapshot();
    await assertFocusMode(s, snap.focusMode![0].centered.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("enable/disable: turning the extension itself off and on starts afresh", async (t) => {
  await withSession(t, {}, async (s) => {
    await setUp(s);
    await s.eval(`Main.extensionManager.disableExtension("${UUID}"); 0`);
    await waitForState(s, 2, "Parquet off");
    await s.eval(`Main.extensionManager.enableExtension("${UUID}"); 0`);
    await waitForState(s, 1, "Parquet on");

    const after = await s.waitFor(
      () => picture(s),
      (p) => p.tree.split("w").length === 5,
      { what: "all four windows tiled" },
    );
    assert.deepEqual(after.floating, [], "nothing floats");
    assert.equal(after.focus, "", "focus mode is off");
    assert.doesNotMatch(after.tree, /S\(|@/, "no stack and no moved split");
    assert.deepEqual(await checkInvariants(s), []);
  });
});
