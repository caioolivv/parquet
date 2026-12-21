// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  configuredMode,
  ConfiguredModes,
  type ModeConfig,
  parseOverrides,
  type Screen,
  serializeOverrides,
} from "../src/model/ModeOverrides.js";

test("overrides parse from the key's triples, dropping malformed entries", () => {
  assert.deepEqual(
    parseOverrides([
      [0, "DP-1", "none"],
      [2, "", "focus"],
      [-1, "DP-1", "none"],
      [1.5, "DP-1", "none"],
      [1, "DP-1", "floating"],
      [1, 7, "none"],
      [1, "DP-1"],
      "junk",
    ]),
    [
      { workspace: 0, connector: "DP-1", mode: "none" },
      { workspace: 2, connector: "", mode: "focus" },
    ],
  );
  assert.deepEqual(parseOverrides(null), []);
  assert.deepEqual(serializeOverrides([{ workspace: 3, connector: "", mode: "tiling" }]), [
    [3, "", "tiling"],
  ]);
});

test("a connector's entry beats an every-monitor entry, which beats the default", () => {
  const config: ModeConfig = {
    defaultMode: "tiling",
    overrides: [
      { workspace: 1, connector: "", mode: "focus" },
      { workspace: 1, connector: "DP-2", mode: "none" },
    ],
  };
  assert.equal(configuredMode(config, 0, ["DP-2"]), "tiling");
  assert.equal(configuredMode(config, 1, ["DP-2"]), "none");
  assert.equal(configuredMode(config, 1, ["eDP-1"]), "focus");
  // A mirrored monitor matches through any of its connectors.
  assert.equal(configuredMode(config, 1, ["eDP-1", "DP-2"]), "none");
});

function screen(
  workspace: string,
  workspaceIndex: number,
  monitorIndex: number,
  connector: string,
): Screen<string> {
  return { workspace, workspaceIndex, monitorIndex, connectors: [connector] };
}

test("a screen gets its configured mode once, then again only when its configuration changes", () => {
  const modes = new ConfiguredModes<string>();
  const a0 = screen("a", 0, 0, "Meta-0");
  const a1 = screen("a", 0, 1, "Meta-1");
  let config: ModeConfig = { defaultMode: "tiling", overrides: [] };
  assert.deepEqual(
    modes.sync([a0, a1], config, false).map((c) => [c.screen.monitorIndex, c.mode]),
    [
      [0, "tiling"],
      [1, "tiling"],
    ],
  );
  assert.deepEqual(modes.sync([a0, a1], config, false), []);

  // Only the screen whose configured mode changed.
  config = { defaultMode: "tiling", overrides: [{ workspace: 0, connector: "Meta-1", mode: "none" }] };
  assert.deepEqual(
    modes.sync([a0, a1], config, true).map((c) => [c.screen.monitorIndex, c.mode, c.isNew]),
    [[1, "none", false]],
  );

  // A new workspace is new; a renumbered one is not.
  const b0 = screen("b", 1, 0, "Meta-0");
  assert.deepEqual(
    modes.sync([a0, a1, b0], config, false).map((c) => c.screen.workspace),
    ["b"],
  );
  assert.deepEqual(
    modes
      .sync(
        [
          { ...b0, workspaceIndex: 0 },
          { ...a0, workspaceIndex: 1 },
        ],
        config,
        false,
      )
      .map((c) => [c.screen.workspace, c.mode]),
    [],
  );
});

test("a monitor that moves index, or comes back, takes its configured mode again", () => {
  const modes = new ConfiguredModes<string>();
  const config: ModeConfig = { defaultMode: "none", overrides: [] };
  modes.sync([screen("a", 0, 0, "Meta-0"), screen("a", 0, 1, "Meta-1")], config, false);
  assert.deepEqual(
    modes
      .sync([screen("a", 0, 0, "Meta-1"), screen("a", 0, 1, "Meta-0")], config, false)
      .map((c) => [c.screen.connectors[0], c.isNew]),
    [
      ["Meta-1", true],
      ["Meta-0", true],
    ],
  );
  modes.sync([screen("a", 0, 0, "Meta-0")], config, false);
  assert.deepEqual(
    modes
      .sync([screen("a", 0, 0, "Meta-0"), screen("a", 0, 1, "Meta-1")], config, false)
      .map((c) => c.screen.connectors[0]),
    ["Meta-1"],
  );
});

test("a workspace renumbered onto an index with an entry keeps its mode until the configuration changes", () => {
  const modes = new ConfiguredModes<string>();
  const config: ModeConfig = {
    defaultMode: "tiling",
    overrides: [{ workspace: 1, connector: "", mode: "none" }],
  };
  // a, b, c at 0, 1, 2: b is off.
  const all = [screen("a", 0, 0, "Meta-0"), screen("b", 1, 0, "Meta-0"), screen("c", 2, 0, "Meta-0")];
  assert.deepEqual(
    modes.sync(all, config, false).map((c) => [c.screen.workspace, c.mode]),
    [
      ["a", "tiling"],
      ["b", "none"],
      ["c", "tiling"],
    ],
  );
  // b closes: c moves to index 1, which has an entry, and is left as it is.
  const after = [screen("a", 0, 0, "Meta-0"), screen("c", 1, 0, "Meta-0")];
  assert.deepEqual(modes.sync(after, config, false), []);
  // The next change of the configuration applies it, to the screens it changes.
  const changed: ModeConfig = { defaultMode: "focus", overrides: config.overrides };
  assert.deepEqual(
    modes.sync(after, changed, true).map((c) => [c.screen.workspace, c.mode]),
    [["a", "focus"]],
  );
});

test("restored applied modes count as known: only a screen new since is applied", () => {
  const modes = new ConfiguredModes<string>();
  const config: ModeConfig = { defaultMode: "focus", overrides: [] };
  const a0 = screen("a", 0, 0, "Meta-0");
  const b0 = screen("b", 1, 0, "Meta-0");
  modes.sync([a0, b0], config, false);
  const saved = modes.snapshot((w) => ["a", "b"].indexOf(w));

  const restored = new ConfiguredModes<string>();
  restored.restore(saved, (index) => ["a", "b"][index] ?? null);
  const c0 = screen("c", 2, 0, "Meta-0");
  assert.deepEqual(
    restored.sync([a0, b0, c0], config, false).map((c) => c.screen.workspace),
    ["c"],
  );
});
