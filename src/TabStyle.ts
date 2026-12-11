// SPDX-License-Identifier: GPL-3.0-or-later

// How a stack's strip of tabs looks (PR-39): libadwaita's tab bar (AdwTabBar),
// light or dark as the desktop's colour scheme asks apps to be. Pure, so the
// unit tests can reach it.
//
// The values are libadwaita 1.10's stylesheet's. St has no color-mix(), so
// its "currentColor N%" tints are worked out here: the text colour with its
// alpha scaled by N%.

export type Scheme = "light" | "dark";

// org.gnome.desktop.interface color-scheme: apps are dark only when the
// user prefers dark ("default" means light, as libadwaita reads it).
export function schemeFor(colorScheme: string): Scheme {
  return colorScheme === "prefer-dark" ? "dark" : "light";
}

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const css = ({ r, g, b, a }: Rgba): string => `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
const tint = (fg: Rgba, share: number): string => css({ ...fg, a: fg.a * share });

// --headerbar-fg-color, --headerbar-bg-color, --headerbar-backdrop-color
// (the window's background), --headerbar-shade-color.
const SCHEMES: Record<Scheme, { fg: Rgba; bar: string; backdrop: string; shade: string }> = {
  light: { fg: { r: 0, g: 0, b: 6, a: 0.8 }, bar: "#ffffff", backdrop: "#fafafb", shade: "rgba(0, 0, 6, 0.12)" },
  dark: { fg: { r: 255, g: 255, b: 255, a: 1 }, bar: "#2e2e32", backdrop: "#222226", shade: "rgba(0, 0, 6, 0.36)" },
};

export interface TabPalette {
  fg: string;
  // The bar behind the tabs, and the same while the stack's window does
  // not have the focus (:backdrop).
  bar: string;
  backdropBar: string;
  // The line along the bar's bottom edge.
  shade: string;
  // A tab's background: under the pointer, the window shown, both.
  hover: string;
  selected: string;
  selectedHover: string;
  // A close button under the pointer.
  buttonHover: string;
  separator: string;
}

export function tabPalette(scheme: Scheme): TabPalette {
  const s = SCHEMES[scheme];
  return {
    fg: css(s.fg),
    bar: s.bar,
    backdropBar: s.backdrop,
    shade: s.shade,
    hover: tint(s.fg, 0.07),
    selected: tint(s.fg, 0.1),
    selectedHover: tint(s.fg, 0.13),
    buttonHover: tint(s.fg, 0.1),
    separator: tint(s.fg, 0.15),
  };
}

// AdwTabBar's measures: a tab's corners, and the bar's padding around them.
export const TAB_RADIUS_PX = 9;
export const BAR_PADDING_PX = 3;
// The close button, a 24px circle.
export const CLOSE_BUTTON_PX = 24;
// The bar's own corners, as a window's (--window-radius is 15px; the bar
// is shorter than a header bar, so a little less).
export const BAR_RADIUS_PX = 12;
// Contents of a bar whose window does not have the focus.
export const BACKDROP_OPACITY = 0.5;

// The background of a tab in each state.
export function tabBackground(p: TabPalette, shown: boolean, hover: boolean): string {
  if (shown) return hover ? p.selectedHover : p.selected;
  return hover ? p.hover : "transparent";
}
