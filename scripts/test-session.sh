#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Isolated, headless GNOME Shell for testing the extension without touching the
# user's desktop. See docs/sandbox.md, and the safety rules in CLAUDE.md.
#
#   test-session.sh start <dir> [n] [flatpak] [screencast] [size=WxH[@R],...]
#                                        run the session with n monitors (default
#                                        1, at most 4; blocks; background it;
#                                        "ready" once the extension is active);
#                                        flatpak: let `app` run Flatpak apps;
#                                        screencast: allow `rec`;
#                                        size: each monitor's resolution and,
#                                        optionally, refresh rate, by connector
#                                        (default 1920x1080@60 each)
#   test-session.sh app   <dir> <name>   launch an allowlisted app (spotify,
#                                        firefox, firefox-profile, blackbox,
#                                        xeyes, glxgears)
#   test-session.sh eval  <dir> '<js>'   Shell Eval inside the test session
#   test-session.sh bridge <dir>         Shell Eval over one kept-open connection,
#                                        for the scenario harness (eval-bridge.js)
#   test-session.sh shot  <dir> <png>    screenshot of the test session
#   test-session.sh keys  <dir> <key>... press a chord, e.g. Super_L Shift_L h
#   test-session.sh spawn <dir> [args]   scripts/spawn-windows.js in the session
#                                        (--stepped: spawn-stepped.js)
#   test-session.sh rec   <dir> start <name> | stop
#                                        record the screen with GNOME's own
#                                        screencast (needs `start ... screencast`)
#   test-session.sh trace <dir> start    record, every painted frame, where each
#                                        window (and snapshot clone) is drawn
#   test-session.sh trace <dir> stop <file>
#                                        stop and write the trace to <file>
#
# <dir> must be an absolute path to a private directory. It receives the bus
# socket, the Wayland socket, the log and any screenshot.
#
# The shell runs inside a bwrap sandbox (unprivileged user namespaces, no root
# needed), so code run through Eval, which has the shell's privileges, cannot
# reach the user's files or services:
#   - Home is an empty tmpfs; only the packed build (build/pack/<uuid>) is mounted, read-only,
#     where the shell looks for an installed extension.
#     /usr, /etc and /sys are read-only. No network (--unshare-all).
#   - No access to the user's session bus, audio server, Docker socket or real
#     system bus. The shell refuses to start without a system bus, so it gets
#     an empty private one: logind, NetworkManager, BlueZ etc. are unreachable,
#     not merely polkit-protected. The cost: screen lock is unavailable and
#     anything else needing those services behaves differently; test those in
#     a visible nested session instead. Neither bus can start services from
#     /usr beyond a short allowlist (see inner.sh below).
#   - The environment is cleared; only what the shell needs is passed in.
#   - GSETTINGS_BACKEND=memory: settings live in memory only, so the user's
#     other extensions do not load and tests see schema-default keybindings.
#   - The GPU render node is shared, so rendering and animation timing match a
#     real session.
# And on the client side, where <dir> must be treated as written by the
# sandbox (it is bound read-write at /out, so Eval'd code can change it):
#   - Every call goes to the sandbox's bus by --address. The address is built
#     from <dir>, never read from a file the sandbox could rewrite, so a
#     mistake cannot fall back to the user's real session bus.
#   - The bus and Wayland sockets are refused if they are symlinks: from inside
#     the sandbox, a symlink could point the host's next call at the user's
#     real session bus or display.
#   - Every eval/keys/shot/spawn call first checks that the shell it reached
#     is the test one. `bridge` checks it once, when its connection opens:
#     an open connection stays with its peer, so a socket swapped afterwards
#     cannot redirect the calls that follow. It never reconnects.
#   - Key names passed to keys are checked against [A-Za-z0-9_] before being
#     put into the JS they are sent as.
#   - --unsafe-mode is what allows Eval and Screenshot; it applies only to this
#     shell. Never enable unsafe mode in the user's real session for this.
set -eu

DISPLAY_NAME=parquet-test
UUID=parquet@caioolivv.github.io
HERE="$(cd "$(dirname "$0")" && pwd)"

