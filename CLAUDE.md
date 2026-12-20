# CLAUDE.md

## Git workflow

- Planning lives on GitHub, not in the repo: each piece of work is an issue,
  filed under the `1.0` or `Post-1.0` milestone with `area:*` labels and
  `bug` or `enhancement`, and placed on the
  [Parquet 1.0 project](https://github.com/users/caioolivv/projects/2), whose
  order and `Next` status are the plan. Keep issue titles and bodies to the
  idea; how it was built goes in the PR and its commits.
- Never commit directly to `main`. Branch first, named after the issue:
  `NN-short-slug` (e.g. `105-stack-bar-follows-window`).
- One PR per issue; its description says `Closes #NN`. Work with no issue
  yet (tooling, docs) gets one first, or a descriptive branch name when it is
  too small to plan. Commit only when the user has explicitly approved the
  work after testing.
- Break each PR into logically separated commits — one per distinct defect or
  concern, each type-checking on its own so the history stays bisectable. When
  a PR fixes several bugs found across testing rounds, each bug gets its own
  commit with its own root-cause explanation; don't squash them into one
  "address review feedback" blob. Keep unrelated work (docs, tooling,
  drive-by fixes) in separate commits rather than folding it into a feature
  commit: a reviewer should be able to read the commit list and see the shape
  of the change.
- Add a `CHANGELOG.md` entry under `## Unreleased` in the same PR as a
  user-visible change, either in the feature commit or in a commit of its
  own (often clearer when the fix spans several commits). One line, what
  changed for the user, naming the issue: `- **YYYY-MM-DD — #NN Title.** ...`.
- Use the `gh` CLI for all GitHub operations — never `curl` against the API.
  `gh` is installed and authenticated.
- Open the PR with `gh pr create --base main`.

## Versions and releases

- Semantic versioning, `MAJOR.MINOR.PATCH`, from `package.json`'s `version`
  alone. `scripts/pack.sh` writes it into the packed `metadata.json` as
  `version-name`, the version users see. The repo's `metadata.json` has no
  `version`: extensions.gnome.org (EGO) sets that number on every upload. A
  `version-name` is 1-16 letters, digits, spaces and periods, so no
  `-beta` suffixes.
- Until 1.0 the version stays in `0.x`: a release with any feature or
  behaviour change bumps the minor version (`0.2.0`), one with fixes only
  the patch (`0.1.1`). The first upload to EGO is `1.0.0`. Pre-releases go
  out as GitHub Releases only: EGO has no beta channel, and every approved
  upload reaches everyone on the GNOME versions it lists.
- PRs do not bump the version: they add `CHANGELOG.md` lines under
  `## Unreleased`. A release is a PR of its own, `release-X.Y.Z`, made with
  `node scripts/release.mjs bump X.Y.Z` (sets the version and dates the
  Unreleased entries).
- `.github/workflows/package.yml` runs on every push to `main`: type-check,
  lint, unit tests and `scripts/pack.sh`, with the zip kept as the run's
  artifact. When the version is untagged and has its own `CHANGELOG.md`
  section, it tags `vX.Y.Z` and publishes a GitHub Release with the zip
  (`0.x` as pre-releases). The zip is uploaded to EGO by hand.
- `shell-version` lists only released GNOME versions the extension was
  tested on, at most one development release, never a future one.

## Attribution

End every commit message with:

    Co-Authored-By: Claude <noreply@anthropic.com>

(Use the specific model name given in that session's system context when
available, e.g. `Claude Opus 5 <noreply@anthropic.com>` — check the current
attribution guidance rather than assuming.)

End every pull request description with:

    🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Build & install

- `npm run build` — TypeScript to `dist/`
- `npm run type-check` — no-emit typecheck of `src/`, `test/` and
  `scenarios/`; must pass before committing
- `npm test` — unit tests for the pure modules, under Node (`node:test`)
- `npm run test:scenarios` — scenario tests against the *installed* extension
  in the sandboxed shell (see Testing); run `./scripts/install.sh` first
- **While iterating, run only the scenarios the change can affect**
  (`SCENARIO_FILES=…`, see the table under Testing); **run the full suite
  before committing.**
- `npm run lint` — ESLint over `src/`, `test/` and `scenarios/`, zero warnings
  allowed
- `./scripts/pack.sh` — build, compile gschema and translations into
  `build/pack/`, and zip it to `build/parquet-<version>.zip`, the file for EGO
- `./scripts/install.sh` — pack, then install what was packed to
  `~/.local/share/gnome-shell/extensions/parquet@caioolivv.github.io`
- `./scripts/update-po.sh` — after adding or changing a user-visible string:
  re-extracts `po/*.pot` and merges it into each `po/*.po`. Wrap strings in
  `_()`; a module-level constant uses `N_()` and is translated where shown,
  since gettext needs the extension loaded. Fill each new or fuzzy `msgstr`
  of `po/pt_BR.po` in the same commit. `node scripts/illustrations.mjs`
  regenerates the drawings in `illustrations/`.

## Testing

`npm test` covers the modules with no `gi://` imports (tree, ratio, gap and
float geometry, blacklist rule parsing). It compiles `test/**/*.ts` with
`tsconfig.test.json`, which follows the tests' imports into `src/`, into
`build/test/` and runs the result with `node --test`. A test must import only
modules with no `gi://` import, directly or through `Logger`. Otherwise the run
fails with `ERR_UNSUPPORTED_ESM_URL_SCHEME`. When a module mixes pure logic with
Mutter calls, move the logic into a pure module (as `WindowRules.ts` was split
out of `WindowFilter.ts`) rather than mocking Mutter.

### Scenario tests (`npm run test:scenarios`)

Scenarios in `scenarios/*.test.ts` start the sandboxed headless shell of
`scripts/test-session.sh` (one per test), drive it and assert on what Mutter
and the extension report through Eval.
`scripts/run-scenarios.mjs` runs the files in parallel, then the scenarios of
the `*.serial.test.ts` files one at a time. They run locally only: there is no
CI for them (PR-60 is deferred), so run them before committing a change to
anything the shell executes.

```bash
./scripts/install.sh                     # scenarios test the installed build
npm run test:scenarios                   # all of them, about four minutes
SCENARIO='PR-55' npm run test:scenarios  # those whose name matches a regex
SCENARIO_FILES=pr57,focus npm run test:scenarios  # files whose name contains one
```

- **Serial group.** A scenario that traces frames, samples at every paint or
  times anything in milliseconds goes in a `*.serial.test.ts` file: load from
  other sessions skews it. Only the starts of their sessions overlap, in
  batches; each scenario then runs alone, beside idle shells
  (`scripts/scenario-turns.mjs`), so the time node prints for one includes its
  wait (`SCENARIO_TIMING` does not). Split such a test into its own file
  rather than serialising a large one. `SCENARIO_JOBS` sets how many files run at once
  (default half the cores, at most 8), longest first by
  `build/scenario-durations.json`; `SCENARIO_JOBS=1` runs everything one
  at a time, for telling a load-induced failure from a real one.
- **While iterating**, run what the change can affect, and the full suite
  before committing:

  | Changed | `SCENARIO_FILES=` |
  |---|---|
  | `FocusMode`, `FocusSelection*`, `FocusLayout`, `Strip*`, `Thumbnail` | `pr57` |
  | `Stacks`, `StackStrip`, `StackTab` | `pr39,random` |
  | `DragController` | `pr35,pr36,pr39,pr55,pr57-,pr65,pr66` |
  | `LayoutTree`, `LayoutEngine`, `Insertion`, `Refit`, `MinSize` | `pr35,pr36,pr55,pr56,gaps,close,random` |
  | `LayoutApplier`, `WindowTransition`, `Animations`, `SpawnHold` | `serial,random` |
  | `WindowTracker`, `WindowFilter`, `WindowRules` | `smoke,rules,pr45,pr51,spawn-flash,pr81` |
  | `SpawnPresize`, `AppSizes` | `pr81,spawn-flash,pr43,pr45,float` |
  | `LayoutModes`, `Scatter`, `ModeOverrides` | `pr15,pr23,pr57` |
  | `PanelIndicator`, `WindowPick` | `pr70,rules` |
  | `FloatingState`, `FloatGeometry`, `Keybindings` | `float,focus,pr35,random` |
  | `MonitorMerge`, `WorkspaceManager` | `pr52,pr61,workspaces,monitor-sizes` |
  | `Settings`, `Stats`, anything arming a timer or idle | `pr67-work,pr67-animations` |
  | `LockGuard`, `extension.ts` | `pr41,enable-disable,smoke` |

  `Coordinator` touches everything: run the full suite.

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
  `PR67_MEASURE=1` runs PR-67's cost measurements (`pr67-cost`, minutes
  long, skipped otherwise): `PR67_IDLE_S` (default 60) is the idle window,
  `PR67_SIZE` and `PR67_SCALE` the monitor, `PR67_ANIMATIONS=off` turns
  GNOME's animations off, `PR67_OUT` appends one JSON line per measurement.
  `Session.cost()` reads the shell's CPU time and wakeups with the
  extension's `debugWork()` (work counters, armed timers).
  `PR68_MEASURE=1` runs PR-68's per-animation measurements (`pr68-power`,
  skipped otherwise) under whatever power profile the host is in:
  `PR68_SIZE` (default `1920x1080@60`) and `PR68_SCALE` the monitor,
  `PR68_REPEAT` (default 10), `PR68_OUT` appends one JSON line per action.
  `Session.animations()` reads them from `debugAnimations()`; at the `debug`
  level the extension also logs one `anim ...` line per animation.
  `PR65_GAPS` (default `2,5`) sets the delays, in milliseconds, between the
  un-maximize and the maximize in PR-65's "maximized again" scenario, e.g.
  `PR65_GAPS=2,5,8,12,20,40 SCENARIO='maximized again'` to sweep them.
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
- **Writing one.** Name a new file after its issue
  (`105-stack-bar.serial.test.ts`), so `SCENARIO_FILES=105` picks it. Use `withSession` and the `Session` helpers in
  `scenarios/lib/session.ts`; `assert.ts` and `steps.ts` hold the shared
  checks and multi-step drivers, `invariants.ts` what must hold after any
  action (`checkInvariants`), `trace.ts` the frame-trace parser and its
  checks. `setSetting` changes a key live for the session only. `Session.eval`
  goes over one connection kept open (`test-session.sh bridge`), so a read
  costs a few milliseconds; reads are spaced further apart while a trace
  runs. `waitForWindows` returns as soon as the windows exist: read frames and
  stacking order from `settled()`, not from its result, and remember that two
  `spawn` calls reuse the same titles. Wait on conditions (`waitFor`, `settled`,
  `waitForWindows`, `waitForLog`), never on sleeps: `keys` returns once the
  chord is sent, so wait for the *effect* next. Assert on Mutter's state
  first (frames, opacity, monitor, maximized). Use the model snapshot
  (`snapshot()`, from `Coordinator.debugSnapshot()`) for the tree's shape
  and target tiles, through `snapshotOrNull()` when the scenario should still
  run against commits older than PR-59. Before adding a bug's scenario,
  install the fix's parent and check that the scenario **fails** there; a
  scenario that passes on both proves nothing. If it cannot fail there, say
  so in its header (as `pr43-maximized-spawn` and `spawn-flash` do).
  A parent older than GNOME 51 support refuses to load: add `"51"` to its
  `metadata.json` `shell-version` in a worktree before installing it, and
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
  `extensionState()` reads its state in between. Mutter's auto-maximize is on
  in the sandbox (schema default): `spawn --size 1800x1000` opens a window
  over 80% of the work area, which Mutter maximizes before its first frame.
