// SPDX-License-Identifier: GPL-3.0-or-later

import { type FloatOrigin, restoreOrigin } from "./FloatingState.js";
import { sideOfTile } from "./Insertion.js";
import {
  type EditScope,
  type EditTrees,
  tryInsertNextTo,
  tryLayoutChange,
  tryMoveLeaf,
  tryStackLeafOnto,
  tryStackOnto,
  trySwap,
} from "./LayoutEdits.js";
import {
  containsNode,
  cycleStack,
  exchangeChildren,
  extractWindows,
  findLeaf,
  findNearestFrame,
  findNearestWindow,
  hiddenMembersOf,
  insertBesideFocused,
  insertNextTo,
  type LeafNode,
  makeLeaf,
  membersOf,
  removeWindow,
  rotateClockwise,
  showMember,
  type SplitNode,
  stackLeaves,
  type TreeNode,
} from "./LayoutTree.js";
import { Logger } from "./Logger.js";
import { mergeOrphansIntoTree } from "./MonitorMerge.js";
import { rectToString } from "./Rect.js";
import { ancestorSplits, type FitEnv, fitInsertion, type InsertionFit, splitsAround } from "./Refit.js";
import { loadTree, nodeHolding, type SavedNode, saveTree } from "./SavedTree.js";
import type { MetaWindow, SplitAxis, WindowId, WorkAreaRect } from "./types.js";

// Owns the layout trees, one per workspace and monitor. Edits go through
// this model to keep each window in at most one leaf across all trees.

export type MonitorKey = { workspaceId: number; monitorIndex: number };

export type SavedScreenTree = MonitorKey & { root: SavedNode };

// What audit() found wrong with the model. Each window should own exactly one
// leaf across all trees, and only windows the tracker manages should own any.
export type ModelAudit = {
  // Windows with more than one leaf, with the "ws:mon" key of every leaf.
  duplicates: Array<{ window: MetaWindow; keys: string[] }>;
  // Leaves whose window is no longer managed.
  orphans: Array<{ window: MetaWindow; key: string }>;
};

export class LayoutModel {
  private readonly log = new Logger("LayoutModel");
  private readonly trees = new Map<string, TreeNode | null>();

  insertWindow(
    workspaceId: number,
    monitorIndex: number,
    window: MetaWindow,
    focused: MetaWindow | null,
    workArea: WorkAreaRect,
  ): void {
    // One leaf per window: removal stops at the first leaf it finds, so a
    // second leaf could never be undone. Callers remove first; this is the
    // backstop for one that does not.
    if (this.findKey(window) !== null) {
      this.log.warn(
        "insert of %s, which already has a leaf: moving it instead",
        window.get_title() ?? "unknown",
      );
      this.removeWindow(window);
    }
    const key = this.key(workspaceId, monitorIndex);
    const root = this.trees.get(key) ?? null;
    const newRoot = insertBesideFocused(root, window, focused, workArea);
    this.trees.set(key, newRoot);
  }

  // Removes every leaf the window has, in every tree, so that a window that
  // somehow got two (see insertWindow) is still removed cleanly.
  removeWindow(window: MetaWindow): void {
    for (const [key, start] of this.trees) {
      let root = start;
      while (root && findLeaf(root, window)) {
        root = removeWindow(root, window);
      }
      if (root !== start) this.trees.set(key, root);
    }
  }

  // Inserts `window` into the screen's tree where `frame` puts it: splitting
  // the tile the frame sits over, on the side it sits on. insertWindow would
  // split the anchor's tile along its longer side, so a window dropped in the
  // top-right corner of a tall tile would land in its bottom half. An empty
  // screen, or a frame over no tile, inserts beside the nearest window.
  insertAt(
    workspaceId: number,
    monitorIndex: number,
    window: MetaWindow,
    frame: WorkAreaRect,
    workArea: WorkAreaRect,
  ): void {
    const tree = this.treeFor(workspaceId, monitorIndex);
    const nearest = tree ? findNearestFrame(tree, frame, workArea) : null;
    const targetLeaf = tree && nearest ? findLeaf(tree, nearest.window) : null;
    if (!tree || !nearest || !targetLeaf) {
      const anchor = tree ? findNearestWindow(tree, frame, workArea) : null;
      this.insertWindow(workspaceId, monitorIndex, window, anchor, workArea);
      return;
    }
    const { axis, place } = sideOfTile(frame, nearest);
    this.log.debug(
      "insert %s at %s — nearest tile %s (%s) -> split %s/%s",
      window.get_title() ?? "unknown",
      rectToString(frame),
      rectToString(nearest),
      nearest.window.get_title() ?? "unknown",
      axis,
      place,
    );
    this.setTree(
      workspaceId,
      monitorIndex,
      insertNextTo(tree, targetLeaf, makeLeaf(window), axis, 0.5, place),
    );
  }

