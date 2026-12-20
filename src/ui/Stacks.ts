// SPDX-License-Identifier: GPL-3.0-or-later

import { Logger } from "../model/Logger.js";
import type { MetaWindow } from "../model/types.js";
import type { WindowHider } from "../shell/WindowHider.js";

// Keeps the hidden members of every stack (PR-39) hidden. A stack's windows
// all sit at the same frame, the shown one drawn and the rest hidden
// (WindowHider), so showing another member is a show and a hide, with no
// resize and nothing to animate. The layout model says which members are
// hidden; the relayout hands them here before it places anything, on every
// workspace, so a stack on a workspace out of sight keeps its members hidden
// when that workspace comes back.

// Every stack's hold on its hidden windows: one per window is enough, since
// a window is in one stack at most.
const STACK_HOLD = { owner: "stack" };

export class Stacks {
  private readonly log = new Logger("Stacks");
  private readonly hider: WindowHider;
  private readonly hidden = new Set<MetaWindow>();

  constructor(hider: WindowHider) {
    this.hider = hider;
  }

  // Hides exactly `hiddenNow`, every hidden member of every stack: windows
  // that joined it are hidden, and those that left it (shown, closed, out
  // of their stack) shown again where they belong on screen. Returns the
  // windows shown again.
  sync(hiddenNow: ReadonlySet<MetaWindow>): MetaWindow[] {
    const shown: MetaWindow[] = [];
    for (const window of [...this.hidden]) {
      if (hiddenNow.has(window)) continue;
      this.hidden.delete(window);
      this.hider.release(window, STACK_HOLD, true);
      shown.push(window);
    }
    for (const window of hiddenNow) {
      if (this.hidden.has(window)) continue;
      if (this.hider.hide(window, STACK_HOLD, "stack") === null) continue;
      this.hidden.add(window);
      this.log.debug("hid %s", window.get_title() ?? "unknown");
    }
    for (const window of shown) this.log.debug("showed %s", window.get_title() ?? "unknown");
    return shown;
  }

  isHidden(window: MetaWindow): boolean {
    return this.hidden.has(window);
  }

  // A window is gone: forgotten without touching its actor.
  forget(window: MetaWindow): void {
    if (this.hidden.delete(window)) this.hider.release(window, STACK_HOLD, false);
  }

  // Shows every hidden member that belongs on screen (disable).
  destroy(): void {
    for (const window of [...this.hidden]) {
      this.hidden.delete(window);
      this.hider.release(window, STACK_HOLD, true);
    }
  }
}
