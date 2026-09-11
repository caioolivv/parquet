# CLAUDE.md

## Git workflow

- Never commit directly to `main`. Branch first: `pr-NN-short-slug`
  (e.g. `pr-33-spawn-placement-fix`).
- One PR per ROADMAP item. Commit only when the user has explicitly approved
  the work after testing.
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
TILING_LOG_LEVEL=debug dbus-run-session -- gnome-shell --devkit --wayland 2>&1 | tee /tmp/session.log
# in another terminal:
tail -f /tmp/gnome-tiling-session.log | grep '\[tiling\]'
```

Enable inside the nested session with
`gnome-extensions enable tiling@archlinux.local`.