  // Puts a window that floated back where it sat in the screen's tree.
  // Returns false, with nothing changed, when what it went back beside has
  // left that tree.
  restoreOrigin(workspaceId: number, monitorIndex: number, window: MetaWindow, origin: FloatOrigin): boolean {
    const tree = this.treeFor(workspaceId, monitorIndex);
    const root = tree ? restoreOrigin(tree, origin, window) : null;
    if (!root) return false;
    this.setTree(workspaceId, monitorIndex, root);
    return true;
  }

  // Moves `window` out of whatever tile it has, alone onto a screen with no
  // windows: a keyboard move or a drop onto an empty monitor.
  placeAlone(window: MetaWindow, workspaceId: number, monitorIndex: number): void {
    this.removeWindow(window);
    this.setTree(workspaceId, monitorIndex, makeLeaf(window));
  }

  // The edits the user asks for, refit or refused: see LayoutEdits.
  trySwap(scope: EditScope, what: string, a: MetaWindow, b: MetaWindow): boolean {
    return trySwap(this.editTrees(scope), scope, what, a, b);
  }

  tryInsertNextTo(
    scope: EditScope,
    what: string,
    window: MetaWindow,
    targetMon: number,
    target: MetaWindow,
    axis: SplitAxis,
    place: "before" | "after",
  ): boolean {
    return tryInsertNextTo(this.editTrees(scope), scope, what, window, targetMon, target, axis, place);
  }

  tryMoveLeaf(
    scope: EditScope,
    what: string,
    window: MetaWindow,
    targetMon: number,
    insertion: { target: MetaWindow; axis: SplitAxis; place: "before" | "after" } | null,
  ): boolean {
    // A trial can empty a screen and put its tree back. Restore the map's
    // order too, since relayout walks its keys in that order.
    const before = new Map(this.trees);
    const moved = tryMoveLeaf(this.editTrees(scope), scope, what, window, targetMon, insertion);
    if (!moved) {
      this.trees.clear();
      for (const [key, root] of before) this.trees.set(key, root);
    }
    return moved;
  }

  tryStackLeafOnto(
    scope: EditScope,
    what: string,
    window: MetaWindow,
    targetMon: number,
    target: MetaWindow,
  ): boolean {
    const before = new Map(this.trees);
    const moved = tryStackLeafOnto(this.editTrees(scope), scope, what, window, targetMon, target);
    if (!moved) {
      this.trees.clear();
      for (const [key, root] of before) this.trees.set(key, root);
    }
    return moved;
  }

  tryStackOnto(
    scope: EditScope,
    what: string,
    window: MetaWindow,
    targetMon: number,
    target: MetaWindow,
  ): LeafNode | null {
    return tryStackOnto(this.editTrees(scope), scope, what, window, targetMon, target);
  }

  // Puts `leaf` first or second of the split it shares with its sibling,
  // that split turned to `axis` and halved.
  tryMoveRound(
    scope: EditScope,
    what: string,
    monitorIndex: number,
    leaf: LeafNode,
    axis: SplitAxis,
    first: boolean,
  ): boolean {
    const parent = leaf.parent;
    if (!parent) return false;
    const sibling = parent.first === leaf ? parent.second : parent.first;
    const was = { axis: parent.axis, ratio: parent.ratio, first: parent.first, second: parent.second };
    return tryLayoutChange(
      this.editTrees(scope),
      scope,
      what,
      [monitorIndex],
      () => {
        parent.axis = axis;
        parent.ratio = 0.5;
        parent.first = first ? leaf : sibling;
        parent.second = first ? sibling : leaf;
        return splitsAround(parent);
      },
      () => Object.assign(parent, was),
    );
  }

  // Exchanges the two sides of `split`, each keeping its size: see
  // exchangeChildren for `span`.
  tryExchange(
    scope: EditScope,
    what: string,
    monitorIndex: number,
    split: SplitNode,
    span: number | undefined,
  ): boolean {
    const was = { ratio: split.ratio, first: split.first, second: split.second };
    return tryLayoutChange(
      this.editTrees(scope),
      scope,
      what,
      [monitorIndex],
      () => {
        exchangeChildren(split, span);
        return [split, ...ancestorSplits(split)];
      },
      () => Object.assign(split, was),
    );
  }

