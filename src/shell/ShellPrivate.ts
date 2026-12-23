// SPDX-License-Identifier: GPL-3.0-or-later

// Every private of GNOME Shell's JavaScript that Parquet reads or calls, each
// named after the shell file it comes from. Nothing else touches a shell
// member starting with an underscore (lint enforces it). Where a shell could
// lack the member, the function says what happens then.

import type Clutter from "gi://Clutter";
import Gio from "gi://Gio";
import St from "gi://St";

import { InjectionManager } from "resource:///org/gnome/shell/extensions/extension.js";
import type { DBusSenderChecker } from "resource:///org/gnome/shell/misc/util.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";
import { WindowMenu } from "resource:///org/gnome/shell/ui/windowMenu.js";
import type { MonitorGroup } from "resource:///org/gnome/shell/ui/workspaceAnimation.js";

import type { MetaWindow, MetaWindowActor } from "../model/types.js";

// js/misc/util.js: DBusSenderChecker.destroy() walks its watches with for-in,
// which unwatches array indices and leaves the watches. Without the list, its
// own destroy() is all there is.
export function destroySenderChecker(checker: DBusSenderChecker): void {
  const watches = checker._watchList;
  if (!watches) {
    checker.destroy();
    return;
  }
  for (const id of watches) Gio.bus_unwatch_name(id);
  checker._watchList = [];
}

// js/ui/popupMenu.js: the icon an item shows its ornament in.
export function ornamentIcon(item: PopupMenu.PopupImageMenuItem): St.Icon | null {
  return item._ornamentIcon ?? null;
}

// js/ui/windowManager.js keeps the actors whose next effect skipNextEffect()
// eats. Without that record a skip the shell never consumed could not be
// withdrawn.
export function canWithdrawSkip(): boolean {
  return Main.wm._skippedActors instanceof Set;
}

export function withdrawSkip(actor: Clutter.Actor): void {
  Main.wm._skippedActors?.delete(actor);
}

// js/ui/windowManager.js: whether the actor's size-change effect is prepared
// but not started (it starts at the client's commit), and can be ended.
export function sizeChangePending(actor: MetaWindowActor): boolean {
  const pending = Main.wm._resizePending;
  return pending instanceof Set && pending.has(actor) && typeof Main.wm._sizeChangeWindowDone === "function";
}

// Ends the actor's size-change effect the shell's own way: destroys its
// snapshot, thaws the actor and tells Mutter the effect is complete.
export function endSizeChange(actor: MetaWindowActor): void {
  Main.wm._sizeChangeWindowDone?.(global.window_manager, actor);
}

// One workspace's group in the workspace-switch slide on one monitor.
export interface SlideGroup {
  workspaceId: number;
  monitor: { index: number; x: number; y: number };
  actor: Clutter.Actor;
}

// js/ui/workspaceAnimation.js: the slide draws each monitor as a MonitorGroup
// (style class workspace-animation) holding a WorkspaceGroup per workspace in
// `_workspaceGroups`, each on its `_monitor`. Anything else, or a shell
// without them, gives no groups.
export function slideGroups(child: Clutter.Actor): SlideGroup[] {
  if (!(child instanceof St.Widget) || !child.has_style_class_name("workspace-animation")) return [];
  const groups = (child as Partial<MonitorGroup>)._workspaceGroups ?? [];
  const found: SlideGroup[] = [];
  for (const group of groups) {
    const monitor = group._monitor;
    const workspaceId = group.workspace?.index();
    if (!monitor || workspaceId === undefined) continue;
    found.push({ workspaceId, monitor, actor: group });
  }
  return found;
}

// A checked item of ours in a window's menu; null leaves the menu as it is.
export interface WindowMenuItem {
  label: string;
  checked: boolean;
  sensitive: boolean;
  activate: () => void;
}

// The items the shell's menu opens with, up to "Always on Top".
const ITEMS_THROUGH_ALWAYS_ON_TOP = 6;

// js/ui/windowMenu.js: WindowMenu._buildMenu() fills the menu a right-click on
// a title bar opens, anew each time, and nothing public adds to it. Returns
// what takes the item out again; without the method there is no item.
export function addWindowMenuItem(itemFor: (window: MetaWindow) => WindowMenuItem | null): () => void {
  if (typeof WindowMenu.prototype._buildMenu !== "function") return () => undefined;
  const injections = new InjectionManager();
  injections.overrideMethod(
    WindowMenu.prototype,
    "_buildMenu",
    (buildMenu) =>
      function (this: WindowMenu, window: MetaWindow): void {
        buildMenu.call(this, window);
        const wanted = itemFor(window);
        if (!wanted) return;
        const item = this.addAction(wanted.label, wanted.activate);
        item.setOrnament(wanted.checked ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        item.setSensitive(wanted.sensitive);
        this.moveMenuItem(item, ITEMS_THROUGH_ALWAYS_ON_TOP);
      },
  );
  return () => injections.clear();
}
