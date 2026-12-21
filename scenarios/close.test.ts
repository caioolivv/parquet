// SPDX-License-Identifier: GPL-3.0-or-later

// Closing a tiled window: its sibling takes exactly the space the two
// shared, and every other window stays where it was.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { SnapshotNode } from "../src/model/DebugSnapshot.js";
import { rect, treeOn } from "./lib/assert.js";
import { type Rect, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// A split whose two children are both windows.
function leafPair(n: SnapshotNode | null): [number, number] | null {
  if (n === null || "leaf" in n) return null;
  if ("leaf" in n.first && "leaf" in n.second) return [n.first.id, n.second.id];
  return leafPair(n.first) ?? leafPair(n.second);
}

const union = (a: Rect, b: Rect): Rect => {
  const x = Math.min(a.x, b.x),
    y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
};

test("close: the sibling takes the closed window's space, nothing else moves", async (t) => {
  await withSession(t, {}, async (s) => {
    const before = await openInTurn(s, 4);
    const pair = leafPair(treeOn(await s.snapshot(), 0));
    assert.ok(pair, "a split of two windows");
    const [gone, kept] = pair;
    const frameOf = (id: number): Rect => before.find((w) => w.id === id)!.frame;

    await s.closeWindow(gone);
    const after = await s.waitFor(
      () => s.settled(),
      (ws) => ws.length === 3,
      { what: "three windows at rest" },
    );
    assert.equal(
      rect(after.find((w) => w.id === kept)!.frame),
      rect(union(frameOf(gone), frameOf(kept))),
      "the sibling fills the pair's space",
    );
    for (const w of before.filter((x) => x.id !== gone && x.id !== kept)) {
      assert.deepEqual(after.find((x) => x.id === w.id)!.frame, w.frame, `${w.title} did not move`);
    }
  });
});
