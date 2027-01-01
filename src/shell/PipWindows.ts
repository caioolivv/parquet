// SPDX-License-Identifier: GPL-3.0-or-later

import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import { ExtensionState } from "resource:///org/gnome/shell/misc/extensionUtils.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { Logger } from "../model/Logger.js";
import { isPipTitle } from "../model/PipTitle.js";
import type { MetaWindow } from "../model/types.js";
import type { Settings } from "./Settings.js";

// Keeps picture-in-picture windows above the others and, if wanted, on every
// workspace. It watches every window, managed by the layout or not.

// Whether Parquet set a state on a window, and so may unset it, or the user
// unset it, so it is not set again.
type Claim = "none" | "ours" | "refused";
type State = "above" | "sticky";

type Watched = {
  signalIds: number[];
  // The monitor last reported, to tell Mutter's own sticking from the user's.
  monitor: number;
  // Whether Mutter has it in its stack, which raising it needs.
  shown: boolean;
  // Set while we change the window, whose notifications arrive inside the call.
  changing: boolean;
  above: Claim;
  sticky: Claim;
};

export class PipWindows {
  private readonly log = new Logger("PipWindows");
  private readonly windows = new Map<MetaWindow, Watched>();
  private readonly unsubscribers: Array<() => void> = [];
  private displayId = 0;
  private extensionsId = 0;

  constructor(private readonly settings: Settings) {}

  start(): void {
    this.unsubscribers.push(
      this.settings.onChanged("pip-on-top", () => this.sync()),
      this.settings.onChanged("pip-on-all-workspaces", () => this.applyAll()),
    );
    this.sync();
  }

  destroy(): void {
    while (this.unsubscribers.length > 0) this.unsubscribers.pop()!();
    this.stopWatching();
  }

  // Watches windows only while the option is on.
  private sync(): void {
    if (!this.settings.pipOnTop) {
      this.stopWatching();
      return;
    }
    if (this.displayId) return;
    this.displayId = global.display.connect("window-created", (_display, window: MetaWindow) =>
      this.watch(window, false),
    );
    // Another extension letting go of a window as it is turned off is not the
    // user refusing. See docs/mutter.md, "Shell internals".
    this.extensionsId = Main.extensionManager.connect("extension-state-changed", (_manager, extension) => {
      if (extension.state !== ExtensionState.INACTIVE) return;
      for (const watched of this.windows.values()) {
        if (watched.above === "refused") watched.above = "none";
        if (watched.sticky === "refused") watched.sticky = "none";
      }
      this.applyAll();
    });
    for (const window of global.display.list_all_windows()) this.watch(window, true);
  }

  private stopWatching(): void {
    if (!this.displayId) return;
    global.display.disconnect(this.displayId);
    this.displayId = 0;
    Main.extensionManager.disconnect(this.extensionsId);
    this.extensionsId = 0;
    for (const [window, watched] of this.windows) {
      for (const id of watched.signalIds) window.disconnect(id);
      if (watched.above === "ours") window.unmake_above();
      if (watched.sticky === "ours") window.unstick();
    }
    this.windows.clear();
  }

  private watch(window: MetaWindow, shown: boolean): void {
    if (window.is_override_redirect() || this.windows.has(window)) return;
    const watched: Watched = {
      signalIds: [],
      monitor: window.get_monitor(),
      shown,
      changing: false,
      above: "none",
      sticky: "none",
    };
    this.windows.set(window, watched);
    watched.signalIds.push(
      window.connect("notify::title", () => this.apply(window)),
      window.connect("shown", () => {
        watched.shown = true;
        this.apply(window);
      }),
      window.connect("notify::above", () => {
        if (!watched.changing && !window.above) watched.above = "refused";
      }),
      window.connect("notify::on-all-workspaces", () => {
        // Mutter sticks and unsticks a window itself as it changes monitor,
        // before it announces the monitor. See docs/mutter.md, "Workspaces
        // and monitors".
        if (watched.changing || window.get_monitor() !== watched.monitor) return;
        if (!window.is_on_all_workspaces()) watched.sticky = "refused";
      }),
      window.connect("notify::main-monitor", () => {
        watched.monitor = window.get_monitor();
        this.apply(window);
      }),
      window.connect("unmanaged", () => {
        for (const id of watched.signalIds) window.disconnect(id);
        this.windows.delete(window);
      }),
    );
    this.apply(window);
  }

  private applyAll(): void {
    for (const window of this.windows.keys()) this.apply(window);
  }

  private apply(window: MetaWindow): void {
    // Null before a Wayland client's first title.
    const title = (window.get_title() as string | null) ?? "";
    const pip = isPipTitle(title, _("Picture-in-Picture"));
    this.set(window, "above", pip);
    this.set(window, "sticky", pip && this.settings.pipOnAllWorkspaces);
  }

  // Sets a state the window lacks, or takes back one that was ours. One already
  // there is someone else's and is left alone.
  private set(window: MetaWindow, state: State, wanted: boolean): void {
    const watched = this.windows.get(window)!;
    const isSet = state === "above" ? window.above : window.is_on_all_workspaces();
    if (wanted) {
      if (isSet || watched[state] === "refused") return;
      // A new window's first title comes before this. See docs/mutter.md,
      // "First frame and spawn".
      if (state === "above" && !watched.shown) return;
      watched[state] = "ours";
    } else {
      if (watched[state] !== "ours") return;
      watched[state] = "none";
    }
    this.log.debug("%s %s: %s", wanted ? "set" : "unset", state, window.get_title() ?? "unknown");
    watched.changing = true;
    if (state === "above") {
      if (wanted) window.make_above();
      else window.unmake_above();
    } else if (wanted) {
      window.stick();
    } else {
      window.unstick();
    }
    watched.changing = false;
  }
}