- **Known failures stay in the suite.** A scenario that reproduces an open
  bug is kept, named after its issue and marked with `node:test`'s
  `todo` option (`{ todo: "known failure, tracked by #NN" }`): it runs and
  reports `⚠` / `# TODO` with its result, without failing the run. The PR
  that fixes the bug removes the `todo`, which turns the scenario into its
  regression test.
- **Gotchas.** The Wayland socket path (`<dir>/run/parquet-test`) must
  fit a Unix socket address (108 bytes), so scenario directories are short
  and a long `SCENARIO_DIR` is refused. Window layout depends on focus at
  spawn time, so do not assert a tree shape that focus could change. A
  window maximized at its first frame is tiled (PR-34); maximize after
  mapping (`spawn --dialog toplevel --maximize-at N --dialog-at 600000`) to
  get one that stays maximized.
- **Manual only.** The sandbox cannot drive these, so they are still checked
  by hand: the real lock screen and a multi-monitor unlock (PR-53's case; the
  session-mode switch covers what the extension sees, not the shield or a
  monitor waking from DPMS), PR-50's Firefox size restore (does not
  reproduce in the sandbox), and how drags *feel* (PR-37's 8px threshold and
  the preview while the pointer moves, beyond what the frame trace shows).

Everything else that needs the shell is verified by hand. Do that in a nested
GNOME Shell session:

