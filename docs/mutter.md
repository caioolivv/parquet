# Mutter and shell behavior

What Mutter and GNOME Shell do that the code depends on, measured on the
listed `shell-version`s (a version is named where a number was taken on one).
These are facts about the platform, not rules of Parquet: the code links here
by topic, and comments in the code say only why it is written the way it is. Timings come from nested sessions and from the
author's laptop; they show an order of magnitude, not a guarantee.

## Window signals

- `notify::main-monitor` fires once the value is current, and only when it
  changes. `position-changed` is emitted before Mutter recomputes the main
  monitor, so `get_monitor()` inside it still returns the monitor the window
  just left: every cross-monitor move is read one step late. Code that
  re-homes on that late value and then moves the window back flip-flops
  between monitors.
- A window has no `monitor` property. Connecting to the notify of a property
  that does not exist succeeds silently and never fires. GJS exposes GObject
  properties as accessors, so `"main_monitor" in window` tells whether one
  exists.
- `position-changed` is emitted synchronously from inside `move_resize_frame`
  for a position-only move, so a listener has to be connected before the call.
  A position-only move is applied without a round trip to the client.
- Moving a window from inside one of its own signal emissions (`size-changed`,
  a focus notify) re-enters Mutter. Handling the signal on a GLib idle avoids
  it, at a cost of about a millisecond.
- `size-changed` and `position-changed` are shared by every listener on the
  window: disconnect only your own handler ids.
- `unmaximize()` clears `maximized-horizontally` and `maximized-vertically`
  separately. On Wayland the two notifies can land in different main-loop
  iterations, because the client must acknowledge first, so a window can be
  seen with one axis maximized in between.
- On Wayland a window's title and identifiers (sandboxed app id, GTK
  application id, `wm_class`) are null at `window-created`; they arrive later
  in the same main-loop turn, before the first frame. A rule that reads the
  title cannot match at `window-created`.
- On Wayland a dialog is indistinguishable from a toplevel until the first
  frame: transient dialogs and pickers often set their `transient_for` link
  and final window type a beat after creation.
- `MetaWindow` has no signal for `transient_for` itself. A focused non-modal
  window that names its parent late gets no `restacked`,
  `notify::appears-focused` or `notify::focus-window`; only its
  `notify::suspend-state` was seen to fire, a side effect of the recheck of
  what shows. A modal one changes its window type and was left with no window
  focused.
- The shell prepares its size-change effect in its ShellWM `size-change`
  handler, before the notify of the maximize flags reaches an extension. The
  shell's handler is connected at startup, so a handler connected later runs
  after it.
- After a resize the frame rect still reports the old frame until the client
  commits the new size.

## Window properties

- `get_title()` returns null for a Wayland window before the client sets a
  title (at `window-created`), though the GIR says it is never null.
- An `Mtk.Rectangle` (`get_frame_rect()`, `get_buffer_rect()`) has x, y, width
  and height as GObject property getters on the prototype. Spreading it
  (`{ ...rect }`) yields an empty object, whose fields read as undefined (NaN
  in arithmetic). A copy has to be made field by field.
- `window.get_min_size()` is in client coordinates, so it goes through
  `client_rect_to_frame_rect` to be compared with frames. On GNOME Shell 51.2 a
  GTK client on Wayland reports a 1228x86 minimum for a 1200px-wide frame
  (shadow margins, which the conversion removes), and a server-side-decorated
  X11 client reports 800x600 for an 800x639 frame (a title bar, which the
  conversion adds).

- A libadwaita window's corners are rounded by 15px, all four of them; a plain
  GTK 4 window's by 8px, the top two only (measured on GNOME Shell 51).
  Nothing tells them apart from the compositor.

## First frame and spawn

- A window Mutter has not placed yet reports monitor 0. Mutter places it on
  the pointer's monitor, unless it is an X11 window that asks for a position
  (Spotify asks for where it last was). An XWayland client that restores its
  saved position on another monitor changes monitor before its first frame.
- Mutter focuses a new window before its first frame (measured for GTK on
  Wayland), so the `notify::focus-window` that mattered has come and gone
  before `first-frame` fires. A dialog focused in that gap counts, to code
  that tracks focus, as a different window.
- `first-frame` is emitted between paints, before the compositor redraws. Work
  done from idle runs after that redraw, so a window placed from idle paints
  once at its native size before snapping to its tile. A snapshot of an actor
  taken between paints, such as a neighbor's at `first-frame`, shows solid
  black for one frame.
