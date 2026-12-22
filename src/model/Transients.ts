// SPDX-License-Identifier: GPL-3.0-or-later

import type { MetaWindow } from "./types.js";

// Finds an ancestor of a transient window through nested dialogs, with
// a bounded walk to keep malformed client parentage from hanging the shell.

// How far up a transient-for chain to look: dialogs nest a few deep at most.
const MAX_DEPTH = 8;

// The nearest window up `window`'s transient-for chain for which `test`
// holds, or null. The walk is bounded, and stops at a window it has seen, so
// a cycle in client-supplied parentage cannot hang the shell.
export function transientAncestor(window: MetaWindow, test: (w: MetaWindow) => boolean): MetaWindow | null {
  const seen = new Set<MetaWindow>([window]);
  let current = window.get_transient_for();
  for (let depth = 0; current && depth < MAX_DEPTH; depth++) {
    if (test(current)) return current;
    if (seen.has(current)) return null;
    seen.add(current);
    current = current.get_transient_for();
  }
  return null;
}
