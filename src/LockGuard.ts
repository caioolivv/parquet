// SPDX-License-Identifier: GPL-3.0-or-later

import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { Logger } from "./Logger.js";

type VoidCallback = () => void;

// Tracks the session lock state via Main.sessionMode (not Main.screenShield,
// which can be absent depending on mode -- sessionMode is what actually
// determines whether we're running in "user" or "unlock-dialog"). Lets the
// Coordinator suppress layout-mutating work while locked and run it once, on
// the locked -> unlocked edge, instead of on every intermediate "updated".
export class LockGuard {
  private readonly log = new Logger("LockGuard");
  private sessionModeSignalId: number | null = null;
  private wasLocked = false;
  private readonly unlockedListeners = new Set<VoidCallback>();
  private readonly lockedListeners = new Set<VoidCallback>();

  start(): void {
    if (this.sessionModeSignalId !== null) return;

    this.wasLocked = this.isLocked();
    this.sessionModeSignalId = Main.sessionMode.connect("updated", () => {
      const locked = this.isLocked();
      if (locked === this.wasLocked) return;

      this.log.debug("session lock state changed: %s -> %s", this.wasLocked, locked);
      this.wasLocked = locked;
      for (const callback of locked ? this.lockedListeners : this.unlockedListeners) {
        callback();
      }
    });
  }

  // True while the session is in a locked mode (e.g. "unlock-dialog").
  // Missing state reads as unlocked -- a shell quirk here must never leave
  // the extension permanently frozen.
  isLocked(): boolean {
    return Main.sessionMode?.isLocked === true;
  }

  // Fires once per locked -> unlocked transition, after the edge has already
  // been recorded internally.
  onUnlocked(callback: VoidCallback): () => void {
    this.unlockedListeners.add(callback);
    return () => {
      this.unlockedListeners.delete(callback);
    };
  }

  // Fires once per unlocked -> locked transition. The extension stays enabled
  // on the lock screen (its session-modes include unlock-dialog), so this is
  // where state the user must not come back to, such as hidden windows, is
  // undone.
  onLocked(callback: VoidCallback): () => void {
    this.lockedListeners.add(callback);
    return () => {
      this.lockedListeners.delete(callback);
    };
  }

  destroy(): void {
    if (this.sessionModeSignalId !== null) {
      Main.sessionMode.disconnect(this.sessionModeSignalId);
      this.sessionModeSignalId = null;
    }
    this.unlockedListeners.clear();
    this.lockedListeners.clear();
  }
}
