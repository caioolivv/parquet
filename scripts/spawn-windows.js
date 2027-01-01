// SPDX-License-Identifier: GPL-3.0-or-later

// Test helper: open GTK windows a fixed number of milliseconds apart in
// whatever compositor WAYLAND_DISPLAY points at.
//
//   WAYLAND_DISPLAY=wayland-1 GDK_BACKEND=wayland gjs -m scripts/spawn-windows.js [count] [gapMs] [rounds] [holdMs] [--min-width N] [--min-height N] [--size WxH] [--slow-commit MS] [--maximized] [--fullscreen] [--fixed] [--max-size WxH] [--snap N] [--animate] [--app-id ID] [--first-index N]
//
//   count   windows per round            (default 2)
//   gapMs   delay between window opens   (default 100)
//   rounds  how many rounds to run       (default 1; windows stay open)
//   holdMs  with rounds > 1, how long a round stays open before its windows
//           are closed and the next round starts (default 1500)
//   --first-index N  number the windows' titles from wN instead of w1, so
//           windows opened by several runs still have distinct titles
//   --min-width N
//           give the *last* window of each round a minimum width of N px, which
//           GTK sends as the xdg-toplevel minimum size: a client that refuses
//           any tile narrower than that, for overflow tests
//   --min-height N
//           the same for height: the last window refuses any tile shorter
//           than N px (a tall minimum, like VS Code's, for stacked splits).
//           Combines with --min-width.
//   --size WxH
//           every window's initial (default) size, 640x400 otherwise. Mutter
//           auto-maximizes a new window covering over 80% of the work area's
//           *area* when org.gnome.mutter auto-maximize is on, as it is by
//           default and so in the sandbox: --size 1800x1000 on a 1920x1080
//           monitor opens one maximized at its first frame.
//           Titles get " size<W>x<H>".
//   --slow-commit MS
//           every window takes MS longer to commit a new size (it sleeps in
//           the draw of that size), like a slow client: a relayout then lands
//           while our transition still waits for the previous commit
//   --maximized
//           ask for every window to be maximized *before* it is first shown, so
//           it is already maximized at its first frame, like an app restoring a
//           maximized window. Not the same as --maximize-at below, which
//           maximizes a window that is already mapped.
//   --fullscreen
//           ask for every window to be full screen before it is first shown.
//           Titles get " full".
//   --fixed
//           make the *last* window of each round non-resizable, which GTK
//           sends as an xdg-toplevel maximum size equal to its minimum: a
//           client that never grows to a tile larger than its own size.
//           Titles get " fixed".
//   --max-size WxH
//           let the *last* window of each round grow no larger than this, 0 for
//           an axis without a limit: unlike --fixed it can be made smaller, so
//           it answers a resize, late with --slow-commit. A GTK 3 client, like
//           --snap's, with the same options ignored. Titles get " max<W>x<H>".
//   --snap N
//           round every size the window is given to a multiple of N, as a
//           terminal rounds to whole cells, with no size limit declared (a
//           GTK 3 client, the only kind that can). Ignores the options about
//           what a window shows or how it opens. Titles get " snap<N>".
//   --animate
//           every window repaints itself every 100ms, cycling its whole
//           background through a color wheel, so a scaled-down copy of it
//           (a focus-mode thumbnail) can be checked for staying live
//           by comparing two screenshots. Titles get " anim".
//
//   --title TITLE
//           the title of the *last* window of each round (or of the child of
//           --dialog nonmodal), in place of the default one
//   --next-title TITLE
//           pressing F9 in the window given --title swaps its title for this
//           one, and back, for a title that changes after the window is up
//
//   --app-id ID
//           the client's app id, "gjs" otherwise. The extension remembers the
//           size each app picks for itself and pre-sizes only windows
//           of an app it knows: a new id opens as an app never seen before.
//           Goes with --dialog too.
//
// With rounds = 1 the windows stay open until Ctrl+C, so you can inspect them.
//
// Child-window mode, which replaces the rounds above:
//
//   ... spawn-windows.js --dialog MODE [--maximize-at MS] [--dialog-at MS]
//                        [--close-after MS] [--parent-delay MS]
//
//   Opens one parent window, asks the compositor to maximize it at
//   --maximize-at (default 800; 0 = never), then opens a child at --dialog-at
//   (default 1800). With --close-after the child closes that many ms after it
//   opened. MODE is one of:
//     modal        a modal Gtk.Window, transient for the parent
//     nonmodal     an ordinary Gtk.Window, transient for the parent. With
//                  --slow-commit it redraws late like any other window
//     nested       as modal, which then opens its own modal grandchild
//     late         a Gtk.Window presented with no parent, given transient_for
//                  on a later turn
//     late-nonmodal  as late, but never made modal, and given its parent
//                  --parent-delay ms after it is presented
//     filechooser  an in-process Gtk.FileChooserDialog (no portal needed)
//     toplevel     an ordinary, unrelated second window of the same app: the
//                  negative control, which *should* un-maximize the parent
import Cairo from "cairo";
import GLib from "gi://GLib";

