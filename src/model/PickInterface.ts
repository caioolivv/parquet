// SPDX-License-Identifier: GPL-3.0-or-later

// The D-Bus interface through which the preferences, a process of their own,
// ask the extension for a window pick. It is exported on the shell's session
// bus connection, so callers address the shell's name. Nothing about windows
// or rules crosses it.

export const PICK_BUS_NAME = "org.gnome.Shell";
export const PICK_PATH = "/org/gnome/Shell/Extensions/Parquet";
export const PICK_INTERFACE = "org.gnome.Shell.Extensions.Parquet";
export const PICK_METHOD = "PickWindow";
// Sent once when a pick is over, however it ends.
export const PICK_SIGNAL = "PickEnded";

export const PICK_XML = `<node>
  <interface name="${PICK_INTERFACE}">
    <method name="${PICK_METHOD}">
      <arg type="b" direction="out" name="started"/>
    </method>
    <signal name="${PICK_SIGNAL}"/>
  </interface>
</node>`;
