// SPDX-License-Identifier: GPL-3.0-or-later

// The extension's D-Bus object, through which the preferences ask for a
// window pick and hear that it ended. See model/PickInterface.ts.

import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Shell from "gi://Shell";

import { DBusSenderChecker } from "resource:///org/gnome/shell/misc/util.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { Logger } from "../model/Logger.js";
import { PICK_METHOD, PICK_PATH, PICK_SIGNAL, PICK_XML } from "../model/PickInterface.js";
import { destroySenderChecker } from "./ShellPrivate.js";

// The bus name of the process that shows extensions' preferences
// (js/dbusServices/extensions), the only caller.
const PREFERENCES_HOST = "org.gnome.Shell.Extensions";

export class PickService {
  private readonly log = new Logger("PickService");
  private object: Gio.DBusExportedObject | null = null;
  private senders: DBusSenderChecker | null = null;

  // `pick` starts a pick, or returns false if none may start now.
  constructor(private readonly pick: () => boolean) {}

  start(): void {
    const object = Gio.DBusExportedObject.wrapJSObject(PICK_XML, {
      [`${PICK_METHOD}Async`]: (_params: unknown, invocation: Gio.DBusMethodInvocation): void => {
        void this.answer(invocation);
      },
    });
    try {
      object.export(Gio.DBus.session, PICK_PATH);
    } catch (e) {
      this.log.warn("could not export the pick interface: %s", String(e));
      return;
    }
    this.object = object;
    // As the shell limits its own pickers (PickColor, SelectArea): any
    // process on the bus could otherwise take the pointer and keyboard again
    // and again. Everyone passes while the shell is in unsafe mode.
    this.senders = new DBusSenderChecker([PREFERENCES_HOST]);
  }

  // Tells callers that the pick is over.
  ended(): void {
    this.object?.emit_signal(PICK_SIGNAL, new GLib.Variant("()", []));
  }

  destroy(): void {
    this.object?.unexport();
    this.object = null;
    if (this.senders) destroySenderChecker(this.senders);
    this.senders = null;
  }

  private async answer(invocation: Gio.DBusMethodInvocation): Promise<void> {
    const senders = this.senders;
    try {
      await senders!.checkInvocation(invocation);
    } catch (e) {
      this.log.debug("refused a pick to %s", invocation.get_sender());
      invocation.return_gerror(e as GLib.Error);
      return;
    }
    // destroy() may have run while the check waited. A pick grabs the pointer
    // and keyboard, so it starts only over the desktop or the overview, not
    // over a system dialog, the run dialog or a menu.
    const mode = Main.actionMode as Shell.ActionMode;
    const free = mode === Shell.ActionMode.NORMAL || mode === Shell.ActionMode.OVERVIEW;
    const started = senders === this.senders && free && this.pick();
    this.log.debug("asked for a pick: %s", started ? "started" : "refused");
    invocation.return_value(new GLib.Variant("(b)", [started]));
  }
}
