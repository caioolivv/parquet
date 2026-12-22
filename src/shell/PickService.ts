// SPDX-License-Identifier: GPL-3.0-or-later

// The extension's D-Bus object, through which the preferences ask for a
// window pick and hear that it ended. See model/PickInterface.ts.

import Gio from "gi://Gio";
import GLib from "gi://GLib";

import { Logger } from "../model/Logger.js";
import { PICK_METHOD, PICK_PATH, PICK_SIGNAL, PICK_XML } from "../model/PickInterface.js";

export class PickService {
  private readonly log = new Logger("PickService");
  private object: Gio.DBusExportedObject | null = null;

  // `pick` starts a pick, or returns false if none may start now.
  constructor(private readonly pick: () => boolean) {}

  start(): void {
    const object = Gio.DBusExportedObject.wrapJSObject(PICK_XML, {
      [PICK_METHOD]: (): boolean => {
        const started = this.pick();
        this.log.debug("asked for a pick: %s", started ? "started" : "refused");
        return started;
      },
    });
    try {
      object.export(Gio.DBus.session, PICK_PATH);
    } catch (e) {
      this.log.warn("could not export the pick interface: %s", String(e));
      return;
    }
    this.object = object;
  }

  // Tells callers that the pick is over.
  ended(): void {
    this.object?.emit_signal(PICK_SIGNAL, new GLib.Variant("()", []));
  }

  destroy(): void {
    this.object?.unexport();
    this.object = null;
  }
}
