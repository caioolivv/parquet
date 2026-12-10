// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter, { type ClutterActor, type ClutterKeyController } from "gi://Clutter";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { Logger } from "./Logger.js";

// What the grab reports while a focus-mode thumbnail is selected from the
// keyboard (PR-57c). The Coordinator decides what each one does.
export interface SelectionGrabHandlers {
  // One of our own shortcuts, by its registered name ("focus-left", ...).
  keybinding(name: string): void;
  // Return or Enter.
  activate(): void;
  // Escape, or a system modal (the lock screen) taking over.
  cancel(reason: string): void;
  // A press anywhere, in stage coordinates.
  click(x: number, y: number): void;
  // The pointer moved, in stage coordinates.
  motion(x: number, y: number): void;
  // A scroll (wheel or touchpad) at a stage point, with its event.
  scroll(event: unknown, x: number, y: number): void;
}

// Holds the keyboard (and the pointer) while a thumbnail is selected, built
// as the shell's window switcher builds its own (switcherPopup.js): an
// invisible actor the stage's size, Main.pushModal on it, and a key
// controller for keys. No key reaches the
// centred app, so Return does not type into it. Our own shortcuts do not
// fire under the grab (they are bound for the normal action mode only), so
// key presses are mapped back to them through Mutter's keybinding table,
// which keeps rebound shortcuts working.
export class FocusSelectionGrab {
  private readonly log = new Logger("FocusSelection");
  private readonly nameOfAction: (action: number) => string | null;
  private readonly handlers: SelectionGrabHandlers;
  private actor: ClutterActor | null = null;
  private grab: unknown = null;
  private systemModalId: number | null = null;

  constructor(nameOfAction: (action: number) => string | null, handlers: SelectionGrabHandlers) {
    this.nameOfAction = nameOfAction;
    this.handlers = handlers;
  }

  isActive(): boolean {
    return this.grab !== null;
  }

  // Returns false, holding nothing, when the grab does not take input:
  // Main.pushModal has then still put the shell in a mode where none of our
  // shortcuts fire, and Escape would never reach the selection.
  begin(): boolean {
    if (this.grab !== null) return true;
    const actor = new Clutter.Actor({ reactive: true, name: "gnome-tiling-selection-grab" });
    actor.add_constraint(new Clutter.BindConstraint({ source: global.stage, coordinate: Clutter.BindCoordinate.ALL }));
    const keys = new Clutter.KeyController();
    keys.connect("key-press", (controller) => this.onKey(controller));
    actor.add_action(keys);
    // On the press, as the thumbnails take theirs: a gesture waits for the
    // release, and a press and release in one frame never recognize.
    actor.connect("button-press-event", (_actor: unknown, event: unknown) => {
      const [x, y] = (event as { get_coords(): [number, number] }).get_coords();
      this.handlers.click(x, y);
      return Clutter.EVENT_STOP;
    });
    // The grab keeps the thumbnails from seeing the pointer, so its moves
    // are passed on for the selection to follow.
    actor.connect("motion-event", (_actor: unknown, event: unknown) => {
      const [x, y] = (event as { get_coords(): [number, number] }).get_coords();
      this.handlers.motion(x, y);
      return Clutter.EVENT_STOP;
    });
    actor.connect("scroll-event", (_actor: unknown, event: unknown) => {
      const [x, y] = (event as { get_coords(): [number, number] }).get_coords();
      this.handlers.scroll(event, x, y);
      return Clutter.EVENT_STOP;
    });
    Main.uiGroup.add_child(actor);
    this.actor = actor;
    this.grab = Main.pushModal(actor);
    // Older shells checked the grab's seat state here (switcherPopup.js);
    // in GNOME 51 a grab only says whether it was revoked.
    if ((this.grab as { is_revoked?(): boolean }).is_revoked?.() === true) {
      this.log.warn("the keyboard grab was revoked at once; no selection");
      this.end();
      return false;
    }
    this.systemModalId = Main.layoutManager.connect("system-modal-opened", () => this.handlers.cancel("system modal"));
    this.log.debug("keyboard grabbed");
    return true;
  }

  // Lets the keyboard go. Safe to call at any time, any number of times.
  end(): void {
    const grab = this.grab;
    const actor = this.actor;
    this.grab = null;
    this.actor = null;
    if (this.systemModalId !== null) {
      Main.layoutManager.disconnect(this.systemModalId);
      this.systemModalId = null;
    }
    if (grab !== null) {
      try {
        Main.popModal(grab);
      } catch (e) {
        this.log.warn("popModal failed: %s", String(e));
      }
    }
    actor?.destroy();
    if (grab !== null) this.log.debug("keyboard released");
  }

  private onKey(controller: ClutterKeyController): boolean {
    if (this.grab === null) return Clutter.EVENT_PROPAGATE;
    const [, symbol, keycode] = controller.get_key();
    if (symbol === Clutter.KEY_Escape) {
      this.handlers.cancel("escape");
      return Clutter.EVENT_STOP;
    }
    if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter || symbol === Clutter.KEY_ISO_Enter) {
      this.handlers.activate();
      return Clutter.EVENT_STOP;
    }
    const [, pressed, latched, locked] = controller.get_state();
    const action = global.display.get_keybinding_action?.(keycode, pressed | latched | locked) ?? 0;
    const name = action ? this.nameOfAction(action) : null;
    if (name) this.handlers.keybinding(name);
    // Everything else is swallowed: the selection holds the keyboard.
    return Clutter.EVENT_STOP;
  }
}
