import { Coordinate } from "./Coordinate.js";
import type {
  MetaWindow,
  SplitAxis,
  WindowFrame,
  WorkAreaRect,
} from "./types.js";

export class LayoutEngine {
  calculateFrames(
    windows: MetaWindow[],
    workArea: WorkAreaRect,
  ): WindowFrame[] {
    if (windows.length === 0) {
      return [];
    }

    const root = Coordinate.fromRect(workArea);
    const frames: WindowFrame[] = [];

    const assign = (start: number, end: number, rect: Coordinate): void => {
      const count = end - start;
      if (count <= 0) {
        return;
      }

      if (count === 1) {
        const target = rect.toRect();
        frames.push({
          window: windows[start],
          x: target.x,
          y: target.y,
          width: target.width,
          height: target.height,
        });
        return;
      }

      const axis: SplitAxis =
        rect.width >= rect.height ? "vertical" : "horizontal";
      const firstCount = Math.ceil(count / 2);
      const [firstRect, secondRect] = rect.splitByCounts(
        axis,
        firstCount,
        count,
      );

      assign(start, start + firstCount, firstRect);
      assign(start + firstCount, end, secondRect);
    };

    assign(0, windows.length, root);
    return frames;
  }
}
