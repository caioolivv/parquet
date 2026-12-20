// SPDX-License-Identifier: GPL-3.0-or-later

// From the type package rather than gi://, so that the modules tested under
// Node compile without the shell's ambient declarations.
import type Meta from "@girs/meta-51";

export type MetaWindowActor = Meta.WindowActor;
export type MetaWindow = Meta.Window;
export type MetaWindowConfig = Meta.WindowConfig;
export type MetaWorkspace = Meta.Workspace;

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
