import Meta from "gi://Meta";

import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow } from "./types.js";

// Parsed by parseRule like any user entry, so these must not contain a colon:
// one would be read as an identifier:title rule rather than an identifier.
// Shared by the free helpers below, which have no instance to hang one on.
const log = new Logger("WindowFilter");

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
    const title = titleOf(window);

    const builtin = findMatch(BUILTIN_BLACKLIST, identifiers, title);
    if (builtin) {
      this.log.debug("builtin blacklist match: %s", builtin);
      return false;
    }

    const user = findMatch(this.settings?.blacklist ?? [], identifiers, title);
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
    const match = findMatch(
      this.settings?.floatList ?? [],
      identifiersOf(window),
      titleOf(window),
    );
    if (match) {
      this.log.debug("float-by-default match: %s", match);
      return true;
    }
    return false;
  }
}

// A parsed list entry. A null half places no constraint on that half, so
// "firefox" matches any title and ":Picture-in-Picture" matches any app.
type Rule = { identifier: string | null; title: string | null };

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

// Null when the client has not set a title yet. On Wayland that is the case at
// window-created, alongside a null wm_class; both land later in the same
// main-loop turn. A title rule therefore cannot match at window-created and is
// resolved by WindowTracker's existing first-frame re-check instead.
//
// Trimmed because parseRule trims the entry: trimming only one side turns a
// padded title into a silent non-match, which is the failure this syntax is
// least able to explain to the user.
function titleOf(window: MetaWindow): string | null {
  const title = window.get_title?.();
  if (title === undefined || title === null) return null;
  const trimmed = title.trim();
  return trimmed === "" ? null : trimmed;
}

// Entries are "identifier", "identifier:title", or ":title". The split is on
// the FIRST colon only: an application identifier never contains one, while
// window titles routinely do ("iPhone Duo: What We Missed! - YouTube").
//
// An entry that carries a colon but no title is discarded rather than read as
// identifier-only. Writing "firefox:" is reaching for a rule *narrower* than
// "firefox" and stopping short, so honouring it would do the opposite of what
// was asked and quietly stop tiling the entire application. Discarding costs
// one window that fails to be excluded, which is the cheaper way to be wrong
// and the one the user can diagnose. Bare ":" falls out of the same check: it
// would otherwise constrain nothing at all and match every window on the
// desktop.
//
// Discards are logged, since a rule that does nothing is otherwise invisible
// until a prefs UI exists to validate entries as they are typed.
function parseRule(entry: string): Rule | null {
  const colon = entry.indexOf(":");
  const identifier = (colon === -1 ? entry : entry.slice(0, colon)).trim();
  const title = colon === -1 ? "" : entry.slice(colon + 1).trim();

  if (colon !== -1 && title === "") {
    log.debug("ignoring entry with a colon but no title: %s", JSON.stringify(entry));
    return null;
  }

  // Only reachable with no colon at all, so this is an empty or blank entry —
  // ":title" keeps its empty identifier half, which means "any application".
  if (identifier === "" && title === "") {
    log.debug("ignoring empty entry: %s", JSON.stringify(entry));
    return null;
  }

  return {
    identifier: identifier === "" ? null : identifier,
    title: title === "" ? null : title,
  };
}

function matchesRule(rule: Rule, identifiers: string[], title: string | null): boolean {
  // Destructured to locals: narrowing a mutable property does not survive into
  // the closure passed to some().
  const { identifier, title: wantedTitle } = rule;

  if (identifier !== null && !identifiers.some((id) => equalsIgnoringCase(id, identifier))) {
    return false;
  }

  if (wantedTitle !== null && (title === null || !equalsIgnoringCase(title, wantedTitle))) {
    return false;
  }

  return true;
}

// The matching entry, or null. Both halves are literal and case-insensitive,
// not a pattern match — see PR-04.
function findMatch(
  entries: string[],
  identifiers: string[],
  title: string | null,
): string | null {
  for (const entry of entries) {
    const rule = parseRule(entry);
    if (rule !== null && matchesRule(rule, identifiers, title)) return entry;
  }
  return null;
}

function equalsIgnoringCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
