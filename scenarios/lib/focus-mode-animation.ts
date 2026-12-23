// SPDX-License-Identifier: GPL-3.0-or-later

import { type Session } from "./session.js";

// Every thumbnail in its slot, taking the pointer again.
export async function landed(s: Session): Promise<void> {
  await s.waitFor(
    () =>
      s.eval<boolean>(`global.window_group.get_children()
      .filter(c => (c.name ?? "").startsWith("parquet-thumb:"))
      .every(c => c.reactive && c.scale_x === 1 && c.width <= 400)`),
    (ok) => ok,
    { what: "the thumbnails in their slots" },
  );
}

export const SPEEDS = [
  { client: "a client", flags: [] },
  { client: "a slow client", flags: ["--slow-commit", "90"] },
];
