// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import Meta from "gi://Meta";
import Shell from "gi://Shell";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { Logger } from "../model/Logger.js";
import type { Settings } from "./Settings.js";

// Owns the shell's registrations for Parquet's shortcuts and maps Mutter's
// action IDs back to their names for input handled under a grab.

// A shortcut whose release counts too, such as one that acts for as long as it
// is held. The keyboard's autorepeat does not press it again.
export interface HeldShortcut {
  // `modifiers`: those down as it was pressed.
  press: (modifiers: number) => void;
  release: () => void;
}

export type Shortcut = (() => void) | HeldShortcut;

export class KeybindingRegistry {
  private readonly log = new Logger("Keybindings");
  // The schema key of each binding added, to remove them.
  private readonly keys: string[] = [];
  // Mutter's action id for each bound name, to recognize our shortcuts in a
  // key event read under a grab, where they do not fire.
  private readonly actions = new Map<number, string>();
  private enabled = false;

  // Binds each of `bindings`, named as in the schema less its "keybinding-"
  // prefix, to what it does.
  start(settings: Settings, bindings: Record<string, Shortcut>): void {
    if (this.enabled) return;
    this.enabled = true;
    for (const [name, shortcut] of Object.entries(bindings)) {
      const schemaKey = `keybinding-${name}`;
      const action = Main.wm.addKeybinding(
        schemaKey,
        settings.raw,
        typeof shortcut === "function"
          ? Meta.KeyBindingFlags.NONE
          : Meta.KeyBindingFlags.TRIGGER_RELEASE | Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
        Shell.ActionMode.NORMAL,
        (_display: Meta.Display, _window: Meta.Window, event: Clutter.Event) => {
          if (typeof shortcut === "function") {
            this.log.debug("keybinding %s", name);
            shortcut();
          } else if (event.type() === Clutter.EventType.KEY_RELEASE) {
            this.log.debug("keybinding %s released", name);
            shortcut.release();
          } else {
            this.log.debug("keybinding %s", name);
            shortcut.press(event.get_state());
          }
        },
      );
      this.keys.push(schemaKey);
      if (action) this.actions.set(action, name);
      this.log.debug("bound %s -> %s (action %d)", name, schemaKey, action);
    }
  }

  destroy(): void {
    if (!this.enabled) return;
    for (const key of this.keys) Main.wm.removeKeybinding(key);
    this.keys.length = 0;
    this.actions.clear();
    this.enabled = false;
  }

  // The name bound to a keybinding action, or null.
  nameOfAction(action: number): string | null {
    return this.actions.get(action) ?? null;
  }
}
