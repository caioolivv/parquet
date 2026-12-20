// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from "gi://Gio";

// GNOME's accent colour, as the drag preview (PR-13) and the focus-mode
// selection (PR-57c) draw it.

// GNOME 47+ accent palette (Adwaita named colors).
const ACCENT_HEX: Record<string, string> = {
  blue:   "#3584e4",
  teal:   "#2190a4",
  green:  "#3a944a",
  yellow: "#c88800",
  orange: "#ed5b00",
  red:    "#e62d42",
  pink:   "#d56199",
  purple: "#9141ac",
  slate:  "#6f8396",
};

export function readAccentHex(): string {
  try {
    const s = new Gio.Settings({ schema_id: "org.gnome.desktop.interface" });
    const name = s.get_string("accent-color");
    return ACCENT_HEX[name] ?? ACCENT_HEX.blue;
  } catch {
    return ACCENT_HEX.blue;
  }
}
