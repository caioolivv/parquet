// SPDX-License-Identifier: GPL-3.0-or-later

// Workspaces: each workspace tiles its own windows, and a window sent to
// another workspace leaves its old layout and joins the new one.

import assert from "node:assert/strict";
import { test } from "node:test";

import { leafCounts } from "./lib/assert.js";
import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

async function activate(s: Session, index: number): Promise<void> {
  await s.eval(
    `global.workspace_manager.get_workspace_by_index(${index}).activate(global.get_current_time()); 0`,
  );
  await s.waitFor(
    () => s.eval<number>("global.workspace_manager.get_active_workspace_index()"),
    (i) => i === index,
    {
      what: `workspace ${index + 1} active`,
    },
  );
}

test("workspaces: layouts are per workspace, and a sent window re-tiles both", async (t) => {
  await withSession(t, {}, async (s) => {
    const [{ workArea: wa }] = await s.monitors();
    const half = Math.round((wa.width - 24) / 2);
    const whole = wa.width - 16;

    s.spawn("2", "100", "1");
    const [a, b] = await s.waitForWindows(2);
    await s.settled();

    await activate(s, 1);
    s.spawn("1", "0", "1");
    const c = (
      await s.waitFor(
        () => s.windows(),
        (ws) => ws.length === 3,
        { what: "a window on workspace 2" },
      )
    ).find((w) => w.id !== a.id && w.id !== b.id)!;
    let ws = await s.settled();
    assert.equal(ws.find((w) => w.id === c.id)!.frame.width, whole, "alone on workspace 2");
    for (const w of [a, b])
      assert.equal(ws.find((x) => x.id === w.id)!.frame.width, half, `${w.title} unchanged on workspace 1`);

    // Send b to workspace 2 (index 1).
    await s.eval(`global.get_window_actors().map(x => x.meta_window)
      .find(w => Number(w.get_id()) === ${b.id}).change_workspace_by_index(1, false); 0`);
    await s.waitFor(
      () => s.windows(),
      (all) => all.find((w) => w.id === b.id)?.workspace === 1,
      {
        what: "b on workspace 2",
      },
    );
    ws = await s.waitFor(
      () => s.settled(),
      (all) => all.find((w) => w.id === c.id)!.frame.width === half,
      {
        what: "workspace 2 to split",
      },
    );
    assert.equal(ws.find((w) => w.id === b.id)!.frame.width, half, "b tiled beside c");
    const snap = await s.snapshot();
    assert.ok(
      [...leafCounts(snap).values()].every((n) => n === 1),
      "one leaf per window",
    );

    await activate(s, 0);
    ws = await s.waitFor(
      () => s.settled(),
      (all) => all.find((w) => w.id === a.id)!.frame.width === whole,
      {
        what: "a to take workspace 1",
      },
    );
    assert.equal(ws.find((w) => w.id === a.id)!.frame.width, whole);
  });
});

// Following a window to another workspace re-tiles the one left behind, which
// GNOME no longer draws. An animation on a workspace that is not drawn does
// not advance and would play when the user came back (see docs/mutter.md,
// "Workspaces and monitors"), so its windows are placed at once.
test("workspaces: the workspace left behind re-tiles without animating", async (t) => {
  await withSession(t, {}, async (s) => {
    const before = await openInTurn(s, 3);
    // The window with a whole side to itself: both others grow into it.
    const moved = [...before].sort(
      (x, y) => y.frame.height * y.frame.width - x.frame.height * x.frame.width,
    )[0];
    const stay = before.filter((w) => w.id !== moved.id);

    await s.eval(`const w = global.get_window_actors().map(x => x.meta_window)
        .find(w => Number(w.get_id()) === ${moved.id});
      w.change_workspace_by_index(1, false);
      global.workspace_manager.get_workspace_by_index(1).activate_with_focus(w, global.get_current_time()); 0`);
    // Their new tiles, which they reach once their client has redrawn.
    const after = await s.waitFor(
      () => s.windows(),
      (ws) =>
        stay.every((old) => {
          const now = ws.find((w) => w.id === old.id)!;
          return now.frame.width !== old.frame.width || now.frame.height !== old.frame.height;
        }),
      { what: "workspace 0 to re-tile" },
    );
    // Snapshots of the windows left behind (the moved one animates on the
    // workspace shown, as it should), named parquet-clone[-retiring]:<id>.
    const ids = JSON.stringify(stay.map((w) => String(w.id)));
    const clones = await s.eval<number>(`global.window_group.get_children()
      .filter(c => /^parquet-clone/.test(c.name ?? "") && ${ids}.includes(c.name.split(":")[1])).length`);
    const busy = after
      .filter((w) => stay.some((x) => x.id === w.id))
      .filter(
        (w) =>
          !w.actor ||
          w.actor.opacity !== 255 ||
          w.actor.scaleX !== 1 ||
          w.actor.scaleY !== 1 ||
          w.actor.translationX !== 0 ||
          w.actor.translationY !== 0,
      )
      .map((w) => `${w.title}: ${JSON.stringify(w.actor)}`);
    assert.deepEqual(busy, [], "windows left mid-animation on the hidden workspace");
    assert.equal(clones, 0, "snapshots left on the hidden workspace");
    // Precondition, last: the user is on the other workspace.
    assert.equal(await s.eval<number>("global.workspace_manager.get_active_workspace_index()"), 1);
  });
});
