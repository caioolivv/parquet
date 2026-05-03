export type MetaWindowActor = {
  connect(signal: string, cb: (...args: unknown[]) => void): number;
  disconnect(id: number): void;
};

export type MetaWindow = {
  connect(signal: string, cb: (...args: unknown[]) => void): number;
  disconnect(id: number): void;
  get_window_type(): number;
  is_skip_taskbar?(): boolean;
  is_override_redirect?(): boolean;
  get_transient_for?(): MetaWindow | null;
  get_workspace(): unknown;
  get_monitor?(): number;
  get_frame_rect?(): WorkAreaRect;
  get_frame?(): WorkAreaRect;
  get_compositor_private?(): MetaWindowActor | null;
  get_title?(): string;
  maximized_horizontally?: boolean;
  maximized_vertically?: boolean;
  unmaximize?(flags: number): void;
  move_resize_frame(
    userOp: boolean,
    x: number,
    y: number,
    width: number,
    height: number,
  ): void;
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
}

export type SplitAxis = "vertical" | "horizontal";
