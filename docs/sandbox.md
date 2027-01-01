# Running the sandboxed test session

How Claude drives its own headless GNOME Shell (`scripts/test-session.sh`). The safety rules are in CLAUDE.md and apply to everything here.

Claude is allowed to start its own test session, drive it with a virtual
keyboard, read its log and look at it through screenshots, without asking the
user to run anything. Always go through `scripts/test-session.sh`. It runs a
headless shell inside a `bwrap` sandbox: no access to the user's home, session
bus, audio, Docker socket, network or real system bus, and settings kept in
memory. It refuses to talk to any shell but its own. Its header explains each
isolation measure. No root or setup is needed, only `bwrap`.

```bash
T=scripts/test-session.sh; D=<absolute scratch dir>
$T start $D                          # in the background; prints "ready" when up
$T start $D 2 flatpak                # or: 2 monitors, Flatpak apps runnable
$T start $D 2 screencast             # or: 2 monitors, `rec` available
$T start $D 2 size=1920x1080,2560x1440@144 # or: other resolutions and rates
$T spawn $D 2 100 1                  # open windows: count gapMs rounds [holdMs]
$T spawn $D 3 300 1 --min-width 1200 # last window refuses tiles under 1200px
$T spawn $D 2 300 1 --min-height 600 # ... or under 600px tall (combinable)
$T spawn $D 2 100 1 --slow-commit 70 # every resize committed 70ms late
$T spawn $D 1 0 1 --maximized        # window already maximized at first frame
$T spawn $D 1 0 1 --fullscreen       # window already full screen at first frame
$T spawn $D 1 0 1 --size 1800x1000   # default size; >80% auto-maximizes, if turned on
$T spawn $D 1 0 1 --app-id org.x.Y   # another app: the first of an app is not pre-sized
$T spawn $D 2 300 1 --fixed          # last window non-resizable (max size = its own)
$T spawn $D 2 300 1 --max-size 500x0 # last window at most 500 wide, any height
$T spawn $D --dialog modal --close-after 2500 # maximized parent + child window
$T app   $D spotify                  # allowlisted real app, run inside the sandbox
$T app   $D firefox                  # also blackbox, xeyes, glxgears (X11); run again for a 2nd window
$T keys  $D Super_L Shift_L h        # a chord, named as Clutter KEY_* names
$T eval  $D 'global.get_window_actors().map(a => a.meta_window.get_title() + "=" + a.opacity).join(" | ")'
$T shot  $D $D/shot.png              # must be inside $D; then read the PNG
$T trace $D start                    # per-frame record of where windows are drawn
$T trace $D stop $D/trace.txt        # ... written out; grep it
$T rec   $D start $D/rec             # video (needs `screencast`); prints the real name
$T rec   $D stop
```

The log is `$D/session.log`. Slice it by line count before and after an action
so each run's lines can be told apart. Stop the session by stopping the
background `start` task; the sandbox dies with it.

Gotchas:

- **No real system services in the sandbox.** Screen lock is unavailable
  (no logind). What the extension sees of a lock, the `unlock-dialog` session
  mode, can be pushed from `eval` (`Main.sessionMode.pushMode` /
  `popMode`, as `Session.lock()` does); the shield itself, and anything else
  that needs logind, UPower, NetworkManager or BlueZ, must be tested in the
  visible nested session instead. GTK apps use the default light theme.
- **Keybindings work only once startup has finished.** The shell runs our
  bindings in `Shell.ActionMode.NORMAL` only, and `Main.actionMode` stays
  `NONE` until the layout manager's `startup-complete`. `start` waits for
  it, hiding the startup overview on the way; an `eval` that opens the
  overview or a modal dialog takes the keys away again.
- **Synthetic drags:** use `Session.drag` (or copy its `eval`). A pointer
  press alone does not start a grab, and `begin_grab_op` with a null sprite
  segfaults the shell.
