// SPDX-License-Identifier: GPL-3.0-or-later

import { computeFloatFrame } from "./FloatGeometry.js";
import { computeFocusLayout, type FocusLayout, type FocusSide } from "./FocusLayout.js";
import { applyGaps } from "./Gaps.js";
import { flattenToFrames, hiddenMembersOf, membersOf, stackLeaves, type TreeNode } from "./LayoutTree.js";
import { containFrame, type MinFrameSize } from "./MinSize.js";
import { scatterRects } from "./Scatter.js";
import { computeStackLayout, STACK_MARK_PX, STACK_MIN_TAB_WIDTH, type StackLayout } from "./StripLayout.js";
import { BAR_PADDING_PX } from "./TabStyle.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";

// Where the windows of a screen go: each tile with its gaps, a stack's strip
// above its windows, a tile that cannot hold its window's minimum, and focus
// mode's geometry. The caller reads the settings, the work area and the
// minimum sizes from Mutter.

export interface FrameSettings {
  // As set: applyGaps takes them as they are, everything else as at least 0.
  gapInner: number;
  gapOuter: number;
  stackTabHeight: number;
}

export interface FocusSettings {
  side: FocusSide;
  fraction: number;
  thumbnailSize: number;
  // How far a thumbnail's icon hangs below it, as the thumbnail draws it.
  iconOverhang: number;
}

// The work area inset by the outer gap: where tiles, and focus mode's
// centred window and thumbnails, may go.
export function innerArea(workArea: WorkAreaRect, settings: FrameSettings): WorkAreaRect {
  const gapOuter = Math.max(0, settings.gapOuter);
  return {
    x: workArea.x + gapOuter,
    y: workArea.y + gapOuter,
    width: Math.max(1, workArea.width - 2 * gapOuter),
    height: Math.max(1, workArea.height - 2 * gapOuter),
  };
}

// Every leaf's tile in one tree, gaps applied, before stacks and minimum
// sizes have their say.
export function gappedFrames(tree: TreeNode, workArea: WorkAreaRect, settings: FrameSettings): WindowFrame[] {
  return applyGaps(flattenToFrames(tree, workArea), workArea, settings.gapInner, settings.gapOuter);
}

// A stack's geometry in its gapped tile.
export function stackLayout(tile: WorkAreaRect, count: number, settings: FrameSettings): StackLayout {
  return computeStackLayout({
    tile: { x: tile.x, y: tile.y, width: tile.width, height: tile.height },
    height: settings.stackTabHeight,
    padding: BAR_PADDING_PX,
    gap: Math.max(0, settings.gapInner),
    minTabWidth: STACK_MIN_TAB_WIDTH,
    markPx: STACK_MARK_PX,
  }, count);
}

// A stack's tile holds its strip along the top and its windows below it: the
// shown one placed there as usual, every hidden one at the same rect without
// animation, so showing another is a show and a hide. Added after applyGaps,
// which would drop the `instant` flag. Frames of windows in no stack pass
// through.
function stackFrames(tree: TreeNode, frames: WindowFrame[], settings: FrameSettings): WindowFrame[] {
  const stacks = new Map(stackLeaves(tree).map((leaf) => [leaf.window, leaf]));
  if (stacks.size === 0) return frames;
  return frames.flatMap((frame): WindowFrame[] => {
    const leaf = stacks.get(frame.window);
    if (!leaf) return [frame];
    const { window: rect } = stackLayout(frame, membersOf(leaf).length, settings);
    return [
      { ...frame, ...rect },
      ...hiddenMembersOf(leaf).map((window) => ({ window, ...rect, instant: true })),
    ];
  });
}

// Every leaf's target frame in one tree, gaps and stacks applied. A window
// whose minimum is larger than its tile is drawn at that minimum from the
// frame's top-left corner, so near the monitor's far edge it would spill onto
// the next monitor: its frame is shifted back inside the work area, within
// the outer gap, and `onContained` hears of it.
export function tileFrames(
  tree: TreeNode,
  workArea: WorkAreaRect,
  settings: FrameSettings,
  minSize: MinFrameSize,
  onContained?: (frame: WindowFrame, contained: WindowFrame) => void,
): WindowFrame[] {
  const frames = stackFrames(tree, gappedFrames(tree, workArea, settings), settings);
  const inner = innerArea(workArea, settings);
  return frames.map((frame) => {
    const contained = containFrame(frame, minSize(frame.window), inner);
    if (contained !== frame) onContained?.(frame, contained);
    return contained;
  });
}

// The minimum size of a stack's member as the bounds on a tile count it. It
// shares its tile with the strip, so its minimum height includes the strip
// and the gap under it: an upper bound, since the strip gets thinner on a
// short tile, and erring large only stops a resize a few pixels early.
export function stackedMinSize(
  min: { width: number; height: number },
  settings: FrameSettings,
): { width: number; height: number } {
  return { ...min, height: min.height + settings.stackTabHeight + Math.max(0, settings.gapInner) };
}

// How far the window a stack of `count` shows sits below the top of its
// gapped tile: the strip and the gap under it.
export function stackInset(tile: WorkAreaRect, count: number, settings: FrameSettings): number {
  return stackLayout(tile, count, settings).window.y - tile.y;
}

// Focus mode's geometry on one screen for `thumbnails` thumbnails.
export function focusLayout(
  workArea: WorkAreaRect,
  settings: FrameSettings,
  focus: FocusSettings,
  thumbnails: number,
): FocusLayout {
  return computeFocusLayout({
    area: innerArea(workArea, settings),
    side: focus.side,
    thumbnailSize: focus.thumbnailSize,
    fraction: focus.fraction,
    gap: Math.max(0, settings.gapInner),
    iconOverhang: focus.iconOverhang,
  }, thumbnails);
}

// Focus mode's frames for the windows of a screen, in their order: the
// centred frame for `centred`, kept inside `inner` at its minimum, and the
// hidden square for every other, placed without animation, so it draws itself
// square for its square thumbnail. A thumbnail scrolled out of sight
// (`isParked`) keeps its frame until it is scrolled into view, and gets what
// `kept` gives it.
export function focusFrames(
  members: MetaWindow[],
  centred: MetaWindow,
  layout: FocusLayout,
  inner: WorkAreaRect,
  minSize: MinFrameSize,
  isParked: (window: MetaWindow) => boolean,
  kept: (window: MetaWindow) => WindowFrame[],
): WindowFrame[] {
  const centredFrame = containFrame(layout.centred, minSize(centred), inner);
  return members.flatMap((window): WindowFrame[] => {
    if (window === centred) return [{ window, ...centredFrame }];
    if (!isParked(window)) return [{ window, ...layout.hidden, instant: true }];
    return kept(window);
  });
}

// Where each of `windows` goes as tiling is turned off, the first in the
// middle and the rest around it: the size a float takes, its own or
// `fraction` of the area, and never less than its minimum.
export function scatterFrames(
  windows: MetaWindow[],
  inner: WorkAreaRect,
  natural: (window: MetaWindow) => WorkAreaRect | null,
  fraction: number,
  minSize: MinFrameSize,
): WindowFrame[] {
  const rects = scatterRects(inner, windows.map((window) => {
    const { rect } = computeFloatFrame({ workArea: inner, natural: natural(window), fraction });
    const min = minSize(window);
    return { width: Math.max(rect.width, min.width), height: Math.max(rect.height, min.height) };
  }));
  return windows.map((window, i) => ({ window, ...rects[i] }));
}
