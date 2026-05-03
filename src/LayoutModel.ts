import type { MetaWindow, WorkAreaRect } from "./types.js";
import type { TreeNode } from "./LayoutTree.js";
import { removeWindow } from "./LayoutTree.js";
import type { LayoutStrategy } from "./strategies/LayoutStrategy.js";

export class LayoutModel {
  private readonly workspaceTrees = new Map<number, TreeNode | null>();

  insertWindow(
    workspaceId: number,
    window: MetaWindow,
    focused: MetaWindow | null,
    strategy: LayoutStrategy,
    workArea: WorkAreaRect,
  ): void {
    const root = this.workspaceTrees.get(workspaceId) ?? null;
    const newRoot = strategy.insert(root, window, focused, workArea);
    this.workspaceTrees.set(workspaceId, newRoot);
  }

  removeWindow(window: MetaWindow): void {
    for (const [workspaceId, root] of this.workspaceTrees) {
      if (!root) continue;
      const newRoot = removeWindow(root, window);
      if (newRoot !== root) {
        this.workspaceTrees.set(workspaceId, newRoot);
        return;
      }
    }
  }

  treeForWorkspace(workspaceId: number): TreeNode | null {
    return this.workspaceTrees.get(workspaceId) ?? null;
  }

  clear(): void {
    this.workspaceTrees.clear();
  }
}
