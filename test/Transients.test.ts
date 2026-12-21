// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { transientAncestor } from "../src/model/Transients.js";
import type { MetaWindow } from "../src/model/types.js";
import { fakeWindow, type FakeWindow, nameOf } from "./helpers.js";

// Windows whose parents are set after they are made, so a chain can loop.
function chain(...names: string[]): FakeWindow[] {
  const parents = new Map<string, MetaWindow | null>();
  const list = names.map((name) => fakeWindow(name, { get_transient_for: () => parents.get(name) ?? null }));
  list.forEach((w, i) => parents.set(w.name, list[i + 1] ?? null));
  return list;
}

describe("transientAncestor", () => {
  it("finds the nearest window up the chain that matches", () => {
    const [picker, , app] = chain("picker", "prefs", "app");
    assert.equal(nameOf(transientAncestor(picker, (w) => w === app)), "app");
    assert.equal(nameOf(transientAncestor(picker, () => true)), "prefs");
  });

  it("does not count the window itself", () => {
    const [app] = chain("app");
    assert.equal(
      transientAncestor(app, () => true),
      null,
    );
  });

  it("stops at a cycle in the chain", () => {
    const parents = new Map<string, MetaWindow>();
    const [a, b] = ["a", "b"].map((name) =>
      fakeWindow(name, { get_transient_for: () => parents.get(name) ?? null }),
    );
    parents.set("a", b);
    parents.set("b", a);
    let tested = 0;
    const never = (): boolean => {
      tested++;
      return false;
    };
    assert.equal(transientAncestor(a, never), null);
    // Without the cycle guard the walk would run to the depth bound.
    assert.equal(tested, 2);
  });

  it("gives up past eight windows", () => {
    const windows = chain(...Array.from({ length: 10 }, (_, i) => `w${i}`));
    assert.equal(
      transientAncestor(windows[0], (w) => w === windows[9]),
      null,
    );
    assert.equal(nameOf(transientAncestor(windows[0], (w) => w === windows[8])), "w8");
  });
});
