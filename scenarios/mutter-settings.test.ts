// SPDX-License-Identifier: GPL-3.0-or-later

// Mutter's automatic maximizing and edge tiling are off while Parquet is on,
// and what they held comes back when it is turned off (#258). The sandbox
// starts with auto-maximize unset (on by default) and edge-tiling unset (off
// without a desktop's override), so edge tiling is turned on before Parquet.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { mutterUserValue, setMutterSetting } from "./lib/mutter-settings.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

type Values = [auto: boolean | null, edge: boolean | null];

const values = async (s: Session): Promise<Values> => [
  await mutterUserValue(s, "auto-maximize"),
  await mutterUserValue(s, "edge-tiling"),
];

async function turn(s: Session, on: boolean): Promise<void> {
  await s.eval(`Main.extensionManager.${on ? "enable" : "disable"}Extension("${UUID}"); 0`);
  // 1: ACTIVE, 2: INACTIVE.
  await s.waitFor(
    () => s.extensionState(),
    (state) => state === (on ? 1 : 2),
    { what: `Parquet ${on ? "on" : "off"}` },
  );
}

// Parquet turned on by a user who has edge tiling on.
async function startWithEdgeTiling(s: Session): Promise<void> {
  await turn(s, false);
  await setMutterSetting(s, "edge-tiling", true);
  await turn(s, true);
}

const savedSetting = (s: Session, call: string): Promise<unknown> =>
  s.eval(`const p = Main.extensionManager.lookup("${UUID}").stateObj.getSettings(); ${call}`);

test("mutter settings: off while Parquet is on, and as they were once it is off", async (t) => {
  await withSession(t, {}, async (s) => {
    await startWithEdgeTiling(s);
    assert.deepEqual(await values(s), [false, false], "both off");
    await turn(s, false);
    assert.deepEqual(await values(s), [null, true], "unset and on, as before");
    await turn(s, true);
    assert.deepEqual(await values(s), [false, false], "both off again");
  });
});

// A logout runs no disable(): the next login's enable() finds both off and
// the old values saved. Seeded, since a restart would lose the settings.
test("mutter settings: after a login, one turned back on stays on and the old values are kept", async (t) => {
  await withSession(t, {}, async (s) => {
    await startWithEdgeTiling(s);
    await turn(s, false);
    await setMutterSetting(s, "auto-maximize", false);
    await setMutterSetting(s, "edge-tiling", true);
    await s.eval(`const p = Main.extensionManager.lookup("${UUID}").stateObj.getSettings();
      p.set_value("saved-mutter-settings",
        new imports.gi.GLib.Variant("a{smb}", { "auto-maximize": null, "edge-tiling": false })); 0`);
    await turn(s, true);
    assert.deepEqual(await values(s), [false, true], "edge tiling stays on");
    assert.equal(
      await savedSetting(s, `p.get_value("saved-mutter-settings").print(false)`),
      "{'auto-maximize': nothing, 'edge-tiling': false}",
      "the old values are not overwritten",
    );
    await turn(s, false);
    assert.deepEqual(await values(s), [null, true], "the changed one is left alone");
    await turn(s, true);
    assert.deepEqual(await values(s), [false, false], "off and on turns it off again");
  });
});

// The shell turns Parquet off and on in one call when another extension goes,
// as it may on a lock: neither may write the settings.
test("mutter settings: a re-enable and a lock leave them as they are", async (t) => {
  await withSession(t, {}, async (s) => {
    await startWithEdgeTiling(s);
    await setMutterSetting(s, "edge-tiling", true);
    await s.eval(`global._mutterWrites = [];
      global._mutter = new imports.gi.Gio.Settings({ schema_id: "org.gnome.mutter" });
      for (const key of ["auto-maximize", "edge-tiling"]) {
        global._mutter.get_boolean(key);
        global._mutter.connect("changed::" + key, () => global._mutterWrites.push(key));
      }
      0`);
    await s.eval(`const e = Main.extensionManager.lookup("${UUID}").stateObj; e.disable(); e.enable(); 0`);
    await s.lock();
    await s.unlock();
    await s.settled();
    assert.deepEqual(await s.eval("global._mutterWrites"), [], "nothing wrote them");
    assert.deepEqual(await values(s), [false, true]);
    // The probe does see a write.
    await turn(s, false);
    assert.notDeepEqual(await s.eval("global._mutterWrites"), []);
  });
});

test("mutter settings: with tiling off, a large new window and an edge drop do not maximize", async (t) => {
  await withSession(t, {}, async (s) => {
    await startWithEdgeTiling(s);
    const [first] = await openInTurn(s, 1);
    await s.focus(first.title);
    await s.keys("Super_L", "Shift_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.noTiling?.length === 1,
      { what: "tiling off" },
    );

    s.spawn("1", "0", "1", "--size", "1800x1000", "--app-id", "org.parquet.Large");
    const ws = await s.waitForWindows(2);
    const large = ws.find((w) => w.title.includes("size1800x1000"))!;
    const find = async (): Promise<WindowState> => (await s.windows()).find((w) => w.id === large.id)!;
    await s.settled();
    const opened = await find();
    assert.equal(opened.maximized, false, "opens at its own size");

    // A titlebar drag to the top edge, then to the left one.
    for (const to of [
      [960, 0],
      [0, 500],
    ] as const) {
      const { frame } = await find();
      const mark = s.logMark();
      await s.drag(large.id, [frame.x + Math.round(frame.width / 2), frame.y + 12], [...to], { steps: 20 });
      await s.waitForLog(/drag end: /, mark);
      await s.settled();
      const after = await find();
      assert.equal(after.maximized, false, `not maximized by a drop at ${to.join(",")}`);
      assert.equal(
        rect({ ...after.frame, x: 0, y: 0 }),
        rect({ ...opened.frame, x: 0, y: 0 }),
        `not resized by a drop at ${to.join(",")}`,
      );
    }
    assert.deepEqual(await checkInvariants(s), []);
  });
});
