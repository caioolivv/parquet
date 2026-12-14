// SPDX-License-Identifier: GPL-3.0-or-later

// Translation helpers with no imports, usable from pure modules and tests.

// Marks a string for translation without translating it: for constants
// built before the translations are loaded, translated where they are shown.
export function N_(text: string): string {
  return text;
}

// Fills "%s" and "%d" in order, as the translated templates use them.
export function fmt(template: string, ...args: Array<string | number>): string {
  let next = 0;
  return template.replace(/%[sd]/g, (spec) => (next < args.length ? String(args[next++]) : spec));
}
