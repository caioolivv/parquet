// SPDX-License-Identifier: GPL-3.0-or-later

import { type Session, type WindowState } from "./session.js";

export const APP = ["--app-id", "org.parquet.Known"];

// Opens the app's first window, which teaches the extension its size.
export async function teach(s: Session): Promise<WindowState> {
  s.spawn("1", "0", "1", ...APP);
  await s.waitForWindows(1);
  const [w] = await s.settled();
  return w;
}
