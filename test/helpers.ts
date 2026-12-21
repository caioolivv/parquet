// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";

import type { LayoutModel } from "../src/model/LayoutModel.js";
import type { LeafNode, SplitNode, TreeNode } from "../src/model/LayoutTree.js";
import type { MetaWindow, SplitAxis, WindowFrame } from "../src/model/types.js";

// The pure modules only compare windows by identity, or call the few
// accessors a test passes in, so a plain object stands in for a MetaWindow.
// `name` is there only so assertion failures are readable.
export type FakeWindow = MetaWindow & { name: string };

export function fakeWindow(name: string, accessors: Partial<MetaWindow> = {}): FakeWindow {
  return { name, ...accessors } as unknown as FakeWindow;
}

export function windows(...names: string[]): FakeWindow[] {
  return names.map((name) => fakeWindow(name));
}

export function nameOf(window: MetaWindow | null | undefined): string | null {
  return window ? (window as FakeWindow).name : null;
}

// Tree builders that wire parent pointers the way LayoutTree does.
export function leaf(window: MetaWindow): LeafNode {
  return { kind: "leaf", window, parent: null };
}

export function split(axis: SplitAxis, ratio: number, first: TreeNode, second: TreeNode): SplitNode {
  const node: SplitNode = { kind: "split", axis, ratio, first, second, parent: null };
  first.parent = node;
  second.parent = node;
  return node;
}

// Installs `root` as a screen's tree, the shape a test starts from. Only
// LayoutModel's own methods install trees, so this reaches its private
// setTree rather than build every shape through the user's edits.
export function seedTree(
  model: LayoutModel,
  workspaceId: number,
  monitorIndex: number,
  root: TreeNode | null,
): void {
  model["setTree"](workspaceId, monitorIndex, root);
}

// A readable rendering of a tree's shape, e.g. "V(a, H(b, c))", so tests can
// compare structure in one assertion. Ratios are shown when not 0.5.
export function shape(node: TreeNode | null): string {
  if (node === null) return "null";
  if (node.kind === "leaf") return nameOf(node.window) ?? "?";
  const axis = node.axis === "vertical" ? "V" : "H";
  const ratio = node.ratio === 0.5 ? "" : `@${node.ratio}`;
  return `${axis}${ratio}(${shape(node.first)}, ${shape(node.second)})`;
}

// Every child's parent pointer names the split that holds it, and the root's
// is null. A broken back-pointer is invisible until a later removal walks it.
export function assertTreeConsistent(root: TreeNode | null): void {
  if (root === null) return;
  assert.equal(root.parent, null, `root ${shape(root)} has a parent`);
  const visit = (node: TreeNode): void => {
    if (node.kind === "leaf") return;
    assert.equal(node.first.parent, node, `first child of ${shape(node)} has the wrong parent`);
    assert.equal(node.second.parent, node, `second child of ${shape(node)} has the wrong parent`);
    visit(node.first);
    visit(node.second);
  };
  visit(root);
}

// Frames keyed by window name, without the window reference, for deepEqual.
export function framesByName(frames: WindowFrame[]): Record<string, [number, number, number, number]> {
  const out: Record<string, [number, number, number, number]> = {};
  for (const f of frames) out[nameOf(f.window) ?? "?"] = [f.x, f.y, f.width, f.height];
  return out;
}