cmd="${1:-}"; dir="${2:-}"
[ -n "$cmd" ] && [ -n "$dir" ] || { sed -n '5,29p' "$0" >&2; exit 2; }
case "$dir" in /*) ;; *) echo "dir must be absolute: $dir" >&2; exit 2 ;; esac
shift 2

ADDR="unix:path=$dir/bus.sock"

# A real socket, not a symlink the sandbox planted (see the header).
is_socket() { [ -S "$1" ] && [ ! -L "$1" ]; }

raw_eval() {
  gdbus call --address "$ADDR" --dest org.gnome.Shell --object-path /org/gnome/Shell \
    --method org.gnome.Shell.Eval "$1"
}

guard() {
  out=$(raw_eval 'imports.gi.GLib.getenv("WAYLAND_DISPLAY")')
  [ "$out" = "(true, '\"$DISPLAY_NAME\"')" ] || {
    echo "refusing: Eval reached something other than the test session ($out)" >&2; exit 1; }
}

[ "$cmd" = start ] || is_socket "$dir/bus.sock" || {
  echo "no test session bus in $dir (not started, or not a plain socket)" >&2; exit 1; }

case "$cmd" in
start)
  monitors="${1:-1}"
  case "$monitors" in [1-4]) ;; *) echo "monitors must be 1-4: $monitors" >&2; exit 2 ;; esac
  # Opt-in: the user's Flatpak installation (apps and runtimes), read-only, so
  # `app` can run a real client inside the sandbox. Its permission store (db/)
  # is hidden behind an empty tmpfs. App *data* (~/.var/app) is never bound:
  # apps start with a fresh, logged-out profile in the tmpfs home.
  #
  # Opt-in: screencast. Runs a PipeWire daemon and WirePlumber inside the
  # sandbox, with their sockets in the sandbox's own runtime dir, and lets the
  # session bus start the shell's screencast service. Nothing new is bound:
  # PipeWire sees no sound devices (no /dev/snd) and no camera, and reaches
  # neither the user's PipeWire nor the real system bus. The recording is
  # written under <dir>.
  #
  # size=WxH[@R],...: monitor resolutions and refresh rates (Hz), for
  # connectors Meta-0, Meta-1, ... in order; any monitor not given one is
  # 1920x1080 at 60Hz. Mutter's default layout
  # makes the largest monitor primary and puts it leftmost, so it can end up
  # as monitor 0 whatever its place in the list. Each size is checked here,
  # before it reaches the sandbox, to be plain numbers.
  [ $# -gt 0 ] && shift
  screencast=0
  binds=""
  sizes=""
  for opt in "$@"; do
    case "$opt" in
    flatpak) binds=flatpak ;;
    screencast) screencast=1 ;;
    size=*)
      # Checked whole, before it is split, so the check and inner.sh see the
      # same string: digits, 'x', '@' and commas only, nothing a shell expands.
      printf '%s' "${opt#size=}" \
        | grep -Eqx '[1-9][0-9]{2,3}x[1-9][0-9]{2,3}(@[1-9][0-9]{1,2})?(,[1-9][0-9]{2,3}x[1-9][0-9]{2,3}(@[1-9][0-9]{1,2})?)*' || {
        echo "size must be WxH[@R][,WxH[@R]...], sides 100-9999, R 10-999: ${opt#size=}" >&2; exit 2; }
      sizes=$(printf '%s' "${opt#size=}" | tr ',' ' ')
      n=$(printf '%s\n' "${opt#size=}" | tr ',' '\n' | wc -l)
      [ "$n" -le "$monitors" ] || { echo "more sizes ($n) than monitors ($monitors)" >&2; exit 2; } ;;
    *) echo "unknown start option: $opt" >&2; exit 2 ;;
    esac
  done
  set --
  if [ "$binds" = flatpak ]; then
    fp="$HOME/.local/share/flatpak"
    [ -d "$fp" ] || { echo "no Flatpak installation at $fp" >&2; exit 1; }
    set -- --ro-bind "$fp" "$fp" --tmpfs "$fp/db"
  fi
  if [ $screencast = 1 ]; then
    command -v pipewire >/dev/null && command -v wireplumber >/dev/null || {
      echo "screencast needs pipewire and wireplumber" >&2; exit 1; }
  fi
  command -v bwrap >/dev/null || { echo "bwrap is required" >&2; exit 1; }
  # The packed build of this checkout, not the user's installed copy, so a run
  # tests the code it sits in and never depends on what the real session has.
  ext="$HERE/../build/pack/$UUID"
  [ -f "$ext/metadata.json" ] || { echo "no packed build at $ext; run ./scripts/pack.sh" >&2; exit 1; }
  ext="$(cd "$ext" && pwd)"
  mkdir -p "$dir/run"; chmod 700 "$dir" "$dir/run"
  rm -f "$dir/bus.sock" "$dir/run/$DISPLAY_NAME"*
  # Runs inside the sandbox, where <dir> is /out. stdbuf: GLib writes debug
  # lines to stdout, which is block-buffered into a file, and a killed session
  # would lose its last lines.
  cat > "$dir/inner.sh" <<'EOF'
#!/bin/sh
set -e
# Both buses run from a minimal config instead of the stock session.conf,
# whose <standard_session_servicedirs/> lets any client start any service
# installed under /usr (the GTK file chooser, for instance, starts every
# cloud-provider client it finds). Only an allowlist can be activated:
#   org.a11y.Bus                  accessibility bus that GTK and the shell expect
#   org.gnome.Shell.Notifications part of the shell itself
#   org.gnome.Shell.Extensions    likewise; `start` enables the extension
#                                 through it
#   org.freedesktop.Flatpak       session helper used by `flatpak run` (`app`)
#   org.gnome.Shell.Screencast    the shell's recorder, only with `screencast`
# The stand-in system bus can activate nothing.
mkdir -p /tmp/dbus/services /tmp/dbus/none
services="org.a11y.Bus org.gnome.Shell.Notifications org.gnome.Shell.Extensions org.freedesktop.Flatpak"
if [ "$TEST_SCREENCAST" = 1 ]; then services="$services org.gnome.Shell.Screencast"; fi
for s in $services; do
  # A service that is not installed (Flatpak, say) only breaks what needs it.
  f="/usr/share/dbus-1/services/$s.service"
  if [ -e "$f" ]; then cp "$f" /tmp/dbus/services/; fi
done
bus_conf() {
  cat > "$1" <<CONF
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <keep_umask/>
  <listen>unix:path=$2</listen>
  <auth>EXTERNAL</auth>
  <servicedir>$3</servicedir>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
  <!-- The stock session.conf's limits: dbus-daemon's built-in ones are
       lower, and a heavy client could hit them in the sandbox only. -->
  <limit name="max_incoming_bytes">1000000000</limit>
  <limit name="max_incoming_unix_fds">250000000</limit>
  <limit name="max_outgoing_bytes">1000000000</limit>
  <limit name="max_outgoing_unix_fds">250000000</limit>
  <limit name="max_message_size">1000000000</limit>
  <limit name="service_start_timeout">120000</limit>
  <limit name="auth_timeout">240000</limit>
  <limit name="pending_fd_timeout">150000</limit>
  <limit name="max_completed_connections">100000</limit>
  <limit name="max_incomplete_connections">10000</limit>
  <limit name="max_connections_per_user">100000</limit>
  <limit name="max_pending_service_starts">10000</limit>
  <limit name="max_names_per_connection">50000</limit>
  <limit name="max_match_rules_per_connection">50000</limit>
  <limit name="max_replies_per_connection">50000</limit>
</busconfig>
CONF
}
bus_conf /tmp/dbus/system.conf /run/dbus/system_bus_socket /tmp/dbus/none
bus_conf /tmp/dbus/session.conf /out/bus.sock /tmp/dbus/services
dbus-daemon --config-file=/tmp/dbus/system.conf --fork --nopidfile
dbus-daemon --config-file=/tmp/dbus/session.conf --fork --nopidfile
export DBUS_SESSION_BUS_ADDRESS=unix:path=/out/bus.sock
if [ "$TEST_SCREENCAST" = 1 ]; then
  # Mutter publishes the screen as a PipeWire stream; the recorder links to it
  # through WirePlumber. Both die with the sandbox.
  pipewire > /out/pipewire.log 2>&1 &
  sleep 0.5
  wireplumber >> /out/pipewire.log 2>&1 &
fi
set --
i=0
for sz in $TEST_SIZES; do set -- "$@" --virtual-monitor "$sz"; i=$((i + 1)); done
while [ $i -lt "$TEST_MONITORS" ]; do set -- "$@" --virtual-monitor 1920x1080; i=$((i + 1)); done
exec stdbuf -oL -eL gnome-shell --headless --wayland --unsafe-mode --force-animations \
  "$@" --wayland-display "$TEST_DISPLAY"
EOF
  chmod 700 "$dir/inner.sh"
  uid=$(id -u)
  # TEST_LOG_LEVEL sets the extension's log level (default debug); `info`
  # measures timing without the cost of debug logging.
  case "${TEST_LOG_LEVEL:-debug}" in debug|info|warn|error) ;; *) echo "TEST_LOG_LEVEL must be debug, info, warn or error" >&2; exit 2 ;; esac
  bwrap --unshare-all --die-with-parent --new-session --clearenv \
    --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib /lib64 \
    --symlink usr/bin /bin --symlink usr/bin /sbin \
    --ro-bind /etc /etc --ro-bind /sys /sys --ro-bind-try /run/udev /run/udev \
    --proc /proc --dev /dev --dev-bind /dev/dri /dev/dri \
    --tmpfs /tmp --tmpfs /home --dir "$HOME" --dir /run/dbus \
    --ro-bind "$ext" "$HOME/.local/share/gnome-shell/extensions/$UUID" "$@" \
    --bind "$dir" /out --bind "$dir/run" "/run/user/$uid" \
    --setenv PATH /usr/bin --setenv HOME "$HOME" --setenv XDG_RUNTIME_DIR "/run/user/$uid" \
    --setenv LANG "${LANG:-C.UTF-8}" --setenv TEST_DISPLAY "$DISPLAY_NAME" --setenv TEST_MONITORS "$monitors" --setenv TEST_SIZES "$sizes" --setenv TEST_SCREENCAST "$screencast" \
    --setenv GSETTINGS_BACKEND memory --setenv G_MESSAGES_DEBUG all \
    --setenv PARQUET_LOG_LEVEL "${TEST_LOG_LEVEL:-debug}" \
    /out/inner.sh > "$dir/session.log" 2>&1 &
  pid=$!
  # With SCENARIO_TIMING set, each wait below reports on stderr how long after
  # this point it ended.
  t0=$(date +%s%3N)
  mark() {
    [ -z "${SCENARIO_TIMING:-}" ] || echo "timing: $1 $(($(date +%s%3N) - t0))" >&2
  }
  # TEST_SESSION_START_TIMEOUT (seconds, default 30) bounds each of the waits
  # below, for a slow machine: for the bus, for the extension, and for the
  # shell's normal action mode. Each also stops early if the shell has died.
  timeout="${TEST_SESSION_START_TIMEOUT:-30}"
  case "$timeout" in ''|*[!0-9]*) echo "TEST_SESSION_START_TIMEOUT must be whole seconds" >&2; kill $pid; exit 2 ;; esac
  # Polled every 50ms: each half-second step cost every scenario up to that
  # long.
  tries=$((timeout * 20))
  i=0
  until is_socket "$dir/bus.sock" && raw_eval '1' >/dev/null 2>&1; do
    i=$((i + 1))
    [ $i -lt $tries ] && kill -0 $pid 2>/dev/null || {
      echo "session did not come up; see $dir/session.log" >&2; kill $pid 2>/dev/null; exit 1; }
    sleep 0.05
  done
  mark bus
  guard
  # GNOME's startup animation, 500ms and more, is of no interest here: the
  # shell's own factor hurries it, until it is over, below.
  raw_eval 'imports.gi.St.Settings.get().slow_down_factor = 0.01; 0' >/dev/null
  gdbus call --address "$ADDR" --dest org.gnome.Shell.Extensions \
    --object-path /org/gnome/Shell/Extensions \
    --method org.gnome.Shell.Extensions.EnableExtension "$UUID" >/dev/null
  # EnableExtension answers before the extension has loaded, and succeeds even
  # when it then fails to (a shell-version mismatch, an exception in enable()).
  # Wait for state 1 (ACTIVE); report the extension's own error otherwise.
  i=0
  until [ "$(raw_eval "Main.extensionManager.lookup('$UUID')?.state")" = "(true, '1')" ]; do
    i=$((i + 1))
    kill -0 $pid 2>/dev/null || {
      echo "the shell exited while the extension loaded; see $dir/session.log" >&2; exit 1; }
    [ $i -lt $tries ] || {
      echo "extension did not load: $(raw_eval "const e = Main.extensionManager.lookup('$UUID'); e ? 'state ' + e.state + ': ' + e.error : 'not found'")" >&2
      kill $pid; exit 1; }
    sleep 0.05
  done
  mark extension
  # The shell ignores every keybinding of ours (Shell.ActionMode.NORMAL) until
  # its startup animation ends: Main.actionMode stays NONE until the layout
  # manager emits startup-complete. The extension can be active before that,
  # and a chord sent in between did nothing (about 1 session in 8: the "lost
  # first chord" of scenarios that sent keys at once). Startup
  # then shows the overview (OVERVIEW mode), so hide it on every pass until
  # the mode is NORMAL.
  i=0
  until [ "$(raw_eval "Main.overview.hide();
      Main.actionMode === imports.gi.Shell.ActionMode.NORMAL")" = "(true, 'true')" ]; do
    i=$((i + 1))
    kill -0 $pid 2>/dev/null || {
      echo "the shell exited during its startup; see $dir/session.log" >&2; exit 1; }
    [ $i -lt $tries ] || {
      echo "shell never reached its normal action mode: $(raw_eval 'Main.actionMode')" >&2
      kill $pid; exit 1; }
    sleep 0.05
  done
  [ "$(raw_eval 'const t = imports.gi.St.Settings.get(); t.slow_down_factor = 1; t.slow_down_factor')" = "(true, '1')" ] || {
    echo "could not restore the shell's animation speed" >&2; kill $pid; exit 1; }
  mark normal
  echo "ready: $dir (pid $pid)"
  # Killing this script kills the sandbox with it (--die-with-parent).
  wait $pid
  ;;
eval)
  guard; raw_eval "$1"
  ;;
bridge)
  # The address is built here from <dir>, and the bus socket was refused above
  # if it is a symlink. The check of which shell answers is eval-bridge.js's.
  exec env DBUS_SESSION_BUS_ADDRESS="$ADDR" gjs -m "$HERE/eval-bridge.js" "$ADDR" "$DISPLAY_NAME"
  ;;
app)
  # Started by the shell itself, so the client runs inside the sandbox and
  # reaches only the sandbox's own Wayland and Xwayland displays (DISPLAY=:0
  # there is the test Xwayland, not the user's). An allowlist, never a command
  # line: the argv is fixed here. Output goes to <dir>/app-<name>.log.
  case "${1:-}" in
  spotify) argv='["flatpak", "run", "com.spotify.Client"]' ;;
  # System packages, already visible through the read-only /usr. Both start
  # with an empty profile in the tmpfs home and have no network. Launching
  # either again while it runs opens a second window in the same process.
  # Black Box's terminal runs a shell, which stays inside the sandbox.
  firefox) argv='["firefox"]' ;;
  # The same, with the profile copied to <dir>/firefox-profile beforehand
  # (by the caller, on the host): a user's theme and extensions change how
  # Firefox draws. Copy only what does, never credentials or site data.
  firefox-profile) argv='["firefox", "--no-remote", "--profile", "/out/firefox-profile"]' ;;
  blackbox) argv='["blackbox-terminal"]' ;;
  # X11 clients, on the sandbox's Xwayland: one that takes any size, and one
  # with no WM class to name its app by.
  xeyes) argv='["xeyes", "-geometry", "400x300"]' ;;
  glxgears) argv='["glxgears"]' ;;
  *) echo "unknown app: ${1:-} (known: spotify, firefox, firefox-profile, blackbox, xeyes, glxgears)" >&2; exit 2 ;;
  esac
  guard
  raw_eval "const Gio = imports.gi.Gio;
    const l = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDERR_MERGE});
    l.set_stdout_file_path('/out/app-$1.log');
    l.spawnv($argv).get_identifier()"
  ;;
shot)
  # The shell can only write inside the sandbox, where <dir> is /out.
  case "$1" in "$dir"/*) ;; *) echo "png path must be inside $dir" >&2; exit 2 ;; esac
  guard
  gdbus call --address "$ADDR" --dest org.gnome.Shell.Screenshot \
    --object-path /org/gnome/Shell/Screenshot \
    --method org.gnome.Shell.Screenshot.Screenshot false false "/out/${1#"$dir"/}" >/dev/null
  echo "$1"
  ;;
keys)
  for k in "$@"; do
    case "$k" in ''|*[!A-Za-z0-9_]*) echo "bad key name: $k" >&2; exit 2 ;; esac
  done
  guard
  # The virtual keyboard belongs to the test compositor's own seat and cannot
  # reach the user's desktop. The seat adds a new device asynchronously, and
  # events sent before it is listed can be dropped (a lost Super turns a
  # chord into something else), so the first call waits for it.
  raw_eval "const C = imports.gi.Clutter;
    global._testKb ??= global.stage.context.get_backend().get_default_seat()
      .create_virtual_device(C.InputDeviceType.KEYBOARD_DEVICE); 1" >/dev/null
  i=0
  until [ "$(raw_eval "const C = imports.gi.Clutter;
      global.stage.context.get_backend().get_default_seat().list_devices().some(d =>
        d.get_device_type() === C.InputDeviceType.KEYBOARD_DEVICE &&
        d.get_device_name().startsWith('Virtual keyboard'))")" = "(true, 'true')" ]; do
    i=$((i + 1)); [ $i -lt 100 ] || { echo "virtual keyboard never appeared on the seat" >&2; exit 1; }
    sleep 0.05
  done
  # Keys are spaced 30ms apart: chords sent in a single instant were not
  # recognised. global._testKeysPending counts the events not yet sent, so a
  # caller can wait for 0 instead of sleeping.
  names=$(printf '"%s",' "$@")
  raw_eval "const C = imports.gi.Clutter, G = imports.gi.GLib;
    const ks = [${names%,}].map(n => C['KEY_' + n]);
    const evs = [...ks.map(k => [k, C.KeyState.PRESSED]), ...[...ks].reverse().map(k => [k, C.KeyState.RELEASED])];
    global._testKeysPending = (global._testKeysPending ?? 0) + evs.length;
    evs.forEach(([k, s], i) => G.timeout_add(G.PRIORITY_DEFAULT, i * 30, () => {
      global._testKb.notify_keyval(G.get_monotonic_time(), k, s);
      global._testKeysPending -= 1; return G.SOURCE_REMOVE; }));
    evs.length"
  ;;
spawn)
  # The client runs outside the sandbox and reaches the shell through the
  # Wayland socket in <dir>/run.
  is_socket "$dir/run/$DISPLAY_NAME" || {
    echo "no Wayland socket at $dir/run/$DISPLAY_NAME (or not a plain socket)" >&2; exit 1; }
  guard
  client=spawn-windows.js
  if [ "${1:-}" = --stepped ]; then client=spawn-stepped.js; shift; fi
  env -u DISPLAY DBUS_SESSION_BUS_ADDRESS="$ADDR" XDG_RUNTIME_DIR="$dir/run" \
    WAYLAND_DISPLAY=$DISPLAY_NAME GDK_BACKEND=wayland \
    gjs -m "$HERE/$client" "$@"
  ;;
rec)
  # GNOME's own screencast (what Ctrl+Shift+Alt+R records), written inside the
  # sandbox where <dir> is /out. Needs `start ... screencast`.
  #
  # The call is made by the shell itself, through Eval, not by gdbus: the
  # recorder stops as soon as the D-Bus client that started it leaves the bus
  # ("Sender has vanished"), and gdbus exits at once. Async, and the result
  # is read back by a second Eval, since a synchronous call from the shell
  # can block it. The recorder picks the container and may change the
  # extension; `start` prints the file it actually writes.
  guard
  call='const Gio = imports.gi.Gio, GLib = imports.gi.GLib;
    const rec = (method, args, type) => {
      global._testRec = { done: false };
      Gio.DBus.session.call("org.gnome.Shell.Screencast", "/org/gnome/Shell/Screencast",
        "org.gnome.Shell.Screencast", method, args, GLib.VariantType.new(type),
        Gio.DBusCallFlags.NONE, -1, null, (c, res) => {
          try { global._testRec = { done: true, out: JSON.stringify(c.call_finish(res).deepUnpack()) }; }
          catch (e) { global._testRec = { done: true, out: "error: " + e.message }; }
        });
    };'
  case "${1:-}" in
  start)
    case "${2:-}" in "$dir"/*) ;; *) echo "recording must be inside $dir" >&2; exit 2 ;; esac
    out="/out/${2#"$dir"/}"
    case "$out" in *\'*|*\\*|*\"*) echo "bad recording name: $2" >&2; exit 2 ;; esac
    raw_eval "$call rec('Screencast', new GLib.Variant('(sa{sv})', ['$out', { framerate: new GLib.Variant('i', 60) }]), '(bs)'); 1" >/dev/null
    ;;
  stop)
    raw_eval "$call rec('StopScreencast', null, '(b)'); 1" >/dev/null
    ;;
  *) echo "rec start <name> (no extension: the recorder adds one) | rec stop" >&2; exit 2 ;;
  esac
  i=0
  until res=$(raw_eval 'global._testRec.done ? global._testRec.out : ""') && [ "$res" != "(true, '\"\"')" ]; do
    i=$((i + 1)); [ $i -lt 50 ] || { echo "no answer from the recorder" >&2; exit 1; }
    sleep 0.1
  done
  echo "$res"
  case "$res" in *error*|*false*) exit 1 ;; esac
  ;;
trace)
  # A per-frame record of what is actually on screen, for single-frame faults
  # (a window drawn outside its tile for one frame, a scale that jumps) that
  # screenshots and event logs miss. On every stage paint, each window actor's
  # *transformed* extents (where it is drawn, translation and scale included;
  # "at" is where its frame is drawn within them, shadow margins excluded),
  # its opacity (times its surface container's), its Mutter frame rect and its tile in the layout model
  # ("target", where it was last asked to go) are compared with the previous
  # paint, and a line is kept only when something changed. Snapshot clones
  # (WindowTransition's St.Widget siblings in the window group) are recorded
  # too: as "c<window id>" with the window's frame when named after their
  # window ("parquet-clone:<id>"), else as "clone@<index>" (a retiring
  # snapshot, "parquet-clone-retiring:<id>", is one of those). The shell's
  # own size-change snapshot (un-maximize stretch) is recorded as "s<window
  # id>", "pending" until the shell shows it. The drag's drop preview (in
  # Main.uiGroup) is recorded as p0. Each line carries "#<paint>@<monitor>:<n>":
  # the stage paints once per view, so n counts that monitor's own paints, and
  # with more than one monitor each layer is tracked separately per monitor
  # (what changed since that monitor last painted). Windows are
  # keyed by id, not title, so two windows with the same title do not share
  # one entry; the title is printed alongside. Kept in the shell's memory,
  # capped at TRACE_MAX lines and 30s, and written out on stop. Pixels are
  # never read.
  guard
  case "${1:-}" in
  start)
    raw_eval "const G = imports.gi.GLib, Meta = imports.gi.Meta;
      if (global._testTrace) global.stage.disconnect(global._testTrace.id);
      const t0 = G.get_monotonic_time(), lines = [], last = new Map();
      let frame = 0;
      const viewFrames = new Map();
      const r2 = (t) => t.width + 'x' + t.height + '+' + t.x + '+' + t.y;
      const r = (b) => Math.round(b.get_width()) + 'x' + Math.round(b.get_height()) + '+' + Math.round(b.get_x()) + '+' + Math.round(b.get_y());
      // The monitor a stage view paints, by its origin.
      const monitorOf = (view) => {
        const l = view.layout, n = global.display.get_n_monitors();
        for (let i = 0; i < n; i++) {
          const g = global.display.get_monitor_geometry(i);
          if (g.x === l.x && g.y === l.y) return i;
        }
        return -1;
      };
      const id = global.stage.connect('after-paint', (_stage, view) => {
        frame++;
        const mon = monitorOf(view), viewFrame = (viewFrames.get(mon) ?? 0) + 1;
        viewFrames.set(mon, viewFrame);
        const paint = frame + '@' + mon + ':' + viewFrame;
        const perView = global.display.get_n_monitors() > 1 ? mon + '/' : '';
        if (lines.length > 20000 || G.get_monotonic_time() - t0 > 30e6) return;
        const ms = ((G.get_monotonic_time() - t0) / 1000).toFixed(1);
        const seen = new Set();
        // Each window's tile as the layout model has it, i.e. where it was
        // last asked to go: Mutter's frame lags that until the client commits
        // a resize. Absent on builds without debugSnapshot.
        const targets = new Map();
        try {
          const snap = Main.extensionManager.lookup('$UUID')?.stateObj?.debugSnapshot?.();
          for (const t of snap?.tiles ?? []) if (!t.excluded) targets.set(t.id, r2(t));
        } catch (e) { /* the trace must not throw from a paint handler */ }
        const note = (key, text) => {
          seen.add(perView + key);
          if (last.get(perView + key) === text) return;
          last.set(perView + key, text);
          lines.push(ms + 'ms #' + paint + ' ' + key + ': ' + text);
        };
        const preview = Main.uiGroup.get_children().find((a) => a.name === 'parquet-drag-preview');
        if (preview && preview.visible) {
          const e = preview.get_transformed_extents();
          note('p0', JSON.stringify('preview') + ' drawn ' + r(e) + ' op=' + preview.opacity + ' frame ' + r(e));
        }
        global.window_group.get_children().forEach((a, i) => {
          if (!a.visible) return;
          if (a instanceof Meta.WindowActor) {
            const w = a.meta_window, f = w.get_frame_rect(), b = w.get_buffer_rect();
            // Where the frame itself is drawn: the extents cover the buffer
            // (shadow margins included), scaled about wherever the pivot is.
            const e = a.get_transformed_extents();
            const sx = e.get_width() / Math.max(1, b.width), sy = e.get_height() / Math.max(1, b.height);
            const at = Math.round(f.width * sx) + 'x' + Math.round(f.height * sy) + '+' +
              Math.round(e.get_x() + (f.x - b.x) * sx) + '+' + Math.round(e.get_y() + (f.y - b.y) * sy);
            // Effective opacity: the actor's, times its surface container's,
            // which a spawn hold lowers while the shell fades the
            // actor itself in.
            const inner = a.get_first_child();
            const op = Math.round(a.opacity * (inner ? inner.opacity : 255) / 255);
            note('w' + w.get_id(), JSON.stringify(w.get_title() || '') +
              ' drawn ' + r(e) + ' op=' + op +
              ' scale=' + a.scale_x.toFixed(3) + ',' + a.scale_y.toFixed(3) +
              ' at ' + at +
              ' frame ' + f.width + 'x' + f.height + '+' + f.x + '+' + f.y +
              (targets.has(w.get_id()) ? ' target ' + targets.get(w.get_id()) : ''));
            // The shell's own size-change effect (windowManager.js
            // _prepareAnimationInfo): a snapshot of the old frame, parented
            // to Main.uiGroup once the effect starts easing, so it is not in
            // the window group. Recorded as s<window id>; 'pending' until it
            // is shown.
            try {
              const info = a.__animationInfo;
              if (info && info.clone) {
                const c = info.clone;
                note('s' + w.get_id(), JSON.stringify(w.get_title() || '') +
                  (c.get_parent() ? ' drawn ' + r(c.get_transformed_extents()) + ' op=' + c.opacity : ' pending') +
                  ' frame ' + f.width + 'x' + f.height + '+' + f.x + '+' + f.y +
                  (targets.has(w.get_id()) ? ' target ' + targets.get(w.get_id()) : ''));
              }
            } catch (e) { /* shell-private state; the trace must not throw from a paint handler */ }
          } else if (a.content) {
            const m = /^parquet-clone:([0-9]+)/.exec(a.name || '');
            const owner = m && global.get_window_actors().find((x) => String(x.meta_window.get_id()) === m[1]);
            if (owner) {
              const w = owner.meta_window, f = w.get_frame_rect();
              note('c' + m[1], JSON.stringify(w.get_title() || '') +
                ' drawn ' + r(a.get_transformed_extents()) + ' op=' + a.opacity +
                ' frame ' + f.width + 'x' + f.height + '+' + f.x + '+' + f.y +
                (targets.has(w.get_id()) ? ' target ' + targets.get(w.get_id()) : ''));
            } else {
              note('clone@' + i, 'drawn ' + r(a.get_transformed_extents()) + ' op=' + a.opacity);
            }
          }
        });
        for (const key of [...last.keys()]) {
          if (!key.startsWith(perView) || seen.has(key)) continue;
          last.delete(key);
          lines.push(ms + 'ms #' + paint + ' ' + key.slice(perView.length) + ': gone');
        }
      });
      global._testTrace = { id, lines };
      'tracing'"
    ;;
  stop)
    # The shell can only write inside the sandbox, where <dir> is /out.
    case "${2:-}" in "$dir"/*) ;; *) echo "trace file must be inside $dir" >&2; exit 2 ;; esac
    out="/out/${2#"$dir"/}"
    case "$out" in *\'*|*\\*) echo "bad trace file name: $2" >&2; exit 2 ;; esac
    # A newline written as an escape inside the JS would arrive as a literal
    # line break and break the string, hence fromCharCode(10).
    raw_eval "const t = global._testTrace;
      if (!t) throw new Error('no trace running');
      const nl = String.fromCharCode(10);
      imports.gi.GLib.file_set_contents('$out', t.lines.join(nl) + nl);
      global.stage.disconnect(t.id); delete global._testTrace;
      t.lines.length + ' lines'" | grep -q "^(true" || { echo "trace stop failed" >&2; exit 1; }
    echo "$2"
    ;;
  *) echo "trace start | trace stop <file>" >&2; exit 2 ;;
  esac
  ;;
*)
  sed -n '5,29p' "$0" >&2; exit 2
  ;;
esac
