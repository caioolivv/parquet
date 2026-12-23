// SPDX-License-Identifier: GPL-3.0-or-later

import { type Session, type WindowState } from "./session.js";

export async function setRules(s: Session, ...titles: string[]): Promise<void> {
  await s.setSetting(
    "float-list-wm-classes",
    "as",
    titles.map((title) => `gjs:${title}`),
  );
}

// Adds a rule for `w` and waits until it floats.
export async function floatBy(s: Session, w: WindowState): Promise<void> {
  await setRules(s, w.title);
  await s.waitFor(
    () => s.snapshot(),
    (sn) => sn.floating.some((f) => f.id === w.id),
    { what: `${w.title} floating` },
  );
  await s.settled();
}
