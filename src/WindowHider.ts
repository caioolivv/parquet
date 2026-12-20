// SPDX-License-Identifier: GPL-3.0-or-later

import { Logger } from "./Logger.js";
import type { MetaWindow, MetaWindowActor } from "./types.js";

// Hides window actors for whoever needs them out of sight while they keep
// their place in the layout: focus mode's thumbnails and parked windows
// (PR-57), and the hidden members of a stack (PR-39).
//
// A window is hidden with `visible = false` on its actor. Measured on GNOME
// Shell 51 (PR-57a's spike): a Clutter.Clone of such an actor keeps updating,
// for Wayland and XWayland clients alike. Hiding by opacity is ruled out
// twice: a clone paints the actor's children, so a hidden surface container
// hides the clone too, and an actor at opacity 0 reads as "the shell is
// mapping it" to WindowTransition (PR-51). Mutter shows window actors again
// on its own (a workspace switch away and back does), so a hidden actor is
// re-hidden from its notify::visible.
//
// Each hidden window keeps the holds on it, and is shown again only when the
// last one lets go: focus mode ending must not show a window a stack still
// hides, and an old thumbnail released late must not show a window a new
// thumbnail of the same window hides. A hold is any object the owner keeps
// (a thumbnail, a parked window's record, a stack), tagged with the owner's
// kind for queries and logs.

export type HideOwner = "focus" | "stack";

type Actor = MetaWindowActor & {
  visible: boolean;
  show(): void;
  hide(): void;
};

interface Hidden {
  actor: Actor;
  holds: Map<object, HideOwner>;
  visibleId: number;
}

// Only a window actor can tell: St widgets and other Clutter actors have no
// is_destroyed.
function isDestroyed(actor: { is_destroyed?(): boolean }): boolean {
  return actor.is_destroyed?.() === true;
}

// Whether Mutter would have this window's actor shown: on the active
// workspace and not minimized. Mutter shows and hides window actors itself as
// workspaces change, so a window released while it is elsewhere is left
// hidden for Mutter to show when its workspace comes back.
export function belongsOnScreen(window: MetaWindow): boolean {
  if (window.minimized) return false;
  const active = global.workspace_manager.get_active_workspace();
  return window.is_on_all_workspaces?.() === true || window.get_workspace() === active;
}

export class WindowHider {
  private readonly log = new Logger("WindowHider");
  private readonly hidden = new Map<MetaWindow, Hidden>();

  // Hides `window`, held by `hold` for `owner`. Returns its actor, or null
  // when it has none (not yet mapped, or already destroyed). Hiding stops
  // any transition on the actor, which would otherwise draw it on the way.
  hide(window: MetaWindow, hold: object, owner: HideOwner): Actor | null {
    const entry = this.hidden.get(window);
    if (entry && !isDestroyed(entry.actor)) {
      entry.holds.set(hold, owner);
      return entry.actor;
    }
    if (entry) this.drop(window, entry);
    const actor = window.get_compositor_private?.() as Actor | null;
    if (!actor || isDestroyed(actor)) return null;
    const visibleId = actor.connect("notify::visible", () => {
      if (actor.visible) actor.hide();
    });
    this.hidden.set(window, { actor, holds: new Map([[hold, owner]]), visibleId });
    actor.remove_all_transitions?.();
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
      this.log.debug("%s still hidden by %s", window.get_title?.() ?? "unknown", [...new Set(entry.holds.values())].join(","));
      return false;
    }
    this.drop(window, entry);
    if (show && !isDestroyed(entry.actor) && belongsOnScreen(window)) entry.actor.show();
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
  releaseAll(): void {
    for (const [window, entry] of [...this.hidden]) {
      this.drop(window, entry);
      if (!isDestroyed(entry.actor) && belongsOnScreen(window)) entry.actor.show();
    }
  }

  private drop(window: MetaWindow, entry: Hidden): void {
    this.hidden.delete(window);
    try {
      entry.actor.disconnect(entry.visibleId);
    } catch {
      // The actor is already gone.
    }
  }
}
