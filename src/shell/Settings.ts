// SPDX-License-Identifier: GPL-3.0-or-later

import type Gio from "gi://Gio";
import GLib from "gi://GLib";

import { getLogLevel, isLogLevelPinnedByEnv, Logger, type LogLevel, setLogLevel } from "../model/Logger.js";
import { type ModeConfig, parseMode, parseOverrides } from "../model/ModeOverrides.js";
import type { SavedValues } from "../model/MutterSettings.js";
import { mergeRules } from "../model/WindowRules.js";

// Wraps the extension's GSettings for live configuration, owning the
// change subscriptions and applying the configured logging level.

export class Settings {
  private readonly gsettings: Gio.Settings;
  private readonly log = new Logger("Settings");
  private readonly handlerIds: number[] = [];

  constructor(gsettings: Gio.Settings) {
    this.gsettings = gsettings;
    this.applyLogLevel();
    this.handlerIds.push(this.gsettings.connect("changed::log-level", () => this.applyLogLevel()));
  }

  get raw(): Gio.Settings {
    return this.gsettings;
  }

  get gapInner(): number {
    return this.gsettings.get_int("gap-inner");
  }

  get gapOuter(): number {
    return this.gsettings.get_int("gap-outer");
  }

  // Entries of the never-tile list become float rules. The list is emptied
  // only once they are written, so a shell that dies in between merges again.
  moveNeverTileRules(): void {
    const old = this.gsettings.get_strv("blacklist-wm-classes");
    if (old.length === 0) return;
    if (!this.gsettings.set_strv("float-list-wm-classes", mergeRules(this.floatList, old))) return;
    // Not reset(), which would bring back a system default to merge again.
    this.gsettings.set_strv("blacklist-wm-classes", []);
  }

  get floatList(): string[] {
    return this.gsettings.get_strv("float-list-wm-classes");
  }

  // Written by picking a window.
  set floatList(value: string[]) {
    this.gsettings.set_strv("float-list-wm-classes", value);
  }

  get focusModeSide(): string {
    return this.gsettings.get_string("focus-mode-side");
  }

  get focusModeThumbnailSize(): number {
    return this.gsettings.get_int("focus-mode-thumbnail-size");
  }

  // The configured layout modes.
  get modeConfig(): ModeConfig {
    return {
      defaultMode: parseMode(this.gsettings.get_string("default-layout-mode")) ?? "tiling",
      overrides: parseOverrides(this.gsettings.get_value("layout-mode-overrides").recursiveUnpack()),
    };
  }

  get showFocusBorder(): boolean {
    return this.gsettings.get_boolean("show-focus-border");
  }

  get pipOnTop(): boolean {
    return this.gsettings.get_boolean("pip-on-top");
  }

  get pipOnAllWorkspaces(): boolean {
    return this.gsettings.get_boolean("pip-on-all-workspaces");
  }

  get showPanelIndicator(): boolean {
    return this.gsettings.get_boolean("show-panel-indicator");
  }

  // Set by Preferences; unset once the sizes are forgotten.
  get resetAppSizes(): boolean {
    return this.gsettings.get_boolean("reset-app-sizes");
  }

  set resetAppSizes(value: boolean) {
    this.gsettings.set_boolean("reset-app-sizes", value);
  }

  // What Mutter's settings held before they were turned off.
  get savedMutterValues(): SavedValues {
    return this.gsettings.get_value("saved-mutter-settings").recursiveUnpack() as SavedValues;
  }

  set savedMutterValues(value: SavedValues) {
    this.gsettings.set_value("saved-mutter-settings", new GLib.Variant("a{smb}", value));
  }

  get logLevel(): LogLevel {
    return this.gsettings.get_string("log-level") as LogLevel;
  }

  // Generic change subscription
  onChanged(key: string, cb: () => void): () => void {
    const id = this.gsettings.connect(`changed::${key}`, cb);
    this.handlerIds.push(id);
    return () => {
      this.gsettings.disconnect(id);
      const idx = this.handlerIds.indexOf(id);
      if (idx !== -1) this.handlerIds.splice(idx, 1);
    };
  }

  destroy(): void {
    for (const id of this.handlerIds) {
      this.gsettings.disconnect(id);
    }
    this.handlerIds.length = 0;
  }

  private applyLogLevel(): void {
    setLogLevel(this.logLevel);
    if (isLogLevelPinnedByEnv()) {
      // warn, not info: this explains why the key appears to do nothing, so it
      // must survive the very levels someone would pin to silence the logs.
      // At info it is filtered out by exactly the "warn"/"error" pins that
      // make the key look most broken.
      this.log.warn(
        "log-level setting (%s) ignored; PARQUET_LOG_LEVEL pins the level to %s",
        this.logLevel,
        getLogLevel(),
      );
    }
  }
}
