// Test helper: open GTK windows a fixed number of milliseconds apart in
// whatever compositor WAYLAND_DISPLAY points at.
//
//   WAYLAND_DISPLAY=wayland-1 GDK_BACKEND=wayland gjs -m scripts/spawn-windows.js [count] [gapMs] [rounds] [holdMs] [--min-width N]
//
//   count   windows per round            (default 2)
//   gapMs   delay between window opens   (default 100)
//   rounds  how many rounds to run       (default 1; windows stay open)
//   holdMs  with rounds > 1, how long a round stays open before its windows
//           are closed and the next round starts (default 1500)
//   --min-width N
//           give the *last* window of each round a minimum width of N px, which
//           GTK sends as the xdg-toplevel minimum size: a client that refuses
//           any tile narrower than that, for overflow tests
//
// With rounds = 1 the windows stay open until Ctrl+C, so you can inspect them.
import GLib from "gi://GLib";
import Gtk from "gi://Gtk?version=4.0";

const args = [...ARGV];
let minWidth = 0;
const minAt = args.indexOf("--min-width");
if (minAt >= 0) {
  minWidth = Number.parseInt(args[minAt + 1], 10) || 0;
  args.splice(minAt, 2);
}
const [count = 2, gapMs = 100, rounds = 1, holdMs = 1500] =
  args.map((a) => Number.parseInt(a, 10)).filter((n) => Number.isFinite(n));

Gtk.init();
const loop = new GLib.MainLoop(null, false);
let open = [];

function openWindow(round, index) {
  const win = new Gtk.Window({
    title: `test-window r${round} w${index}`,
    default_width: 640,
    default_height: 400,
  });
  const label = new Gtk.Label({ label: `round ${round}, window ${index}` });
  if (minWidth > 0 && index === count) {
    label.set_size_request(minWidth, -1);
    win.set_title(`${win.get_title()} min${minWidth}`);
  }
  win.set_child(label);
  win.present();
  open.push(win);
  print(`opened round ${round} window ${index}`);
}

function runRound(round) {
  for (let i = 0; i < count; i++) {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, i * gapMs, () => {
      openWindow(round, i + 1);
      return GLib.SOURCE_REMOVE;
    });
  }
  if (round >= rounds) return; // last round: leave the windows up
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, (count - 1) * gapMs + holdMs, () => {
    for (const win of open) win.destroy();
    open = [];
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
      runRound(round + 1);
      return GLib.SOURCE_REMOVE;
    });
    return GLib.SOURCE_REMOVE;
  });
}

runRound(1);
loop.run();
