// SPDX-License-Identifier: GPL-3.0-or-later

// The "Pick a Window…" row: asks the extension for a pick, and keeps the
// preferences out of the way until it is over.

import Adw from "gi://Adw";
import Gio from "gi://Gio";
import GLib from "gi://GLib";

import { Logger } from "../model/Logger.js";
import {
  PICK_BUS_NAME,
  PICK_INTERFACE,
  PICK_METHOD,
  PICK_PATH,
  PICK_SIGNAL,
} from "../model/PickInterface.js";
import { _ } from "./i18n.js";
import type { PrefsContext } from "./rows.js";

// How long the shell has to answer before the preferences give up on it.
const ANSWER_WITHIN_MS = 5000;

export function pickGroup(ctx: PrefsContext): Adw.PreferencesGroup {
  const group = new Adw.PreferencesGroup();
  const row = new Adw.ButtonRow({ title: _("Pick a Window…") });
  let picking = false;
  row.connect("activated", () => {
    if (picking) return;
    picking = true;
    pick(ctx, () => (picking = false));
  });
  group.add(row);
  return group;
}

// Hides the window once the pick has started, and presents it again when the
// pick ends or the shell is gone. A pick that does not start leaves it where
// it is, and says so.
function pick(ctx: PrefsContext, finished: () => void): void {
  const bus = Gio.DBus.session;
  let over = false;
  // Stops listening. False if that was done already.
  const release = (): boolean => {
    if (over) return false;
    over = true;
    bus.signal_unsubscribe(signal);
    Gio.bus_unwatch_name(watch);
    ctx.window.disconnect(closing);
    finished();
    return true;
  };
  const finish = (problem?: string): void => {
    if (!release()) return;
    if (!ctx.window.visible) ctx.window.present();
    if (problem) ctx.toast(problem);
  };
  // Closed before the answer: there is nothing to bring back.
  const closing = ctx.window.connect("close-request", () => {
    release();
    return false;
  });
  const unreachable = (): void => finish(_("Parquet did not answer. Check that it is turned on."));
  // Before the call: the pick may end before its answer is read.
  const signal = bus.signal_subscribe(
    PICK_BUS_NAME,
    PICK_INTERFACE,
    PICK_SIGNAL,
    PICK_PATH,
    null,
    Gio.DBusSignalFlags.NONE,
    () => finish(),
  );
  const watch = Gio.bus_watch_name_on_connection(
    bus,
    PICK_BUS_NAME,
    Gio.BusNameWatcherFlags.NONE,
    null,
    unreachable,
  );
  bus.call(
    PICK_BUS_NAME,
    PICK_PATH,
    PICK_INTERFACE,
    PICK_METHOD,
    null,
    new GLib.VariantType("(b)"),
    Gio.DBusCallFlags.NONE,
    ANSWER_WITHIN_MS,
    null,
    (_bus, result) => {
      let started: boolean;
      try {
        [started] = bus.call_finish(result).deepUnpack() as [boolean];
      } catch (e) {
        new Logger("Preferences").warn("could not start a pick: %s", String(e));
        unreachable();
        return;
      }
      if (!started) finish(_("A window cannot be picked right now."));
      else if (!over) ctx.window.set_visible(false);
    },
  );
}