const args = [...ARGV];
// Removes `--name value` from args and returns value, or undefined.
function takeOption(name) {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  args.splice(at, 2);
  return value;
}
const minWidth = Number.parseInt(takeOption("--min-width") ?? "0", 10) || 0;
const minHeight = Number.parseInt(takeOption("--min-height") ?? "0", 10) || 0;
const sizeOption = takeOption("--size");
const sizeMatch = sizeOption === undefined ? null : /^(\d+)x(\d+)$/.exec(sizeOption);
if (sizeOption !== undefined && !sizeMatch) throw new Error(`--size wants WxH, got ${sizeOption}`);
const snap = Number.parseInt(takeOption("--snap") ?? "0", 10) || 0;
const maxMatch = /^(\d+)x(\d+)$/.exec(takeOption("--max-size") ?? "");
const gtk3 = snap > 0 || maxMatch !== null;
const { default: Gtk } = await import(`gi://Gtk?version=${gtk3 ? "3.0" : "4.0"}`);
const Gdk = gtk3 ? (await import("gi://Gdk?version=3.0")).default : null;
const [defaultWidth, defaultHeight] = sizeMatch ? [Number(sizeMatch[1]), Number(sizeMatch[2])] : [640, 400];
const slowCommit = Number.parseInt(takeOption("--slow-commit") ?? "0", 10) || 0;
// A flag, not an option: remove it before the positional numbers are parsed.
const spawnMaximized = args.includes("--maximized");
if (spawnMaximized) args.splice(args.indexOf("--maximized"), 1);
const spawnFullscreen = args.includes("--fullscreen");
if (spawnFullscreen) args.splice(args.indexOf("--fullscreen"), 1);
const animate = args.includes("--animate");
if (animate) args.splice(args.indexOf("--animate"), 1);
const fixedLast = args.includes("--fixed");
if (fixedLast) args.splice(args.indexOf("--fixed"), 1);
const appId = takeOption("--app-id");
const title = takeOption("--title");
const nextTitle = takeOption("--next-title");
const dialogMode = takeOption("--dialog");
const maximizeAt = Number.parseInt(takeOption("--maximize-at") ?? "800", 10);
const dialogAt = Number.parseInt(takeOption("--dialog-at") ?? "1800", 10);
const closeAfter = Number.parseInt(takeOption("--close-after") ?? "0", 10);
const parentDelay = Number.parseInt(takeOption("--parent-delay") ?? "0", 10);
const firstIndex = Number.parseInt(takeOption("--first-index") ?? "1", 10);
const [count = 2, gapMs = 100, rounds = 1, holdMs = 1500] = args
  .map((a) => Number.parseInt(a, 10))
  .filter((n) => Number.isFinite(n));

// GDK sends the program name as the Wayland app id; it has to be set first.
if (appId !== undefined) GLib.set_prgname(appId);
Gtk.init(gtk3 ? [] : undefined);
const loop = new GLib.MainLoop(null, false);
let open = [];

