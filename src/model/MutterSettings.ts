// SPDX-License-Identifier: GPL-3.0-or-later

// What to write to Mutter's own window placement settings, which work against
// the layout: they are off while Parquet is on, and given back after.

export const MUTTER_KEYS = ["auto-maximize", "edge-tiling"] as const;
export type MutterKey = (typeof MUTTER_KEYS)[number];

// A setting as the user has it; null when not set, so the default applies.
export type UserValue = boolean | null;
// What each setting held before Parquet turned it off. No entry: never taken.
export type SavedValues = Partial<Record<MutterKey, UserValue>>;
export type MutterValues = Record<MutterKey, { value: UserValue; writable: boolean }>;

// One already saved is left as it is: it is still off from before, or the user
// has turned it back on, and what was saved is still the value to give back.
export function planTurnOff(
  saved: SavedValues,
  current: MutterValues,
): { saved: SavedValues; off: MutterKey[] } {
  const off = MUTTER_KEYS.filter((key) => saved[key] === undefined && current[key].writable);
  const next = { ...saved };
  for (const key of off) next[key] = current[key].value;
  return { saved: next, off };
}

// Only a setting still as Parquet left it is given back.
export function planRestore(
  saved: SavedValues,
  current: MutterValues,
): Array<{ key: MutterKey; value: UserValue }> {
  return MUTTER_KEYS.flatMap((key) => {
    const value = saved[key];
    const { value: now, writable } = current[key];
    return value !== undefined && writable && now === false ? [{ key, value }] : [];
  });
}
