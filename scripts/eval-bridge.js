// SPDX-License-Identifier: GPL-3.0-or-later
// Shell Eval for the scenario harness over one kept-open connection to the test
// session's bus (PR-69), instead of a shell script and two gdbus processes for
// every read. Run only through `test-session.sh bridge <dir>`, which builds the
// address from <dir> and refuses a symlinked socket.
//
// The WAYLAND_DISPLAY check that `eval` makes before every call is made here
// once, when the connection opens. That is as strong: an open connection stays
// with the peer it was made to, whatever the sandbox does to the socket file
// afterwards. The connection is never re-opened; when it closes, this exits.
//
// Protocol: "ready" once checked, then one JSON object per line each way.
// In: {"id": n, "code": "..."}. Out: {"id": n, "ok": bool, "text": "..."} (what
// Eval returned), or {"id": n, "error": "..."} when the call itself failed.

import Gio from "gi://Gio";
import GioUnix from "gi://GioUnix";
import GLib from "gi://GLib";
import System from "system";

const [address, display] = ARGV;
const loop = new GLib.MainLoop(null, false);

const connection = Gio.DBusConnection.new_for_address_sync(
  address,
  Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
  null,
  null,
);
connection.set_exit_on_close(false);
connection.connect("closed", () => System.exit(1));

const params = (code) => new GLib.Variant("(s)", [code]);
const replyType = new GLib.VariantType("(bs)");
const CALL = ["org.gnome.Shell", "/org/gnome/Shell", "org.gnome.Shell", "Eval"];
const TIMEOUT_MS = 15000;

const [guardOk, guardText] = connection.call_sync(
  ...CALL, params('imports.gi.GLib.getenv("WAYLAND_DISPLAY")'), replyType,
  Gio.DBusCallFlags.NONE, TIMEOUT_MS, null,
).deepUnpack();
if (!guardOk || guardText !== JSON.stringify(display)) {
  printerr(`refusing: Eval reached something other than the test session (${guardOk} ${guardText})`);
  System.exit(1);
}

const send = (message) => print(JSON.stringify(message));

function evaluate(id, code) {
  connection.call(
    ...CALL, params(code), replyType, Gio.DBusCallFlags.NONE, TIMEOUT_MS, null,
    (source, result) => {
      try {
        const [ok, text] = source.call_finish(result).deepUnpack();
        send({ id, ok, text });
      } catch (e) {
        send({ id, error: String(e.message ?? e) });
      }
    },
  );
}

const input = new Gio.DataInputStream({
  base_stream: new GioUnix.InputStream({ fd: 0, close_fd: false }),
});
const decoder = new TextDecoder();

function readNext() {
  input.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
    const [line] = stream.read_line_finish(result);
    if (line === null) {
      // The harness closed our stdin.
      loop.quit();
      return;
    }
    const { id, code } = JSON.parse(decoder.decode(line));
    evaluate(id, code);
    readNext();
  });
}

send("ready");
readNext();
loop.run();
