# Code style

Parquet is reviewed for extensions.gnome.org, whose reviewers reject
unnecessary code, inconsistent style, calls to APIs that do not exist and
comments that read like prompts. Every part of the code must be something its
developer can explain. These rules keep it that way. New and changed code
follows them, and where a rule can be checked by lint, it is.

## Comments

- A comment says what the code cannot: why it is done this way, an invariant
  it keeps, or a trap it avoids. Don't restate what the code does.
- Keep it to one to five lines. Go longer only to explain an algorithm
  (rounding in a split, how a refit chooses what to shrink).
- No history: no "used to", "previously", "since #NN" or `PR-NN`. How the code
  got here belongs in the commit message and `CHANGELOG.md`.
- Measured behaviour of Mutter or the shell (what fires when, in what order)
  goes in `docs/mutter.md`, by topic, and the code links to it in one line:
  `// See docs/mutter.md, "Window signals".`
- Write to the reader of the code, not to an assistant: no "Note that",
  "Make sure to" or "Callers must" without the reason that follows from the
  code.
- `//` comments only, in American English, as in the UI strings.

## Mutter and Shell API

- Call only what exists, in the GIR, on every GNOME version listed in
  `metadata.json`'s `shell-version`. Check `/usr/lib/mutter-NN/Meta-NN.gir`
  (or `gresource extract` for the shell's JS) before using something new.
- No optional calls (`?.()`), `typeof … === "function"` checks or fallbacks to
  older names for a method that exists on every listed version. Use `?.` only
  where a value can really be null, such as a window's title before its first
  commit, and say why in the comment.
- A shell private (an `_underscored` member) needs a reason no public API
  will do, a guard that leaves the extension working if it disappears, and a
  comment naming the shell file it mirrors. It is read only in
  `src/shell/ShellPrivate.ts`, a function per use; lint refuses one anywhere else.
- The types come from `@girs`. What it leaves out or types wrongly (a shell
  private, a signal the shell's JavaScript registers, a result the GIR
  forgets is nullable) is declared once, in `src/shell.d.ts`.

## No speculative structure

- No interface, registry or option with one implementation or no user. Write
  the direct call; abstract when a second case arrives.
- No export, setting, getter or GSettings key without a reader. When the last
  reader goes, delete it in the same PR instead of keeping it "for later".
- No leftover prototype code. A function only a test calls is dead unless
  `src/` needs it.

## Debug and test code

- Don't commit investigation tracers. Debug one in a branch, then remove it
  before the PR, or turn what it showed into a scenario.
- Scenario tests read the extension's state only through `debugSnapshot()`,
  `debugWork()` and `debugAnimations()` on the extension object. A new need
  extends one of those; it doesn't add a fourth entry point.
- Log through `Logger` only. `info` is for events a user would recognize
  (enabled, mode changed); everything per window or per frame is `debug`.
  `warn` and `error` mean something is wrong: the scenario tests fail on them.

## Classes and modules

`docs/architecture.md` gives the reasons for these rules: the layers, how a
change flows, and who owns what.

- A class owns state or resources to release, and is named after the thing
  it stands for. Computation is a function module. A class with no state is
  a function module too.
- Each piece of state has one owner, the only code that writes it. Imports
  point down the layers; only `Coordinator` imports from every layer.
- A long-lived component connects in `start()`. An object made when needed
  connects in its constructor. Either way one idempotent `destroy()` undoes
  it, and `forget(window)` drops a closed window.
- Services report through `onX(callback)`, which returns the unsubscribe. A
  component gets a narrow hooks interface, never its owner.
- No inheritance between Parquet's own classes, and no module-level mutable
  state beyond what the architecture names.

## Shape

- A function over about 80 lines needs a reason a reviewer would accept.
  Split it into named steps instead.
- A module over about 800 lines is split along a seam: a group of fields
  and the methods that alone use them.
- Logic that needs no Mutter call lives in a module with no `gi://` import,
  so it can be unit-tested under Node (see Testing in CLAUDE.md).
- Rectangles are `WorkAreaRect` (`{ x, y, width, height }`). Don't add a
  second rect type.

## Formatting and names

- Prettier formats `src/`, `test/` and `scenarios/` (`.prettierrc.json`:
  two-space indent, double quotes, trailing commas, 110 columns), and
  `npm run lint` fails on a file it would change. Run
  `npx prettier --write src test scenarios` before committing.
- Imports: `node:` built-ins (tests and scenarios), then `gi://`, then
  `resource://`, then local modules, each group sorted by path and set off by a
  blank line. A module is imported once: a type goes in as `type X` beside the
  values, and `import type` is for a module whose names are all types. Names
  inside the braces are sorted. Lint enforces all of it.
- American spelling in identifiers and comments (`center`, `color`), as in UI
  strings. British spelling lives only in `po/en_GB.po`.
- Names say what a thing is in the user's terms (tile, stack, focus mode,
  screen), as the UI and the docs do.
