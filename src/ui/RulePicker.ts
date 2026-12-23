// SPDX-License-Identifier: GPL-3.0-or-later

// Editing a window's rules: picks a window with the pointer, asks in a window
// of its own what to do with it, and writes the answer to the float list.

import GLib from "gi://GLib";
import Shell from "gi://Shell";

import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";

import { Logger } from "../model/Logger.js";
import type { MetaWindow } from "../model/types.js";
import {
  applyChoice,
  currentChoice,
  effectsOf,
  offeredChoices,
  type Offers,
  parseChoice,
  type RuleRequest,
} from "../model/WindowChoice.js";
import { builtinMatch, identifiersOf, titleOf } from "../model/WindowRules.js";
import { RuleWindowProcess } from "../shell/RuleWindowProcess.js";
import { type Thumbnails, WindowPicker } from "./WindowPicker.js";

export interface RulePickerHooks {
  thumbnails: Thumbnails;
  rules(): readonly string[];
  setRules(rules: readonly string[]): void;
  // Floats a tiled window, as the shortcut does.
  float(window: MetaWindow): void;
  // A pick is over: nothing more of it will happen.
  ended(): void;
}

export class RulePicker {
  private readonly log = new Logger("RulePicker");
  private readonly picker: WindowPicker;
  private pickIdle: number | null = null;
  private asking: RuleWindowProcess | null = null;
  // From start() until settle() finds nothing of the pick left.
  private running = false;

  constructor(private readonly hooks: RulePickerHooks) {
    this.picker = new WindowPicker(hooks.thumbnails, (window) => {
      if (window) this.ask(window);
      this.settle();
    });
  }

  // Whether a pick is under way, or its window still asks.
  get busy(): boolean {
    return this.running;
  }

  // Starts a pick, in place of any window still asking about the last one.
  start(): void {
    this.closeWindow();
    this.running = true;
    if (this.pickIdle !== null) return;
    // From idle, once a menu that asked for this has let go of its grab.
    this.pickIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      this.pickIdle = null;
      this.picker.begin();
      return GLib.SOURCE_REMOVE;
    });
  }

  // Drops the pick and its window. Safe at any time.
  cancel(): void {
    if (this.pickIdle !== null) GLib.source_remove(this.pickIdle);
    this.pickIdle = null;
    this.picker.end();
    this.closeWindow();
    this.settle();
  }

  destroy(): void {
    this.cancel();
  }

  private closeWindow(): void {
    this.asking?.close();
    this.asking = null;
  }

  // Reports the end of the pick, once. Called wherever one of its steps can
  // be the last.
  private settle(): void {
    if (!this.running || this.pickIdle !== null || this.picker.picking || this.asking !== null) return;
    this.running = false;
    this.hooks.ended();
  }

  // The rules are made from what the window was called when it was picked,
  // which is what the user is shown, and from the rules as they are when the
  // answer comes.
  private ask(window: MetaWindow): void {
    this.log.debug("picked %s", window.get_title() ?? "unknown");
    const identifiers = identifiersOf(window);
    const title = titleOf(window);
    const rules = this.hooks.rules();
    const offers = offeredChoices(rules, identifiers, title);
    const request: RuleRequest = {
      app: Shell.WindowTracker.get_default().get_window_app(window)?.get_name() ?? "",
      title,
      explanation: explanationFor(window, identifiers, title, offers.app.length + offers.title.length),
      current: currentChoice(rules, identifiers, title),
      offers,
      effects: effectsOf(rules, identifiers, title, offers),
    };
    this.closeWindow();
    this.log.debug("asking about it: %s", request.explanation ?? "its rules");
    const asking = new RuleWindowProcess(request, window, (reply) => {
      this.asking = null;
      // Closed without a choice, unless the program printed one.
      const chose = reply?.split("\n").some((line) => line.startsWith("{")) && request.explanation === null;
      if (chose) this.answer(window, reply!, identifiers, title, offers);
      this.settle();
    });
    // One that could not start will never answer.
    if (asking.running) this.asking = asking;
  }

  // Writes the choice the window printed, if the rules still allow it: the
  // preferences may have changed them since the pick.
  private answer(
    window: MetaWindow,
    reply: string,
    identifiers: string[],
    title: string | null,
    offers: Offers,
  ): void {
    const now = this.hooks.rules();
    const choice = parseChoice(reply, offeredChoices(now, identifiers, title));
    if (!choice) {
      if (parseChoice(reply, offers)) this.log.debug("the rules no longer allow that choice");
      else this.log.warn("the rule window answered something it was not offered");
      return;
    }
    this.log.info("rule for the picked window: %s, %s", choice.behavior, choice.scope);
    // Only a list that changes is written, so it keeps following its default.
    const next = applyChoice(now, identifiers, title, choice);
    if (next !== now) this.hooks.setRules(next);
    // A rule the list had already floats nothing by itself.
    if (choice.behavior === "float") this.hooks.float(window);
  }
}

// Why the picked window's rules cannot be edited, or null if they can.
function explanationFor(
  window: MetaWindow,
  identifiers: string[],
  title: string | null,
  choices: number,
): string | null {
  if (window.get_transient_for()) {
    return _("Dialogs are never tiled: they stay with the window they belong to.");
  }
  if (builtinMatch(identifiers, title) !== null) {
    return _("This window is never tiled: it is on the built-in list.");
  }
  return choices === 0 ? _("This window has nothing a rule could name it by.") : null;
}
