// SPDX-License-Identifier: GPL-3.0-or-later

import { N_ } from "./Format.js";
import type { MetaWindow } from "./types.js";

// Blacklist and float-list rule matching (PR-04, PR-49), kept free of gi://
// imports so it can be unit-tested under Node. WindowFilter owns the logging
// and the window-type checks that need Meta.

// Parsed by parseRule like any user entry, so these must not contain a colon:
// one would be read as an identifier:title rule rather than an identifier.
export const BUILTIN_BLACKLIST: readonly string[] = [
  "xdg-desktop-portal",
  "xdg-desktop-portal-gnome",
];

// A parsed list entry. A null half places no constraint on that half, so
// "firefox" matches any title and ":Picture-in-Picture" matches any app.
export type Rule = { identifier: string | null; title: string | null };

// Called with a human-readable reason when an entry is discarded, since a rule
// that does nothing is otherwise invisible until a prefs UI exists to validate
// entries as they are typed.
export type DiscardReporter = (reason: string, entry: string) => void;

// All available identifiers for a window, trying each Wayland and X11 source.
// get_sandboxed_app_id: sandboxed (Flatpak) apps
// get_gtk_application_id: native GTK/Wayland apps
// get_wm_class: XWayland / X11 apps
export function identifiersOf(window: MetaWindow): string[] {
  return [
    window.get_sandboxed_app_id?.(),
    window.get_gtk_application_id?.(),
    window.get_wm_class?.(),
  ].filter((id): id is string => id !== null && id !== undefined && id !== "");
}

// Null when the client has not set a title yet. On Wayland that is the case at
// window-created, alongside a null wm_class; both land later in the same
// main-loop turn. A title rule therefore cannot match at window-created and is
// resolved by WindowTracker's existing first-frame re-check instead.
//
// Trimmed because parseRule trims the entry: trimming only one side turns a
// padded title into a silent non-match, which is the failure this syntax is
// least able to explain to the user.
export function titleOf(window: MetaWindow): string | null {
  const title = window.get_title?.();
  if (title === undefined || title === null) return null;
  const trimmed = title.trim();
  return trimmed === "" ? null : trimmed;
}

// Entries are "identifier", "identifier:title", or ":title". The split is on
// the FIRST colon only: an application identifier never contains one, while
// window titles routinely do ("iPhone Duo: What We Missed! - YouTube").
//
// An entry that carries a colon but no title is discarded rather than read as
// identifier-only. Writing "firefox:" is reaching for a rule *narrower* than
// "firefox" and stopping short, so honouring it would do the opposite of what
// was asked and quietly stop tiling the entire application. Discarding costs
// one window that fails to be excluded, which is the cheaper way to be wrong
// and the one the user can diagnose. Bare ":" falls out of the same check: it
// would otherwise constrain nothing at all and match every window on the
// desktop.
export function parseRule(entry: string, onDiscard?: DiscardReporter): Rule | null {
  const colon = entry.indexOf(":");
  const identifier = (colon === -1 ? entry : entry.slice(0, colon)).trim();
  const title = colon === -1 ? "" : entry.slice(colon + 1).trim();

  if (colon !== -1 && title === "") {
    onDiscard?.("ignoring entry with a colon but no title", entry);
    return null;
  }

  // Only reachable with no colon at all, so this is an empty or blank entry —
  // ":title" keeps its empty identifier half, which means "any application".
  if (identifier === "" && title === "") {
    onDiscard?.("ignoring empty entry", entry);
    return null;
  }

  return {
    identifier: identifier === "" ? null : identifier,
    title: title === "" ? null : title,
  };
}

// What a rule says, however it is spelled: the two halves the parser reads, in
// one case. Null for an entry it discards.
function meaningOf(entry: string): string | null {
  const rule = parseRule(entry);
  return rule && `${rule.identifier ?? ""}:${rule.title ?? ""}`.toLowerCase();
}

// Why `entry` cannot be added to `rules`, or replace the one at `except`,
// as a sentence for the preferences window (PR-24); null if it can.
export function ruleProblem(entry: string, rules: readonly string[], except?: number): string | null {
  // Marked for translation; the preferences window translates them.
  const meaning = meaningOf(entry);
  if (meaning === null) {
    return entry.includes(":") ? N_("An entry with a colon but no title.") : N_("An empty entry.");
  }
  if (rules.some((rule, i) => i !== except && meaningOf(rule) === meaning)) {
    return N_("That rule is already in the list.");
  }
  return null;
}

export function matchesRule(rule: Rule, identifiers: string[], title: string | null): boolean {
  // Destructured to locals: narrowing a mutable property does not survive into
  // the closure passed to some().
  const { identifier, title: wantedTitle } = rule;

  if (identifier !== null && !identifiers.some((id) => equalsIgnoringCase(id, identifier))) {
    return false;
  }

  if (wantedTitle !== null && (title === null || !equalsIgnoringCase(title, wantedTitle))) {
    return false;
  }

  return true;
}

// The matching entry, or null. Both halves are literal and case-insensitive,
// not a pattern match — see PR-04.
export function findMatch(
  entries: readonly string[],
  identifiers: string[],
  title: string | null,
  onDiscard?: DiscardReporter,
): string | null {
  for (const entry of entries) {
    const rule = parseRule(entry, onDiscard);
    if (rule !== null && matchesRule(rule, identifiers, title)) return entry;
  }
  return null;
}

// Whether an entry that also looks at the title could match a window of this
// app once its title is known: one can be set, or change, up to the window's
// first frame (PR-81).
export function titleCouldMatter(entries: readonly string[], identifiers: string[]): boolean {
  return entries.some((entry) => {
    const rule = parseRule(entry);
    return rule !== null && rule.title !== null &&
      matchesRule({ identifier: rule.identifier, title: null }, identifiers, null);
  });
}

function equalsIgnoringCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

// Where a window stands with the blacklist, for the top bar's picker (PR-70):
// left alone by a built-in rule, by entries of the user's list (all of which
// must go for it to tile again), or by neither, with the rules that would
// leave its app, or just this window, alone. A rule is null when it cannot
// be written: an identifier with a colon, or a window with no title.
export type BlacklistState =
  | { kind: "builtin" }
  | { kind: "listed"; entries: string[] }
  | { kind: "not-listed"; appRule: string | null; windowRule: string | null };

export function blacklistState(userList: readonly string[], identifiers: string[], title: string | null): BlacklistState {
  if (findMatch(BUILTIN_BLACKLIST, identifiers, title) !== null) return { kind: "builtin" };
  const entries = userList.filter((entry) => {
    const rule = parseRule(entry);
    return rule !== null && matchesRule(rule, identifiers, title);
  });
  if (entries.length > 0) return { kind: "listed", entries };
  const app = identifiers.find((id) => !id.includes(":")) ?? null;
  return {
    kind: "not-listed",
    appRule: app,
    windowRule: app !== null && title ? `${app}:${title}` : null,
  };
}