- A Wayland client draws its first buffer at the size it chose; until it
  commits a buffer at the tile's size (25-150ms later) the shell's fade-in
  shows it at that size. The slowest first redraw measured was about 270ms
  (Firefox in power-saver).
- `MetaWindow::configure` is emitted at a Wayland client's initial commit, or
  an X11 window's map request. The position and size set on its config are the
  first the client hears of.
- A `MetaExternalConstraint` has the last word on every move and resize until
  the first frame. A client that restores its window state (Black Box) asks to
  be un-maximized as it opens, which Mutter answers with "pick your own size".
  An X11 window is placed again once its title bar is there, outside the gaps.
- A client can resize itself after acknowledging its tile: Firefox committed
  its 1712x1032 tile, then about 30ms later resized itself to 1694x1032 (or
  1694x1048, ignoring gaps), the size it had saved. This happened 120-200ms
  after `window-created` on a laptop on battery.
- With the overview open, the shell skips its open animation and holds a new
  window back while the overview closes; Mutter emits the window's
  `first-frame` only once the overview has closed.
- The shell's map effect has already started by the window's first frame, so
  skipping the next effect then (`skipNextEffect`) cannot consume it.

- `make_above()` on a new window before its `shown` signal, such as from the
  `notify::title` of its first title, logs `meta_window_set_stack_position_no_sync:
  assertion 'window->stack_position >= 0' failed` when other windows are open.
  `stick()` there is fine (measured on GNOME Shell 51).

## Size and position changes

- `move_resize_frame` is constrained against the monitor the window is on when
  the call is made, which is the monitor it is leaving. A window moved from a
  monitor with a top bar arrives short by the bar's height (1048 instead of
  1064 on one setup). A second pass once the window is on the new monitor
  gives the right size.
- A client with a minimum size refuses any tile smaller than that, and Mutter
  then also shifts the window to keep it on screen. A window whose minimum is
  larger than its tile is drawn at that minimum, growing right and down from
  the frame's x and y, so a ratio pushed past what its neighbor can take does
  not shrink the neighbor further: it only grows the other side over it. Next
  to the far edge of a monitor, such a window spills onto the next monitor,
  where Mutter can re-home it (`notify::main-monitor`).
- Clients may adjust the size they are handed (terminals round to a character
  grid, anything with a minimum size clamps), and a frame Mutter reports is
  occasionally one pixel off what was asked: minimum and maximum clamping,
  decoration insets and gap rounding all do it. A frame read back can differ
  from the one requested while its position still matches.
- For a client that is resized, Mutter moves the frame (and the actor with it)
  only when the client commits the new size, so a request can still be in
  flight when a later one is sent. Its commit lands the window on that earlier
  target unless a newer `move_resize_frame` supersedes it, even a move back to
  the frame the window still shows. Two tiles a few pixels apart in size (odd
  gaps, 1px rounding, a fractional scale) are a resize in this sense, not a
  pure move.
- A translation set on the actor before such a commit is added to the old
  position, so the window is drawn a tile past its destination until the
  commit. The frame does not always wait for the commit: Mutter can move a
  window (`position-changed`) before the client acks a resize, so a signal
  alone does not show that the size landed.
- A client with several configures outstanding acks them in order, the
  superseded ones first, and can commit an older target after a newer one was
  sent. Firefox was seen retargeted twice 17ms apart, committing the older
  rect.
- Clients that respond commit within 8-35ms of `move_resize_frame` in a nested
  session. Firefox takes 40-120ms per commit in a real session, and past 100ms
  under power-saver.
- A window's actor takes its new size (`notify::width`, `notify::height`) only
  once the new buffer is committed, which is after the window's `size-changed`.
- Grab ops: a plain title bar drag is `Meta.GrabOp.MOVING`, Super+drag is
  `MOVING_UNCONSTRAINED`. A bitmask test against `MOVING` is too permissive:
  depending on the Mutter version it also matches resize ops that share the
  `WINDOW_BASE` bit. During a move grab Mutter snaps the window to other
  windows' edges while Shift is held. During a resize grab it keeps resizing
  the window past any bound a tiling layout set, over its neighbor, until the
  grab ends.

## Maximize and fullscreen