```bash
npm run type-check && ./scripts/install.sh

G_MESSAGES_DEBUG=all PARQUET_LOG_LEVEL=debug \
  dbus-run-session -- gnome-shell --devkit --wayland 2>&1 \
  | tee /tmp/parquet-session.log
# in another terminal:
tail -f /tmp/parquet-session.log | grep '\[parquet\]'
```

`PARQUET_LOG_LEVEL` outranks the `log-level` GSettings key for the whole
session. To change the level without the env var (e.g. in your real session),
set the key instead — on the host, *before* launching:

```bash
gsettings --schemadir ~/.local/share/gnome-shell/extensions/parquet@caioolivv.github.io/schemas \
  set org.gnome.shell.extensions.parquet log-level debug
```

Enable inside the nested session with
`gnome-extensions enable parquet@caioolivv.github.io`.

### Running and viewing a session yourself (Claude)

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
$T spawn $D 1 0 1 --size 1800x1000   # default size; >80% of the area auto-maximizes
$T spawn $D 1 0 1 --app-id org.x.Y   # another app: the first of an app is not pre-sized
$T spawn $D 2 300 1 --fixed          # last window non-resizable (max size = its own)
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
  `Super+Alt+H/J/K/L` move, `Super+Ctrl+H/J/K/L` resize) even if the user has rebound them, and any
  setting changed during a test is gone when the session stops.