  // Turns `leaf` a quarter turn clockwise round its sibling: see
  // rotateClockwise for `span`.
  tryRotate(scope: EditScope, monitorIndex: number, leaf: LeafNode, span: number | undefined): boolean {
    const parent = leaf.parent;
    if (!parent) return false;
    const was = { axis: parent.axis, ratio: parent.ratio, first: parent.first, second: parent.second };
    return tryLayoutChange(
      this.editTrees(scope),
      scope,
      "rotate",
      [monitorIndex],
      () => {
        rotateClockwise(leaf, span);
        return splitsAround(parent);
      },
      () => Object.assign(parent, was),
    );
  }

  // Moves `split` to `ratio`, which the caller has already bounded: a resize
  // from the keyboard, or a drag's, which calls this on every frame.
  moveSplit(split: SplitNode, ratio: number): void {
    split.ratio = ratio;
  }

  // Shows the member `steps` places along the stack `leaf`: see cycleStack.
  cycleStack(leaf: LeafNode, steps: number): MetaWindow | null {
    return cycleStack(leaf, steps);
  }

  // Shows `window` in its stack, if it is hidden in one. Returns whether the
  // shown window changed.
  showInStack(window: MetaWindow): boolean {
    const leaf = this.leafOf(window);
    return leaf !== null && showMember(leaf, window);
  }

  // Makes room in the screen's tree for `leaf`, just inserted there, and for
  // the window whose tile it split: see fitInsertion.
  fitInserted(
    workspaceId: number,
    monitorIndex: number,
    leaf: LeafNode,
    workArea: WorkAreaRect,
    env: FitEnv,
  ): InsertionFit {
    const root = this.treeFor(workspaceId, monitorIndex);
    return root ? fitInsertion(root, leaf, workArea, env) : "fits";
  }

  private editTrees(scope: EditScope): EditTrees {
    const { workspaceId } = scope;
    return {
      treeFor: (monitorIndex) => this.treeFor(workspaceId, monitorIndex),
      setTree: (monitorIndex, root) => this.setTree(workspaceId, monitorIndex, root),
      removeWindow: (window) => this.removeWindow(window),
    };
  }

  private findKey(window: MetaWindow): string | null {
    for (const [key, root] of this.trees) {
      if (root && findLeaf(root, window)) return key;
    }
    return null;
  }

  // The leaf holding `window`, shown or hidden in a stack, in any tree.
  leafOf(window: MetaWindow): LeafNode | null {
    for (const root of this.trees.values()) {
      const leaf = root ? findLeaf(root, window) : null;
      if (leaf) return leaf;
    }
    return null;
  }

  treeFor(workspaceId: number, monitorIndex: number): TreeNode | null {
    return this.trees.get(this.key(workspaceId, monitorIndex)) ?? null;
  }

  contains(window: MetaWindow, workspaceId: number, monitorIndex: number): boolean {
    const root = this.trees.get(this.key(workspaceId, monitorIndex));
    return Boolean(root && findLeaf(root, window));
  }

  // Checks the one-leaf-per-managed-window invariant. Diagnostic only: it
  // changes nothing.
  audit(isManaged: (window: MetaWindow) => boolean): ModelAudit {
    const seen = new Map<MetaWindow, string[]>();
    const orphans: ModelAudit["orphans"] = [];
    for (const [key, root] of this.trees) {
      for (const window of extractWindows(root)) {
        const keys = seen.get(window);
        if (keys) keys.push(key);
        else seen.set(window, [key]);
        if (!isManaged(window)) orphans.push({ window, key });
      }
    }
    const duplicates: ModelAudit["duplicates"] = [];
    for (const [window, keys] of seen) {
      if (keys.length > 1) duplicates.push({ window, keys });
    }
    return { duplicates, orphans };
  }

  // Moves every tree to its workspace's new index; the tree of a workspace
  // that is gone is dropped.
  renumberWorkspaces(indexOf: (workspaceId: number) => number | null): void {
    const moved: Array<[string, TreeNode | null]> = [];
    for (const [key, root] of this.trees) {
      const parsed = this.parseKey(key);
      const to = parsed ? indexOf(parsed.workspaceId) : null;
      if (parsed && to !== null) moved.push([this.key(to, parsed.monitorIndex), root]);
    }
    this.trees.clear();
    for (const [key, root] of moved) this.trees.set(key, root);
  }

