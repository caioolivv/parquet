// SPDX-License-Identifier: GPL-3.0-or-later

import type { SplitAxis, WorkAreaRect } from "./types.js";

export class Coordinate {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;

  constructor(x: number, y: number, width: number, height: number) {
    this.x = Math.trunc(x);
    this.y = Math.trunc(y);
    this.width = Math.max(0, Math.trunc(width));
    this.height = Math.max(0, Math.trunc(height));
  }

  static fromRect(rect: WorkAreaRect): Coordinate {
    return new Coordinate(rect.x, rect.y, rect.width, rect.height);
  }

  toRect(): WorkAreaRect {
    return {
      x: this.x,
      y: this.y,
      width: this.width,
      height: this.height,
    };
  }

  splitByRatio(axis: SplitAxis, ratio: number): [Coordinate, Coordinate] {
    // Use the actual span as the count denominator so quantization is
    // pixel-aligned with Mutter's native resize: count = round(ratio * span)
    // and the round-trip through splitByCounts gives firstSpan = count in
    // the typical case. computeFirstSpan still clamps to [1, span-1] when
    // span > 1, so ratios at the extremes don't round-trip exactly — but
    // drag-resize stays inside [0.1, 0.9] where the clamp never engages.
    // A fixed granularity (e.g. 1000) instead introduces sub-pixel shifts
    // that misalign every tick from Mutter's pixel-aligned resize and
    // produce visible jitter at the dragged edge.
    const totalSpan = axis === "vertical" ? this.width : this.height;
    return this.splitByCounts(axis, Math.round(ratio * totalSpan), totalSpan);
  }

  splitByCounts(
    axis: SplitAxis,
    firstCount: number,
    totalCount: number,
  ): [Coordinate, Coordinate] {
    const normalizedTotal = Math.max(1, totalCount);
    const normalizedFirst = Math.max(0, Math.min(firstCount, normalizedTotal));

    if (axis === "vertical") {
      const firstWidth = this.computeFirstSpan(
        this.width,
        normalizedFirst,
        normalizedTotal,
      );
      const secondWidth = this.width - firstWidth;

      return [
        new Coordinate(this.x, this.y, firstWidth, this.height),
        new Coordinate(this.x + firstWidth, this.y, secondWidth, this.height),
      ];
    }

    const firstHeight = this.computeFirstSpan(
      this.height,
      normalizedFirst,
      normalizedTotal,
    );
    const secondHeight = this.height - firstHeight;

    return [
      new Coordinate(this.x, this.y, this.width, firstHeight),
      new Coordinate(this.x, this.y + firstHeight, this.width, secondHeight),
    ];
  }

  private computeFirstSpan(
    totalSpan: number,
    firstCount: number,
    totalCount: number,
  ): number {
    if (totalSpan <= 0) {
      return 0;
    }

    if (totalCount <= 1) {
      return totalSpan;
    }

    let firstSpan = Math.floor((totalSpan * firstCount) / totalCount);

    if (totalSpan > 1) {
      firstSpan = Math.max(1, Math.min(totalSpan - 1, firstSpan));
    }

    return firstSpan;
  }
}
