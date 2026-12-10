// SPDX-License-Identifier: GPL-3.0-or-later

import { Logger } from "./Logger.js";
import type { MetaWindow, WorkAreaRect } from "./types.js";

export class FloatingState {
  private readonly log = new Logger("FloatingState");
  private readonly windows = new Map<MetaWindow, WorkAreaRect>();

  isFloating(window: MetaWindow): boolean {
    return this.windows.has(window);
  }

  save(window: MetaWindow, frame: WorkAreaRect): void {
    this.windows.set(window, copyRect(frame));
    this.log.debug("save: %s (%dx%d @ %d,%d)", window.get_title?.() ?? "unknown", frame.width, frame.height, frame.x, frame.y);
  }

  restore(window: MetaWindow): WorkAreaRect | null {
    const frame = this.windows.get(window);
    if (!frame) return null;
    this.windows.delete(window);
    this.log.debug("restore: %s", window.get_title?.() ?? "unknown");
    return frame;
  }

  remove(window: MetaWindow): void {
    if (this.windows.delete(window)) {
      this.log.debug("remove: %s", window.get_title?.() ?? "unknown");
    }
  }

  getFloatingWindows(): Map<MetaWindow, WorkAreaRect> {
    const copy = new Map<MetaWindow, WorkAreaRect>();
    for (const [window, frame] of this.windows) {
      copy.set(window, copyRect(frame));
    }
    return copy;
  }

  clear(): void {
    this.windows.clear();
  }
}

// Copies field by field rather than spreading. A frame handed to us straight
// from Mutter is a Meta.Rectangle, whose x/y/width/height live on the
// prototype as GObject property getters, not as own enumerable properties —
// so `{ ...frame }` yields an empty object and every saved frame came back
// undefined. Reading the fields explicitly works for both a Meta.Rectangle and
// a plain rect we computed ourselves.
function copyRect(frame: WorkAreaRect): WorkAreaRect {
  return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
}
