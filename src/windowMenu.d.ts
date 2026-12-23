// SPDX-License-Identifier: GPL-3.0-or-later

// js/ui/windowMenu.js, the same on GNOME 50 and 51, which @girs leaves out. A
// file of its own, without top-level imports: only there does `declare module`
// declare a module instead of adding to one.
declare module "resource:///org/gnome/shell/ui/windowMenu.js" {
  import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

  export class WindowMenu extends PopupMenu.PopupMenu {
    // Fills the menu with the items for `window`.
    _buildMenu(window: import("gi://Meta").default.Window): void;
  }
}
