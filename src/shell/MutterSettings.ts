// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from "gi://Gio";

import { Logger } from "../model/Logger.js";
import {
  MUTTER_KEYS,
  type MutterKey,
  type MutterValues,
  planRestore,
  planTurnOff,
  type UserValue,
} from "../model/MutterSettings.js";
import type { Settings } from "./Settings.js";

// The only writer of org.gnome.mutter's auto-maximize and edge-tiling. What
// they held is kept in Parquet's own settings, since a logout runs no
// disable() to give them back.

const log = new Logger("MutterSettings");

export function turnOffMutterPlacement(settings: Settings): void {
  const mutter = new Gio.Settings({ schema_id: "org.gnome.mutter" });
  const { saved, off } = planTurnOff(settings.savedMutterValues, read(mutter));
  if (off.length === 0) return;
  // Saved first: a shell that dies in between must not lose the old values.
  settings.savedMutterValues = saved;
  for (const key of off) write(mutter, key, false);
  log.info("turned off %s", off.join(", "));
}

export function restoreMutterPlacement(settings: Settings): void {
  const mutter = new Gio.Settings({ schema_id: "org.gnome.mutter" });
  for (const { key, value } of planRestore(settings.savedMutterValues, read(mutter))) {
    write(mutter, key, value);
    log.info("restored %s", key);
  }
  // The next time Parquet is turned on, it takes the values as they are then.
  settings.savedMutterValues = {};
}

function read(mutter: Gio.Settings): MutterValues {
  const entries = MUTTER_KEYS.map((key) => [
    key,
    {
      value: (mutter.get_user_value(key)?.get_boolean() ?? null) satisfies UserValue,
      writable: mutter.is_writable(key),
    },
  ]);
  return Object.fromEntries(entries) as MutterValues;
}

function write(mutter: Gio.Settings, key: MutterKey, value: UserValue): void {
  if (value === null) mutter.reset(key);
  else mutter.set_boolean(key, value);
}