- The maximize flags flip synchronously in `unmaximize()` (by the app, the
  shell or Parquet), while the client's configure is still in flight. A
  `move_resize_frame` sent then goes into that configure and is silently
  dropped, or starts a size-change animation from the maximized frame on top of
  the shell's own stretch. The client's commit (`size-changed`) arrives about
  10-25ms after `unmaximize()`; the move has to wait for it. An X11 client can
  commit from inside `unmaximize()` itself.
- `unmaximize()` restores the window's pre-maximize frame, which is the tile
  only if the layout did not change while the window was maximized. A window
  that was tiled and then maximized by the user restores to its tile on its
  own. Leaving full screen restores the frame the window had before it in the
  same way.
- The shell's stretch (its size-change effect) starts at `size-changed`, once
  the client commits, so nothing of it has been drawn when `size-change`
  fires. The shell's private end-of-effect call destroys an unstarted
  snapshot, thaws the actor and tells Mutter the effect is complete.
- The stretch is sized for the frame the client restores to, not for the tile
  the extension then moves it to. Where the two differ, a move to the tile at
  the commit cuts the stretch before its first frame, and a cascade started
  from the restored frame before the move commits draws the window off its
  monitor (948px wide at x=1920 was seen). Where they match, the stretch still
  draws the window past the work area for its first frames, because it scales
  the actor about its buffer corner, shadow margins included (a 1920px frame
  from x=14 for a GTK client, x=27 for Firefox, over five frames). A tile
  landing during the stretch renders the window oversized for its whole
  length, up to three times its size for a window that spawned maximized. An
  X11 client that commits inside `unmaximize()` gets the stretch for a frame
  and then a transition from the restored frame.
- A maximize right after an un-maximize: the shell's stretch for the maximize,
  prepared before the un-maximize's commit arrives, starts at that pending
  commit. It scales the actor for the tile (2.03 for a half) and the
  maximize's full-screen buffer lands under that scale, drawn up to 3630px wide
  for 250ms, within about 2ms of the un-maximize (2 runs in 3). It also
  happens without the extension's un-maximize takeover.
- A window maximized at creation is maximized by Mutter before it was ever
  placed. Un-maximizing it places it afresh, at the size the client picks,
  centered, so it is drawn for a frame at its natural size outside its tile.
- Mutter's auto-maximize maximizes a new window that covers over 80% of the
  work area's area. Un-maximizing it at `window-created` flips the flags before
  the client has answered, and the placement goes into the in-flight
  configure: the window is drawn at nearly full screen and shrinks to its
  target over a dozen frames. The schema default is on; a session may turn it
  off.

## X11 clients

- An X11 window states its size when it asks to be shown, so even the first
  window of an app has a known size. It commits from inside `unmaximize()`
  (see "Maximize and fullscreen").

## Window actors and visibility

- A closing window's actor can report `is_destroyed()` before emitting its
  `destroy` signal, which arrives at the end of the close animation. Focus
  and chrome may already have moved to another window by then.
- A `Clutter.Clone` of a window actor with `visible = false` keeps updating,
  for Wayland and XWayland clients alike (measured on GNOME Shell 51). A clone
  of a hidden source does not receive the source's relayouts, though: one left
  to follow a window that is then hidden keeps the size the window had, and
  draws the grown window cropped.
- Hiding a window actor by opacity does not keep a clone alive: a clone paints
  the actor's children, so a hidden surface container hides the clone too. An
  actor at opacity 0 also reads as "the shell is mapping it" to code that
  watches for the shell's map transition.
- Mutter shows window actors again on its own: on a workspace switch away and
  back, and when the overview draws windows. A hidden actor has to be re-hidden
  from its `notify::visible`.
- A window actor is allocated at the window's buffer rect, which for a
  client-side-decorated window is the frame plus its shadow margins, and scales
  about its pivot (top-left unless set) relative to that rect's corner. The
  scaled frame is therefore offset from the corner by margin times scale. A
  translation that superimposes a frame on a scaled snapshot has to carry the
  margin scaled too: a plain `from - to` leaves the window off by
  margin x (1/scale - 1).
- An actor added to `global.window_group` lands on top of every window actor,
  and Mutter only reorders window actors when it restacks. A non-window actor
  drifts to the top, covers windows that maximize, go fullscreen or open over
  it (dialogs, floating windows) and takes their clicks. To keep one covered by
  what covers a given window, place it directly below that window's actor and
  redo that on the display `restacked` signal.
