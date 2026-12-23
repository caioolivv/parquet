// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import Meta from "gi://Meta";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { Logger } from "../model/Logger.js";
import type { MetaWindow, MetaWindowActor } from "../model/types.js";
import { slideGroups } from "./ShellPrivate.js";

// Hides window actors for focus mode's thumbnails and a stack's hidden
// members. Hidden with `visible = false` (docs/mutter.md, "Window actors and
// visibility"); Mutter re-shows actors on its own, so a hidden one is
// re-hidden from its notify::visible, and its clone in the workspace-switch
// slide is hidden too. A window is shown again only when the last hold on it
// lets go, so one owner ending never shows what another hides.

export type HideOwner = "focus" | "stack";

interface Hidden {
  actor: MetaWindowActor;
  holds: Map<object, HideOwner>;
  visibleId: number;
  destroyId: number;
}

// Whether Mutter would have this window's actor shown: on the active
// workspace and not minimized. A window released while it is elsewhere is
// left hidden for Mutter to show when its workspace comes back.
export function belongsOnScreen(window: MetaWindow): boolean {
  if (window.minimized) return false;
  const active = global.workspace_manager.get_active_workspace();
  return window.is_on_all_workspaces() || window.get_workspace() === active;
}

export class WindowHider {
  private readonly log = new Logger("WindowHider");
  private readonly hidden = new Map<MetaWindow, Hidden>();
  // Main.uiGroup `child-added`, while anything is hidden: where the
  // workspace-switch slide adds its layers.
  private uiGroupChildAddedId: number | null = null;

  // Hides `window`, held by `hold` for `owner`. Returns its actor, or null
  // when it has none (not yet mapped, or already destroyed). Hiding stops
  // any transition on the actor, which would otherwise draw it on the way.
  hide(window: MetaWindow, hold: object, owner: HideOwner): MetaWindowActor | null {
    const entry = this.hidden.get(window);
    if (entry && !entry.actor.is_destroyed()) {
      entry.holds.set(hold, owner);
      return entry.actor;
    }
    if (entry) this.drop(window, entry);
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor || actor.is_destroyed()) return null;
    const visibleId = actor.connect("notify::visible", () => {
      if (actor.visible) actor.hide();
    });
    // A hidden actor can be disposed before the tracker hears the window
    // close, so take its signal connections down while it is still alive.
    const destroyId = actor.connect("destroy", () => {
      const held = this.hidden.get(window);
      if (held) this.drop(window, held);
    });
    this.hidden.set(window, { actor, holds: new Map([[hold, owner]]), visibleId, destroyId });
    this.uiGroupChildAddedId ??= Main.uiGroup.connect(
      "child-added",
      (_group: Clutter.Actor, child: Clutter.Actor) => this.hideInSlide(child),
    );
    actor.remove_all_transitions();
    actor.hide();
    return actor;
  }

  // Lets `hold` go of `window`. When no hold is left, the actor stops
  // being re-hidden and, with `show`, is shown if it belongs on screen.
  // Returns whether the window is out of every owner's hands.
  release(window: MetaWindow, hold: object, show: boolean): boolean {
    const entry = this.hidden.get(window);
    if (!entry) return true;
    entry.holds.delete(hold);
    if (entry.holds.size > 0) {
      this.log.debug(
        "%s still hidden by %s",
        window.get_title() ?? "unknown",
        [...new Set(entry.holds.values())].join(","),
      );
      return false;
    }
    this.drop(window, entry);
    if (show && !entry.actor.is_destroyed() && belongsOnScreen(window)) entry.actor.show();
    return true;
  }

  // Whether `window` is hidden, by `owner` or by anyone.
  isHidden(window: MetaWindow, owner?: HideOwner): boolean {
    const entry = this.hidden.get(window);
    if (!entry) return false;
    return owner ? [...entry.holds.values()].includes(owner) : true;
  }

  // Forgets a window that is gone, without touching its actor.
  forget(window: MetaWindow): void {
    const entry = this.hidden.get(window);
    if (entry) this.drop(window, entry);
  }

  // Shows every hidden window that belongs on screen, whoever hid it:
  // disable, where nothing may be left hidden.
  destroy(): void {
    for (const [window, entry] of [...this.hidden]) {
      this.drop(window, entry);
      if (!entry.actor.is_destroyed() && belongsOnScreen(window)) entry.actor.show();
    }
  }

  // A clone paints its source even when that is hidden, so a hidden window's
  // clone would be drawn for the whole slide. On 51 the shell re-shows a clone
  // when its window's minimized state changes, hence the re-hide.
  // See docs/mutter.md, "Workspace-switch slide".
  private hideInSlide(child: Clutter.Actor): void {
    for (const { actor: group } of slideGroups(child)) {
      for (const clone of group.get_children()) {
        if (!(clone instanceof Clutter.Clone) || !(clone.source instanceof Meta.WindowActor)) continue;
        const window = clone.source.meta_window;
        if (!window || !this.hidden.has(window)) continue;
        clone.hide();
        clone.connect("notify::visible", () => {
          if (clone.visible && this.hidden.has(window)) clone.hide();
        });
      }
    }
  }

  private drop(window: MetaWindow, entry: Hidden): void {
    this.hidden.delete(window);
    try {
      entry.actor.disconnect(entry.visibleId);
      entry.actor.disconnect(entry.destroyId);
    } catch {
      // The actor is already gone.
    }
    if (this.hidden.size === 0 && this.uiGroupChildAddedId !== null) {
      Main.uiGroup.disconnect(this.uiGroupChildAddedId);
      this.uiGroupChildAddedId = null;
    }
  }
}
