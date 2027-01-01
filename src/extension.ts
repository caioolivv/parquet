// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import { ExtensionState } from "resource:///org/gnome/shell/misc/extensionUtils.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { Coordinator, type SavedState } from "./core/Coordinator.js";
import type { Snapshot } from "./model/DebugSnapshot.js";
import { pinLogLevel } from "./model/Logger.js";
import type { AnimationRecord, WorkReport } from "./model/Stats.js";
import { restoreMutterPlacement, turnOffMutterPlacement } from "./shell/MutterSettings.js";
import { Settings } from "./shell/Settings.js";

// GNOME Shell's extension entry point. Owns the Coordinator and Settings
// for each enable and the snapshot that can survive a brief disable.

// How long what disable() kept stays good for. The shell enables the
// extension again in the same call, within milliseconds; this only stops a
// snapshot whose enable() never came from being taken up by a later one.
const RESUME_WITHIN_US = 2_000_000;

export default class ParquetExtension extends Extension {
  private coordinator: Coordinator | null = null;
  private settings: Settings | null = null;
  // The state disable() kept for the enable() that follows, and when.
  private saved: { state: SavedState; at: number } | null = null;

  enable(): void {
    const saved = this.saved;
    this.saved = null;
    const fresh = saved !== null && GLib.get_monotonic_time() - saved.at < RESUME_WITHIN_US;
    pinLogLevel(GLib.getenv("PARQUET_LOG_LEVEL"));
    this.settings = new Settings(this.getSettings());
    this.settings.moveNeverTileRules();
    this.coordinator = new Coordinator(this.settings);
    this.coordinator.start(fresh ? saved.state : null);
    // Last: an enable() that throws gets no disable() to give them back.
    turnOffMutterPlacement(this.settings);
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
  // Still active to the shell, it is off only while another extension goes,
  // and is enabled again in the same call: what the user set up is kept for
  // that enable(). See docs/mutter.md, "Shell internals".
  disable(): void {
    const resuming = Main.extensionManager.lookup(this.uuid).state === ExtensionState.ACTIVE;
    this.saved = null;
    // Turned off for good: the shell would otherwise enable it again at once.
    if (!resuming && this.settings) restoreMutterPlacement(this.settings);
    try {
      if (this.coordinator && resuming) {
        this.saved = { state: this.coordinator.snapshot(), at: GLib.get_monotonic_time() };
      }
    } finally {
      // Without a snapshot to come back to, the windows go back to their tiles.
      this.coordinator?.destroy(this.saved !== null);
    }
    this.coordinator = null;
    this.settings?.destroy();
    this.settings = null;
  }
}
