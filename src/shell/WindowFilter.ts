// SPDX-License-Identifier: GPL-3.0-or-later

import Meta from "gi://Meta";

import { Logger } from "../model/Logger.js";
import type { MetaWindow } from "../model/types.js";
import {
  builtinMatch,
  type DiscardReporter,
  findMatch,
  identifiersOf,
  titleCouldMatter,
  titleOf,
} from "../model/WindowRules.js";

// Whether windows are managed, by their type, their parent and the built-in
// list, and whether the user's rules float them.

const log = new Logger("WindowFilter");

// Discarded entries are logged, since a rule that does nothing is otherwise
// invisible until a prefs UI exists to validate entries as they are typed.
const reportDiscard: DiscardReporter = (reason, entry) => log.debug("%s: %s", reason, JSON.stringify(entry));

export function shouldTile(window: MetaWindow): boolean {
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

  const builtin = builtinMatch(identifiersOf(window), titleOf(window));
  if (builtin) {
    log.debug("builtin blacklist match: %s", builtin);
    return false;
  }

  return true;
}

// Whether this is a window belonging to another one, drawn with a frame of its
// own: it is not managed, but gets the focus border. A dialog attached to its
// parent, a menu or a pop-up is part of another window's frame.
export function isFramedChild(window: MetaWindow): boolean {
  if (window.get_transient_for() == null || window.is_attached_dialog()) return false;
  if (window.is_override_redirect()) return false;
  const type = window.get_window_type();
  return (
    type === Meta.WindowType.NORMAL ||
    type === Meta.WindowType.DIALOG ||
    type === Meta.WindowType.MODAL_DIALOG
  );
}

// Whether the user's rules could still change their mind about this window
// when its title does.
export function dependsOnTitle(window: MetaWindow, rules: readonly string[]): boolean {
  return titleCouldMatter(rules, identifiersOf(window));
}

// The rule that floats this window, or null. It stays managed, and the float
// shortcut tiles it.
export function floatRule(window: MetaWindow, rules: readonly string[]): string | null {
  const match = findMatch(rules, identifiersOf(window), titleOf(window), reportDiscard);
  if (match) log.debug("float rule match: %s", match);
  return match;
}
