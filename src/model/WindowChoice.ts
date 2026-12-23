// SPDX-License-Identifier: GPL-3.0-or-later

// What can be chosen for a picked window, and the rules that say it: the
// float list, for every window of its app or for those with its title.

import { matchesRule, parseRule } from "./WindowRules.js";

export const BEHAVIORS = ["tile", "float"] as const;
export const SCOPES = ["app", "title"] as const;

export type Behavior = (typeof BEHAVIORS)[number];
export type Scope = (typeof SCOPES)[number];
export type Choice = { behavior: Behavior; scope: Scope };
export type Offers = Record<Scope, Behavior[]>;
// What applying a choice would do: write anything at all, leave a rule of every
// app's that still decides for this window, or change one.
export type Effect = { changes: boolean; overridden: boolean; shared: boolean };
export type Effects = Partial<Record<`${Scope}:${Behavior}`, Effect>>;

// What the window that asks is told, as JSON on its standard input. With an
// explanation there is nothing to choose.
export type RuleRequest = {
  app: string;
  title: string | null;
  explanation: string | null;
  current: Choice;
  offers: Offers;
  effects: Effects;
};

// The entries that apply to this window, whether each names a title, and
// whether it does so for every app.
function matching(
  entries: readonly string[],
  identifiers: string[],
  title: string | null,
): Array<{ entry: string; byTitle: boolean; everyApp: boolean }> {
  return entries.flatMap((entry) => {
    const rule = parseRule(entry);
    if (!rule || !matchesRule(rule, identifiers, title)) return [];
    return [{ entry, byTitle: rule.title !== null, everyApp: rule.identifier === null }];
  });
}

// Whether a rule for the whole app, naming no title, is in the list.
function appWide(entries: readonly string[], identifiers: string[], title: string | null): boolean {
  return matching(entries, identifiers, title).some((m) => !m.byTitle);
}

// What the rules say about the window now. A rule for the whole app is
// reported over one for the title.
export function currentChoice(rules: readonly string[], identifiers: string[], title: string | null): Choice {
  const found = matching(rules, identifiers, title);
  if (found.length === 0) return { behavior: "tile", scope: "app" };
  return { behavior: "float", scope: found.every((m) => m.byTitle) ? "title" : "app" };
}

// An identifier with a colon cannot be written in a rule.
function nameFor(identifiers: string[]): string | null {
  return identifiers.find((id) => !id.includes(":")) ?? null;
}

// The behaviors each scope can bring about. No rule makes an exception to
// another, so a rule for the whole app limits what its titles can be.
export function offeredChoices(
  rules: readonly string[],
  identifiers: string[],
  title: string | null,
): Offers {
  if (nameFor(identifiers) === null) {
    // Nothing to write, but a rule for the title can still be removed.
    const current = currentChoice(rules, identifiers, title);
    const removable = current.behavior !== "tile" && current.scope === "title";
    return { app: [], title: removable ? [...BEHAVIORS] : [] };
  }
  const forTitle: Behavior[] = appWide(rules, identifiers, title) ? ["float"] : [...BEHAVIORS];
  return { app: [...BEHAVIORS], title: title === null ? [] : forTitle };
}

function sameRules(a: readonly string[], b: readonly string[]): boolean {
  return [...a].sort().join("\n") === [...b].sort().join("\n");
}

// The rules with the choice made: those that would override it for this
// window are gone, and its own is added. A rule for another title stays, and a
// choice for the app never removes a rule of every app's. The same array comes
// back when there is nothing to write.
export function applyChoice(
  rules: readonly string[],
  identifiers: string[],
  title: string | null,
  choice: Choice,
): readonly string[] {
  const { behavior, scope } = choice;
  const current = currentChoice(rules, identifiers, title);
  if (behavior === current.behavior && scope === current.scope) return rules;
  // A rule for the whole app already does it for the title: none is added.
  const byApp = scope === "title" && behavior === "float" && appWide(rules, identifiers, title);
  const dropped = new Set(
    matching(rules, identifiers, title)
      .filter((m) => {
        if (m.everyApp) return scope === "title" && behavior === "tile";
        if (scope === "app") return true;
        return m.byTitle && !byApp;
      })
      .map((m) => m.entry),
  );
  const next = rules.filter((entry) => !dropped.has(entry));
  const name = nameFor(identifiers);
  if (behavior === "float" && name !== null && !byApp) {
    next.push(scope === "app" ? name : `${name}:${title}`);
  }
  return sameRules(next, rules) ? rules : next;
}

// What each offered choice would do, for the window to say before it is made.
export function effectsOf(
  rules: readonly string[],
  identifiers: string[],
  title: string | null,
  offers: Offers,
): Effects {
  const everyApp = matching(rules, identifiers, title)
    .filter((m) => m.everyApp)
    .map((m) => m.entry);
  const effects: Effects = {};
  for (const scope of SCOPES) {
    for (const behavior of offers[scope]) {
      const next = applyChoice(rules, identifiers, title, { behavior, scope });
      effects[`${scope}:${behavior}`] = {
        changes: next !== rules,
        overridden: scope === "app" && behavior === "tile" && everyApp.length > 0,
        shared: everyApp.some((entry) => !next.includes(entry)),
      };
    }
  }
  return effects;
}

// The answer of the window that asks, or null unless it is one of the choices
// it was offered. It comes from another process: nothing in it is trusted. It
// is the last line that looks like JSON, since GLib writes debug messages to
// the same output when the session asks for them.
export function parseChoice(reply: string, offers: Offers): Choice | null {
  let value: unknown;
  try {
    value = JSON.parse(
      reply
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .pop() ?? "",
    );
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { behavior, scope } = value as Record<string, unknown>;
  const offeredScope = SCOPES.find((s) => s === scope);
  const offeredBehavior = offeredScope && offers[offeredScope].find((b) => b === behavior);
  return offeredBehavior ? { behavior: offeredBehavior, scope: offeredScope } : null;
}
