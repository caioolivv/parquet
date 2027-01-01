// SPDX-License-Identifier: GPL-3.0-or-later

import { type Session } from "./session.js";

const MUTTER = `new imports.gi.Gio.Settings({ schema_id: "org.gnome.mutter" })`;

// In the sandbox's own settings, which live in the shell's memory. With
// Parquet on, this is the user turning back on what it turned off.
export async function setMutterSetting(s: Session, key: string, value: boolean): Promise<void> {
  await s.eval(`${MUTTER}.set_boolean("${key}", ${value}); 0`);
}

// As the user has it: null when not set.
export function mutterUserValue(s: Session, key: string): Promise<boolean | null> {
  return s.eval<boolean | null>(`${MUTTER}.get_user_value("${key}")?.get_boolean() ?? null`);
}