// A GTK 3 window, the only kind that can declare a size step or a maximum.
function openHinted(round, index) {
  const limited = maxMatch !== null && index === count;
  const hint = (snap > 0 ? ` snap${snap}` : "") + (limited ? ` max${maxMatch[1]}x${maxMatch[2]}` : "");
  const win = new Gtk.Window({
    title: `test-window r${round} w${index + firstIndex - 1}${hint}`,
    default_width: defaultWidth,
    default_height: defaultHeight,
  });
  const label = new Gtk.Label({ label: `round ${round}, window ${index}` });
  if (slowCommit > 0) {
    let last = "";
    label.connect("draw", () => {
      const size = `${label.get_allocated_width()}x${label.get_allocated_height()}`;
      if (last && size !== last) GLib.usleep(slowCommit * 1000);
      last = size;
      return false;
    });
  }
  win.add(label);
  const hints = new Gdk.Geometry();
  let mask = 0;
  if (snap > 0) {
    hints.width_inc = hints.height_inc = snap;
    mask |= Gdk.WindowHints.RESIZE_INC | Gdk.WindowHints.BASE_SIZE;
  }
  if (limited) {
    // No limit on an axis is one no monitor reaches.
    [hints.max_width, hints.max_height] = [Number(maxMatch[1]) || 32767, Number(maxMatch[2]) || 32767];
    mask |= Gdk.WindowHints.MAX_SIZE;
  }
  win.set_geometry_hints(null, hints, mask);
  win.show_all();
  open.push(win);
  print(`opened round ${round} window ${index}`);
}

function slowContents(label) {
  // GTK draws a resized window before it commits it, so sleeping in the draw
  // of a new size holds the commit back by that long.
  const area = new Gtk.DrawingArea({ hexpand: true, vexpand: true });
  let last = "";
  area.set_draw_func((_area, _cr, width, height) => {
    const size = `${width}x${height}`;
    if (last && size !== last) GLib.usleep(slowCommit * 1000);
    last = size;
  });
  const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
  box.append(label);
  box.append(area);
  return box;
}

function openWindow(round, index) {
  if (gtk3) return openHinted(round, index);
  const win = new Gtk.Window({
    title: `test-window r${round} w${index + firstIndex - 1}${sizeMatch ? ` size${defaultWidth}x${defaultHeight}` : ""}`,
    default_width: defaultWidth,
    default_height: defaultHeight,
  });
  const label = new Gtk.Label({ label: `round ${round}, window ${index}` });
  if (fixedLast && index === count) {
    win.set_resizable(false);
    win.set_title(`${win.get_title()} fixed`);
  }
  if ((minWidth > 0 || minHeight > 0) && index === count) {
    label.set_size_request(minWidth > 0 ? minWidth : -1, minHeight > 0 ? minHeight : -1);
    if (minWidth > 0) win.set_title(`${win.get_title()} min${minWidth}`);
    if (minHeight > 0) win.set_title(`${win.get_title()} minh${minHeight}`);
  }
  if (slowCommit > 0) {
    win.set_child(slowContents(label));
    win.set_title(`${win.get_title()} slow${slowCommit}`);
  } else if (animate) {
    // The colour comes from the wall clock, not a per-draw counter, so a
    // frozen copy and a live one differ however often each is painted.
    const area = new Gtk.DrawingArea({ hexpand: true, vexpand: true });
    area.set_draw_func((_area, cr) => {
      // Offset per window, so a copy of one is told apart from another.
      const hue = (GLib.get_monotonic_time() / 1e6 + index * 0.37) % 1;
      const [r, g, b] = [0, 1 / 3, 2 / 3].map((o) => 0.5 + 0.5 * Math.cos(2 * Math.PI * (hue + o)));
      cr.setSourceRGB(r, g, b);
      cr.setOperator(Cairo.Operator.SOURCE);
      cr.paint();
    });
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
      area.queue_draw();
      return GLib.SOURCE_CONTINUE;
    });
    const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
    box.append(label);
    box.append(area);
    win.set_child(box);
    win.set_title(`${win.get_title()} anim`);
  } else {
    win.set_child(label);
  }
  if (spawnMaximized) {
    win.maximize();
    win.set_title(`${win.get_title()} max`);
  }
  if (spawnFullscreen) {
    win.fullscreen();
    win.set_title(`${win.get_title()} full`);
  }
  if (title !== undefined && index === count) retitle(win);
  win.present();
  open.push(win);
  print(`opened round ${round} window ${index}${spawnMaximized ? " (maximized)" : ""}`);
}

