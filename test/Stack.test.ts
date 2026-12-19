// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it, test } from "node:test";

import {
  copyTree,
  restackAt,
  cycleStack,
  extractVisibleWindows,
  extractWindows,
  findLeaf,
  findWindowInDirection,
  flattenStacks,
  flattenToFrames,
  hiddenMembersOf,
  membersOf,
  removeWindow,
  showMember,
  stackInto,
  swapWindowsInTrees,
  unstackMember,
  type LeafNode,
  type SplitNode,
} from "../src/LayoutTree.js";
import { subtreeMinSpan, type MinFrameSize } from "../src/MinSize.js";
import { mergeOrphansIntoTree } from "../src/MonitorMerge.js";
import type { WorkAreaRect } from "../src/types.js";
import { assertTreeConsistent, leaf, nameOf, shape, split, windows } from "./helpers.js";

// Stacks (PR-39): several windows sharing one tile, one shown at a time.

const AREA: WorkAreaRect = { x: 0, y: 0, width: 1000, height: 800 };

function names(list: unknown[]): Array<string | null> {
  return list.map((w) => nameOf(w as never));
}

describe("stacks in the layout tree", () => {
  it("stacking a window shows it and keeps every member findable", () => {
    const [a, b, c] = windows("a", "b", "c");
    const right = leaf(b);
    const root = split("vertical", 0.5, leaf(a), right);
    stackInto(right, c);
    assert.equal(right.window, c);
    assert.deepEqual(names(membersOf(right)), ["b", "c"]);
    assert.deepEqual(names(hiddenMembersOf(right)), ["b"]);
    assert.equal(findLeaf(root, b), right);
    assert.equal(findLeaf(root, c), right);
    assert.deepEqual(names(extractWindows(root)), ["a", "b", "c"]);
    assert.deepEqual(names(extractVisibleWindows(root)), ["a", "c"]);
    assertTreeConsistent(root);
  });

  it("gives frames to shown windows only, so directions never pick a hidden one", () => {
    const [a, b, c] = windows("a", "b", "c");
    const right = leaf(b);
    const root = split("vertical", 0.5, leaf(a), right);
    stackInto(right, c);
    const frames = flattenToFrames(root, AREA);
    assert.deepEqual(names(frames.map((f) => f.window)), ["a", "c"]);
    assert.equal(nameOf(findWindowInDirection(frames, a, "right")), "c");
    const stacks = flattenStacks(root, AREA);
    assert.equal(stacks.length, 1);
    assert.equal(stacks[0].leaf, right);
    assert.deepEqual(stacks[0].rect, { x: 500, y: 0, width: 500, height: 800 });
  });

  it("cycles through the members in their order, wrapping at both ends", () => {
    const [a, b, c] = windows("a", "b", "c");
    const tile = leaf(a);
    stackInto(tile, b);
    stackInto(tile, c);
    assert.equal(nameOf(tile.window), "c");
    assert.equal(nameOf(cycleStack(tile, 1)), "a");
    assert.equal(nameOf(cycleStack(tile, 1)), "b");
    assert.equal(nameOf(cycleStack(tile, -1)), "a");
    assert.equal(nameOf(cycleStack(tile, -1)), "c");
    assert.equal(cycleStack(leaf(a), 1), null);
  });

  it("shows a given member", () => {
    const [a, b, c] = windows("a", "b", "c");
    const tile = leaf(a);
    stackInto(tile, b);
    assert.equal(showMember(tile, a), true);
    assert.equal(tile.window, a);
    assert.equal(showMember(tile, a), false);
    assert.equal(showMember(tile, c), false);
  });

  it("removing a member keeps the tile, showing the next one", () => {
    const [a, b, c, d] = windows("a", "b", "c", "d");
    const tile = leaf(b);
    const root = split("vertical", 0.5, leaf(a), tile);
    stackInto(tile, c);
    stackInto(tile, d);
    showMember(tile, c);
    const after = removeWindow(root, c);
    assert.equal(after, root);
    assert.equal(nameOf(tile.window), "d");
    assert.deepEqual(names(membersOf(tile)), ["b", "d"]);
    // The last member shown goes: the one before it shows.
    removeWindow(root, d);
    assert.equal(nameOf(tile.window), "b");
    assert.equal(tile.stack, undefined, "a stack of one is a plain leaf");
    assertTreeConsistent(root);
  });

  it("removing a hidden member leaves the shown one", () => {
    const [a, b, c] = windows("a", "b", "c");
    const tile = leaf(a);
    stackInto(tile, b);
    stackInto(tile, c);
    removeWindow(tile, a);
    assert.equal(nameOf(tile.window), "c");
    assert.deepEqual(names(membersOf(tile)), ["b", "c"]);
  });

  it("lets the caller pick who shows when the shown one leaves", () => {
    const [a, b, c] = windows("a", "b", "c");
    const tile = leaf(a);
    stackInto(tile, b);
    stackInto(tile, c);
    unstackMember(tile, c, (rest) => rest[0]);
    assert.equal(nameOf(tile.window), "a");
  });

  it("removing the last window of a plain leaf still removes the tile", () => {
    const [a, b] = windows("a", "b");
    const root = split("vertical", 0.5, leaf(a), leaf(b));
    const after = removeWindow(root, b) as LeafNode;
    assert.equal(after.kind, "leaf");
    assert.equal(after.window, a);
  });

  it("a swap takes a stack with the window shown in it", () => {
    const [a, b, c] = windows("a", "b", "c");
    const left = leaf(a);
    const right = leaf(b);
    const root = split("vertical", 0.5, left, right);
    stackInto(right, c);
    assert.equal(swapWindowsInTrees([root], a, c), true);
    assert.equal(left.window, c);
    assert.deepEqual(names(membersOf(left)), ["b", "c"]);
    assert.equal(right.window, a);
    assert.equal(right.stack, undefined);
  });

  it("a stack's minimum span is its largest member's", () => {
    const [a, b, c] = windows("a", "b", "c");
    const mins: Record<string, number> = { a: 300, b: 700, c: 200 };
    const minSize: MinFrameSize = (w) => ({ width: mins[nameOf(w) ?? ""] ?? 0, height: 0 });
    const tile = leaf(a);
    stackInto(tile, b);
    stackInto(tile, c);
    assert.equal(subtreeMinSpan(tile, "vertical", minSize, 10), 710);
  });

  it("a stack merged from a monitor that went away stays a stack", () => {
    const [a, b, c] = windows("a", "b", "c");
    const stacks = new Map([[c, [b, c]]]);
    const root = mergeOrphansIntoTree(leaf(a), [c], AREA, stacks);
    assert.ok(root);
    const tile = findLeaf(root, c);
    assert.ok(tile);
    assert.equal(tile.window, c);
    assert.deepEqual(names(membersOf(tile)), ["b", "c"]);
    assert.equal(findLeaf(root, b), tile);
    assertTreeConsistent(root);
  });

  it("restackAt puts a window back at its place, shown or hidden", () => {
    const [a, b, c] = windows("a", "b", "c");
    const tile = leaf(a);
    stackInto(tile, b);
    stackInto(tile, c);
    unstackMember(tile, b);
    assert.deepEqual(names(membersOf(tile)), ["a", "c"]);
    restackAt(tile, b, 1, false);
    assert.deepEqual(names(membersOf(tile)), ["a", "b", "c"]);
    assert.equal(tile.window, c);
    unstackMember(tile, c);
    restackAt(tile, c, 9, true);
    assert.deepEqual(names(membersOf(tile)), ["a", "b", "c"]);
    assert.equal(tile.window, c);
  });

  it("restackAt turns a plain leaf back into a stack", () => {
    const [a, b] = windows("a", "b");
    const tile = leaf(a);
    restackAt(tile, b, 0, true);
    assert.deepEqual(names(membersOf(tile)), ["b", "a"]);
    assert.equal(tile.window, b);
  });
});

test("a copied tree shares its windows and nothing else", () => {
  const [a, b, c, d] = windows("a", "b", "c", "d");
  const stacked = leaf(a);
  stackInto(stacked, b);
  const root = split("vertical", 0.3, stacked, split("horizontal", 0.6, leaf(c), leaf(d)));
  const before = shape(root);
  const copy = copyTree(root);
  assertTreeConsistent(copy);
  assert.equal(shape(copy), before);
  const copied = findLeaf(copy, b)!;
  assert.notEqual(copied, stacked);
  assert.deepEqual(membersOf(copied), membersOf(stacked));
  copied.stack!.pop();
  (copy as SplitNode).ratio = 0.9;
  removeWindow(copy, d);
  assert.equal(shape(root), before);
  assert.equal(membersOf(stacked).length, 2);
  assertTreeConsistent(root);
});
