// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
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

export type Follow = Pick<GObject.Binding, "unbind">;

// Binds `target`, a sibling of `actor` in the window group, to what the
// actor is drawn as, but for the properties in `skip`, which are the
// caller's. The caller unbinds what this returns.
export function followActor(
  actor: MetaWindowActor,
  target: Clutter.Actor,
  skip: readonly (typeof FOLLOWED)[number][] = [],
): Follow[] {
  const bindings = FOLLOWED.filter((property) => !skip.includes(property)).map((property) =>
    actor.bind_property(property, target, property, GObject.BindingFlags.SYNC_CREATE),
  );
  // The geometry bindings copy it as the actor is laid out, after a target
  // below the actor already was: the constraint puts it in the same paint.
  // They still set the target while nothing is laid out, under the overview.
  const constraint = new Clutter.BindConstraint({ source: actor, coordinate: Clutter.BindCoordinate.ALL });
  target.add_constraint(constraint);
  return [...bindings, { unbind: (): void => target.remove_constraint(constraint) }];
}
