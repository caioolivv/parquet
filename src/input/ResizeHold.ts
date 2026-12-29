// SPDX-License-Identifier: GPL-3.0-or-later

import { heldRatio, HOLD_DELAY_MS } from "../model/HeldResize.js";
import type { SplitNode } from "../model/LayoutTree.js";
import { Logger } from "../model/Logger.js";
import { RATIO_MAX, RATIO_MIN } from "../model/MinSize.js";
import type { MetaWindow } from "../model/types.js";
import type { KeyHold } from "./KeyHold.js";

// Carries a resize on while its shortcut is held, a frame at a time, and ends
// it when it can no longer go on.

// What a resize shortcut's press moved: the split above `window`, toward
// `sign`.
export interface Resize {
  window: MetaWindow;
  split: SplitNode;
  sign: 1 | -1;
}

export interface ResizeHoldHooks {
  // Whether `window` can still be resized along `split`.
  canResize: (window: MetaWindow, split: SplitNode) => boolean;
  // The ratio nearest `ratio` that the windows' minimum sizes allow.
  bound: (window: MetaWindow, split: SplitNode, ratio: number) => number;
  // Moves the split and places the windows at once.
  move: (split: SplitNode, ratio: number) => void;
  // Answers a hold that has no room left to go on.
  refused: (window: MetaWindow) => void;
}

interface Hold extends Resize {
  // The ratio the press left, and the one the split was last moved to.
  base: number;
  ratio: number;
}

// A resize shortcut held down: once per frame the split goes on from where the
// press's step left it, until it is let go or there is no room or no window
// left to resize.
export class ResizeHold {
  private readonly log = new Logger("ResizeHold");
  // Past the delay, moving the windows every frame.
  private moving = false;

  constructor(
    private readonly hooks: ResizeHoldHooks,
    private readonly keys: KeyHold,
  ) {}

  // Carries on the step of the shortcut `name`, pressed with `modifiers`.
  begin(name: string, resize: Resize, modifiers: number): void {
    const hold: Hold = { ...resize, base: resize.split.ratio, ratio: resize.split.ratio };
    this.keys.begin(name, resize.window, modifiers, {
      tick: (heldMs) => this.tick(hold, heldMs),
      ended: () => {
        if (this.moving) this.log.debug("hold %s ended at %s", name, hold.ratio.toFixed(3));
        this.moving = false;
      },
    });
  }

  // Whether a hold is moving windows, which are then placed as a drag places
  // them.
  isMoving(): boolean {
    return this.moving;
  }

  private tick(hold: Hold, heldMs: number): boolean {
    // Moved by something else: a window opened or closed, a rotation.
    if (hold.split.ratio !== hold.ratio || !this.hooks.canResize(hold.window, hold.split)) return false;
    if (heldMs < HOLD_DELAY_MS) return true;
    const limit = this.hooks.bound(hold.window, hold.split, hold.sign > 0 ? RATIO_MAX : RATIO_MIN);
    const wanted = heldRatio(hold.base, hold.sign, heldMs);
    const ratio = hold.sign > 0 ? Math.min(wanted, limit) : Math.max(wanted, limit);
    if (ratio !== hold.ratio) {
      this.moving = true;
      hold.ratio = ratio;
      this.hooks.move(hold.split, ratio);
    }
    // After the placement, which would end the shake.
    if (ratio !== limit) return true;
    this.hooks.refused(hold.window);
    return false;
  }
}
