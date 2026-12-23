// SPDX-License-Identifier: GPL-3.0-or-later

// The window beside one that opens is never drawn black for a frame.
// Serial: it reads a recording, which drops frames under load.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { APP, teach } from "./lib/presize.js";
import { needs, withSession } from "./lib/session.js";

// A snapshot of the neighbor taken at first-frame, to crossfade it into its
// smaller tile, shows solid black for a frame (see docs/mutter.md, "First
// frame and spawn").
test(
  "presize: the neighbor is not drawn black as a window opens",
  {
    skip:
      ["ffmpeg", "pipewire", "wireplumber"].some((c) => !needs.command(c).ok()) &&
      "needs ffmpeg and PipeWire",
  },
  async (t) => {
    await withSession(t, { flags: ["screencast"] }, async (s) => {
      const first = await teach(s);
      // Replies with the path it writes to, whose extension it picks.
      const name = /rec\.\w+/.exec(await s.recStart("rec"))?.[0];
      assert.ok(name, "the recorder started");
      // The recorder writes a frame only when the screen changes.
      s.spawn("1", "0", "1", ...APP);
      await s.waitForWindows(2);
      await s.settled();
      await s.recStop();
      // The brightness, over time, of a patch the neighbor covers throughout.
      const patch = `crop=200:200:${first.frame.x + 60}:${first.frame.y + 200},scale=1:1:flags=area`;
      const gray = [
        ...execFileSync("ffmpeg", [
          "-v",
          "error",
          "-i",
          join(s.dir, name),
          "-vf",
          patch,
          "-f",
          "rawvideo",
          "-pix_fmt",
          "gray",
          "-",
        ]),
      ];
      assert.ok(gray.length > 3, `only ${gray.length} frames recorded`);
      assert.ok(gray[0] > 150, `the neighbor is light to begin with: ${gray[0]}`);
      assert.deepEqual(
        gray.filter((v) => v < 60),
        [],
        `black frames, in ${gray.join(" ")}`,
      );
    });
  },
);
