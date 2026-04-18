import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";

export class LayoutApplier {
  apply(frames: WindowFrame[]): void {
    for (const frame of frames) {
      const current = this.readFrame(frame.window);
      if (this.isEqual(current, frame)) {
        continue;
      }

      frame.window.move_resize_frame(
        false,
        Math.trunc(frame.x),
        Math.trunc(frame.y),
        Math.max(1, Math.trunc(frame.width)),
        Math.max(1, Math.trunc(frame.height)),
      );
    }
  }

  private readFrame(window: MetaWindow): WorkAreaRect {
    if (typeof window.get_frame_rect === "function") {
      return window.get_frame_rect();
    }

    if (typeof window.get_frame === "function") {
      return window.get_frame();
    }

    return { x: 0, y: 0, width: 0, height: 0 };
  }

  private isEqual(current: WorkAreaRect, next: WorkAreaRect): boolean {
    return (
      current.x === Math.trunc(next.x) &&
      current.y === Math.trunc(next.y) &&
      current.width === Math.trunc(next.width) &&
      current.height === Math.trunc(next.height)
    );
  }
}
