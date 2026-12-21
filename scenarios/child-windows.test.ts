// SPDX-License-Identifier: GPL-3.0-or-later

// A child window (modal, nested modal, a dialog given its
// parent a turn late, a file chooser) opened over a maximized window must not
// be tiled, and must not un-maximize its parent, during its life or after it
// closes. An unrelated second window of the same app is the control case,
// and *does* un-maximize the parent.

import assert from "node:assert/strict";
import { test } from "node:test";

import { leafCounts } from "./lib/assert.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";

const PARENT = "test-dialog parent";

async function parentMaximized(s: Session): Promise<WindowState> {
  return s.waitFor(
    () => s.window(PARENT),
    (w) => w.maximized,
    { what: "the parent to be maximized" },
  );
}

async function children(s: Session): Promise<WindowState[]> {
  return (await s.windows()).filter((w) => w.title.startsWith("test-dialog ") && w.title !== PARENT);
}

for (const mode of ["modal", "nested", "late", "filechooser"]) {
  test(`child windows: a ${mode} child keeps its parent maximized`, async (t) => {
    await withSession(t, {}, async (s) => {
      s.spawn("--dialog", mode, "--close-after", "1500");
      await parentMaximized(s);
      const expected = mode === "nested" ? 2 : 1;
      const kids = await s.waitFor(
        () => children(s),
        (c) => c.length === expected,
        {
          what: `${expected} child window(s)`,
        },
      );
      await s.settled();
      assert.ok((await s.window(PARENT)).maximized, "parent still maximized with its child open");
      const snap = await s.snapshotOrNull();
      if (snap) {
        const leaves = leafCounts(snap);
        for (const k of kids) assert.equal(leaves.get(k.id) ?? 0, 0, `${k.title} was tiled`);
      }

      // The child closes (the client closes it 1.5s after it opened).
      await s.waitFor(
        () => children(s),
        (c) => c.length < expected,
        { what: "the child to close" },
      );
      await s.settled();
      assert.ok((await s.window(PARENT)).maximized, "parent still maximized after its child closed");
    });
  });
}

test("child windows: an unrelated toplevel un-maximizes the parent (control)", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("--dialog", "toplevel");
    await parentMaximized(s);
    await s.waitFor(
      () => children(s),
      (c) => c.length === 1,
      { what: "the second toplevel" },
    );
    await s.waitFor(
      () => s.window(PARENT),
      (w) => !w.maximized,
      { what: "the parent to un-maximize" },
    );
    const ws = await s.settled();
    const parent = ws.find((w) => w.title === PARENT)!;
    const other = ws.find((w) => w.title !== PARENT && w.title.startsWith("test-dialog"))!;
    assert.equal(parent.frame.y, other.frame.y, "the two windows are tiled side by side");
  });
});
