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

## Code style

Read `docs/style.md` before writing or changing code; it is what
extensions.gnome.org reviewers check. Read `docs/architecture.md` before
adding a class or module or moving state between them. In short:

- Comments explain why, in one to five lines, with no history (`PR-NN`,
  "used to"): that goes in commits and `CHANGELOG.md`.
- Call only Mutter and Shell API that exists on every listed
  `shell-version`: no optional calls or fallbacks on methods that exist.
- No abstraction, setting, export or key without a second case or a reader;
  delete what loses its last reader. No investigation tracers committed.
- Functions stay under about 80 lines, modules under about 800.
- A class owns state or resources and is named after what it stands for;
  computation is a function module. Each piece of state has one owner.

## Build & install

- `npm run build` — TypeScript to `dist/`
- `npm run type-check` — no-emit typecheck of `src/`, `test/` and
  `scenarios/`; must pass before committing
- `npm test` — unit tests for the pure modules, under Node (`node:test`); prints
  dots and any failure, the full report in `build/test-report.txt`
- `npm run test:scenarios` — scenario tests against the packed build
  (`build/pack/`) of the checkout, in the sandboxed shell (see Testing); it runs
  `./scripts/pack.sh` first, so it never touches the installed extension
- **While iterating, run only the scenarios the change can affect**
  (`SCENARIO_FILES=…`, see the table under Testing); **run the full suite
  before committing.**
- `npm run lint` — ESLint over `src/`, `test/` and `scenarios/`, zero warnings
  allowed, then `prettier --check` over the same folders
- `./scripts/pack.sh` — build, compile gschema and translations into
  `build/pack/`, and zip it to `build/parquet-<version>.zip`, the file for EGO
- `./scripts/install.sh` — pack, then install what was packed to
  `~/.local/share/gnome-shell/extensions/parquet@caioolivv.github.io`, for
  the user's own nested sessions; scenarios and Claude's test sessions don't
  use it
- `./scripts/update-po.sh` — after adding or changing a user-visible string:
  re-extracts `po/*.pot` and merges it into each `po/*.po`. Wrap strings in
  `_()`; a module-level constant uses `N_()` and is translated where shown,
  since gettext needs the extension loaded. Fill each new or fuzzy `msgstr`
  of `po/pt_BR.po` in the same commit. `node scripts/illustrations.mjs`
  regenerates the drawings in `illustrations/`.

## Testing

`npm test` covers `src/model/` (tree, ratio, gap and float geometry,
blacklist rule parsing). It compiles `test/**/*.ts` with
`tsconfig.test.json`, which follows the tests' imports into `src/`, into
`build/test/` and runs the result with `node --test`. A test imports only
from `src/model/`, which lint keeps free of `gi://` and of the other layers;
anything else fails with `ERR_UNSUPPORTED_ESM_URL_SCHEME`. When a module mixes
pure logic with Mutter calls, move the logic into the model (as `WindowRules`
was split out of `WindowFilter`) rather than mocking Mutter.

### Scenario tests (`npm run test:scenarios`)