- **Settings are schema defaults, not the user's.** The session keeps settings
  in memory, so the keybindings are the schema's (`Super+Shift+H` swap,
  `Super+Alt+H/J/K/L` move a window or stack,
  `Super+Shift+Alt+H/J/K/L` stack or unstack, `Super+Ctrl+H/J/K/L` resize)
  even if the user has rebound them, and any
  setting changed during a test is gone when the session stops. Parquet has
  turned `auto-maximize` and `edge-tiling` of `org.gnome.mutter` off; `eval`
  can turn one back on.
- **`Super+H` is also GNOME's default `minimize` binding,** so in the sandbox
  it minimizes the focused window *and* moves focus left. Clear it before
  testing directional focus:
  `$T eval $D 'new imports.gi.Gio.Settings({schema_id: "org.gnome.desktop.wm.keybindings"}).set_strv("minimize", []); "ok"'`
- **Code changes need a session restart.** A Wayland shell cannot reload an
  extension's modules, so run `./scripts/pack.sh`, then stop and start the
  session. The session mounts the checkout's `build/pack/<uuid>`, not the
  installed extension, so a worktree tests its own build and the user's
  installed copy is never touched.
- **While the overview is open, the shell skips the window-open animation.**
  While it is *closing* (as when an app is launched from it), the animation
  holds the window at opacity 0 until the close finishes. `start` hides the
  overview, but answers before the hide animation ends, and until it ends the
  shell holds new windows at opacity 0; use `eval` to show or hide it when the
  overview is the case under test.
- **`spawn` windows live as long as the command.** Wrap it in `timeout N` and
  background it. The windows close when it exits.
- **`metadata.json`'s `shell-version` must list the running major version,**
  or the shell refuses to load the extension. Check with
  `gnome-shell --version`. `start` waits until the extension is active and
  fails with the extension's own error otherwise, instead of reporting a
  session with no extension as ready.
- **Monitors are side by side, 1920x1080 each.** Monitor 1's work area starts
  at x=1920 and has no top bar. To simulate a monitor going away and coming
  back (hot-plug, DPMS wake), call Mutter's `DisplayConfig`
  `GetCurrentState` / `ApplyMonitorsConfig` from `eval` with the *async*
  `Gio.DBus.session.call`: a synchronous call from the shell to its own
  service deadlocks until the D-Bus timeout.
- **Different sizes, refresh rates and scales are testable.**
  `start ... size=WxH[@R],...` sets each monitor's resolution and refresh
  rate, by connector (`Meta-0`, `Meta-1`, ...). With no saved configuration
  Mutter makes the largest monitor primary and leftmost, so it can be monitor 0 whatever its place in the list. Read the layout back
  with `eval` before relying on an index. Scale is set at runtime: each
  virtual monitor offers scales 1 to 2, and `ApplyMonitorsConfig` (method 1,
  temporary) with the serial from `GetCurrentState` sets it, e.g. monitor 1
  at scale 2 is 960x540 logical. The call's signature is
  `(uua(iiduba(ssa{sv}))a{sv})`, with each logical monitor as
  `[x, y, scale, 0, primary, [[connector, modeId, {}]]]` and mode ids such as
  `"1920x1080@60.000"`.
- **`app` clients run inside the sandbox**, started by the shell itself, so
  they reach only the test session's Wayland and Xwayland displays.
  Their output goes to `$D/app-<name>.log`. Spotify runs XWayland with a
  fresh, logged-out profile and no network, and it remembers its window
  position only until the session stops. `firefox` and `blackbox` are the
  system packages, visible through the read-only `/usr` without a Flatpak
  bind, and likewise start with empty profiles and no network. Launching one
  again while it runs opens a second window in the same process.
