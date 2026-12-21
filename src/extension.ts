// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";

import { Coordinator } from "./core/Coordinator.js";
import type { Snapshot } from "./model/DebugSnapshot.js";
import { pinLogLevel } from "./model/Logger.js";
import type { AnimationRecord, WorkReport } from "./model/Stats.js";
import { Settings } from "./shell/Settings.js";

export default class ParquetExtension extends Extension {
  private coordinator: Coordinator | null = null;
  private settings: Settings | null = null;

  enable(): void {
    pinLogLevel(GLib.getenv("PARQUET_LOG_LEVEL"));
    this.settings = new Settings(this.getSettings());
    this.coordinator = new Coordinator(this.settings);
    this.coordinator.start();
  }

  // For the scenario tests: read through Shell Eval as
  // Main.extensionManager.lookup(uuid).stateObj.debugSnapshot().
  debugSnapshot(): Snapshot | null {
    return this.coordinator?.debugSnapshot() ?? null;
  }

  // The same, for how much work has been done.
  debugWork(): WorkReport | null {
    return this.coordinator?.debugWork() ?? null;
  }

  // And how each animation went, from the first call on.
  debugAnimations(since = 0): AnimationRecord[] | null {
    return this.coordinator?.debugAnimations(since) ?? null;
  }

  // metadata.json lists unlock-dialog so that locking does not disable the
  // extension and lose its modes and layouts; see LockGuard.onLocked.
  disable(): void {
    this.coordinator?.destroy();
    this.coordinator = null;
    this.settings?.destroy();
    this.settings = null;
  }
}
