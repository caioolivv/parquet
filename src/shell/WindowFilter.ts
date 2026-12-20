// SPDX-License-Identifier: GPL-3.0-or-later

import Meta from "gi://Meta";

import { Logger } from "../model/Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow } from "../model/types.js";
import {
  BUILTIN_BLACKLIST,
  findMatch,
  identifiersOf,
  titleCouldMatter,
  titleOf,
  type DiscardReporter,
} from "../model/WindowRules.js";

// Whether windows tile or float, by their type, their parent and the
// user's rules.

const log = new Logger("WindowFilter");

// Discarded entries are logged, since a rule that does nothing is otherwise
// invisible until a prefs UI exists to validate entries as they are typed.
const reportDiscard: DiscardReporter = (reason, entry) => log.debug("%s: %s", reason, JSON.stringify(entry));

export function shouldTile(window: MetaWindow, settings: Settings | undefined): boolean {
  // Window-type and parentage checks come first: they are cheaper than
  // identifier string matching and reject the majority of child windows
  // (dialogs, pickers, menus, tooltips, notifications).
  if (window.get_transient_for() != null) {
    log.debug("reject: transient (has parent)");
    return false;
  }

  if (window.is_attached_dialog()) {
    log.debug("reject: attached dialog");
    return false;
  }

  const windowType = window.get_window_type();
  if (windowType !== Meta.WindowType.NORMAL) {
    log.debug("reject: non-normal window type %d", windowType);
    return false;
  }

  if (window.is_skip_taskbar()) {
    log.debug("reject: skip-taskbar");
    return false;
  }

  if (window.is_override_redirect()) {
    log.debug("reject: override-redirect");
    return false;
  }

  const identifiers = identifiersOf(window);
  const title = titleOf(window);

  const builtin = findMatch(BUILTIN_BLACKLIST, identifiers, title, reportDiscard);
  if (builtin) {
    log.debug("builtin blacklist match: %s", builtin);
    return false;
  }

  const user = findMatch(settings?.blacklist ?? [], identifiers, title, reportDiscard);
  if (user) {
    log.debug("user blacklist match: %s", user);
    return false;
  }

  return true;
}

// Whether the user's rules could still change their mind about this window
// when its title does (PR-81).
export function dependsOnTitle(window: MetaWindow, settings: Settings | undefined): boolean {
  return titleCouldMatter(
    [...(settings?.blacklist ?? []), ...(settings?.floatList ?? [])],
    identifiersOf(window),
  );
}

// Whether this window should start out floating rather than tiled. Unlike
// the blacklist, these windows are fully managed: they are tracked, they can
// be un-floated onto the layout with the float keybinding, and they re-tile
// like anything else. The blacklist is "never manage"; this is "manage, but
// do not tile it to begin with".
//
// Only consulted when the window is first added, so adding an entry does not
// yank open windows out of the layout.
export function shouldFloatByDefault(window: MetaWindow, settings: Settings | undefined): boolean {
  const match = findMatch(
    settings?.floatList ?? [],
    identifiersOf(window),
    titleOf(window),
    reportDiscard,
  );
  if (match) {
    log.debug("float-by-default match: %s", match);
    return true;
  }
  return false;
}
