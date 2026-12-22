# Reviewing a PR

### Gathering context

- `gh pr view NN`, `gh pr diff NN`, `gh pr view NN --json commits` — read the
  description *and* the diff. Never review from the description alone.
- Read the changed files in full, not just the hunks. This codebase's bugs
  live in the interaction between a changed path and an *unchanged* one
  (a new timeout vs. an existing early-`return`, a new suppression set vs. an
  existing event handler), and a hunk-only read cannot see that.
- Check the branch out in a worktree of your own (never the main checkout or
  the author's) and run `npm run type-check`. State the result in the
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
- **Coverage.** Check the PR's list of affected paths against the code: an
  interaction that reaches the change with no scenario, or a timing or
  drawing change with no slow-client run, is a finding.
- **Evidence**, for a change the user sees: extract frames from each
  recording and look at every screenshot against what the issue decided. A
  glitch in a frame, or a changed interaction with no recording, is a finding.
- **`CHANGELOG.md` and `Closes #NN`** match the code, per the Git workflow in CLAUDE.md.
- **Style**, against `docs/style.md`: comments that tell history or read like
  prompts, optional calls on Mutter methods that exist, code or settings with
  no reader, functions past about 80 lines. These are non-blocking unless the
  PR adds them on purpose; name them so the author can fix them before merge.
- **Architecture**, against `docs/architecture.md`: a class with no state of
  its own, state written by something other than its owner, an import that
  points up a layer, a component handed its owner instead of a hooks
  interface, a teardown that leaves something connected.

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
