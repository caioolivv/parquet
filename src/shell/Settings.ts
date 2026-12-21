// SPDX-License-Identifier: GPL-3.0-or-later

import type Gio from "gi://Gio";

import { getLogLevel, isLogLevelPinnedByEnv, Logger, type LogLevel, setLogLevel } from "../model/Logger.js";
import { type ModeConfig, parseMode, parseOverrides } from "../model/ModeOverrides.js";

// Where the panel button goes in the top bar.
export interface PanelPlacement {
  box: "left" | "center" | "right";
  position: number;
  // Leave it where Top Bar Organizer puts it, when that extension is on.
  organizer: boolean;
}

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

  get blacklist(): string[] {
    return this.gsettings.get_strv("blacklist-wm-classes");
  }

  // Written by the panel's "never tile this window" pick.
  set blacklist(value: string[]) {
    this.gsettings.set_strv("blacklist-wm-classes", value);
  }

  get floatList(): string[] {
    return this.gsettings.get_strv("float-list-wm-classes");
  }

  get resizeStep(): number {
    return this.gsettings.get_double("resize-step");
  }

  get dragPreviewOpacity(): number {
    return this.gsettings.get_double("drag-preview-opacity");
  }

  get dragZoneEdgeFraction(): number {
    return this.gsettings.get_double("drag-zone-edge-fraction");
  }

  get floatCenterEnabled(): boolean {
    return this.gsettings.get_boolean("float-center-enabled");
  }

  get floatDefaultFraction(): number {
    return this.gsettings.get_double("float-default-fraction");
  }

  get focusModeFraction(): number {
    return this.gsettings.get_double("focus-mode-fraction");
  }

  get focusModeSide(): string {
    return this.gsettings.get_string("focus-mode-side");
  }

  get focusModeThumbnailSize(): number {
    return this.gsettings.get_int("focus-mode-thumbnail-size");
  }

  get stackTabHeight(): number {
    return this.gsettings.get_int("stack-tab-height");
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

  get showPanelIndicator(): boolean {
    return this.gsettings.get_boolean("show-panel-indicator");
  }

  get panelPlacement(): PanelPlacement {
    const box = this.gsettings.get_string("panel-indicator-box");
    return {
      box: box === "left" || box === "center" ? box : "right",
      position: this.gsettings.get_int("panel-indicator-position"),
      organizer: this.gsettings.get_boolean("panel-indicator-organizer"),
    };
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