- **`Super+H` is also GNOME's default `minimize` binding,** so in the sandbox
  it minimizes the focused window *and* moves focus left. Clear it before
  testing directional focus:
  `$T eval $D 'new imports.gi.Gio.Settings({schema_id: "org.gnome.desktop.wm.keybindings"}).set_strv("minimize", []); "ok"'`
- **Code changes need a session restart.** A Wayland shell cannot reload an
  extension's modules, so run `./scripts/install.sh`, then stop and start the
  session.
- **While the overview is open, the shell skips the window-open animation.**
  While it is *closing* (as when an app is launched from it), the animation
  holds the window at opacity 0 until the close finishes. `start` hides the
  overview; use `eval` to show or hide it when the overview is the case under
  test.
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
  (which counts as a user maximize), then opens a child: `modal`, `nested`,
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

Safety rules:

- **Never enable unsafe mode in the user's real session** for this workflow.
  That would let any process running as the user screenshot their real screen
  and run code in their real compositor.
- **The scenario bridge checks its shell once.** The CLI `eval`, `keys`,
  `shot` and `spawn` check that they reach the test shell before every call.
  `test-session.sh bridge` (the harness only) checks when it opens its one
  connection, which a swapped socket cannot redirect, and never reconnects.
- **Never call `gdbus` against the test session by hand with `--session`.** If
  `DBUS_SESSION_BUS_ADDRESS` is not exported, that goes to the user's *real*
  shell. The script uses `--address` and checks that the shell it reached is
  the test one.
- **Never stop test processes by name** (`pkill gjs`, `pkill -f <script>`).
  gjs also runs GNOME services on the user's desktop, and `-f` matches your
  own shell command. Kill by PID, or rely on `timeout`.
- **Treat `$D` as written by the sandbox.** It is bound read-write inside,
  so anything in it (the log, screenshots, sockets) may have been put there
  by code under test. Read it as data, never execute from it, and keep the
  script's rule of deriving paths from `$D` rather than reading them out of it.
- **Treat `eval` as running code as the user.** The sandbox removes the
  user's files and services from view, but the shell still runs as the same
  Unix user, and that user is in the `docker` group (root-equivalent). Keep
  Eval to inspecting and driving the test session, and never widen the
  sandbox's binds to "make something work" without asking.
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
- **Screenshots and logs leave the machine** as part of the conversation.
  The isolated session shows the default wallpaper and none of the user's
  extensions, so they carry little personal data, but don't capture anything
  that isn't the test session.

### Logging gotchas

Each of these silently produces **no output at all** rather than an error, so
check them before concluding the code isn't logging:

- **Grep for `\[parquet\]`, not the old `\[gnome-tiling\]`.** `Logger`
  prefixes every line with `[parquet][Subsystem]` (`src/Logger.ts`); logs
  from before the rename used `[gnome-tiling]`.
- **The env var wins over the GSettings key, by design.** `Logger` reads
  `PARQUET_LOG_LEVEL` once at module load and pins the level for the
  session, so `Settings` cannot reset it to the key's value on `enable()`.
  If you set the key and nothing changes, check whether the variable is
  exported — `Settings` logs a `warn` line saying the key was ignored (warn,
  so a pin to `warn` or `error` cannot hide it). An
  unrecognized value in the variable logs a warning and falls back to the key.
- **`G_MESSAGES_DEBUG=all` is required for `debug()` lines.** `Logger.debug`
  uses `console.debug`, which GJS maps to `G_LOG_LEVEL_DEBUG`; GLib's default
  writer drops that level unless the domain is named. `info()` uses
  `console.log` (MESSAGE level) and is never filtered — so seeing info lines
  but no debug lines points here.
- **In the real session, use `G_MESSAGES_DEBUG='GNOME Shell'`, not `all`.**
  The extension's lines are in the `GNOME Shell` domain. `all` also turns on
  every library's debug output, and journald then rate-limits the shell
  (`systemd-journald: Suppressed N messages from user@1000.service`), dropping
  our lines with the rest. For a real-session capture:
  `systemctl --user set-environment 'G_MESSAGES_DEBUG=GNOME Shell' PARQUET_LOG_LEVEL=debug`,
  log out and back in, and `unset-environment` both afterwards. The sandbox
  writes to a file, not the journal, so `all` is fine there.

## Reviewing a PR

### Gathering context

- `gh pr view NN`, `gh pr diff NN`, `gh pr view NN --json commits` — read the
  description *and* the diff. Never review from the description alone.
- Read the changed files in full, not just the hunks. This codebase's bugs
  live in the interaction between a changed path and an *unchanged* one
  (a new timeout vs. an existing early-`return`, a new suppression set vs. an
  existing event handler), and a hunk-only read cannot see that.
- Check out the branch and run `npm run type-check`. State the result in the
  review.
- Check the merge base. A PR stacked on another open PR shows unrelated files
  as new in `gh pr diff`; know which changes are actually under review.

### What to look for

- **Stale async work.** Anything armed with `GLib.timeout_add` /
  `idle_add` must be cancellable, staleness-checked at fire time, and torn
  down on disable. Ask specifically: *which code paths supersede this timer,
  and do all of them cancel it?* A cancel that lives only inside the arming
  function misses every other path.
- **Suppression sets and guard flags.** For each one, ask where it is set,
  where it is cleared, and what happens if the clearing path never runs
  (window closed, extension disabled, drag aborted).
- **Synchronous vs. deferred branches.** When a state flag flips
  synchronously (Mutter's `maximized_*` do), a branch keyed on that flag
  behaves differently on the very next tick. Trace the second call, not just
  the first.
- **Strong `MetaWindow` refs** in `Set`/`Map` members — confirm a
  corresponding removal on `onRemoved` / `destroy`, or it's a leak.
- **`CHANGELOG.md` and `Closes #NN`** match the code, per the Git workflow above.

### Writing and posting the review

- Separate **blocking** findings from **non-blocking** notes, and say which is
  which. Only correctness bugs block.
- Every blocking finding needs a concrete failure scenario — the ordered steps
  that produce the wrong behavior, and a repro the author can run in a nested
  session. "This looks racy" is not a finding.
- Cite `file.ts:line` for each claim so the author can jump straight to it.
- Suggest the minimal fix, not a redesign.
- `gh pr review NN --request-changes --body-file <path>` is the right command,
  but **GitHub refuses self-review**: when the PR author is the authenticated
  user (the usual case here), it fails. Fall back to
  `gh pr comment NN --body-file <path>` and state in the body that changes are
  being requested.
- Write the body to a file first so a failed call doesn't lose it.

### Committing changes that touch the PR under review

Before committing review-related changes, check whether the file you are about
to edit is *created or modified by the PR under review* — if it is, committing
on that branch folds your changes into that PR. That is sometimes the intent
and sometimes not, so surface the overlap and let the user choose: fold it into
the same PR, or branch off `main` and reconcile later. Never decide silently.
