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

export interface UnmaximizeTakeoverState {
  // The effect is for an un-maximize (Meta.SizeChange.UNMAXIMIZE), not a
  // maximize, fullscreen change or monitor move.
  unmaximize: boolean;
  // The window is in the layout, and not floating.
  tiled: boolean;
  // Under a user grab: a drag that un-maximizes the window (dragging it off)
  // is the user's to move, and no relayout places it until the drop.
  dragging: boolean;
  // We have placed the window before; one that has never been placed is
  // still being mapped, and gets no animation of ours.
  placed: boolean;
  // This un-maximize is one of ours (a settle is open for it): it already
  // has its transition, and asked the shell to skip its effect.
  ours: boolean;
  // The shell's map animation still owns the actor (PR-51).
  mapping: boolean;
  // The shell prepared a stretch for this window that has not started yet,
  // and its own way of abandoning one is there.
  shellPending: boolean;
  // The extension's animations are on.
  animationsOn: boolean;
}

export type UnmaximizeTakeover =
  // Abandon the shell's stretch and play our transition to the tile.
  | { action: "transition" }
  // Abandon the shell's stretch and animate nothing: with our animations off,
  // the window goes straight to its tile, as every other placement does.
  | { action: "abandon" }
  // Leave the shell's effect alone, for this reason.
  | { action: "leave"; reason: string };

export function decideUnmaximizeTakeover(s: UnmaximizeTakeoverState): UnmaximizeTakeover {
  if (!s.unmaximize) return { action: "leave", reason: "not an un-maximize" };
  if (!s.tiled) return { action: "leave", reason: "not tiled" };
  if (s.ours) return { action: "leave", reason: "our own un-maximize" };
  if (s.dragging) return { action: "leave", reason: "dragged off" };
  if (!s.placed) return { action: "leave", reason: "never placed" };
  if (s.mapping) return { action: "leave", reason: "map animation in flight" };
  if (!s.shellPending) return { action: "leave", reason: "no shell effect pending" };
  return s.animationsOn ? { action: "transition" } : { action: "abandon" };
}
