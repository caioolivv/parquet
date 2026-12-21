// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { describeFocusMode, describeTiles, describeTree, type Identify } from "../src/model/DebugSnapshot.js";
import { flattenToFrames } from "../src/model/LayoutTree.js";
import { leaf, nameOf, split, windows } from "./helpers.js";

const [a, b, c] = windows("a", "b", "c");
const ids = new Map([
  [a, 1],
  [b, 2],
  [c, 3],
]);
const identify: Identify = (w) => ({ id: ids.get(w as typeof a) ?? -1, title: nameOf(w) ?? "" });

describe("describeTree", () => {
  it("is null for an empty tree", () => {
    assert.equal(describeTree(null, identify), null);
  });

  it("names each leaf by id and title and keeps each split's axis and ratio", () => {
    const tree = split("vertical", 0.7, leaf(a), split("horizontal", 0.5, leaf(b), leaf(c)));
    assert.deepEqual(describeTree(tree, identify), {
      split: "vertical",
      ratio: 0.7,
      first: { leaf: true, id: 1, title: "a" },
      second: {
        split: "horizontal",
        ratio: 0.5,
        first: { leaf: true, id: 2, title: "b" },
        second: { leaf: true, id: 3, title: "c" },
      },
    });
  });

  it("produces plain JSON: no window references or parent pointers survive", () => {
    const tree = split("vertical", 0.5, leaf(a), leaf(b));
    const out = describeTree(tree, identify);
    assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
  });
});

describe("describeTiles", () => {
  it("carries each frame with its workspace, monitor and exclusion", () => {
    const tree = split("vertical", 0.5, leaf(a), leaf(b));
    const frames = flattenToFrames(tree, { x: 0, y: 32, width: 1920, height: 1048 });
    const tiles = describeTiles(frames, 0, 1, identify, (w) => w === b);
    assert.deepEqual(tiles, [
      { id: 1, title: "a", workspace: 0, monitor: 1, x: 0, y: 32, width: 960, height: 1048, excluded: false },
      {
        id: 2,
        title: "b",
        workspace: 0,
        monitor: 1,
        x: 960,
        y: 32,
        width: 960,
        height: 1048,
        excluded: true,
      },
    ]);
  });
});

describe("describeFocusMode", () => {
  it("names each mode's centered window and its thumbnails, in order", () => {
    assert.deepEqual(
      describeFocusMode([{ workspaceId: 0, monitorIndex: 1, centered: b, thumbnails: [c, a] }], identify),
      [
        {
          workspace: 0,
          monitor: 1,
          centered: { id: 2, title: "b" },
          thumbnails: [
            { id: 3, title: "c" },
            { id: 1, title: "a" },
          ],
          selected: null,
        },
      ],
    );
  });

  it("names the thumbnail selected from the keyboard", () => {
    const [mode] = describeFocusMode(
      [{ workspaceId: 0, monitorIndex: 0, centered: b, thumbnails: [c, a], selected: a }],
      identify,
    );
    assert.deepEqual(mode.selected, { id: 1, title: "a" });
  });

  it("is empty when no monitor is in focus mode", () => {
    assert.deepEqual(describeFocusMode([], identify), []);
  });
});