Scenarios in `scenarios/*.test.ts` start the sandboxed headless shell of
`scripts/test-session.sh` (one per test), drive it and assert on what Mutter
and the extension report through Eval.
`scripts/run-scenarios.mjs` runs the files in parallel, then the scenarios of
the `*.serial.test.ts` files one at a time. They run locally only: there is no
CI for them (#37), so run them before committing a change to
anything the shell executes.

```bash
npm run test:scenarios                   # packs, then all of them, about four minutes
SCENARIO='refit' npm run test:scenarios  # those whose name matches a regex
SCENARIO_FILES=focus-mode,stacking npm run test:scenarios  # files whose name contains one
```

- **Serial group:** a scenario that traces frames, samples every paint or
  times anything goes in a `*.serial.test.ts` file, since load skews it
  (details in `docs/scenarios.md`).
- **While iterating**, run what the change can affect, and the full suite
  before committing:

  | Changed | `SCENARIO_FILES=` |
  |---|---|
  | `FocusMode`, `FocusSelection*`, `FocusLayout`, `Strip*`, `Thumbnail` | `focus-mode,never-tile,stack-hidden-switch` |
  | `Stacks`, `StackStrip`, `StackTab` | `stacking,random,never-tile,stack-hidden-switch` |
  | `WindowHider` | `focus-mode,stacking,never-tile,stack-hidden-switch` |
  | `DragController` | `min-size,stacking,refit,focus-mode.test,unmaximize,frame-pacing` |
  | `LayoutTree`, `Rect`, `Gaps`, `Insertion`, `Refit`, `MinSize` | `min-size,refit,move-keeps-size,gaps,close,random` |
  | `LayoutEdits` | `min-size,refit,stacking,random` |
  | `Commands` | `float,directional-focus,min-size,refit,stacking,focus-mode,modes,monitor` |
  | `MaximizePolicy`, `DeferredRaise` | `maximized,unmaximize,auto-maximize,float,directional-focus,focus-mode,lock-unlock,idle-work` |
  | `Frames` | `min-size,refit,move-keeps-size,gaps,close,random,stacking,focus-mode,modes` |
  | `FrameFit` | `min-size,refit,serial,random` |
  | `LayoutApplier`, `WindowTransition`, `Animations`, `SpawnHold` | `serial,random` |
  | `SpawnGuard` | `serial,random,app-sizes,presize,spawn-flash,child-windows` |
  | `UnmaximizeSettle` | `maximized,unmaximize,auto-maximize,float,serial,random` |
  | `WindowTracker`, `WindowFilter`, `WindowRules` | `smoke,rules,child-windows,spawn-opacity,spawn-flash,app-sizes,presize,never-tile` |
  | `SpawnPresize`, `AppSizes` | `app-sizes,presize,spawn-flash,maximized,child-windows,float` |
  | `LayoutModes`, `Scatter`, `ModeOverrides` | `modes,mode-settings,focus-mode` |
  | `ScreenModes` | `modes,mode-settings,focus-mode,panel,lock-unlock,idle-work,animations-off,enable-disable` |
  | `PanelIndicator`, `WindowPick` | `panel,rules` |
  | `FocusBorder` | `focus-border,idle-work,enable-disable,lock-unlock,focus-mode,workspaces,animations-off` |
  | `ShellPrivate` | `serial,random,panel,focus-mode,stacking` |
  | `FloatingState`, `FloatGeometry`, `Keybindings` | `float,directional-focus,min-size,random` |
  | `MonitorMerge`, `WorkspaceManager` | `monitor,workspaces` |
  | `Settings`, `Stats`, anything arming a timer or idle | `idle-work,animations-off` |
  | `LockGuard`, `extension.ts` | `lock-unlock,enable-disable,smoke` |

  `Coordinator` and `RelayoutSchedule` touch everything: run the full suite.
- **More in `docs/scenarios.md`:** read it before writing a scenario or
  using the environment variables (filters, timing, fuzzing, the cost and
  power measurements). In short: every scenario also fails on any warning or
  error the extension logs; a failure keeps its directory (`session.log`,
  `failure.png`, the trace) and prints its path; and a bug's new scenario
  must **fail** on the fix's parent, or say in its header why it cannot.
  Name a new file after the behaviour it tests (`stack-bar.serial.test.ts`)
  and each test `area: what happens`; the issue, if any, goes in its header.
- **Known failures stay in the suite.** A scenario that reproduces an open
  bug is kept, named after the behaviour it shows and marked with `node:test`'s
  `todo` option (`{ todo: "known failure, tracked by #NN" }`): it runs and
  reports `⚠` / `# TODO` with its result, without failing the run. The PR
  that fixes the bug removes the `todo`, which turns the scenario into its
  regression test.

Everything the scenarios cannot drive is checked by hand in a nested GNOME
Shell session, by the user or with them: `docs/debugging.md` has the commands
and the logging gotchas (debug lines need `G_MESSAGES_DEBUG`, and
`PARQUET_LOG_LEVEL` outranks the `log-level` key).

### Running a session yourself (Claude)

Claude may start its own sandboxed test session, drive it with a virtual
keyboard and pointer, read its log and take screenshots, without asking the
user. Always go through `scripts/test-session.sh`; **read `docs/sandbox.md`
before using it** (commands, frame tracing and recording, and the gotchas).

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
- **Widening the sandbox needs approval.** Two widenings are approved,
  `start ... screencast` and `start ... flatpak`; `docs/sandbox.md` says what
  each allows. Network access, an app's profile or a new bus service need the
  user's approval first.
- **Screenshots and logs leave the machine** as part of the conversation.
  The isolated session shows the default wallpaper and none of the user's
  extensions, so they carry little personal data, but don't capture anything
  that isn't the test session.

## Reviewing a PR

Follow `docs/reviewing.md` when asked to review a PR: what to read, what to
look for in this codebase, and how to post the review (GitHub refuses
self-review, so it goes in as a comment).