  // After the monitors changed, moves each window that lost its tree, or is
  // not in the tree of where it now is, into the tree of where it is.
  // `laidOut` are the windows the layout holds: one of them elsewhere in
  // the model has drifted (see docs/mutter.md, "Workspaces and monitors").
  rehome(
    monitorCount: number,
    laidOut: readonly MetaWindow[],
    locate: (window: MetaWindow) => MonitorKey,
    workAreaOf: (workspaceId: number, monitorIndex: number) => WorkAreaRect,
  ): void {
    // The windows of trees whose monitor is gone, in each tree's depth-first
    // order, so the merge places them in a stable sequence.
    const orphans: MetaWindow[] = [];
    const orphanSet = new Set<MetaWindow>();
    // A stack moves whole with the window it shows, its hidden members
    // following it rather than placed one by one.
    const stackOf = new Map<MetaWindow, MetaWindow[]>();
    const followers = new Set<MetaWindow>();
    for (const k of this.keys()) {
      if (k.monitorIndex < monitorCount) continue;
      const tree = this.treeFor(k.workspaceId, k.monitorIndex);
      for (const leaf of stackLeaves(tree)) {
        stackOf.set(leaf.window, membersOf(leaf));
        for (const w of hiddenMembersOf(leaf)) followers.add(w);
      }
      if (tree) {
        for (const w of extractWindows(tree)) {
          orphans.push(w);
          orphanSet.add(w);
        }
      }
      this.deleteTree(k.workspaceId, k.monitorIndex);
    }

    // Then the windows that drifted.
    for (const window of laidOut) {
      const { workspaceId, monitorIndex } = locate(window);
      if (this.contains(window, workspaceId, monitorIndex)) continue;
      if (orphanSet.has(window)) continue;
      this.removeWindow(window);
      orphans.push(window);
      orphanSet.add(window);
    }

    // Grouped by where Mutter put them, each group merged into its tree.
    const groups = new Map<string, { key: MonitorKey; windows: MetaWindow[] }>();
    for (const window of orphans) {
      if (followers.has(window)) continue;
      const key = locate(window);
      const id = this.key(key.workspaceId, key.monitorIndex);
      let group = groups.get(id);
      if (!group) {
        group = { key, windows: [] };
        groups.set(id, group);
      }
      group.windows.push(window);
    }
    for (const {
      key: { workspaceId, monitorIndex },
      windows,
    } of groups.values()) {
      const target = this.treeFor(workspaceId, monitorIndex);
      const workArea = workAreaOf(workspaceId, monitorIndex);
      this.setTree(workspaceId, monitorIndex, mergeOrphansIntoTree(target, windows, workArea, stackOf));
      this.log.debug(
        "merged %d orphans into workspace %d monitor %d",
        windows.length,
        workspaceId,
        monitorIndex,
      );
    }
  }

  // Every tree as plain data, to be restored after the extension is turned
  // off and on again in one go.
  snapshot(idOf: (window: MetaWindow) => WindowId): SavedScreenTree[] {
    return this.keys().flatMap(({ workspaceId, monitorIndex }) => {
      const root = this.treeFor(workspaceId, monitorIndex);
      return root ? [{ workspaceId, monitorIndex, root: saveTree(root, idOf) }] : [];
    });
  }

  // Replaces every tree with the saved ones, holding only the windows
  // `windowOf` still gives (see loadTree).
  restore(saved: readonly SavedScreenTree[], windowOf: (id: WindowId) => MetaWindow | null): void {
    this.trees.clear();
    for (const { workspaceId, monitorIndex, root } of saved) {
      this.setTree(workspaceId, monitorIndex, loadTree(root, windowOf));
    }
  }

  // The node holding exactly `windows`, in any tree: see nodeHolding.
  nodeHolding(windows: readonly MetaWindow[]): TreeNode | null {
    for (const root of this.trees.values()) {
      const node = root ? nodeHolding(root, windows) : null;
      if (node) return node;
    }
    return null;
  }

  // Whether `node` is in one of the trees, not left behind by a removal.
  holdsNode(node: TreeNode): boolean {
    for (const root of this.trees.values()) {
      if (root && containsNode(root, node)) return true;
    }
    return false;
  }

  keys(): MonitorKey[] {
    const out: MonitorKey[] = [];
    for (const key of this.trees.keys()) {
      const parsed = this.parseKey(key);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  private setTree(workspaceId: number, monitorIndex: number, root: TreeNode | null): void {
    if (root === null) {
      this.trees.delete(this.key(workspaceId, monitorIndex));
    } else {
      this.trees.set(this.key(workspaceId, monitorIndex), root);
    }
  }

  private deleteTree(workspaceId: number, monitorIndex: number): void {
    this.trees.delete(this.key(workspaceId, monitorIndex));
  }

  clear(): void {
    this.trees.clear();
  }

  private key(workspaceId: number, monitorIndex: number): string {
    return `${workspaceId}:${monitorIndex}`;
  }

  private parseKey(key: string): MonitorKey | null {
    const [ws, mon] = key.split(":");
    const wsId = Number(ws);
    const monIdx = Number(mon);
    if (Number.isNaN(wsId) || Number.isNaN(monIdx)) return null;
    return { workspaceId: wsId, monitorIndex: monIdx };
  }
}
