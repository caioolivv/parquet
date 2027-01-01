# Scenario tests in depth

Read with CLAUDE.md's Testing section, which has the commands and the serial group. This file covers the rest: what to run for each change, environment variables, failures, writing a scenario, and what stays manual.

## What to run

While iterating, run the rows for what you changed (`SCENARIO_FILES=a,b npm run test:scenarios`); run the full suite once before committing.

`paints` stands for the files that read what is painted, or time it, outside the serial group (`ALIASES` in `scripts/run-scenarios.mjs`).

| Changed | `SCENARIO_FILES=` |
|---|---|
| `FocusMode`, `FocusSelection*`, `FocusLayout`, `Strip*`, `Thumbnail` | `focus-mode,rule-float,stack-hidden-switch` |
| `Stacks`, `StackStrip`, `BarSpot`, `StackTab` | `max-size,stack-drag,stacking,stack-bar,stack-tab,random,rule-float,stack-hidden-switch,workspaces` |
| `WindowHider` | `focus-mode,stack-drag,stacking,rule-float,stack-hidden-switch` |
| `DragController`, `Drop` | `drag-resize,max-size,stack-drag,min-size,stacking,refit,focus-mode.test,unmaximize,frame-pacing,alt-drop,float,modes` |
| `LayoutTree`, `Rect`, `Gaps`, `Insertion`, `Refit`, `MinSize` | `min-size,refit,move-keeps-size,gaps,close,random` |
| `LayoutEdits` | `stack-drag,min-size,refit,stacking,random,refusal-shake` |
| `Commands` | `float,directional-focus,min-size,refit,stacking,focus-mode,modes,monitor` |
| `MutterSettings` | `mutter-settings,auto-maximize,alt-drop,enable-disable,lock-unlock` |
| `MaximizePolicy`, `DeferredRaise` | `maximized,unmaximize,auto-maximize,float,directional-focus,focus-mode,lock-unlock,idle-work` |
| `Frames` | `min-size,refit,move-keeps-size,gaps,close,random,stacking,focus-mode,modes` |
| `FrameFit` | `max-size,serial,paints,min-size,refit,random,float-resize` |
| `LayoutApplier`, `WindowTransition`, `Animations`, `SpawnHold` | `serial,paints,random,float-resize` |
| `RefusalShake` | `refusal-shake,idle-work,enable-disable` |
| `KeyHold`, `ResizeHold`, `HeldResize` | `resize-hold,resize-min-size,refusal-shake,idle-work,float-directional,float-resize` |
| `SpawnGuard` | `serial,paints,random,app-sizes,child-windows` |
| `UnmaximizeSettle` | `serial,paints,auto-maximize,float,random` |
| `WindowTracker`, `WindowFilter`, `WindowRules` | `smoke,rules,child-windows,spawn-opacity,spawn-flash,app-sizes,presize,rule-float` |
| `SpawnPresize`, `AppSizes` | `app-sizes,presize,spawn-flash,maximized,child-windows,float` |
| `LayoutModes`, `Scatter`, `ModeOverrides` | `modes,mode-settings,focus-mode` |
| `ScreenModes` | `modes,mode-settings,focus-mode,panel,lock-unlock,idle-work,animations-off,enable-disable` |
| `PanelIndicator`, `WindowPick`, `WindowPicker` | `panel,rule-window,pick-dbus` |
| `RulePicker`, `RuleWindowProcess`, `ruleWindow.ts`, `WindowChoice` | `rule-window,pick-dbus,panel,rules,float` |
| `FocusBorder`, `ActorFollow` | `focus-border,stack-bar,idle-work,enable-disable,lock-unlock,focus-mode,workspaces,animations-off` |
| `ShellPrivate` | `serial,paints,random,focus-mode,stacking,float-menu` |
| `FloatingState`, `FloatGeometry`, `Keybindings` | `float,directional-focus,min-size,random` |
| `MonitorMerge`, `WorkspaceManager` | `monitor,workspaces` |
| `Settings`, `Stats`, anything arming a timer or idle | `idle-work,animations-off` |
| `LockGuard`, `extension.ts` | `lock-unlock,enable-disable,smoke` |
| `PickService`, `PickInterface`, `PickGroup` | `pick-dbus` |

