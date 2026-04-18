export type MetaWindow = {
  connect(signal: string, cb: (...args: unknown[]) => void): number;
  disconnect(id: number): void;
  get_window_type(): number;
  is_skip_taskbar?(): boolean;
  get_workspace(): unknown;
  get_frame_rect?(): WorkAreaRect;
  get_frame?(): WorkAreaRect;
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
