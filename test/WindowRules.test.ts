// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it, test } from "node:test";

import {
  BUILTIN_BLACKLIST,
  builtinMatch,
  findMatch,
  identifiersOf,
  mergeRules,
  parseRule,
  RULE_WINDOW_ID,
  ruleProblem,
  titleCouldMatter,
  titleOf,
} from "../src/model/WindowRules.js";
import { fakeWindow } from "./helpers.js";

function discards(): { reasons: string[]; report: (reason: string, entry: string) => void } {
  const reasons: string[] = [];
  return { reasons, report: (reason, entry) => reasons.push(`${reason}: ${entry}`) };
}

describe("parseRule", () => {
  it("reads a bare entry as identifier-only", () => {
    assert.deepEqual(parseRule("firefox"), { identifier: "firefox", title: null });
  });

  it("splits on the first colon only, since titles contain colons", () => {
    assert.deepEqual(parseRule("firefox:iPhone Duo: What We Missed! - YouTube"), {
      identifier: "firefox",
      title: "iPhone Duo: What We Missed! - YouTube",
    });
  });

  it("reads a leading colon as 'this title from any application'", () => {
    assert.deepEqual(parseRule(":Picture-in-Picture"), { identifier: null, title: "Picture-in-Picture" });
  });

  it("trims both halves", () => {
    assert.deepEqual(parseRule("  firefox :  Picture-in-Picture  "), {
      identifier: "firefox",
      title: "Picture-in-Picture",
    });
  });

  it("discards an entry with a colon but no title instead of widening it", () => {
    for (const entry of ["firefox:", "firefox:   ", ":", " : "]) {
      const d = discards();
      assert.equal(parseRule(entry, d.report), null, JSON.stringify(entry));
      assert.equal(d.reasons.length, 1);
      assert.match(d.reasons[0], /colon but no title/);
    }
  });

  it("discards an empty or blank entry", () => {
    for (const entry of ["", "   "]) {
      const d = discards();
      assert.equal(parseRule(entry, d.report), null);
      assert.match(d.reasons[0], /empty entry/);
    }
  });
});

describe("findMatch", () => {
  it("matches identifiers literally and case-insensitively, not as patterns", () => {
    assert.equal(findMatch(["FireFox"], ["firefox"], null), "FireFox");
    assert.equal(findMatch(["fire"], ["firefox"], null), null);
    assert.equal(findMatch(["fire.*"], ["firefox"], null), null);
  });

  it("matches a bare identifier rule whatever the title, including none", () => {
    assert.equal(findMatch(["firefox"], ["firefox"], "Mozilla Firefox"), "firefox");
    assert.equal(findMatch(["firefox"], ["firefox"], null), "firefox");
  });

  it("requires both halves of an identifier:title rule", () => {
    const rules = ["firefox:Picture-in-Picture"];
    assert.equal(findMatch(rules, ["firefox"], "picture-in-picture"), rules[0]);
    assert.equal(findMatch(rules, ["firefox"], "Mozilla Firefox"), null);
    assert.equal(findMatch(rules, ["chromium"], "Picture-in-Picture"), null);
  });

  it("matches a title-only rule with no identifiers at all", () => {
    assert.equal(findMatch([":Picture-in-Picture"], [], "Picture-in-Picture"), ":Picture-in-Picture");
  });

  it("never matches a title rule against a window without a title", () => {
    assert.equal(findMatch([":Picture-in-Picture"], ["firefox"], null), null);
    assert.equal(findMatch(["firefox:Picture-in-Picture"], ["firefox"], null), null);
  });

  it("skips discarded entries and keeps looking", () => {
    const d = discards();
    assert.equal(findMatch(["firefox:", "", "firefox"], ["firefox"], null, d.report), "firefox");
    assert.equal(d.reasons.length, 2);
  });

  it("accepts any of the window's identifiers", () => {
    assert.equal(
      findMatch(["org.gnome.Nautilus"], ["com.example.App", "org.gnome.Nautilus"], null),
      "org.gnome.Nautilus",
    );
  });

  it("has builtin entries that parse as identifier-only rules", () => {
    for (const entry of BUILTIN_BLACKLIST) {
      assert.deepEqual(parseRule(entry), { identifier: entry, title: null });
    }
    assert.equal(
      findMatch(BUILTIN_BLACKLIST, ["xdg-desktop-portal-gnome"], null),
      "xdg-desktop-portal-gnome",
    );
  });
});