`Coordinator` and `RelayoutSchedule` touch everything: run the full suite.

## In depth

- **Serial group.** Timing, frame-count, pacing and power measurements and
  interactions whose required phase cannot reliably be observed under load
  go in `*.serial.test.ts` files. Position and ordering checks may sample every
  paint in parallel files if they assert that the relevant phase was sampled
  and pass five consecutive runs with eight concurrent files. Only the starts
  of serial sessions overlap, in batches; each scenario then runs alone, beside idle shells
  (`scripts/scenario-turns.mjs`), so the time node prints for one includes its
  wait (`SCENARIO_TIMING` does not). Split such a test into its own file
  rather than serializing a large one. The default suite budget is eight
  minutes on the reference 16-thread machine. New serial scenarios need a
  reason in their header and measured runtime; keep the original checks and
  client variants when moving scenarios between groups. `SCENARIO_JOBS` sets
  how many files run at once
  (default half the cores, at most 8), longest first by
  `build/scenario-durations.json`; `SCENARIO_JOBS=1` runs everything one
  at a time, for telling a load-induced failure from a real one.
- **Output.** The run prints one line per failed, todo or skipped scenario,
  a failure's message (with its kept directory) and each group's counts; the
  full spec report goes to `build/scenario-report.txt`, to grep or read in
  part. `SCENARIO_VERBOSE=1` prints the full report instead.
- **Environment.** `SCENARIO` filters by test name (`npm run test:scenarios
  -- --test-name-pattern` does not work: node only honours it before the
  path). `SCENARIO_TIMING=<dir>` writes one JSON file per scenario there
  (start, body, teardown, calls), summarised by
  `node scripts/scenario-timing.mjs <dir>`. `SCENARIO_DIR` is where each scenario's private directory is made
  (default the system temp dir, created if missing; keep it short, see
  below).
  `KEEP_SCENARIO_DIRS=1` keeps the directories of passing scenarios too.
  `TEST_LOG_LEVEL` (default `debug`) sets the extension's log level in the
  sandbox; `info` for timing measurements, which debug logging skews.
  `TEST_SESSION_START_TIMEOUT` (seconds, default 30) bounds the session's
  start. `FUZZ_SEEDS` (default `1,2,3`) and `FUZZ_STEPS` (default 30) set the
  random session's seeds and length: a failure prints its seed and steps,
  and `FUZZ_SEEDS=<seed> FUZZ_STEPS=<n> SCENARIO=random` replays it.
  `FUZZ_FOCUS=0` drops its extra focus-mode actions (toggle, thumbnail
  click), which come from a second generator, so a seed's other steps are
  the same either way. `FUZZ_STACK=0` likewise drops the stack actions
  (stack onto a neighbour, cycle, tab click), from a third generator.
  `COST_MEASURE=1` runs the cost measurements (`cost.serial`, minutes
  long, skipped otherwise): `COST_IDLE_S` (default 60) is the idle window,
  `COST_SIZE` and `COST_SCALE` the monitor, `COST_ANIMATIONS=off` turns
  GNOME's animations off, `COST_OUT` appends one JSON line per measurement.
  `Session.cost()` reads the shell's CPU time and wakeups with the
  extension's `debugWork()` (work counters, armed timers).
  `POWER_MEASURE=1` runs the per-animation measurements (`power.serial`,
  skipped otherwise) under whatever power profile the host is in:
  `POWER_SIZE` (default `1920x1080@60`) and `POWER_SCALE` the monitor,
  `POWER_REPEAT` (default 10), `POWER_OUT` appends one JSON line per action.
  `Session.animations()` reads them from `debugAnimations()`; at the `debug`
  level the extension also logs one `anim ...` line per animation.
  `UNMAXIMIZE_GAPS` (default `2,5`) sets the delays, in milliseconds, between the
  un-maximize and the maximize in the "maximized again" un-maximize scenario, e.g.
  `UNMAXIMIZE_GAPS=2,5,8,12,20,40 SCENARIO='maximized again'` to sweep them.
