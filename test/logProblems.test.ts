// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findProblems, logMessages } from "../scenarios/lib/logProblems.js";

const UUID = "tiling@archlinux.local";
const EXT = `file:///home/u/.local/share/gnome-shell/extensions/${UUID}`;

describe("logMessages", () => {
  it("keeps a GJS exception's stack with its first line", () => {
    const lines = [
      '(gnome-shell:2): Gjs-CRITICAL **: 19:15:22.919: JS ERROR: TypeError: this is null',
      `debugSnapshot@${EXT}/extension.js:15:9`,
      "@resource:///org/gnome/shell/ui/shellDBus.js line 81 > eval:1:162",
      "(gnome-shell:2): GNOME Shell-Message: 19:15:23.000: next",
    ];
    assert.deepEqual(
      logMessages(lines).map((m) => m.length),
      [3, 1],
    );
  });

  it("joins a 'Stack trace:' after a blank line to the error before it", () => {
    const lines = [
      "(gnome-shell:2): GNOME Shell-CRITICAL **: 17:21:10.311: Gio.DBusError: nope",
      "",
      "Stack trace:",
      "  asyncCallback@resource:///org/gnome/gjs/modules/core/overrides/Gio.js:117:23",
      "  ",
      "",
      "stray output of another process",
    ];
    assert.deepEqual(
      logMessages(lines).map((m) => m.length),
      [3, 1],
    );
  });

  it("starts a message at every kind of record", () => {
    const lines = [
      "(mutter-x11-frames:407): Gtk-WARNING **: 17:21:11.197: a",
      "** Message: 17:21:10.936: b",
      "libmutter-Message: 17:21:09.277: c",
    ];
    assert.equal(logMessages(lines).length, 3);
  });
});

describe("findProblems", () => {
  it("reports an exception whose stack alone names the extension", () => {
    const lines = [
      '(gnome-shell:2): Gjs-CRITICAL **: 19:15:22.919: JS ERROR: TypeError: can\'t access property "coordinator", this is null',
      `debugSnapshot@${EXT}/extension.js:15:9`,
      "@resource:///org/gnome/shell/ui/shellDBus.js line 81 > eval:1:162",
    ];
    const found = findProblems(lines, UUID);
    assert.equal(found.length, 1);
    assert.match(found[0], /^\(gnome-shell:2\): Gjs-CRITICAL.*JS ERROR/);
  });

  it("reports a logged error whose stack, after a blank line, names the extension", () => {
    const lines = [
      "(gnome-shell:2): GNOME Shell-CRITICAL **: 17:21:10.311: Error: boom",
      "",
      "Stack trace:",
      `  relayout@${EXT}/Coordinator.js:10:3`,
    ];
    assert.equal(findProblems(lines, UUID).length, 1);
  });

  it("reports the extension's own warnings", () => {
    const lines = ["(gnome-shell:2): GNOME Shell-WARNING **: 17:21:12.000: [gnome-tiling][Coordinator] relayout storm"];
    assert.equal(findProblems(lines, UUID).length, 1);
  });

  it("ignores the shell's own problems, and the extension's info lines", () => {
    const lines = [
      "(gnome-shell:2): GNOME Shell-CRITICAL **: 17:21:10.311: Gio.DBusError: no CalendarServer",
      "",
      "Stack trace:",
      "  @resource:///org/gnome/shell/ui/init.js:20:20",
      "(gnome-shell:2): Gjs-CRITICAL **: 17:21:10.400: JS ERROR: Error: not ours",
      "@resource:///org/gnome/shell/ui/main.js:1:1",
      "(gnome-shell:2): GNOME Shell-Message: 17:21:12.000: [gnome-tiling][Coordinator] placed",
    ];
    assert.deepEqual(findProblems(lines, UUID), []);
  });

  it("does not let stray output after a blank line join a problem", () => {
    const lines = [
      "(gnome-shell:2): GNOME Shell-CRITICAL **: 17:21:10.311: not ours",
      "",
      `a line from another process mentioning ${UUID}`,
    ];
    assert.deepEqual(findProblems(lines, UUID), []);
  });

  it("always allows the sandbox's log-level warning, and allows what the scenario lists", () => {
    const lines = [
      "(gnome-shell:2): GNOME Shell-WARNING **: 1: [gnome-tiling][Settings] log-level setting (info) ignored; GNOME_TILING_LOG_LEVEL pins the level to debug",
      "(gnome-shell:2): GNOME Shell-WARNING **: 2: [gnome-tiling][Rules] expected",
    ];
    assert.deepEqual(findProblems(lines, UUID, [/expected/]), []);
    assert.equal(findProblems(lines, UUID).length, 1);
  });
});
