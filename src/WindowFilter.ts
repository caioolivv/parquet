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

    const identifiers = identifiersOf(window);
    if (identifiers.length === 0) return true;

    const builtin = matchIn(identifiers, BUILTIN_BLACKLIST);
    if (builtin) {
      this.log.debug("builtin blacklist match: %s", builtin);
      return false;
    }

    const user = matchIn(identifiers, this.settings?.blacklist ?? []);
    if (user) {
      this.log.debug("user blacklist match: %s", user);
      return false;
    }

    return true;
  }

  // Whether this window should start out floating rather than tiled. Unlike
  // the blacklist, these windows are fully managed: they are tracked, they can
  // be un-floated onto the layout with the float keybinding, and they re-tile
  // like anything else. The blacklist is "never manage"; this is "manage, but
  // do not tile it to begin with".
  //
  // Only consulted when the window is first added, so adding an entry does not
  // yank open windows out of the layout.
  shouldFloatByDefault(window: MetaWindow): boolean {
    const identifiers = identifiersOf(window);
    if (identifiers.length === 0) return false;

    const match = matchIn(identifiers, this.settings?.floatList ?? []);
    if (match) {
      this.log.debug("float-by-default match: %s", match);
      return true;
    }
    return false;
  }
}

// All available identifiers for a window, trying each Wayland and X11 source.
// get_sandboxed_app_id: sandboxed (Flatpak) apps
// get_gtk_application_id: native GTK/Wayland apps
// get_wm_class: XWayland / X11 apps
function identifiersOf(window: MetaWindow): string[] {
  return [
    window.get_sandboxed_app_id?.(),
    window.get_gtk_application_id?.(),
    window.get_wm_class?.(),
  ].filter((id): id is string => id !== null && id !== undefined && id !== "");
}

// The matching identifier, or null. Literal and case-insensitive, not a
// pattern match — see PR-04.
function matchIn(identifiers: string[], entries: string[]): string | null {
  for (const entry of entries) {
    for (const id of identifiers) {
      if (id.toLowerCase() === entry.toLowerCase()) return id;
    }
  }
  return null;
}