- **A failure** keeps the scenario's directory (`session.log`, `failure.png`,
  the trace if one was running, `spawn-N.log` per client) and prints its path
  with the last `[parquet]` log lines. Every scenario also fails on any
  warning or error the extension logs over the whole session, its first
  `enable()` included: a `GNOME Shell-WARNING/CRITICAL` or GJS error whose
  message carries our prefix or names the extension, in its stack too
  (`scenarios/lib/logProblems.ts`, unit-tested). A scenario that expects one
  lists it in `allowProblems`; the sandbox's log-level warning is always
  allowed.
- **Skips.** A scenario that needs something absent (the Spotify Flatpak) is
  skipped with the reason, never silently.
- **Writing one.** Name a new file after the behaviour it tests
  (`stack-bar.serial.test.ts`) and each test `area: what happens`
  (`stack bar: fades in as a stack key makes a stack`), so a failure
  says what broke. The issue it covers, if any, goes in its header comment.
  Use `withSession` and the `Session` helpers in
  `scenarios/lib/session.ts`; `assert.ts` and `steps.ts` hold the shared
  checks and multi-step drivers, `invariants.ts` what must hold after any
  action (`checkInvariants`), `trace.ts` the frame-trace parser and its
  checks. `setSetting` changes a key live for the session only. `Session.eval`
  goes over one connection kept open (`test-session.sh bridge`), so a read
  costs a few milliseconds; reads are spaced further apart while a trace
  runs. `waitForWindows` returns as soon as the windows exist: read frames and
  stacking order from `settled()`, not from its result, and remember that two
  `spawn` calls reuse the same titles unless the second passes
  `--first-index`. Wait on conditions (`waitFor`, `settled`,
  `waitForWindows`, `waitForLog`), never on sleeps: `keys` returns once the
  chord is sent, so wait for the *effect* next. Assert on Mutter's state
  first (frames, opacity, monitor, maximized). Use the model snapshot
  (`snapshot()`, from `Coordinator.debugSnapshot()`) for the tree's shape
  and target tiles, through `snapshotOrNull()` when the scenario should still
  run against commits from before the snapshot existed. Before adding a bug's scenario,
  pack the fix's parent (`./scripts/pack.sh` in a worktree of it) and check that the scenario **fails** there; a
  scenario that passes on both proves nothing. If it cannot fail there, say
  so in its header (as `maximized.serial` and `spawn-flash` do).
  A parent older than GNOME 51 support refuses to load: add `"51"` to its
  `metadata.json` `shell-version` in a worktree before packing it, and
  make sure the scenario fails on the bug itself, not on a log line or helper
  the parent lacks (assert the outcome first, the precondition last).
- **Drags, locks and auto-maximize.** `drag(id, from, to, { op })` presses a
  virtual pointer and starts the grab the way the shell's top bar does
  (`begin_grab_op` with the pointer sprite), so drag-to-move, the drop swap
  and drag-resize (`op: "RESIZING_E"` and the like) are drivable; it turns
  hot corners off first, since a new pointer at (0, 0) opens the overview.
  Wait on `drag end` / `resize end` in the log next. `lock()` and `unlock()`
  push and pop the `unlock-dialog` session mode, which is what the extension
  sees on a real lock (there is no shield without logind).
  `extensionState()` reads its state in between. Parquet turns Mutter's
  auto-maximize and edge tiling off; a scenario that needs one turns it back
  on with `setMutterSetting` (`lib/mutter-settings.ts`). With auto-maximize
  on, `spawn --size 1800x1000` opens a window over 80% of the work area,
  which Mutter maximizes before its first frame.
- **Gotchas.** The Wayland socket path (`<dir>/run/parquet-test`) must
  fit a Unix socket address (108 bytes), so scenario directories are short
  and a long `SCENARIO_DIR` is refused. Window layout depends on focus at
  spawn time, so do not assert a tree shape that focus could change. A
  window maximized at its first frame is tiled; maximize after
  mapping (`spawn --dialog toplevel --maximize-at N --dialog-at 600000`) to
  get one that stays maximized.
- **Manual only.** The sandbox cannot drive these, so they are still checked
  by hand: the real lock screen and a multi-monitor unlock (the
  session-mode switch covers what the extension sees, not the shield or a
  monitor waking from DPMS), Firefox's size restore (does not
  reproduce in the sandbox), and how drags *feel* (the 8px threshold and
  the preview while the pointer moves, beyond what the frame trace shows).
