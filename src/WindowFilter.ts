// SPDX-License-Identifier: GPL-3.0-or-later

import Meta from "gi://Meta";

import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow } from "./types.js";
import {
  BUILTIN_BLACKLIST,
  findMatch,
  identifiersOf,
  titleCouldMatter,
  titleOf,
  type DiscardReporter,
} from "./WindowRules.js";

export class WindowFilter {
  private readonly log = new Logger("WindowFilter");
  private readonly settings: Settings | undefined;
  // Discarded entries are logged, since a rule that does nothing is otherwise
  // invisible until a prefs UI exists to validate entries as they are typed.
  private readonly reportDiscard: DiscardReporter = (reason, entry) =>
    this.log.debug("%s: %s", reason, JSON.stringify(entry));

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

    const builtin = findMatch(BUILTIN_BLACKLIST, identifiers, title, this.reportDiscard);
    if (builtin) {
      this.log.debug("builtin blacklist match: %s", builtin);
      return false;
    }

    const user = findMatch(this.settings?.blacklist ?? [], identifiers, title, this.reportDiscard);
    if (user) {
      this.log.debug("user blacklist match: %s", user);
      return false;
    }

    return true;
  }

  // Whether the user's rules could still change their mind about this window
  // when its title does (PR-81).
  dependsOnTitle(window: MetaWindow): boolean {
    return titleCouldMatter(
      [...(this.settings?.blacklist ?? []), ...(this.settings?.floatList ?? [])],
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
  shouldFloatByDefault(window: MetaWindow): boolean {
    const match = findMatch(
      this.settings?.floatList ?? [],
      identifiersOf(window),
      titleOf(window),
      this.reportDiscard,
    );
    if (match) {
      this.log.debug("float-by-default match: %s", match);
      return true;
    }
    return false;
  }
}