- An actor in the window group whose `x`, `y`, `width`, `height`,
  `translation-x`, `translation-y`, `scale-x`, `scale-y`, `pivot-point` and
  `visible` are bound (`bind_property`) to a window actor's is drawn on that
  window through a cascade's translation, a crossfade's scale and the shell's
  open animation (sampled at `after-paint` on GNOME Shell 51), but a paint
  late through Mutter's moves: the actor notifies `x`, `y`, `width` and
  `height` as it is laid out, after a sibling below it already was, while the
  translation is copied at once.
- A `Clutter.BindConstraint` copies position and size in the same layout, the
  target below the source too, but not the translation or scale: what follows
  a window needs the constraint and the bindings.
- The overview draws its own copies of the windows and leaves the window group
  unmapped, its actors and anything of ours in it, until it has closed: the
  group is drawn again in the turn `Main.overview` emits `hidden`.
- An actor made while its parent is unmapped, as the window group is under the
  overview, is not laid out: its transformed position and size are not finite,
  and a `Clutter.Clone` of it draws nothing. `allocate_preferred_size()` has no
  effect on it until it has a mapped clone (seen on GNOME Shell 51).
- GNOME's screen recorder can miss what the screen shows. With an actor made at
  opacity 0 above a window just dropped by a drag, the recording lacks the
  window for one frame, though the stage's own pixels have it; from opacity 1
  it does not (seen on GNOME Shell 51, not explained).
- `actor.paint_to_content(clip)` paints the actor's own content, unscaled
  whatever the actor's transform, and throws in the GIR (the shell does not
  guard it). The clip is on the stage: between a commit that moved the window
  and the next layout, the actor is still at its old spot, and a clip at the new
  frame comes out empty. `get_allocation_box()` lays it out first.

## Workspaces and monitors

- With `org.gnome.mutter workspaces-only-on-primary`, Mutter itself calls
  `stick()` on a window that crosses to another monitor and `unstick()` on one
  that crosses to the primary, dropping whatever the user or an extension had
  set. So a window on a secondary monitor reads as on all workspaces, and one
  back on the primary is not, even if it was stuck before leaving. While the
  window is on a secondary monitor, `unstick()` does not change what it reads.
  `notify::on-all-workspaces` and `workspace-changed` fire before
  `notify::main-monitor`, with `get_monitor()` already the new one (measured on
  GNOME Shell 51).
- A window on all workspaces reports the active one from `get_workspace()`, and
  a workspace switch emits no `workspace-changed` for it.
- `monitors-changed` is a signal of `Main.layoutManager` (and the underlying
  MonitorManager), not of `Meta.Display`.
- When a monitor goes away and comes back, Mutter returns a window to it only
  if it is the window's preferred output. Moves made by an extension do not
  change that preference, so windows stay merged on the remaining monitor.
- When the monitor configuration changes (a scale change, for example), Mutter
  moves windows back to their preferred monitor and centers a window it moves
  that way, so it lands in the middle of a tile rather than beside one. It can
  also nudge a window by a pixel when a monitor comes back. Around a hot-plug,
  signals can leave a window's recorded monitor out of step with where it is.
- A window that spills across a monitor edge can be re-homed by Mutter to the
  monitor it overlaps, firing `notify::main-monitor`.
- A window moved to another monitor by Mutter's move-to-monitor keeps its
  relative position there. GNOME's move-to-monitor refuses a window taller than
  the target monitor's work area; `move_frame` has no such check.
- The top bar's pointer barrier at the right edge of monitor 0 stops a jump
  from (0, 0), where a new virtual pointer starts, to a title bar on monitor 1,
  so the pointer has to be taken below the bar first.
- GNOME does not draw windows of workspaces other than the active one, so an
  animation started there does not advance and plays when the user comes back.
- Window actors stay in the window group during a workspace switch: the
  slide draws `Clutter.Clone`s of them (see "Workspace-switch slide").
  Stacking a child against a sibling with another parent is a Clutter critical.

## Workspace-switch slide

- The slide (`workspaceAnimation.js`) draws each monitor as a `MonitorGroup`
  added to `Main.uiGroup` above the window group, holding a `WorkspaceGroup`
  per workspace made of clones of window actors. The shell builds it
  synchronously as the workspace is activated, so it can be read in the same
  turn.
