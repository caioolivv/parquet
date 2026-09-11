# CLAUDE.md

## Git workflow

- Never commit directly to `main`. Branch first: `pr-NN-short-slug`
  (e.g. `pr-33-spawn-placement-fix`).
- One PR per ROADMAP item. Commit only when the user has explicitly approved
  the work after testing.
- Break each PR into logically separated commits — one per distinct defect or
  concern, each type-checking on its own so the history stays bisectable. When
  a PR fixes several bugs found across testing rounds, each bug gets its own
  commit with its own root-cause explanation; don't squash them into one
  "address review feedback" blob. Keep unrelated work (docs, tooling,
  drive-by fixes) in separate commits rather than folding it into a feature
  commit: a reviewer should be able to read the commit list and see the shape
  of the change.
- Tick the ROADMAP checkbox and add a Changelog entry in the same commit as
  the feature.
- Use the `gh` CLI for all GitHub operations — never `curl` against the API.
  `gh` is installed and authenticated.
- Open the PR with `gh pr create --base main`.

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
- `npm run type-check` — no-emit typecheck; must pass before committing
- `./scripts/install.sh` — build, compile gschema, install to
  `~/.local/share/gnome-shell/extensions/tiling@archlinux.local`

## Testing

There is no automated test suite in this repo yet. Verify changes manually in
a nested GNOME Shell session:

```bash
npm run type-check && ./scripts/install.sh

G_MESSAGES_DEBUG=all GNOME_TILING_LOG_LEVEL=debug \
  dbus-run-session -- gnome-shell --devkit --wayland 2>&1 \
  | tee /tmp/gnome-tiling-session.log
# in another terminal:
tail -f /tmp/gnome-tiling-session.log | grep '\[gnome-tiling\]'
```

`GNOME_TILING_LOG_LEVEL` outranks the `log-level` GSettings key for the whole
session. To change the level without the env var (e.g. in your real session),
set the key instead — on the host, *before* launching:

```bash
gsettings --schemadir ~/.local/share/gnome-shell/extensions/tiling@archlinux.local/schemas \
  set org.gnome.shell.extensions.tiling log-level debug
```

Enable inside the nested session with
`gnome-extensions enable tiling@archlinux.local`.

### Logging gotchas

Each of these silently produces **no output at all** rather than an error, so
check them before concluding the code isn't logging:

- **Grep for `\[gnome-tiling\]`, not `\[tiling\]`.** `Logger` prefixes every
  line with `[gnome-tiling][Subsystem]` (`src/Logger.ts`), which does not
  contain the substring `[tiling]`.
- **The env var wins over the GSettings key, by design.** `Logger` reads
  `GNOME_TILING_LOG_LEVEL` once at module load and pins the level for the
  session, so `Settings` cannot reset it to the key's value on `enable()`.
  If you set the key and nothing changes, check whether the variable is
  exported — `Settings` logs an `info` line saying the key was ignored. An
  unrecognized value in the variable logs a warning and falls back to the key.
- **`G_MESSAGES_DEBUG=all` is required for `debug()` lines.** `Logger.debug`
  uses `console.debug`, which GJS maps to `G_LOG_LEVEL_DEBUG`; GLib's default
  writer drops that level unless the domain is named. `info()` uses
  `console.log` (MESSAGE level) and is never filtered — so seeing info lines
  but no debug lines points here.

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
- **ROADMAP and Changelog** match the code, per the Git workflow above.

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