function retitle(win) {
  win.set_title(title);
  if (nextTitle === undefined) return;
  const keys = new Gtk.EventControllerKey();
  keys.connect("key-pressed", (_controller, keyval) => {
    // F9's keysym.
    if (keyval !== 0xffc6) return false;
    win.set_title(win.get_title() === title ? nextTitle : title);
    return true;
  });
  win.add_controller(keys);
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

function at(ms, fn) {
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    fn();
    return GLib.SOURCE_REMOVE;
  });
}

function makeWindow(title, props = {}) {
  const win = new Gtk.Window({ title, default_width: 480, default_height: 300, ...props });
  win.set_child(new Gtk.Label({ label: title }));
  return win;
}

function openChild(parent) {
  switch (dialogMode) {
    case "nonmodal": {
      const child = makeWindow(title ?? "test-dialog child", { transient_for: parent });
      if (slowCommit > 0) child.set_child(slowContents(new Gtk.Label({ label: "child" })));
      child.present();
      print("opened child (not modal)");
      return child;
    }
    case "modal":
    case "nested": {
      const child = makeWindow("test-dialog child", { transient_for: parent, modal: true });
      child.present();
      print("opened child (modal)");
      if (dialogMode === "nested") {
        at(800, () => {
          const grandchild = makeWindow("test-dialog grandchild", { transient_for: child, modal: true });
          grandchild.present();
          print("opened grandchild (modal)");
        });
      }
      return child;
    }
    case "late":
    case "late-nonmodal": {
      const child = makeWindow("test-dialog child (late parent)");
      child.present();
      print("opened child (no parent yet)");
      // One main-loop turn later is enough for the parentless window to reach
      // the compositor first, which is the case being probed.
      const setParent = () => {
        child.set_transient_for(parent);
        if (dialogMode === "late") child.set_modal(true);
        print("child given transient_for");
        return GLib.SOURCE_REMOVE;
      };
      if (parentDelay > 0) at(parentDelay, setParent);
      else GLib.idle_add(GLib.PRIORITY_DEFAULT, setParent);
      return child;
    }
    case "filechooser": {
      const child = new Gtk.FileChooserDialog({
        title: "test-dialog file chooser",
        transient_for: parent,
        modal: true,
        action: Gtk.FileChooserAction.OPEN,
      });
      child.add_button("Cancel", Gtk.ResponseType.CANCEL);
      child.present();
      print("opened child (file chooser)");
      return child;
    }
    case "toplevel": {
      const child = makeWindow("test-dialog unrelated toplevel");
      child.present();
      print("opened unrelated toplevel");
      return child;
    }
    default:
      print(`unknown --dialog mode: ${dialogMode}`);
      loop.quit();
      return null;
  }
}

function runDialog() {
  const parent = makeWindow("test-dialog parent", { default_width: 640, default_height: 400 });
  parent.present();
  print("opened parent");
  if (maximizeAt > 0) {
    at(maximizeAt, () => {
      parent.maximize();
      print("parent maximize requested");
    });
  }
  at(dialogAt, () => {
    const child = openChild(parent);
    if (child && closeAfter > 0) {
      at(closeAfter, () => {
        child.destroy();
        print("child closed");
      });
    }
  });
}

if (dialogMode !== undefined) runDialog();
else runRound(1);
loop.run();
