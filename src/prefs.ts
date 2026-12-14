// SPDX-License-Identifier: GPL-3.0-or-later

// The preferences window (PR-21), opened by GNOME's Extensions app in its own
// process. Every control writes its key at once, and the extension follows
// the key live.

import type { AdwPreferencesWindow } from "gi://Adw";
import { ExtensionPreferences } from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";
import { appearancePage } from "./prefs/AppearancePage.js";
import { blacklistPage } from "./prefs/BlacklistPage.js";
import { generalPage } from "./prefs/GeneralPage.js";
import { keybindingsPage } from "./prefs/KeybindingsPage.js";
import { modesPage } from "./prefs/ModesPage.js";
import { makeContext } from "./prefs/rows.js";
import { showWelcome } from "./prefs/Welcome.js";

export default class ParquetPreferences extends ExtensionPreferences {
  fillPreferencesWindow(window: AdwPreferencesWindow): void {
    const ctx = makeContext(this.getSettings(), window, this.path);
    window.search_enabled = true;
    // Wide enough for every page's tab to show its whole title, five of them
    // in the longest translation; the height is libadwaita's default.
    window.set_default_size(1040, 576);
    window.add(generalPage(ctx, this.metadata));
    window.add(keybindingsPage(ctx));
    window.add(appearancePage(ctx));
    window.add(blacklistPage(ctx));
    window.add(modesPage(ctx));
    // The welcome slides, once, the first time the window opens.
    if (!ctx.settings.get_boolean("welcome-shown")) {
      const id = window.connect("map", () => {
        window.disconnect(id);
        ctx.settings.set_boolean("welcome-shown", true);
        showWelcome(ctx);
      });
    }
  }
}
