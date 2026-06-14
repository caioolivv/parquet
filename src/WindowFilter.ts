import Meta from "gi://Meta";

import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow } from "./types.js";

const BUILTIN_BLACKLIST: string[] = [
  "xdg-desktop-portal",
  "xdg-desktop-portal-gnome",
];

export class WindowFilter {
  private readonly log = new Logger("WindowFilter");
  private readonly settings: Settings | undefined;

  constructor(settings?: Settings) {
    this.settings = settings;
  }

  shouldTile(window: MetaWindow): boolean {
    // Window-type and parentage checks come first: they are cheaper than
    // identifier string matching and reject the majority of child windows
    // (dialogs, pickers, menus, tooltips, notifications). Optional chaining +
    // fallbacks guard against Mutter builds that lack a given accessor.
    if (window.get_transient_for?.() != null) {
      this.log.debug("reject: transient (has parent)");
      return false;
    }

    if (window.is_attached_dialog?.() === true) {
      this.log.debug("reject: attached dialog");
      return false;
    }

    const windowType = window.get_window_type?.();
    if (windowType !== undefined && windowType !== Meta.WindowType.NORMAL) {
      this.log.debug("reject: non-normal window type %d", windowType);
      return false;
    }

    if (window.is_skip_taskbar?.() === true) {
      this.log.debug("reject: skip-taskbar");
      return false;
    }

    if (window.is_override_redirect?.() === true) {
      this.log.debug("reject: override-redirect");
      return false;
    }

    // Collect all available identifiers, trying each Wayland and X11 source.
    // get_sandboxed_app_id: sandboxed (Flatpak) apps
    // get_gtk_application_id: native GTK/Wayland apps
    // get_wm_class: XWayland / X11 apps
    const identifiers = [
      window.get_sandboxed_app_id?.(),
      window.get_gtk_application_id?.(),
      window.get_wm_class?.(),
    ].filter((id): id is string => id !== null && id !== undefined && id !== "");

    if (identifiers.length === 0) return true;

    for (const id of identifiers) {
      for (const entry of BUILTIN_BLACKLIST) {
        if (id.toLowerCase() === entry.toLowerCase()) {
          this.log.debug("builtin blacklist match: %s", id);
          return false;
        }
      }
    }

    for (const entry of this.settings?.blacklist ?? []) {
      for (const id of identifiers) {
        if (id.toLowerCase() === entry.toLowerCase()) {
          this.log.debug("user blacklist match '%s': %s", entry, id);
          return false;
        }
      }
    }

    return true;
  }
}
