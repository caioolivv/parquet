// SPDX-License-Identifier: GPL-3.0-or-later

// What @girs leaves out or types too narrowly for the calls Parquet makes.
// Members starting with an underscore are the shell's privates, used only in
// ShellPrivate.ts, which checks each is there; the shell file each comes from
// is named here.

import type Clutter from "@girs/clutter-51";
import type Gio from "@girs/gio-2.0";
import type Meta from "@girs/meta-51";
import type Shell from "@girs/shell-51";
import type St from "@girs/st-51";

// The property names Parquet eases, as the shell's ease() takes them: it maps
// each key to a transition name with `_` turned into `-`, so camelCase keys
// would name no transition (js/ui/environment.js).
interface Easing {
  duration?: number;
  delay?: number;
  mode?: Clutter.AnimationMode;
  onComplete?: () => void;
  onStopped?: (isFinished: boolean) => void;
  opacity?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  scale_x?: number;
  scale_y?: number;
  translation_x?: number;
  translation_y?: number;
}

declare module "@girs/clutter-51/clutter-51" {
  export namespace Clutter {
    interface Actor {
      ease(props: Easing): void;
    }
  }
}

declare module "@girs/gnome-shell/ui/windowManager" {
  interface WindowManager {
    // js/ui/windowManager.js: actors whose next effect skipNextEffect() eats.
    _skippedActors?: Set<Clutter.Actor>;
    // Actors whose size-change effect is prepared but not started.
    _resizePending?: Set<Clutter.Actor>;
    // Ends a size-change effect: destroys its snapshot, thaws the actor and
    // tells Mutter the effect is complete.
    _sizeChangeWindowDone?(shellwm: Shell.WM, actor: Meta.WindowActor): void;
  }
}

// js/misc/util.js, the same on GNOME 50 and 51.
declare module "@girs/gnome-shell/misc/util" {
  export class DBusSenderChecker {
    constructor(allowList: string[]);
    // Throws ACCESS_DENIED for a sender that owns none of the names.
    checkInvocation(invocation: Gio.DBusMethodInvocation): Promise<void>;
    destroy(): void;
    _watchList?: number[];
  }
}

declare module "@girs/gnome-shell/ui/popupMenu" {
  interface PopupImageMenuItem {
    // js/ui/popupMenu.js: the icon showing the item's ornament.
    _ornamentIcon?: St.Icon;
  }
}

declare module "@girs/gnome-shell/ui/workspaceAnimation" {
  interface WorkspaceGroup {
    // js/ui/workspaceAnimation.js: the workspace it shows (null for the
    // group of windows on every workspace) and the monitor it is on.
    readonly workspace?: Meta.Workspace | null;
    _monitor?: { index: number; x: number; y: number };
  }
}

declare module "@girs/gnome-shell/ui/sessionMode" {
  interface SessionMode {
    // Set from the current mode's definition (js/ui/sessionMode.js).
    readonly isLocked: boolean;
  }
}

// The shell names its active state ACTIVE, which @girs calls ENABLED
// (js/misc/extensionUtils.js).
declare module "@girs/gnome-shell/misc/extensionUtils" {
  export enum ExtensionState {
    ACTIVE = 1,
    INACTIVE = 2,
  }
}

// Signals the shell's JavaScript classes register themselves, which the
// generated types of GObject's connect() do not list.
declare module "@girs/gnome-shell/ui/layout" {
  interface LayoutManager {
    connect(signal: "monitors-changed" | "system-modal-opened", callback: () => void): number;
  }
}

declare module "@girs/gio-2.0/gio-2.0" {
  export namespace Gio {
    interface ListModel {
      connect(signal: "items-changed", callback: () => void): number;
    }
  }
}

declare module "@girs/meta-51/meta-51" {
  export namespace Meta {
    interface Window {
      // Null until the client sets a title, which on Wayland comes after
      // window-created; the GIR does not mark it nullable.
      get_title(): string | null;
    }
  }
}