- A window's clone in the slide is shown while the window is
  `showing_on_its_workspace()` (on 50 the clone is only built then; 51 re-reads
  it on `notify::minimized`), whatever its actor's visibility. A clone paints its source even when that is hidden, so
  a window whose actor is hidden is drawn for the whole slide, in Mutter's
  stacking order, over any window stacked below it.
- Actors that are not window actors are missing from the slide and only appear
  once it ends. To show them, copy them into their workspace's layer when the
  group is added to `Main.uiGroup` (`child-added`).
- A restack during the slide re-stacks the window clones, which may put copies
  added below a window's clone above it.
- The layer is destroyed, copies and all, when the slide ends.

## Animations and effects

- `St.Settings.get().enable_animations` follows the
  `org.gnome.desktop.interface` key `enable-animations`, and is also false
  while something inhibits animations (software rendering, a remote desktop).
  `actor.ease` follows it by itself; a snapshot, a wait for a client's commit
  or a `Clutter.Timeline` do not.
- The shell's window-open animation (`windowManager.js`, `_mapWindow`) sets the
  actor to opacity 0, then awaits `_waitForOverviewToHide()` before easing
  opacity to 255 over 150ms. A mapping actor is therefore either mid-ease (an
  opacity transition is running) or waiting for it to start (opacity 0, no
  transition). The wait is at least one microtask even with the overview
  closed, and lasts the whole close animation when a window maps while the
  overview is closing (launching an app from it). With the overview fully open
  the shell does not animate at all.
- For a NORMAL window `_mapWindow` also sets the pivot to (0.5, 1.0) and the
  scale to (0.01, 0.05), unless reduced motion is on, and eases the scale back
  to 1. Opacity is set to 0 on every NORMAL map, reduced motion or not.
  `_mapWindowDone` then resets pivot, scale and translation, so a translation
  set during the map animation is wiped, and `remove_all_transitions` on the
  actor ends the animation early. DIALOG windows get a 100ms variant.
- A transition that samples the actor's opacity during the map animation
  restores that mid-fade value after `_mapWindowDone` has set 255, leaving the
  window translucent or invisible for good. Opacity 0 is never a window's
  resting state.
- The shell freezes the actor (`freeze()` / `thaw()`) for its size-change
  effect. The pair is refcounted, and a missed thaw leaves a window actor
  frozen for good.
- `Main.wm.skipNextEffect(actor)` applies to the actor's next effect of any
  kind, not only the size-change effect. One the shell never consumed eats the
  window's later close or minimize animation, so it has to be withdrawn.

## Stage painting

