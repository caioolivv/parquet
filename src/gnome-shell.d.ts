declare module "gi://Meta" {
  const Meta: {
    WindowType: {
      NORMAL: number;
    };
    WindowClientType: {
      WAYLAND: number;
      X11: number;
    };
    MaximizeFlags: {
      BOTH: number;
    };
    // What a ShellWM `size-change` effect is for.
    SizeChange: {
      MAXIMIZE: number;
      UNMAXIMIZE: number;
      FULLSCREEN: number;
    };
    LaterType: {
      BEFORE_REDRAW: number;
    };
    KeyBindingFlags: {
      NONE: number;
    };
    GrabOp: {
      MOVING: number;
      MOVING_UNCONSTRAINED: number;
      RESIZING_N: number;
      RESIZING_S: number;
      RESIZING_E: number;
      RESIZING_W: number;
      RESIZING_NE: number;
      RESIZING_NW: number;
      RESIZING_SE: number;
      RESIZING_SW: number;
    };
  };
  export default Meta;
}

declare module "gi://St" {
  export interface StWidget {
    set_position(x: number, y: number): void;
    set_size(width: number, height: number): void;
    set_opacity(opacity: number): void;
    set_style(style: string): void;
    add_style_class_name(name: string): void;
    show(): void;
    hide(): void;
    destroy(): void;
    set_offscreen_redirect(redirect: number): void;
    ease(props: Record<string, unknown>): void;
    remove_all_transitions(): void;
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    reactive: boolean;
    visible: boolean;
    opacity: number;
    x: number;
    y: number;
    scale_x: number;
    scale_y: number;
    // ClutterActor:name.
    name: string;
  }
  const St: {
    // `content` is a writable Clutter.Actor property, not a construct-only
    // one, which is why GJS accepts it in the constructor dict (the shell
    // does the same in windowManager.js).
    Widget: new (params?: {
      reactive?: boolean;
      style_class?: string;
      content?: unknown;
      // ClutterActor:name, for telling an actor apart when debugging.
      name?: string;
    }) => StWidget;
  };
  export default St;
}

declare module "gi://Shell" {
  const Shell: {
    ActionMode: {
      NORMAL: number;
    };
  };
  export default Shell;
}

declare module "gi://Mtk" {
  const Mtk: {
    Rectangle: new (props: { x: number; y: number; width: number; height: number }) => {
      x: number;
      y: number;
      width: number;
      height: number;
    };
  };
  export default Mtk;
}

declare module "gi://GLib" {
  const GLib: {
    PRIORITY_DEFAULT: number;
    PRIORITY_DEFAULT_IDLE: number;
    SOURCE_REMOVE: boolean;
    idle_add(priority: number, fn: () => boolean): number;
    timeout_add(priority: number, intervalMs: number, fn: () => boolean): number;
    source_remove(id: number): void;
    getenv(name: string): string | null;
    get_monotonic_time(): number;
  };
  export default GLib;
}

declare module "gi://Gio" {
  export interface GioSettings {
    get_int(key: string): number;
    set_int(key: string, value: number): void;
    get_string(key: string): string;
    set_string(key: string, value: string): void;
    get_strv(key: string): string[];
    set_strv(key: string, value: string[]): void;
    get_double(key: string): number;
    set_double(key: string, value: number): void;
    get_boolean(key: string): boolean;
    set_boolean(key: string, value: boolean): void;
    connect(signal: string, cb: () => void): number;
    disconnect(id: number): void;
  }
  const Gio: {
    Settings: {
      // GJS GObject construction takes a properties object.
      new (props: { schema_id: string }): GioSettings;
    };
  };
  export default Gio;
}

declare module "resource:///org/gnome/shell/extensions/extension.js" {
  import type { GioSettings } from "gi://Gio";
  export class Extension {
    enable(): void;
    disable(): void;
    getSettings(schemaId?: string): GioSettings;
  }
}

declare module "resource:///org/gnome/shell/ui/main.js" {
  import type { GioSettings } from "gi://Gio";
  export const layoutManager: {
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
  };
  export const wm: {
    addKeybinding(
      name: string,
      settings: GioSettings,
      flags: number,
      modes: number,
      handler: () => void,
    ): number;
    removeKeybinding(name: string): void;
    // Suppresses the *next* effect of any kind (map, destroy, minimize,
    // size-change) the shell would play on this actor. Optional: shell API,
    // not a stable extension interface.
    skipNextEffect?(actor: unknown): void;
    // Where skipNextEffect records the actor until an effect consumes it.
    // Private shell state, feature-detected before use.
    _skippedActors?: Set<unknown>;
    // Actors whose size-change effect the shell has prepared (snapshot taken,
    // actor frozen) but not started yet: it starts at ShellWM `size-changed`.
    // Private shell state, feature-detected before use.
    _resizePending?: Set<unknown>;
    // The shell's own end of a size-change effect, also what it runs on
    // `kill-window-effects`: for a pending one, it destroys the snapshot,
    // thaws the actor and tells Mutter the effect is complete. Private.
    _sizeChangeWindowDone?(shellwm: unknown, actor: unknown): void;
  };
  export const uiGroup: {
    add_child(actor: unknown): void;
    remove_child(actor: unknown): void;
  };
  export const sessionMode: {
    readonly isLocked: boolean;
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
  };
}

declare const console: {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
};

declare module "gi://Clutter" {
  const Clutter: {
    AnimationMode: {
      EASE_OUT_QUAD: number;
    };
    OffscreenRedirect: {
      ALWAYS: number;
    };
  };
  export default Clutter;
}

declare const global: {
  get_current_time(): number;
  window_group: {
    add_child(actor: unknown): void;
    remove_child(actor: unknown): void;
    set_child_above_sibling(child: unknown, sibling: unknown | null): void;
  };
  get_pointer(): [number, number, number];
  display: {
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
    get_primary_monitor?: () => number;
    get_n_monitors?: () => number;
    focus_window?: unknown;
    end_grab_op?: (time: number) => void;
  };
  workspace_manager: {
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
    get_active_workspace(): unknown;
    get_n_workspaces(): number;
    get_workspace_by_index(index: number): unknown;
  };
  compositor?: {
    get_laters?(): {
      add(laterType: number, callback: () => boolean): number;
    };
  };
};