describe("identifiersOf", () => {
  it("collects the sandboxed id, GTK id and wm_class, skipping empty ones", () => {
    const w = fakeWindow("w", {
      get_sandboxed_app_id: () => "org.mozilla.firefox",
      get_gtk_application_id: () => "",
      get_wm_class: () => "firefox",
    });
    assert.deepEqual(identifiersOf(w), ["org.mozilla.firefox", "firefox"]);
  });

  it("is empty while the client has set none", () => {
    const none = (): null => null;
    const unset = { get_sandboxed_app_id: none, get_gtk_application_id: none, get_wm_class: none };
    assert.deepEqual(identifiersOf(fakeWindow("w", unset)), []);
  });
});

describe("titleOf", () => {
  it("trims the title, so a padded one still matches a trimmed rule", () => {
    const w = fakeWindow("w", { get_title: () => "  Picture-in-Picture " });
    assert.equal(titleOf(w), "Picture-in-Picture");
    assert.equal(findMatch([":Picture-in-Picture"], [], titleOf(w)), ":Picture-in-Picture");
  });

  it("is null before the client sets one (Wayland at window-created)", () => {
    // Mutter returns null here (see docs/mutter.md, "Window properties").
    // src/shell.d.ts types it, but is not part of the unit-test build, hence
    // the cast.
    const untitled = (): string => null as unknown as string;
    assert.equal(titleOf(fakeWindow("w", { get_title: untitled })), null);
    assert.equal(titleOf(fakeWindow("w", { get_title: () => "   " })), null);
  });
});

test("a rule the parser would ignore, or one already listed, is refused", () => {
  assert.equal(ruleProblem("firefox", []), null);
  assert.equal(ruleProblem("firefox:Picture-in-Picture", ["firefox"]), null);
  assert.equal(ruleProblem("  ", []), "An empty entry.");
  assert.equal(ruleProblem("firefox:", []), "An entry with a colon but no title.");
  assert.equal(ruleProblem("Firefox ", ["firefox"]), "That rule is already in the list.");
  assert.equal(
    ruleProblem("firefox : picture-in-picture", ["firefox:Picture-in-Picture"]),
    "That rule is already in the list.",
  );
  // Editing a rule in place does not clash with itself.
  assert.equal(ruleProblem("Firefox", ["firefox"], 0), null);
});

test("the built-in rules cover the portals and the window that edits rules", () => {
  assert.equal(builtinMatch(["xdg-desktop-portal-gnome"], "Open File"), "xdg-desktop-portal-gnome");
  assert.equal(builtinMatch([RULE_WINDOW_ID], null), RULE_WINDOW_ID);
  assert.equal(builtinMatch(["org.gnome.Nautilus"], "Home"), null);
});

test("titleCouldMatter: only rules with a title, for this app or any", () => {
  assert.equal(titleCouldMatter([], ["firefox"]), false);
  assert.equal(titleCouldMatter(["firefox"], ["firefox"]), false);
  assert.equal(titleCouldMatter(["firefox:Library"], ["Firefox"]), true);
  assert.equal(titleCouldMatter(["firefox:Library"], ["code"]), false);
  assert.equal(titleCouldMatter([":Picture-in-Picture"], ["code"]), true);
  assert.equal(titleCouldMatter([":Picture-in-Picture"], []), true);
  assert.equal(titleCouldMatter(["firefox:", ""], ["firefox"]), false);
});

describe("mergeRules", () => {
  it("adds what the list does not say yet, after its own rules", () => {
    assert.deepEqual(mergeRules(["Firefox", "zoom"], ["firefox", "gimp", "gimp", " ZOOM "]), [
      "Firefox",
      "zoom",
      "gimp",
    ]);
  });

  it("keeps an entry the parser discards, once", () => {
    assert.deepEqual(mergeRules(["a:"], ["a:", "b:", ""]), ["a:", "b:", ""]);
  });

  it("changes nothing when run again", () => {
    const once = mergeRules(["zoom"], ["gimp", ":Library"]);
    assert.deepEqual(mergeRules(once, ["gimp", ":Library"]), once);
  });
});
