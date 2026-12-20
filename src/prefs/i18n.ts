// SPDX-License-Identifier: GPL-3.0-or-later

// The preferences' translations, in the extension's gettext domain. Call
// them while the window is built, never at module load.

export { gettext as _, ngettext } from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";
export { fmt, N_ } from "../model/Format.js";
