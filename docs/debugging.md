# Testing by hand and reading logs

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

## Logging gotchas

Each of these silently produces **no output at all** rather than an error, so
check them before concluding the code isn't logging:

- **Grep for `\[parquet\]`.** `Logger` prefixes every line with
  `[parquet][Subsystem]` (`src/model/Logger.ts`).
- **The env var wins over the GSettings key, by design.** `Logger` reads
  `PARQUET_LOG_LEVEL` at each `enable()` and pins the level for the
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
