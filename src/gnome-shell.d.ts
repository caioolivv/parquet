// SPDX-License-Identifier: GPL-3.0-or-later

declare module "gi://Meta" {
  const Meta: {
    // An interface to implement (PR-81); absent before Mutter 51.
    ExternalConstraint?: unknown;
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
    TabList: {
      NORMAL: number;
    };
    KeyBindingFlags: {
      NONE: number;
    };
    // The pointer's shape, for the top bar's window picker (PR-70).
    Cursor: {
      DEFAULT: number;
      CROSSHAIR: number;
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
    add_child(child: unknown): void;
    set_pivot_point(x: number, y: number): void;
    set_scale(x: number, y: number): void;
    disconnect(id: number): void;
    is_destroyed?(): boolean;
    // StWidget:track-hover and :hover, for the focus-mode thumbnails' hover.
    track_hover: boolean;
    hover: boolean;
    width: number;
    height: number;
    insert_child_below(child: unknown, sibling: unknown | null): void;
    insert_child_above(child: unknown, sibling: unknown | null): void;
    add_effect_with_name(name: string, effect: unknown): void;
    get_preferred_width(forHeight: number): [number, number];
    get_preferred_height(forWidth: number): [number, number];
    ensure_style(): void;
    contains(descendant: unknown): boolean;
    // Re-reads :hover from the pointer, after :reactive changes.
    sync_hover(): void;
    // ClutterActor:y-align and :x-expand, for a stack tab's icon and title
    // (PR-39), with Clutter.ActorAlign.
    y_align: number;
    x_expand: boolean;
  }
  export interface StLabel extends StWidget {
    text: string;
    clutter_text: { ellipsize: number; single_line_mode: boolean };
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
      style?: string;
      track_hover?: boolean;
    }) => StWidget;
    Button: new (params: {
      style_class?: string;
      icon_name?: string;
      opacity?: number;
      reactive?: boolean;
      can_focus?: boolean;
      label?: string;
      track_hover?: boolean;
    }) => StWidget & { label: string; set_child(child: unknown): void };
    Label: new (params: {
      style_class?: string;
      text?: string;
      opacity?: number;
      y_align?: number;
      x_expand?: boolean;
    }) => StLabel;
    // A stack's tab (PR-39): its icon and title side by side.
    BoxLayout: new (params?: {
      reactive?: boolean;
      track_hover?: boolean;
      name?: string;
      x_expand?: boolean;
      x_align?: number;
    }) => StWidget;
    Icon: new (params: { icon_name?: string; gicon?: unknown; icon_size?: number; style_class?: string }) => StWidget & { icon_name: string; gicon: unknown };
    Settings: { get(): { readonly enable_animations: boolean } };
  };
  export default St;
}

