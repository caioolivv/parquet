// SPDX-License-Identifier: GPL-3.0-or-later
// A test window that resizes in steps, as a terminal does in whole cells, so it
// commits less than the tile it is given and declares no size that explains it.
// GTK3, since GTK4 has no resize increments; hence a script of its own.
//
//   test-session.sh spawn <dir> --stepped [index]
//
// The title is "test-window r1 w<index> stepped".

import GLib from "gi://GLib";
import Gdk from "gi://Gdk?version=3.0";
import Gtk from "gi://Gtk?version=3.0";

const index = Number.parseInt(ARGV[0] ?? "1", 10) || 1;

Gtk.init(null);
const loop = GLib.MainLoop.new(null, false);
const win = new Gtk.Window({
  title: `test-window r1 w${index} stepped`,
  default_width: 640,
  default_height: 400,
});
const steps = new Gdk.Geometry({ width_inc: 37, height_inc: 37, base_width: 0, base_height: 0 });
win.set_geometry_hints(null, steps, Gdk.WindowHints.RESIZE_INC | Gdk.WindowHints.BASE_SIZE);
win.add(new Gtk.Label({ label: "stepped" }));
win.connect("destroy", () => loop.quit());
win.show_all();
print(`opened window ${index}`);
loop.run();
