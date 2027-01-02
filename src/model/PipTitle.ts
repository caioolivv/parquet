// SPDX-License-Identifier: GPL-3.0-or-later

// Which titles are those of a picture-in-picture window. Apps give it no
// window type of its own, so the title is all there is to go by.

const TITLES = ["Picture-in-Picture", "Picture in picture", "Picture-in-picture", "TelegramDesktop"];
const SUFFIXES = [" - PiP", " - YouTube"];

// `translated` is what apps call it in the user's language.
export function isPipTitle(title: string, translated: string): boolean {
  return title === translated || TITLES.includes(title) || SUFFIXES.some((s) => title.endsWith(s));
}
