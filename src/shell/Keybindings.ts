// SPDX-License-Identifier: GPL-3.0-or-later

import Meta from "gi://Meta";
import Shell from "gi://Shell";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { Logger } from "../model/Logger.js";
import type { Settings } from "./Settings.js";

// Owns the shell's registrations for Parquet's shortcuts and maps Mutter's
// action IDs back to their names for input handled under a grab.

export class KeybindingRegistry {
  private readonly log = new Logger("Keybindings");
  // The schema key of each binding added, to remove them.
  private readonly keys: string[] = [];
  // Mutter's action id for each bound name, to recognize our shortcuts in a
  // key event read under a grab, where they do not fire.
  private readonly actions = new Map<number, string>();
  private enabled = false;

  // Binds each of `bindings`, named as in the schema less its "keybinding-"
  // prefix, to its callback.
  start(settings: Settings, bindings: Record<string, () => void>): void {
    if (this.enabled) return;
    this.enabled = true;
    for (const [name, callback] of Object.entries(bindings)) {
      const schemaKey = `keybinding-${name}`;
      const action = Main.wm.addKeybinding(
        schemaKey,
        settings.raw,
        Meta.KeyBindingFlags.NONE,
        Shell.ActionMode.NORMAL,
        () => {
          this.log.debug("keybinding %s", name);
          callback();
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