declare module "gi://Shell" {
  import type { StWidget } from "gi://St";
  const Shell: {
    ActionMode: {
      NORMAL: number;
    };
    WindowTracker: {
      get_default(): {
        get_window_app(window: unknown): { create_icon_texture(size: number): StWidget; get_name(): string | null } | null;
      };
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
    get_user_state_dir(): string;
    build_filenamev(parts: string[]): string;
    mkdir_with_parents(path: string, mode: number): number;
    get_monotonic_time(): number;
    Variant: new (signature: string, value: unknown) => GLibVariant;
  };
  // A GVariant: what GSettings hands back for a key of a compound type.
  export interface GLibVariant {
    recursiveUnpack(): unknown;
  }
  export default GLib;
}

// GJS provides these as globals.
declare class TextDecoder {
  decode(bytes: Uint8Array): string;
}
declare class TextEncoder {
  encode(text: string): Uint8Array;
}

// GJS modules know their own file:// URL (the top bar's icons, PR-70).
interface ImportMeta {
  readonly url: string;
}

declare module "gi://Gio" {
  import type { GLibVariant } from "gi://GLib";
  export interface GioSettings {
    get_value(key: string): GLibVariant;
    set_value(key: string, value: GLibVariant): void;
    get_default_value(key: string): GLibVariant | null;
    reset(key: string): void;
    // Keeps an object's property and a key in step, both ways (prefs).
    bind(key: string, object: object, property: string, flags: number): void;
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
  export interface GioFile {
    load_contents_async(cancellable: null, cb: (file: GioFile, res: unknown) => void): void;
    load_contents_finish(res: unknown): [boolean, Uint8Array, string];
    replace_contents(
      contents: Uint8Array, etag: null, backup: boolean, flags: number, cancellable: null,
    ): [boolean, string];
    replace_contents_bytes_async(
      contents: Uint8Array, etag: null, backup: boolean, flags: number, cancellable: null,
      cb: (file: GioFile, res: unknown) => void,
    ): void;
    replace_contents_finish(res: unknown): [boolean, string];
  }
  const Gio: {
    File: { new_for_path(path: string): GioFile };
    FileCreateFlags: { REPLACE_DESTINATION: number };
    Settings: {
      // GJS GObject construction takes a properties object.
      new (props: { schema_id: string }): GioSettings;
    };
    SettingsBindFlags: { DEFAULT: number };
    // A GIcon from a name or a file path: the top bar's own icons (PR-70).
    icon_new_for_string(name: string): unknown;
  };
  export default Gio;
}

declare module "resource:///org/gnome/shell/extensions/extension.js" {
  import type { GioSettings } from "gi://Gio";
  export function gettext(text: string): string;
  export function ngettext(singular: string, plural: string, n: number): string;
  export class Extension {
    enable(): void;
    disable(): void;
    getSettings(schemaId?: string): GioSettings;
    openPreferences(): void;
    // The extension a module belongs to, from the module's own URL.
    static lookupByURL(url: string): Extension | null;
  }
}

declare module "resource:///org/gnome/shell/ui/main.js" {
  import type { GioSettings } from "gi://Gio";
  import type { Button } from "resource:///org/gnome/shell/ui/panelMenu.js";
  // The top bar (PR-70).
  // One of the top bar's three sections.
  export interface PanelBox {
    get_children(): unknown[];
    insert_child_at_index(child: unknown, index: number): void;
    remove_child(child: unknown): void;
    connect(signal: "child-added" | "child-removed", cb: () => void): number;
    disconnect(id: number): void;
  }
  export const overview: { readonly visible: boolean; hide(): void };
  export const panel: {
    statusArea: Record<string, Button | undefined>;
    addToStatusArea(role: string, indicator: Button, position?: number, box?: string): Button;
    _leftBox: PanelBox;
    _centerBox: PanelBox;
    _rightBox: PanelBox;
  };
  // Whether another extension is on (Top Bar Organizer, PR-70): state 1 is
  // ACTIVE.
  export const extensionManager: {
    lookup(uuid: string): { state: number } | undefined;
  };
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
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
  };
  // Takes all input for `actor`, focusing it for keys (PR-57c's keyboard
  // selection, as the window switcher does). Returns the Clutter grab.
  export function pushModal(actor: unknown, params?: { actionMode?: number }): unknown;
  export function popModal(grab: unknown): void;
  export const layoutManager: {
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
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
  // A Clutter.Clone: draws its source actor's pixels, live, at its own
  // position and scale. The source does not have to be visible (FocusMode).
  export interface ClutterClone {
    x: number;
    y: number;
    scale_x: number;
    scale_y: number;
    visible: boolean;
    name: string;
    set_position(x: number, y: number): void;
    set_scale(x: number, y: number): void;
    set_pivot_point(x: number, y: number): void;
    set_size(width: number, height: number): void;
    width: number;
    height: number;
    add_effect_with_name(name: string, effect: unknown): void;
    remove_effect_by_name(name: string): void;
    get_transformed_position(): [number, number];
    ease(props: Record<string, unknown>): void;
    remove_all_transitions(): void;
    connect(signal: string, cb: (...args: unknown[]) => unknown): number;
    disconnect(id: number): void;
    destroy(): void;
    is_destroyed?(): boolean;
  }
  export interface ClutterActor {
    connect(signal: string, cb: (...args: unknown[]) => unknown): number;
    disconnect(id: number): void;
    add_action(action: unknown): void;
    add_constraint(constraint: unknown): void;
    destroy(): void;
  }
  // A Clutter.Timeline: ticks once per frame of its actor's stage view, for
  // an animation no property ease can express (FocusMode's thumbnail flight)
  // and for work to do once per displayed frame (DragController's drag tick).
  export interface ClutterTimeline {
    connect(signal: "new-frame" | "completed" | "stopped", cb: () => void): number;
    set_progress_mode(mode: number): void;
    get_progress(): number;
    start(): void;
    stop(): void;
  }
  export interface ClutterKeyController {
    connect(signal: "key-press", cb: (controller: ClutterKeyController) => boolean): number;
    // [handled, keysym, keycode]
    get_key(): [boolean, number, number];
    // [handled, pressed, latched, locked] modifier masks
    get_state(): [boolean, number, number, number];
  }
  // A Clutter.ShaderEffect: paints its actor offscreen, then through the
  // Cogl snippet its subclass returns from vfunc_get_static_snippet.
  export interface ClutterShaderEffect {
    set_uniform_float(name: string, components: number, values: number[]): void;
    queue_repaint(): void;
  }
  // What RoundedClip's effect draws with (paint nodes, GNOME 51).
  export interface ClutterPaintNode {
    add_child(child: ClutterPaintNode): void;
    add_texture_rectangle(box: unknown, x1: number, y1: number, x2: number, y2: number): void;
  }
  export interface ClutterPaintContext {
    get_framebuffer(): CoglFramebuffer;
  }
  export interface CoglFramebuffer {
    get_modelview_matrix(): GrapheneMatrix;
    get_projection_matrix(): GrapheneMatrix;
    // [x, y, width, height], in the framebuffer's pixels.
    get_viewport4fv(): [number, number, number, number];
  }
  export interface GrapheneMatrix {
    multiply(other: GrapheneMatrix): GrapheneMatrix;
    transform_vec4(v: unknown): { get_x(): number; get_y(): number; get_w(): number };
    equal_fast(other: GrapheneMatrix): boolean;
  }
  // The base of an effect that paints through vfunc_paint. Declared as a
  // class so RoundedClip can extend it.
  export class Effect {
    constructor();
    get_actor(): {
      width: number;
      height: number;
      get_resource_scale(): number;
      get_paint_opacity(): number;
      get_context(): { get_backend(): { get_cogl_context(): unknown } };
    } | null;
    queue_repaint(): void;
    vfunc_set_actor(actor: unknown): void;
  }
  const Clutter: {
    ShaderEffect: new () => ClutterShaderEffect;
    Effect: typeof Effect;
    EffectPaintFlags: { ACTOR_DIRTY: number };
    LayerNode: { new_to_framebuffer(framebuffer: unknown, pipeline: unknown): ClutterPaintNode };
    ActorNode: { new: (actor: unknown, opacity: number) => ClutterPaintNode };
    PipelineNode: { new: (pipeline: unknown) => ClutterPaintNode };
    ActorBox: new () => { init(x1: number, y1: number, x2: number, y2: number): void };
    Clone: new (params: { source: unknown; reactive?: boolean; name?: string }) => ClutterClone;
    EVENT_STOP: boolean;
    ScrollDirection: { UP: number; DOWN: number; LEFT: number; RIGHT: number; SMOOTH: number };
    PickMode: { REACTIVE: number };
    EVENT_PROPAGATE: boolean;
    BUTTON_PRIMARY: number;
    BUTTON_MIDDLE: number;
    ActorAlign: { CENTER: number };
    EventType: {
      TOUCH_BEGIN: number;
    };
    // For focus mode's keyboard grab (PR-57c), as the window switcher
    // builds its own: a plain actor the stage's size and a key controller.
    Actor: new (params?: { reactive?: boolean; name?: string }) => ClutterActor;
    KeyController: new () => ClutterKeyController;
    // repeat_count -1 runs until stop().
    Timeline: new (params: { duration: number; actor: unknown; repeat_count?: number }) => ClutterTimeline;
    BindConstraint: new (params: { source: unknown; coordinate: number }) => unknown;
    BindCoordinate: {
      ALL: number;
    };
    KEY_Escape: number;
    KEY_Return: number;
    KEY_KP_Enter: number;
    KEY_ISO_Enter: number;
    AnimationMode: {
      LINEAR: number;
      EASE_OUT_QUAD: number;
      EASE_OUT_EXPO: number;
      EASE_OUT_CUBIC: number;
    };
    OffscreenRedirect: {
      ALWAYS: number;
    };
  };
  export default Clutter;
}

declare const global: {
  get_current_time(): number;
  // Window actors in stacking order, bottom first.
  get_window_actors(): Array<{
    meta_window: import("./types.js").MetaWindow;
    visible: boolean;
    opacity: number;
  }>;
  // Mutter's backend, for monitors' connectors (PR-23).
  backend?: {
    get_monitor_manager(): {
      get_logical_monitors(): Array<{
        get_number(): number;
        get_monitors(): Array<{ get_connector(): string | null }>;
      }>;
    };
  };
  stage: {
    // The actor an input event is delivered to.
    get_event_actor?(event: unknown): unknown;
    // A fresh pick of the actor at a stage point.
    get_actor_at_pos?(mode: number, x: number, y: number): unknown;
  };
  window_group: {
    get_children(): unknown[];
    add_child(actor: unknown): void;
    remove_child(actor: unknown): void;
    set_child_above_sibling(child: unknown, sibling: unknown | null): void;
    set_child_below_sibling(child: unknown, sibling: unknown | null): void;
  };
  get_pointer(): [number, number, number];
  display: {
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
    get_primary_monitor?: () => number;
    // The monitor the pointer is on.
    get_current_monitor?: () => number;
    set_cursor?: (cursor: number) => void;
    get_n_monitors?: () => number;
    get_monitor_geometry?: (index: number) => { x: number; y: number; width: number; height: number };
    focus_window?: unknown;
    end_grab_op?: (time: number) => void;
    // The keybinding action a key press maps to, as the window switcher
    // reads it under its grab (PR-57c).
    get_keybinding_action?: (keycode: number, mask: number) => number;
    // Windows in most-recently-used order, as the window switcher lists them.
    get_tab_list?: (type: number, workspace: unknown) => import("./types.js").MetaWindow[];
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
      remove(id: number): void;
    };
  };
};

declare module "gi://GObject" {
  const GObject: {
    Object: new () => object;
    registerClass<T extends abstract new (...args: never[]) => object>(
      meta: { GTypeName?: string; Implements?: unknown[] }, klass: T,
    ): T;
  };
  export default GObject;
}

declare module "gi://Cogl" {
  export interface CoglPipeline {
    add_snippet(snippet: unknown): void;
    set_layer_filters(layer: number, min: number, mag: number): void;
    set_layer_texture(layer: number, texture: unknown): void;
    get_uniform_location(name: string): number;
    set_uniform_float(location: number, components: number, count: number, values: number[]): void;
    set_color(color: unknown): void;
  }
  export interface CoglOffscreen {
    allocate(): boolean;
    orthographic(x1: number, y1: number, x2: number, y2: number, near: number, far: number): void;
    set_modelview_matrix(matrix: unknown): void;
    get_texture(): unknown;
  }
  const Cogl: {
    SnippetHook: { FRAGMENT: number };
    Snippet: { new: (hook: number, declarations: string, post: string) => unknown };
    Pipeline: { new: (context: unknown) => CoglPipeline };
    PipelineFilter: { LINEAR: number };
    Offscreen: { new_with_texture(texture: unknown): CoglOffscreen };
    Texture2D: { new_with_size(context: unknown, width: number, height: number): unknown };
    Color: new () => { init_from_4f(r: number, g: number, b: number, a: number): void };
  };
  export default Cogl;
}

declare module "gi://Pango" {
  const Pango: { EllipsizeMode: { END: number } };
  export default Pango;
}

declare module "gi://Graphene" {
  import type { GrapheneMatrix } from "gi://Clutter";
  const Graphene: {
    Vec4: new () => { init(x: number, y: number, z: number, w: number): unknown };
    Matrix: new () => GrapheneMatrix & {
      init_scale(x: number, y: number, z: number): GrapheneMatrix & { translate(point: unknown): void };
    };
    Point3D: new (params: { x: number; y: number; z: number }) => unknown;
  };
  export default Graphene;
}

// The top bar's button and its menu (PR-70): only what PanelIndicator uses.
declare module "resource:///org/gnome/shell/ui/popupMenu.js" {
  export const Ornament: { NONE: number; DOT: number; CHECK: number; HIDDEN: number; NO_DOT: number };
  export class PopupBaseMenuItem {
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    setOrnament(ornament: number): void;
    setSensitive(sensitive: boolean): void;
    label: { text: string };
    destroy(): void;
    set_child_at_index(child: unknown, index: number): void;
    // Private to the shell: the radio dot or check, which it lays out last
    // in an item with an icon.
    _ornamentIcon?: unknown;
  }
  export class PopupMenuItem extends PopupBaseMenuItem {
    constructor(text: string, params?: { reactive?: boolean; style_class?: string });
  }
  export class PopupImageMenuItem extends PopupBaseMenuItem {
    constructor(text: string, icon: unknown, params?: { reactive?: boolean; style_class?: string });
  }
  export class PopupSeparatorMenuItem extends PopupBaseMenuItem {
    constructor(text?: string);
  }
  export class PopupMenu {
    addMenuItem(item: PopupBaseMenuItem, position?: number): void;
    removeAll(): void;
    open(animate?: unknown): void;
    close(animate?: unknown): void;
    readonly isOpen: boolean;
    connect(signal: string, cb: (...args: unknown[]) => void): number;
  }
}

declare module "resource:///org/gnome/shell/ui/panelMenu.js" {
  import type { PopupMenu } from "resource:///org/gnome/shell/ui/popupMenu.js";
  export class Button {
    constructor(menuAlignment: number, nameText: string, dontCreateMenu?: boolean);
    readonly menu: PopupMenu;
    // The St.Bin the top bar holds, which the section's order moves.
    readonly container: { get_parent(): unknown };
    add_child(child: unknown): void;
    set_style(style: string | null): void;
    get_width(): number;
    destroy(): void;
  }
}

declare module "resource:///org/gnome/shell/ui/dialog.js" {
  export class MessageDialogContent {
    constructor(params: { title?: string; description?: string });
  }
}

declare module "resource:///org/gnome/shell/ui/modalDialog.js" {
  export interface ButtonInfo {
    label: string;
    action: () => void;
    key?: number;
    default?: boolean;
  }
  export class ModalDialog {
    constructor(params?: { styleClass?: string; destroyOnClose?: boolean });
    name: string;
    readonly contentLayout: { add_child(child: unknown): void };
    setButtons(buttons: ButtonInfo[]): void;
    open(): boolean;
    close(): void;
    connect(signal: "closed" | "destroy", cb: () => void): number;
    destroy(): void;
  }
}
