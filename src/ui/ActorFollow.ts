// SPDX-License-Identifier: GPL-3.0-or-later

import type Clutter from "gi://Clutter";
import GObject from "gi://GObject";

import type { MetaWindowActor } from "../model/types.js";

// What a piece of chrome copies from a window's actor, so it is drawn
// wherever the actor is: moved by Mutter, eased by a cascade or a crossfade,
// scaled by the shell's own effects, hidden with its workspace. See
// docs/mutter.md, "Window actors and visibility".
const FOLLOWED = [
  "x",
  "y",
  "width",
  "height",
  "translation-x",
  "translation-y",
  "scale-x",
  "scale-y",
  "pivot-point",
  "visible",
] as const;

// Binds `target`, a sibling of `actor` in the window group, to what the
// actor is drawn as. The caller unbinds them.
export function followActor(actor: MetaWindowActor, target: Clutter.Actor): GObject.Binding[] {
  return FOLLOWED.map((property) =>
    actor.bind_property(property, target, property, GObject.BindingFlags.SYNC_CREATE),
  );
}
