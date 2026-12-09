import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Meta from "gi://Meta";
import { Logger } from "./Logger.js";
import type { MetaWindow } from "./types.js";

// The longest a new window is kept hidden waiting for its client to redraw at
// its tile.
const HOLD_CAP_MS = 200;

// The fade that shows a held window once released.
const REVEAL_MS = 100;

// The window actor's only child: the surface container, which holds
// everything the client draws, client-side shadow included.
interface SurfaceContainer {
  opacity: number;
  ease(params: Record<string, unknown>): void;
  remove_transition(name: string): void;
}

interface Hold {
  container: SurfaceContainer;
  fade: boolean;
  sizeChangedId: number;
  unmanagedId: number;
  capId: number;
}

// Hides a new window whose first buffer is not the size of its tile, until
// its client has redrawn at the tile (PR-54).
//
// A client draws its first buffer at the size it chose for itself, and the
// first-frame placement (PR-33) moves it to its tile at once but cannot
// resize what it has drawn: until the client commits a buffer at the tile's
// size, 25-150ms later, the shell's fade-in showed it there at its own size.
//
// The hold hides the actor's surface container rather than the actor: the
// shell's map animation owns the actor's opacity and scale (PR-51), and runs
// on untouched. It ends at the client's next commit of a new size, at
// HOLD_CAP_MS, when the window goes, and on disable, always restoring the
// container's opacity. Wayland only: an X11 window is resized at once.
//
// Resizing the window before its first buffer instead (the tile in Mutter's
// initial configure) was built and dropped: it cost float toggle the size a
// window asks for, a client restoring its window state (Black Box) undoes it
// through Mutter, and the hold covers those windows anyway.
export class SpawnHold {
  private readonly log = new Logger("SpawnHold");
  private readonly holds = new Map<MetaWindow, Hold>();

  // Called at a window's first placement, before its geometry is applied,
  // when its frame is not the size it is being given. `fade` is whether the
  // reveal animates (the extension's animations setting).
  hold(window: MetaWindow, fade: boolean): void {
    if (this.holds.has(window)) return;
    if (window.get_client_type?.() !== Meta.WindowClientType.WAYLAND) return;
    const actor = window.get_compositor_private?.() as
      | { get_first_child?: () => SurfaceContainer | null }
      | null
      | undefined;
    const container = actor?.get_first_child?.() ?? null;
    if (!container) return;

    const frame = window.get_frame_rect?.();
    const heldSize = frame ? `${frame.width}x${frame.height}` : "";
    container.remove_transition("opacity");
    container.opacity = 0;
    const hold: Hold = { container, fade, sizeChangedId: 0, unmanagedId: 0, capId: 0 };
    this.holds.set(window, hold);

    hold.sizeChangedId = window.connect("size-changed", () => {
      const now = window.get_frame_rect?.();
      if (now && `${now.width}x${now.height}` === heldSize) return;
      this.release(window, "redrawn");
    });
    hold.unmanagedId = window.connect("unmanaged", () => this.release(window, "gone", false));
    hold.capId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOLD_CAP_MS, () => {
      hold.capId = 0;
      this.release(window, "cap");
      return GLib.SOURCE_REMOVE;
    });
    this.log.debug(
      "holding %s hidden until it redraws at its tile (its first buffer is %s)",
      window.get_title?.() ?? "unknown", heldSize,
    );
  }

  forget(window: MetaWindow): void {
    this.release(window, "forgotten", false);
  }

  destroy(): void {
    for (const window of [...this.holds.keys()]) this.release(window, "disabled", false);
  }

  private release(window: MetaWindow, why: string, fade = true): void {
    const hold = this.holds.get(window);
    if (!hold) return;
    this.holds.delete(window);
    for (const id of [hold.sizeChangedId, hold.unmanagedId]) {
      if (id === 0) continue;
      try {
        window.disconnect(id);
      } catch {
        // The window may already be gone.
      }
    }
    if (hold.capId !== 0) GLib.source_remove(hold.capId);
    try {
      if (fade && hold.fade) {
        hold.container.ease({
          opacity: 255,
          duration: REVEAL_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          onStopped: () => {
            hold.container.opacity = 255;
          },
        });
      } else {
        hold.container.remove_transition("opacity");
        hold.container.opacity = 255;
      }
    } catch {
      // The actor may already be destroyed.
    }
    this.log.debug("released %s (%s)", window.get_title?.() ?? "unknown", why);
  }
}
