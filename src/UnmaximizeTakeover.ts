// SPDX-License-Identifier: GPL-3.0-or-later

// What to do with the shell's own size-change effect when a window we tile is
// un-maximized by something other than the extension: Super+Down, a
// double-click on the title bar, the app's own button (PR-65).
//
// The shell prepares its stretch (snapshot, actor frozen) in its ShellWM
// `size-change` handler, before the maximize flags' notify reaches us, and
// sizes it for the frame the client restores to, not for the tile. Where the
// two differ, our move to the tile cut the stretch short; where they match,
// the stretch still draws the window's frame past the work area, because the
// shell scales it about its buffer corner, shadow margins included. So the
// prepared stretch is abandoned and our own transition (the policy path's,
// PR-43) plays from the maximized frame to the tile instead.
//
// Pure: no gi:// imports, so it is unit-tested under Node.

// What a ShellWM size-change effect is for (Meta.SizeChange), as far as
// this decision cares: a monitor move or an un-fullscreen is "other".
export type SizeChangeKind = "unmaximize" | "maximize" | "fullscreen" | "other";

export interface UnmaximizeTakeoverState {
  change: SizeChangeKind;
  // The window is in the layout, and not floating.
  tiled: boolean;
  // Under a user grab: a drag that un-maximizes the window (dragging it off)
  // is the user's to move, and no relayout places it until the drop.
  dragging: boolean;
  // We have placed the window before; one that has never been placed is
  // still being mapped, and gets no animation of ours.
  placed: boolean;
  // A settle is open for the window. Usually because we started this
  // un-maximize ourselves, and then it already has its transition and asked
  // the shell to skip its effect; but also when an earlier un-maximize has
  // not landed yet (a slow client, up to the settle's cap), in which case the
  // shell's stretch is kept too, harmlessly.
  ours: boolean;
  // One of our transitions or settles is still in flight for the window.
  inFlight: boolean;
  // The shell's map animation still owns the actor (PR-51).
  mapping: boolean;
  // The shell prepared a stretch for this window that has not started yet,
  // and its own way of abandoning one is there.
  shellPending: boolean;
  // The extension's animations are on.
  animationsOn: boolean;
}

export type UnmaximizeTakeover =
  // The window is being maximized or made fullscreen again while something
  // of ours is still in flight for it (most often our un-maximize, before
  // the client committed it): cancel our transition and settle. While that
  // commit is still pending, the caller abandons the shell's effect too,
  // whose stretch would start at it, sized for the tile.
  | { action: "cancel" }
  // Abandon the shell's stretch and play our transition to the tile.
  | { action: "transition" }
  // Abandon the shell's stretch and animate nothing: with our animations off,
  // the window goes straight to its tile, as every other placement does.
  | { action: "abandon" }
  // Leave the shell's effect alone, for this reason.
  | { action: "leave"; reason: string };

export function decideUnmaximizeTakeover(s: UnmaximizeTakeoverState): UnmaximizeTakeover {
  if (s.change === "maximize" || s.change === "fullscreen") {
    return s.inFlight ? { action: "cancel" } : { action: "leave", reason: "nothing of ours in flight" };
  }
  if (s.change !== "unmaximize") return { action: "leave", reason: "not an un-maximize" };
  if (!s.tiled) return { action: "leave", reason: "not tiled" };
  if (s.ours) return { action: "leave", reason: "our own un-maximize" };
  if (s.dragging) return { action: "leave", reason: "dragged off" };
  if (!s.placed) return { action: "leave", reason: "never placed" };
  if (s.mapping) return { action: "leave", reason: "map animation in flight" };
  if (!s.shellPending) return { action: "leave", reason: "no shell effect pending" };
  return s.animationsOn ? { action: "transition" } : { action: "abandon" };
}
