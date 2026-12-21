// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FloatingState, originIn, restoreOrigin } from "../src/model/FloatingState.js";
import { type LeafNode, membersOf, removeWindow, unstackMember } from "../src/model/LayoutTree.js";
import { assertTreeConsistent, fakeWindow, leaf, nameOf, shape, split } from "./helpers.js";

const [a, b, c] = ["a", "b", "c"].map((name) => fakeWindow(name, { get_title: () => name }));

describe("float origins", () => {
  it("put a window back beside the subtree it was split from, axis, ratio and side as they were", () => {
    const tree = split("horizontal", 0.3, leaf(a), split("vertical", 0.5, leaf(b), leaf(c)));
    const origin = originIn(tree, a);
    assert.ok(origin);
    const rest = removeWindow(tree, a);
    assert.ok(rest);
    const root = restoreOrigin(rest, origin, a);
    assertTreeConsistent(root);
    assert.equal(shape(root), "H@0.3(a, V(b, c))");
  });

  it("put a window back into its stack, at its place and shown as it was", () => {
    const stack: LeafNode = { ...leaf(b), stack: [a, b, c] };
    const origin = originIn(stack, b);
    assert.ok(origin);
    assert.equal(unstackMember(stack, b), true);
    assert.equal(restoreOrigin(stack, origin, b), stack);
    assert.deepEqual(membersOf(stack).map(nameOf), ["a", "b", "c"]);
    assert.equal(nameOf(stack.window), "b");
  });

  it("record nothing for a window alone in its tree", () => {
    assert.equal(originIn(leaf(a), a), null);
  });

  it("change nothing when the sibling has left the tree", () => {
    const tree = split("vertical", 0.5, leaf(a), leaf(b));
    const origin = originIn(tree, a);
    assert.ok(origin);
    const other = leaf(c);
    assert.equal(restoreOrigin(other, origin, a), null);
    assert.equal(shape(other), "c");
  });
});

describe("FloatingState.forget", () => {
  const rect = { x: 1, y: 2, width: 3, height: 4 };

  it("drops every origin whose subtree holds the window that went", () => {
    const floating = new FloatingState();
    floating.save(a, rect);
    floating.rememberOrigin(a, split("vertical", 0.5, leaf(a), split("horizontal", 0.5, leaf(b), leaf(c))));
    floating.forget(c);
    assert.equal(floating.unfloat(a)?.origin, null);
  });

  it("keeps an origin that does not hold the window", () => {
    const floating = new FloatingState();
    floating.save(a, rect);
    floating.rememberOrigin(a, split("vertical", 0.5, leaf(a), leaf(b)));
    floating.forget(c);
    assert.notEqual(floating.unfloat(a)?.origin ?? null, null);
  });

  it("drops the window's saved frame, size and placement", () => {
    const floating = new FloatingState();
    floating.save(a, rect);
    floating.setNaturalSize(a, rect);
    floating.setPlacement(a, rect);
    floating.forget(a);
    assert.equal(floating.isFloating(a), false);
    assert.equal(floating.naturalSize(a), null);
    floating.save(a, rect);
    assert.equal(floating.unfloat(a)?.placement, null);
  });
});

describe("FloatingState.unfloat", () => {
  const rect = { x: 1, y: 2, width: 3, height: 4 };

  it("returns the saved frame, placement and origin, and forgets all three", () => {
    const floating = new FloatingState();
    floating.save(a, rect);
    floating.setPlacement(a, rect);
    floating.rememberOrigin(a, split("vertical", 0.5, leaf(a), leaf(b)));
    const unfloated = floating.unfloat(a);
    assert.deepEqual(unfloated?.frame, rect);
    assert.deepEqual(unfloated?.placement, rect);
    assert.equal(unfloated?.origin?.kind, "split");
    assert.equal(floating.isFloating(a), false);
    // Floated again with nothing centering it, as by a drag off a monitor
    // with tiling off: no placement or origin from the first float is left.
    floating.save(a, rect);
    assert.deepEqual(floating.unfloat(a), { frame: rect, placement: null, origin: null });
  });

  it("keeps the size the app opened the window at", () => {
    const floating = new FloatingState();
    floating.save(a, rect);
    floating.setNaturalSize(a, rect);
    floating.unfloat(a);
    assert.deepEqual(floating.naturalSize(a), rect);
  });

  it("returns null for a window not floating", () => {
    assert.equal(new FloatingState().unfloat(a), null);
  });
});