- **`app firefox-profile` needs the user's approval each time**, since it
  runs a copy of their profile. Copy it to `$D/firefox-profile` first, and
  only what changes how Firefox draws: `prefs.js`, `user.js`, `chrome/`,
  `extensions/`, `extensions.json`, `extension-settings.json`,
  `extension-preferences.json`, `addons.json`, `addonStartup.json.lz4`,
  `xulstore.json`, `containers.json`, `compatibility.ini`, `times.json` and
  `handlers.json`. Never copy credentials or site data (`logins.json`,
  `key4.db`, `cert9.db`, `cookies.sqlite`, `places.sqlite`,
  `formhistory.sqlite`, `sessionstore*`, `storage/`). `prefs.js` can name the
  signed-in account, so never print it.
- **Seeing a single-frame fault: `trace` first, `rec` second.** A flash that
  lasts one frame is missed by screenshots and by event logs. `trace` hooks
  the stage's `after-paint` and records, whenever it changes, each window
  actor's *drawn* rectangle (transformed extents, so translation and scale
  included), where its frame is drawn within them (`at`, shadow excluded),
  opacity, scale, Mutter frame rect and its tile in the layout model
  (`target`, which a resize reaches before Mutter's frame does), plus every
  WindowTransition snapshot clone as `c<window id>` (any other clone in the
  window group as `clone@N`), and the shell's own size-change snapshot (its
  un-maximize stretch) as `s<window id>`, plus the drag's drop preview as
  `p0`. Each line's `#45@1:23` is the stage's 45th paint, of monitor 1, that
  monitor's 23rd; with several monitors a layer is tracked per monitor. A
  flash is a line whose drawn rectangle leaves
  the tile; `movesAwayFromTarget` in `scenarios/lib/trace.ts` finds a window
  jumping away from where it is going, following whichever layer is visible. The `#` counter advances once per monitor per vsync, since
  each monitor's view paints separately. `rec` is GNOME's own screencast at
  60fps, recording only frames that change. Give it a name without an
  extension, since the recorder appends one (`rec` → `rec.mp4`). Look at it
  with `ffmpeg` (e.g. a `tile=` grid of a time range) and read the PNG. The
  shell shows its recording indicator in the top bar while it runs.
- **`spawn --dialog MODE`** opens a parent, maximizes it from the client
  (which counts as a user maximize), then opens a child: `modal`, `nonmodal`, `nested`,
  `late` (parent set a turn after mapping), `filechooser`, or `toplevel`
  (an unrelated window, the control case that *should* un-maximize). Timing
  options and defaults are in `scripts/spawn-windows.js`'s header.
- **The sandbox's buses can start only allowlisted services.** Both run from
  a minimal config with no standard service directories, so a client calling
  an activatable name gets `ServiceUnknown` instead of starting whatever is
  installed under `/usr`. The GTK file chooser, for instance, would otherwise
  start every cloud-provider client (Nextcloud included) inside the sandbox.
  The allowlist is in `test-session.sh`'s `inner.sh`. If a test needs another
  service, such as a portal, ask before adding it: it widens the sandbox.
- **`--unsafe-mode` is a hidden Mutter option** that is not in `--help`. It is
  what lets Eval and Screenshot work: the shell's `DBusSenderChecker` waves
  every caller through in unsafe mode. It applies only to the test shell.

Approved widenings:

- **`start ... screencast` is an approved widening.** It runs a
  PipeWire daemon and WirePlumber inside the sandbox (their sockets in the
  sandbox's own runtime dir) and adds `org.gnome.Shell.Screencast` to the
  bus allowlist. Nothing new is bound: no `/dev/snd`, no camera, no access to
  the user's own PipeWire. The recorder is started by the shell itself through
  Eval, because it stops as soon as the D-Bus client that started it leaves
  the bus, and `gdbus` exits at once.
- **`start ... flatpak` is an approved widening.** It binds the user's
  Flatpak installation (`~/.local/share/flatpak`, apps and runtimes)
  read-only, with an empty tmpfs over its `db/` permission store. App data
  (`~/.var/app`) is never bound, so no account or profile data enters the
  sandbox. `app` takes a name from a fixed allowlist, never a command line.
  Adding network access (`--share-net`) or binding an app's profile needs
  the user's approval first.
