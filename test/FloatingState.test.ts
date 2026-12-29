// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FloatingState, originIn, restoreOrigin } from "../src/model/FloatingState.js";
import { type LeafNode, membersOf, removeWindow, unstackMember } from "../src/model/LayoutTree.js";
import { nodeHolding } from "../src/model/SavedTree.js";
import type { MetaWindow, WindowId } from "../src/model/types.js";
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

describe("a floating state snapshot", () => {
  const all = [a, b, c];
  const idOf = (w: MetaWindow): WindowId => all.indexOf(w as (typeof all)[number]);
  const windowOf = (id: WindowId): MetaWindow | null => all[id] ?? null;
  const rect = { x: 1, y: 2, width: 3, height: 4 };

  it("comes back with its frames, placement, natural sizes and origin, found in the restored tree", () => {
    const tree = split("horizontal", 0.3, leaf(a), split("vertical", 0.5, leaf(b), leaf(c)));
    const floating = new FloatingState();
    floating.save(a, rect);
    floating.setPlacement(a, rect);
    floating.setNaturalSize(b, rect);
    floating.rememberOrigin(a, tree);
    const rest = removeWindow(tree, a);
    assert.ok(rest);
    const saved = floating.snapshot(idOf, () => true);

    // A copy of the tree, as the layout's restore builds one.
    const copy = split("vertical", 0.5, leaf(b), leaf(c));
    const restored = new FloatingState();
    restored.restore(saved, windowOf, (ws) => nodeHolding(copy, ws));
    assert.equal(restored.isFloating(a), true);
    assert.deepEqual(restored.naturalSize(b), rect);
    const unfloated = restored.unfloat(a);
    assert.deepEqual(unfloated?.placement, rect);
    assert.equal(unfloated?.origin?.kind, "split");
    assert.equal(shape(restoreOrigin(copy, unfloated!.origin!, a)), "H@0.3(a, V(b, c))");
  });

  it("drops an origin whose node is gone, and a window that is gone", () => {
    const floating = new FloatingState();
    floating.save(a, rect);
    floating.rememberOrigin(a, split("vertical", 0.5, leaf(a), leaf(b)));
    floating.save(c, rect);
    const saved = floating.snapshot(idOf, () => true);
    const restored = new FloatingState();
    restored.restore(
      saved,
      (id) => (id === 2 ? null : windowOf(id)),
      () => null,
    );
    assert.equal(restored.isFloating(c), false);
    assert.equal(restored.unfloat(a)?.origin, null);
    assert.equal(
      floating.snapshot(idOf, () => false).floats[0].origin,
      null,
      "a detached origin is not saved",
    );
  });

  it("keeps the rule that floated a window, and forgets it for a float made by hand", () => {
    const floating = new FloatingState();
    floating.save(a, rect);
    floating.setRule(a, "gimp");
    floating.save(b, rect);
    const restored = new FloatingState();
    restored.restore(
      floating.snapshot(idOf, () => true),
      windowOf,
      () => null,
    );
    assert.deepEqual(restored.ruled(), [[a, "gimp"]]);
    restored.save(a, rect);
    assert.deepEqual(restored.ruled(), []);
  });
});

describe("where a floating window stands", () => {
  const from = { x: 0, y: 0, width: 900, height: 900 };
  const to = { x: 100, y: 100, width: 640, height: 400 };

  it("is where it was sent until the client answers, and its frame once moved", () => {
    const floating = new FloatingState();
    assert.deepEqual(floating.standsAt(a, from), from);
    floating.save(a, from);
    floating.setHeading(a, from, to);
    assert.deepEqual(floating.standsAt(a, from), to);
    assert.deepEqual(floating.standsAt(a, { ...to, width: 636 }), to, "a size of the client's");
    const moved = { ...to, x: 400 };
    assert.deepEqual(floating.standsAt(a, moved), moved);
    floating.forget(a);
    assert.deepEqual(floating.standsAt(a, from), from);
  });
});

describe("FloatingState.setMoved", () => {
  const from = { x: 0, y: 0, width: 640, height: 400 };
  const to = { ...from, x: 96 };

  it("forgets where the window was centered and keeps where it was sent", () => {
    const floating = new FloatingState();
    floating.save(a, from);
    floating.setPlacement(a, from);
    floating.setMoved(a, from, to);
    assert.deepEqual(floating.standsAt(a, from), to);
    assert.equal(floating.unfloat(a)?.placement, null);
  });

  it("counts from the last place while the client answers the earlier ones", () => {
    const floating = new FloatingState();
    floating.save(a, from);
    const last = { ...to, x: 192 };
    floating.setMoved(a, from, to);
    floating.setMoved(a, from, last);
    assert.deepEqual(floating.standsAt(a, from), last);
    assert.deepEqual(floating.standsAt(a, to), last, "the first move answered, the second not");
    const next = { ...to, x: 288 };
    floating.setMoved(a, to, next);
    assert.deepEqual(floating.standsAt(a, last), next);
    // Arrived: a place on the way is then one the user can choose.
    floating.setMoved(a, next, last);
    assert.deepEqual(floating.standsAt(a, to), to);
  });
});

describe("what a resize of a float counts from", () => {
  const from = { x: 640, y: 356, width: 640, height: 400 };
  const to = { ...from, x: 592, width: 736 };
  const center = { x: 960.5, y: 556 };
  const sent = (at = from, next = to): FloatingState => {
    const floating = new FloatingState();
    floating.save(a, from);
    floating.setMoved(a, at, next, center);
    return floating;
  };

  it("is the size and center it was sent, before the client answers and after", () => {
    for (const live of [from, to]) assert.deepEqual(sent().resizesFrom(a, live), { frame: to, center });
  });

  it("is the size asked for when the client only rounds it, but a move takes the client's", () => {
    const rounded = { ...to, width: 703 };
    assert.deepEqual(sent().resizesFrom(a, rounded), { frame: to, center });
    assert.deepEqual(sent().movesFrom(a, rounded), rounded);
  });

  it("is the frame it has once it was moved, resized on its own or taken hold of", () => {
    for (const live of [
      { ...to, x: 300 },
      { ...to, width: 1000 },
    ]) {
      const own = { frame: live, center: { x: live.x + live.width / 2, y: 556 } };
      assert.deepEqual(sent().resizesFrom(a, live), own);
    }
    const floating = sent();
    floating.clearHeading(a);
    assert.deepEqual(floating.resizesFrom(a, to), { frame: to, center: { x: 960, y: 556 } });
  });

  it("keeps the center of a client that refuses the size", () => {
    const smaller = { ...from, x: 688, width: 544 };
    const refused = { ...smaller, width: 640 };
    assert.deepEqual(sent(from, smaller).resizesFrom(a, refused), { frame: refused, center });
  });

  it("tells the answers apart by size when an edge keeps the position", () => {
    const edge = [640, 736, 832, 928].map((width) => ({ ...from, x: 0, width }));
    const floating = sent(edge[0], edge[1]);
    floating.setMoved(a, edge[0], edge[2], center);
    assert.deepEqual(floating.resizesFrom(a, edge[1]).frame, edge[2]);
    assert.deepEqual(floating.movesFrom(a, edge[1]), edge[2]);
    floating.setMoved(a, edge[1], edge[3], center);
    for (const live of edge) assert.deepEqual(floating.resizesFrom(a, live).frame, edge[3]);
  });
});
