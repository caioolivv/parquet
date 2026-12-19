// SPDX-License-Identifier: GPL-3.0-or-later

export type MetaWindowActor = {
  connect(signal: string, cb: (...args: unknown[]) => void): number;
  disconnect(id: number): void;
  translation_x: number;
  translation_y: number;
  scale_x: number;
  scale_y: number;
  opacity: number;
  set_pivot_point?(x: number, y: number): void;
  ease(props: Record<string, unknown>): void;
  remove_all_transitions?(): void;
  // The running implicit transition for a property, or null. ease() names its
  // transitions after the property, so this is how to see whether someone
  // else (the shell's map animation, say) is animating it right now.
  get_transition?(name: string): unknown | null;
  // True once the underlying GObject is finalized; writing to such an actor
  // throws, so every deferred restore has to check first.
  is_destroyed?(): boolean;
  get_parent?(): {
    add_child(child: unknown): void;
    set_child_above_sibling(child: unknown, sibling: unknown | null): void;
    set_child_below_sibling(child: unknown, sibling: unknown | null): void;
  } | null;
  // Snapshots the actor's current pixels as a ClutterContent. Throws on
  // failure (the GIR marks it throws="1") and may return null, so callers
  // must both catch and null-check. Optional here like every other
  // version-varying Mutter accessor.
  paint_to_content?(clip: unknown): unknown;
};

export type MetaWindow = {
  connect(signal: string, cb: (...args: unknown[]) => void): number;
  disconnect(id: number): void;
  get_window_type(): number;
  is_skip_taskbar?(): boolean;
  is_override_redirect?(): boolean;
  get_transient_for?(): MetaWindow | null;
  is_attached_dialog?(): boolean;
  get_workspace(): unknown;
  get_monitor?(): number;
  get_frame_rect?(): WorkAreaRect;
  get_frame?(): WorkAreaRect;
  // The rect the window actor is allocated at: the frame plus, for a
  // client-side-decorated window, its shadow margins (see VisualFrame).
  get_buffer_rect?(): WorkAreaRect;
  get_compositor_private?(): MetaWindowActor | null;
  // Null until the client has set a title, which on Wayland is *after*
  // window-created — the same window that reports a null wm_class there also
  // reports a null title. Callers must handle it; see WindowFilter.
  get_title?(): string | null;
  // Mutter's stable window id (a 64-bit integer, which GJS hands back as a
  // number); the same id the scenario tests read from window actors.
  get_id?(): number;
  get_wm_class?(): string | null;
  get_sandboxed_app_id?(): string | null;
  // Meta.WindowClientType: 0 Wayland, 1 X11 (XWayland).
  get_client_type?(): number;
  minimized?: boolean;
  get_gtk_application_id?(): string | null;
  maximized_horizontally?: boolean;
  maximized_vertically?: boolean;
  // GNOME Shell 50's Meta.Window.unmaximize() takes zero arguments; callers
  // pass none. flags is accepted (and ignored) here for backward-compat with
  // any caller that still supplies one.
  unmaximize?(flags?: number): void;
  focus(timestamp: number): void;
  // Focuses and raises the window, switching to its workspace if needed:
  // what clicking it in the dock or the switcher does.
  activate?(timestamp: number): void;
  delete?(timestamp: number): void;
  is_fullscreen?(): boolean;
  is_on_all_workspaces?(): boolean;
  // Raise to the top of the stack. Optional because availability varies by
  // Mutter version; callers must tolerate its absence.
  raise?(): void;
  // Mutter's record of the client's minimum size, as [known, width, height];
  // known is false (and the sizes 0) when the client never declared one.
  // It is in client coordinates, not frame ones: see client_rect_to_frame_rect.
  get_min_size?(): [boolean, number, number];
  // The same for the client's maximum size (a non-resizable window declares
  // its own size as both).
  get_max_size?(): [boolean, number, number];
  // Converts a client rect (what the client's size hints describe) to the
  // frame rect Mutter positions: it adds server-side decorations and removes
  // client-side shadow margins. Takes and returns an Mtk.Rectangle.
  client_rect_to_frame_rect?(rect: { x: number; y: number; width: number; height: number }): {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  // Has the last word on every move and resize (PR-81). Mutter 51 and later.
  add_external_constraint?(constraint: unknown): void;
  remove_external_constraint?(constraint: unknown): void;
  move_resize_frame(
    userOp: boolean,
    x: number,
    y: number,
    width: number,
    height: number,
  ): void;
};

// What Mutter is about to tell a new window's client to be (PR-81), as the
// `configure` signal passes it.
export type MetaWindowConfig = {
  get_is_initial(): boolean;
  get_is_fullscreen?(): boolean;
  set_position(x: number, y: number): void;
  set_size(width: number, height: number): void;
};

export type MetaWorkspace = {
  index(): number;
  list_windows(): MetaWindow[];
  get_work_area_all_monitors?(): WorkAreaRect;
  get_work_area_for_monitor?(monitorIndex: number): WorkAreaRect;
};

export interface WorkAreaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowFrame {
  window: MetaWindow;
  x: number;
  y: number;
  width: number;
  height: number;
  // Place without any animation, whatever the settings say: the window is
  // hidden (a focus-mode thumbnail, PR-57), and a transition would snapshot
  // it and draw that snapshot in the open.
  instant?: boolean;
}

export type SplitAxis = "vertical" | "horizontal";
