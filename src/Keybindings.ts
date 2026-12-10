// SPDX-License-Identifier: GPL-3.0-or-later

import Meta from "gi://Meta";
import Shell from "gi://Shell";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";

type Entry = { schemaKey: string; callback: () => void };

export class KeybindingRegistry {
  private readonly log = new Logger("Keybindings");
  private readonly entries = new Map<string, Entry>();
  // Mutter's action id for each bound name, to recognize our shortcuts in a
  // key event read under a grab (PR-57c), where they do not fire.
  private readonly actions = new Map<number, string>();
  private settings: Settings | null = null;
  private enabled = false;

  register(name: string, schemaKey: string, callback: () => void): void {
    if (this.entries.has(name)) {
      this.log.warn("duplicate register ignored: %s", name);
      return;
    }
    for (const entry of this.entries.values()) {
      if (entry.schemaKey === schemaKey) {
        this.log.warn("schemaKey already registered, ignoring %s: %s", name, schemaKey);
        return;
      }
    }
    this.entries.set(name, { schemaKey, callback });
    if (this.enabled && this.settings) {
      this.bind(name, { schemaKey, callback });
    }
  }

  enable(settings: Settings): void {
    if (this.enabled) return;
    this.settings = settings;
    this.enabled = true;
    for (const [name, entry] of this.entries) {
      this.bind(name, entry);
    }
  }

  disable(): void {
    if (!this.enabled) return;
    for (const [, entry] of this.entries) {
      Main.wm.removeKeybinding(entry.schemaKey);
    }
    this.enabled = false;
    this.settings = null;
    this.actions.clear();
  }

  // The name registered for a keybinding action, or null.
  nameOfAction(action: number): string | null {
    return this.actions.get(action) ?? null;
  }

  updateAccelerator(name: string, accelerator: string): void {
    const entry = this.entries.get(name);
    if (!entry || !this.settings) return;
    this.settings.setStrv(entry.schemaKey, [accelerator]);
  }

  private bind(name: string, entry: Entry): void {
    if (!this.settings) return;
    const action = Main.wm.addKeybinding(
      entry.schemaKey,
      this.settings.raw,
      Meta.KeyBindingFlags.NONE,
      Shell.ActionMode.NORMAL,
      () => {
        this.log.debug("keybinding %s", name);
        entry.callback();
      },
    );
    if (action) this.actions.set(action, name);
    this.log.debug("bound %s -> %s (action %d)", name, entry.schemaKey, action);
  }
}
