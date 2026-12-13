// SPDX-License-Identifier: GPL-3.0-or-later

import type { GioSettings } from "gi://Gio";
import St from "gi://St";
import { getLogLevel, isLogLevelPinnedByEnv, Logger, setLogLevel, type LogLevel } from "./Logger.js";

export class Settings {
  private readonly gsettings: GioSettings;
  private readonly log = new Logger("Settings");
  private readonly handlerIds: number[] = [];

  constructor(gsettings: GioSettings) {
    this.gsettings = gsettings;
    this.applyLogLevel();
    this.handlerIds.push(
      this.gsettings.connect("changed::log-level", () => this.applyLogLevel()),
    );
  }

  get raw(): GioSettings {
    return this.gsettings;
  }

  setStrv(key: string, value: string[]): void {
    this.gsettings.set_strv(key, value);
  }

  // Getters
  get gapInner(): number {
    return this.gsettings.get_int("gap-inner");
  }

  get gapOuter(): number {
    return this.gsettings.get_int("gap-outer");
  }

  get borderWidth(): number {
    return this.gsettings.get_int("border-width");
  }

  get borderColorFocused(): string {
    return this.gsettings.get_string("border-color-focused");
  }

  get borderColorUnfocused(): string {
    return this.gsettings.get_string("border-color-unfocused");
  }

  get defaultLayoutStrategy(): string {
    return this.gsettings.get_string("default-layout-strategy");
  }

  get blacklist(): string[] {
    return this.gsettings.get_strv("blacklist-wm-classes");
  }

  get floatList(): string[] {
    return this.gsettings.get_strv("float-list-wm-classes");
  }

  get keybindingToggleFloat(): string[] {
    return this.gsettings.get_strv("keybinding-toggle-float");
  }

  get keybindingCycleLayout(): string[] {
    return this.gsettings.get_strv("keybinding-cycle-layout");
  }

  get keybindingSwapFocusMaster(): string[] {
    return this.gsettings.get_strv("keybinding-swap-focus-master");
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

  // Whether to animate: our own switch and GNOME's (PR-67). St.Settings is
  // where the shell reads org.gnome.desktop.interface enable-animations, and
  // is also off while something inhibits animations (software rendering, a
  // remote desktop). `actor.ease` follows it by itself; what does not is
  // everything around an ease: the snapshot, the wait for a client's commit,
  // a timeline. Read each time, so a change applies at once.
  get animationsEnabled(): boolean {
    return this.gsettings.get_boolean("animations-enabled") && St.Settings.get().enable_animations;
  }

  get logLevel(): LogLevel {
    return this.gsettings.get_string("log-level") as LogLevel;
  }

  get perWorkspaceLayouts(): Record<number, string> {
    try {
      return JSON.parse(this.gsettings.get_string("per-workspace-layouts"));
    } catch {
      return {};
    }
  }

  // Setters
  set gapInner(value: number) {
    this.gsettings.set_int("gap-inner", value);
  }

  set gapOuter(value: number) {
    this.gsettings.set_int("gap-outer", value);
  }

  set borderWidth(value: number) {
    this.gsettings.set_int("border-width", value);
  }

  set borderColorFocused(value: string) {
    this.gsettings.set_string("border-color-focused", value);
  }

  set borderColorUnfocused(value: string) {
    this.gsettings.set_string("border-color-unfocused", value);
  }

  set defaultLayoutStrategy(value: string) {
    this.gsettings.set_string("default-layout-strategy", value);
  }

  set blacklist(value: string[]) {
    this.gsettings.set_strv("blacklist-wm-classes", value);
  }

  set floatList(value: string[]) {
    this.gsettings.set_strv("float-list-wm-classes", value);
  }

  set keybindingToggleFloat(value: string[]) {
    this.gsettings.set_strv("keybinding-toggle-float", value);
  }

  set keybindingCycleLayout(value: string[]) {
    this.gsettings.set_strv("keybinding-cycle-layout", value);
  }

  set keybindingSwapFocusMaster(value: string[]) {
    this.gsettings.set_strv("keybinding-swap-focus-master", value);
  }

  set floatCenterEnabled(value: boolean) {
    this.gsettings.set_boolean("float-center-enabled", value);
  }

  set floatDefaultFraction(value: number) {
    this.gsettings.set_double("float-default-fraction", value);
  }

  set focusModeFraction(value: number) {
    this.gsettings.set_double("focus-mode-fraction", value);
  }

  set focusModeSide(value: string) {
    this.gsettings.set_string("focus-mode-side", value);
  }

  set focusModeThumbnailSize(value: number) {
    this.gsettings.set_int("focus-mode-thumbnail-size", value);
  }

  set animationsEnabled(value: boolean) {
    this.gsettings.set_boolean("animations-enabled", value);
  }

  set logLevel(value: LogLevel) {
    this.gsettings.set_string("log-level", value);
  }

  set perWorkspaceLayouts(value: Record<number, string>) {
    this.gsettings.set_string("per-workspace-layouts", JSON.stringify(value));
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
        "log-level setting (%s) ignored; GNOME_TILING_LOG_LEVEL pins the level to %s",
        this.logLevel,
        getLogLevel(),
      );
    }
  }
}
