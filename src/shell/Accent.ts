// SPDX-License-Identifier: GPL-3.0-or-later

import St from "gi://St";

// GNOME's accent color as `#rrggbb`, the one the shell draws its own widgets
// with (`-st-accent-color`), read fresh each call so a change in Settings
// shows on the next drag or selection.
export function readAccentHex(): string {
  const [accent] = St.ThemeContext.get_for_stage(global.stage).get_accent_color();
  const channel = (value: number): string => value.toString(16).padStart(2, "0");
  return `#${channel(accent!.red)}${channel(accent!.green)}${channel(accent!.blue)}`;
}