- An offscreen effect (such as the rounded corners' effect) paints its actor
  offscreen at the actor's own size. For a clone left at the window's size
  that is the window's whole buffer: a 2600px square per thumbnail on a 4K
  monitor at 150% scale, where the shell renders clients at twice the size.
  With many thumbnails this stalled the shell for up to a quarter of a second.
- A `Clutter.ShaderEffect` renders its actor into a buffer at the actor's size
  times its resource scale, and that buffer is resampled onto the screen. At a
  fractional scale (150%, 166%) the buffer's pixels do not fall on the
  screen's, so the whole actor, corners and content, is smeared by up to a
  pixel (mutter#2214, gnome-shell#7903). The framebuffer's transform gives the
  density the actor is drawn at.
- A `Clutter.Timeline` on a mapped actor keeps the frame clock running; a
  `before-redraw` otherwise waits for something else to repaint, and a pointer
  moving over a still scene repaints nothing.
- Reading state from the shell through Eval runs on the compositor's main
  thread. Reads every 50ms during a frame trace delayed frames enough to add a
  stray paint to the trace (8 of 30 runs of a spawn test); reads 150ms apart
  removed it (0 in 50 runs).

## Focus and keyboard grabs

- Shortcuts bound for the normal action mode only do not fire while a
  `Main.pushModal` grab is held. When `pushModal` does not give the grab input,
  the shell is still left in a mode where none of them fire.
- When the focused window closes, Mutter gives focus to the window used most
  recently, even one that is hidden in the same stack. On GNOME Shell 51,
  the focus notification can arrive before the closing window's `unmanaged`
  signal, and a paint can follow both before an idle relayout shows the
  newly focused window.
- With a modal dialog open, activating its parent window makes Mutter focus the
  modal instead.
- A virtual keyboard created on the compositor's seat is listed on the seat
  asynchronously. Key events sent before it is listed can be dropped (a lost
  Super turns a chord into a different one), and the first keys on a new
  virtual keyboard recompile the keymap. Chords whose events are all sent in
  one instant are not recognized; keys 30ms apart work. Mutter ignores a
  second press of a key the virtual keyboard still holds ("Received multiple
  virtual key presses"), so overlapping chords lose their effect silently.
- A synthetic pointer press does not start a window grab: a window's title bar
  and resize edges belong to its client, which would have to ask for the grab.
  The shell's own top-bar drag (`ui/panel.js`) calls `begin_grab_op` with the
  pointer's sprite and position. A null sprite segfaults the shell, although
  the introspection data marks it nullable.
- A move grab begun on a stack's tab bar, above the window's frame, moves
  the frame up to the pointer. A Clutter stage grab and a `move_frame` by
  pointer travel preserve the offset, including at 125% scale. A stage
  event filter receives motion and release throughout that grab, including
  when the pointer leaves the bar. A very quick click can queue its release
  before a filter installed by the press sees it; the seat's button state
  still reports that it has been released.
- A new virtual pointer starts at (0, 0), the hot corner: the overview opens,
  skews a grab and takes the keyboard focus for its search, unless hot corners
  are off.
- A virtual pointer press is delivered on a later turn than the call.
  `global.get_pointer()` shows the button down first, from the input thread's
  state, while the event can still be on its way to the stage; a grab started
  in between is ended by the press at once (drag end to none, a few ms after
  drag begin). A press right after the virtual keyboard is created never
  reaches the stage. The seat also reports a pointer move before Clutter has
  passed it on, so a press sent right after a move goes where the pointer was,
  outside a grab the move would have entered.

- A binding with `TRIGGER_RELEASE` calls its handler on the press and again on
  the release of the key (`event.type()` tells them apart). The release arrives
  only while the modifiers still match the binding: letting one go first, or
  pressing another, means no release. `global.get_pointer()` reports the same
  modifier bits as the press's `event.get_state()`.
- `IGNORE_AUTOREPEAT` keeps a held key's repeats from calling the handler.

## Lock screen

- Without `unlock-dialog` in an extension's `session-modes` in `metadata.json`,
  the shell disables the extension on entering `unlock-dialog` and enables it
  from scratch after unlock, so all its state is lost.
- Monitor blanking (DPMS) during a long lock can fire spurious monitor and
  position events for windows, and a genuine `monitors-changed`. DPMS wakes
  the outputs on first input, well before the password is typed, so the
  restore of the outputs lands while the session mode is still locked.
- In a sandbox without logind the shell builds no screen shield and cannot
  really lock; `Main.sessionMode.pushMode("unlock-dialog")` and `popMode` are
  what an extension sees.

## Shell internals

- Disabling an extension disables every extension enabled after it as well,
  last first, then re-enables them in their order (`extensionSystem.js`:
  `_callExtensionDisableWithRebase` on GNOME Shell 51 and later 50.x,
  `_callExtensionDisable` on 50.0). The extensions on either side of it share
  one call: `disable()` is synchronous and each re-enable awaits the one
  before, so an extension with a synchronous `enable()` is back within
  microtasks, with no paint in between (2ms apart in a nested session).
  Uninstalling an extension goes through the same path. The extension being
  turned off reads `DEACTIVATING` (7) from `Main.extensionManager.lookup`
  during its `disable()`; the ones turned off only to be re-enabled still read
  `ACTIVE` (1). Turning an extension off, leaving a session mode it does not
  list, uninstalling it and `disable-user-extensions` all make it the one
  turned off, reading 7. The shell does not call `disable()` when it exits,
  and an update is installed at the next login.
- Extensions are enabled at login in order of how many `session-modes` they
  list, most first, and one enabled later by hand goes last. Locking the
  screen disables every extension that lists only `user`, so an extension
  listing `unlock-dialog` that sits after one of those is disabled and
  re-enabled as the screen locks. On 51 that happens after the extension's
  own `sessionMode` `updated` handler has seen the lock; on 50 it happens
  inside the shell's own handler, connected first, before the extension's
  runs.
- `St.Button` takes its clicks through a gesture, which leaves the button press
  to bubble up to its ancestors.
- The stage's idea of the actor under a pointer that did not move goes stale
  while actors move under it (during a scroll, for example), leaving an actor
  that moved away with `hover` set. A fresh `global.stage.get_actor_at_pos`
  pick gives the actual one.
