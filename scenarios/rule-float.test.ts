// SPDX-License-Identifier: GPL-3.0-or-later

// A window a new float rule matches leaves the layout as if it had been
// floated by hand (#180): centered at its own size, and tiled again when the
// rule goes. A float made by hand is not the rule's to undo. The former
// never-tile list moves into the float list when the extension starts (#236).

import assert from "node:assert/strict";
import { test } from "node:test";

import { centered, NATURAL, rect } from "./lib/assert.js";
import { toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { floatBy, setRules } from "./lib/rule-float.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { closeAndSettle, openInTurn } from "./lib/steps.js";
import { widthsDrawn } from "./lib/trace.js";

test("float rule: a maximized window is un-maximized, as when floated", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const ws = await openInTurn(s, 2);
    const w = ws.find((x) => x.title.includes("w2"))!;
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${w.id}).maximize(); 0`);
    await s.waitFor(
      () => s.window(w.title),
      (x) => x.maximized,
      { what: "it maximized" },
    );
    await s.settled();
    const [{ workArea }] = await s.monitors();
    await floatBy(s, w);
    const now = await s.waitFor(
      () => s.window(w.title),
      (x) => !x.maximized && x.frame.width === NATURAL.width,
      { what: "it un-maximized at its own size" },
    );
    assert.equal(rect(now.frame), rect(centered(NATURAL, workArea)));
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("float rule: a full-screen window floats once it leaves it, and a float by hand stays", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(ws[1].title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === ws[1].id),
      { what: "w2 to float" },
    );
    await s.settled();
    await s.eval(`const find = id => global.get_window_actors().map(a => a.meta_window)
        .find(w => Number(w.get_id()) === id);
      find(${ws[1].id}).move_frame(true, 40, 60);
      find(${ws[2].id}).make_fullscreen(); 0`);
    const [{ workArea }] = await s.monitors();
    await s.waitFor(
      () => s.window(ws[2].title),
      (w) => w.frame.width === workArea.width && w.frame.height > workArea.height,
      { what: "w3 full screen" },
    );
    const before = await s.settled();

    await setRules(s, ws[1].title, ws[2].title);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.length === 1 && sn.floating.length === 2,
      { what: "both floating" },
    );
    const after = await s.settled();
    for (const { id, title } of [ws[1], ws[2]]) {
      const frameIn = (list: WindowState[]): string => rect(list.find((w) => w.id === id)!.frame);
      assert.equal(frameIn(after), frameIn(before), `${title} stays`);
    }

    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${ws[2].id}).unmake_fullscreen(); 0`);
    await s.waitFor(
      () => s.window(ws[2].title),
      (w) => rect(w.frame) === rect(centered(NATURAL, workArea)),
      { what: "w3 centered once out of full screen" },
    );
    await s.settled();

    await setRules(s);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.length === 2,
      { what: "w3 tiled again" },
    );
    const sn = await s.snapshot();
    assert.deepEqual(
      sn.floating.map((f) => f.id),
      [ws[1].id],
      "the float by hand stays",
    );
    await s.settled();
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// Its clone would be drawn over the workspace the user is on.
for (const { where, hide } of [
  { where: "on another workspace", hide: "w.change_workspace_by_index(1, true)" },
  { where: "minimized", hide: "w.minimize()" },
  { where: "maximized on another workspace", hide: "w.maximize(); w.change_workspace_by_index(1, true)" },
]) {
  test(`float rule: a window ${where} is floated without being drawn`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [other, w] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
      await s.eval(`(() => {
        const w = global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${w.id});
        ${hide};
        return 0;
      })()`);
      await s.focus(other.title);
      await s.waitFor(
        () => s.window(w.title),
        (x) => !x.actor?.visible,
        { what: "it hidden" },
      );
      await s.settled();
      const [{ workArea }] = await s.monitors();

      await s.traceStart();
      const mark = s.logMark();
      await s.eval(`globalThis.__rulePaints = 0;
        globalThis.__rulePaintId = global.stage.connect("after-paint", () => __rulePaints++); 0`);
      await setRules(s, w.title);
      await s.waitFor(
        () => s.window(w.title),
        (x) => rect(x.frame) === rect(centered(NATURAL, workArea)),
        { what: "it centered at its own size" },
      );
      await s.settled();
      // A hidden release need not invalidate the viewport.
      await s.eval("global.stage.queue_redraw(); 0");
      await s.waitFor(
        () => s.eval<number>("__rulePaints"),
        (n) => n > 0,
        { what: "a paint while it floats" },
      );
      await s.eval("global.stage.disconnect(__rulePaintId); 0");
      assert.deepEqual(widthsDrawn(await s.traceStop(), w.id), [], "never drawn");
      assert.ok(
        s.logSince(mark).some((l) => l.includes(`place ${w.title} (monitor`)),
        "the hidden window was placed",
      );
      assert.deepEqual(await checkInvariants(s), []);
    });
  });
}

test("float rule: a window closed while it floats away leaves nothing behind", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const ws = await openInTurn(s, 2, ["--slow-commit", "90"]);
    const w = ws.find((x) => x.title.includes("w2"))!;
    await setRules(s, w.title);
    await s.waitFor(
      () =>
        s.eval<boolean>(`global.window_group.get_children().some(a => a.name === "parquet-clone:${w.id}")`),
      (v) => v,
      { what: "the floated window to be in flight" },
    );
    await s.closeWindow(w.id);
    const [left] = await s.settled();
    const [{ workArea }] = await s.monitors();
    assert.equal(left.frame.width, workArea.width - 16, "the other window takes the monitor");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

const toggleFloat = async (s: Session, w: WindowState, floating: boolean): Promise<void> => {
  await s.focus(w.title);
  await s.keys("Super_L", "BackSpace");
  await s.waitFor(
    () => s.snapshot(),
    (sn) => sn.floating.some((f) => f.id === w.id) === floating,
    { what: `${w.title} ${floating ? "floating" : "tiled"} by hand` },
  );
  await s.settled();
};

const floatingIds = async (s: Session): Promise<number[]> =>
  (await s.snapshot()).floating.map((f) => f.id).sort((a, b) => a - b);

const floatingBecome = async (s: Session, ...ws: WindowState[]): Promise<void> => {
  const expected = JSON.stringify(ws.map((w) => w.id).sort((a, b) => a - b));
  await s.waitFor(
    () => floatingIds(s),
    (ids) => JSON.stringify(ids) === expected,
    { what: `${ws.map((w) => w.title).join(", ") || "nothing"} floating` },
  );
  await s.settled();
};

test("float rule: an unrelated edit leaves what was done by hand alone", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2, w3] = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await floatBy(s, w1);
    await toggleFloat(s, w1, false);
    await toggleFloat(s, w2, true);

    await setRules(s, w1.title, w3.title);
    await floatingBecome(s, w2, w3);
    await setRules(s);
    await floatingBecome(s, w2);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("float rule: windows floated together all tile again", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    await setRules(s, ...ws.map((w) => w.title));
    await floatingBecome(s, ...ws);
    await setRules(s);
    await floatingBecome(s);
    assert.equal((await s.snapshot()).tiles.length, 3);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("float rule: with tiling off a window leaves the layout where it is", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w1.title);
    await s.keys("Shift_L", "Super_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.noTiling?.length === 1,
      { what: "tiling off" },
    );
    await s.settled();
    const before = rect((await s.window(w2.title)).frame);
    await setRules(s, w2.title);
    await floatingBecome(s, w2);
    assert.equal(rect((await s.window(w2.title)).frame), before, "not moved");
    await setRules(s);
    await floatingBecome(s);
    assert.equal(rect((await s.window(w2.title)).frame), before, "not moved");
  });
});

test("float rule: a window floated while it is dragged stays out of the layout", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    const center = ({ frame: f }: WindowState): [number, number] => [
      Math.round(f.x + f.width / 2),
      Math.round(f.y + f.height / 2),
    ];
    await s.focus(w2.title);
    await s.settled();
    const mark = s.logMark();
    const dragged = s.drag(w2.id, center(w2), [w1.frame.x + 20, center(w1)[1]], { stepMs: 150 });
    await s.waitForLog(/drag begin: /, mark);
    await setRules(s, w2.title);
    await dragged;
    await floatingBecome(s, w2);
    assert.deepEqual(
      (await s.snapshot()).tiles.map((tile) => tile.id),
      [w1.id],
    );
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// Removing the rule reaches windows that have changed since it floated them.
for (const { state, change, check } of [
  {
    state: "maximized while floating",
    change: "w.maximize()",
    check: async (s: Session, w: WindowState): Promise<void> => {
      await s.waitFor(
        () => s.window(w.title),
        (x) => !x.maximized,
        { what: "it un-maximized into its tile" },
      );
    },
  },
  {
    state: "on another workspace",
    change: "w.change_workspace_by_index(1, true)",
    check: async (s: Session, w: WindowState): Promise<void> => {
      const trees = (await s.snapshot()).trees.filter((tree) => tree.workspace === 1);
      assert.ok(JSON.stringify(trees).includes(`${w.id}`), "tiled on its own workspace");
    },
  },
]) {
  test(`float rule: removing the rule tiles a window ${state}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [other, w] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
      await floatBy(s, w);
      await s.eval(`(() => {
        const w = global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${w.id});
        ${change};
        return 0;
      })()`);
      await s.focus(other.title);
      await s.settled();
      await setRules(s);
      await floatingBecome(s);
      assert.equal((await s.snapshot()).trees.length > 0, true);
      await check(s, w);
      await s.settled();
      assert.deepEqual(await checkInvariants(s), []);
    });
  });
}

test("float rule: removing the rule in focus mode makes the window a thumbnail again", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await waitForCentered(s, ws[0].id);
    await floatBy(s, ws[1]);
    await s.focus(ws[0].title);
    await s.settled();
    await setRules(s);
    await floatingBecome(s);
    await s.waitFor(
      () => s.thumbnails(),
      (list) => list.some((thumb) => thumb.id === ws[1].id),
      { what: "its thumbnail back" },
    );
    await waitForCentered(s, ws[0].id);
    await s.settled();
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("float rule: removing the rule tiles windows that were stacked", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(ws[2].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => JSON.stringify(sn.trees).includes('"stack"'),
      { what: "a stack" },
    );
    await s.settled();
    await setRules(s, ...ws.map((w) => w.title));
    await floatingBecome(s, ...ws);
    assert.ok(
      (await s.settled()).every((w) => w.actor?.visible),
      "every member shown",
    );
    await setRules(s);
    await floatingBecome(s);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

const onWindow = (s: Session, w: WindowState, call: string): Promise<unknown> =>
  s.eval(`global.get_window_actors().map(a => a.meta_window)
    .find(w => Number(w.get_id()) === ${w.id}).${call}; 0`);

const makeFullscreen = async (s: Session, w: WindowState): Promise<void> => {
  const [{ workArea }] = await s.monitors();
  await s.focus(w.title);
  await onWindow(s, w, "make_fullscreen()");
  await s.waitFor(
    () => s.window(w.title),
    (x) => x.frame.width === workArea.width && x.frame.height > workArea.height,
    { what: `${w.title} full screen` },
  );
  await s.settled();
};

const leaveFullscreen = async (s: Session, w: WindowState): Promise<void> => {
  const [{ workArea }] = await s.monitors();
  await onWindow(s, w, "unmake_fullscreen()");
  await s.waitFor(
    () => s.window(w.title),
    (x) => x.frame.height <= workArea.height,
    { what: `${w.title} out of full screen` },
  );
  await s.settled();
};

test("float rule: a rule removed during full screen leaves the window its tile", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, , w] = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    const before = rect((await s.window(w.title)).frame);
    await makeFullscreen(s, w);
    await setRules(s, w.title);
    await floatingBecome(s, w);
    await setRules(s);
    await floatingBecome(s);
    await leaveFullscreen(s, w);
    assert.equal(rect((await s.window(w.title)).frame), before);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("float rule: with tiling off a window leaving full screen is not centered", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, w] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w.title);
    await s.keys("Shift_L", "Super_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.noTiling?.length === 1,
      { what: "tiling off" },
    );
    await s.settled();
    // Away from the center, where tiling off scattered it.
    await onWindow(s, w, "move_frame(true, 40, 60)");
    await s.settled();
    const before = rect((await s.window(w.title)).frame);
    await makeFullscreen(s, w);
    await setRules(s, w.title);
    await floatingBecome(s, w);
    await leaveFullscreen(s, w);
    assert.equal(rect((await s.window(w.title)).frame), before);
  });
});

test("float rule: a rule removed while its window is dragged tiles it on the drop", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, w] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    await floatBy(s, w);
    await s.focus(w.title);
    const { frame } = (await s.settled()).find((x) => x.id === w.id)!;
    const from: [number, number] = [Math.round(frame.x + frame.width / 2), Math.round(frame.y + 20)];
    const mark = s.logMark();
    const dragged = s.drag(w.id, from, [from[0] + 300, from[1] + 100], { stepMs: 150 });
    await s.waitForLog(/drag begin: /, mark);
    await setRules(s);
    await dragged;
    await floatingBecome(s);
    assert.equal((await s.snapshot()).tiles.length, 2);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// The first three places of a scatter: the center, up-left and down-right.
const slots = async (s: Session): Promise<string[]> => {
  const [{ workArea }] = await s.monitors();
  const middle = centered(NATURAL, workArea);
  const dx = Math.trunc(0.14 * workArea.width);
  const dy = Math.trunc(0.11 * workArea.height);
  return [0, -1, 1].map((side) => rect({ ...middle, x: middle.x + side * dx, y: middle.y + side * dy }));
};

// Waits until `ws` are drawn at the first `ws.length` places, one each.
const scattered = async (s: Session, ws: WindowState[]): Promise<void> => {
  const expected = JSON.stringify((await slots(s)).slice(0, ws.length).sort());
  await s.waitFor(
    async () =>
      (await s.windows())
        .filter((w) => ws.some((x) => x.id === w.id))
        .map((w) => rect(w.frame))
        .sort(),
    (now) => JSON.stringify(now) === expected,
    { what: `the floats at ${expected}` },
  );
  await s.settled();
};

const floatApp = (s: Session): Promise<void> => s.setSetting("float-list-wm-classes", "as", ["gjs"]);

test("float rule: windows floated together are offset, the topmost in the middle", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(ws[1].title);
    await s.settled();
    await floatApp(s);
    await floatingBecome(s, ...ws);
    await scattered(s, ws);
    assert.equal(rect((await s.window(ws[1].title)).frame), (await slots(s))[0]);
    await setRules(s);
    await floatingBecome(s);
    assert.equal((await s.snapshot()).tiles.length, 3);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

for (const { client, flags } of [
  { client: "a window", flags: [] },
  { client: "a slow client's window", flags: ["--slow-commit", "90"] },
]) {
  test(`float rule: ${client} opening beside another is offset`, async (t) => {
    await withSession(t, {}, async (s) => {
      await floatApp(s);
      const ws = await openInTurn(s, 3, flags);
      await scattered(s, ws);
    });
  });

  test(`float rule: ${client} opening together with others is offset`, async (t) => {
    await withSession(t, {}, async (s) => {
      await floatApp(s);
      s.spawn("3", "0", "1", ...flags);
      await scattered(s, await s.waitForWindows(3));
    });
  });

  test(`float rule: ${client} floated with others by a new rule is offset`, async (t) => {
    await withSession(t, {}, async (s) => {
      const ws = await openInTurn(s, 3, flags);
      await floatApp(s);
      await scattered(s, ws);
      await setRules(s);
      await floatingBecome(s);
      assert.deepEqual(await checkInvariants(s), []);
    });
  });
}

test("float rule: the middle is taken again once its window is closed", async (t) => {
  await withSession(t, {}, async (s) => {
    await floatApp(s);
    const [w1] = await openInTurn(s, 2);
    await closeAndSettle(s, w1.id);
    s.spawn("1", "0", "1", "--first-index", "3");
    await scattered(s, await s.waitForWindows(2));
  });
});

test("float rule: a window leaving full screen is offset from a float in the middle", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    await floatBy(s, w1);
    await makeFullscreen(s, w2);
    await setRules(s, w1.title, w2.title);
    await floatingBecome(s, w1, w2);
    await leaveFullscreen(s, w2);
    await scattered(s, [w1, w2]);
  });
});

const extension = async (s: Session, method: "enable" | "disable"): Promise<void> => {
  await s.eval(`Main.extensionManager.${method}Extension("${UUID}"); 0`);
  await s.waitFor(
    () => s.extensionState(),
    (state) => (state === 1) === (method === "enable"),
    { what: `the extension ${method}d` },
  );
};

const stored = (s: Session, key: string): Promise<string[]> =>
  s.eval(`Main.extensionManager.lookup("${UUID}").stateObj.getSettings().get_strv("${key}")`);

test("float rule: never-tile entries move to the float list once, and their windows float", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    await setRules(s, "Elsewhere");
    await s.setSetting("blacklist-wm-classes", "as", [`gjs:${w2.title}`, "GJS:elsewhere"]);
    await s.settled();
    assert.deepEqual(await floatingIds(s), [], "the old list is not read while running");

    await extension(s, "disable");
    await extension(s, "enable");
    await floatingBecome(s, w2);
    assert.deepEqual(
      (await s.snapshot()).tiles.map((tile) => tile.id),
      [w1.id],
    );
    assert.deepEqual(await stored(s, "float-list-wm-classes"), ["gjs:Elsewhere", `gjs:${w2.title}`]);
    assert.deepEqual(await stored(s, "blacklist-wm-classes"), []);

    await setRules(s);
    await floatingBecome(s);
    assert.deepEqual(await checkInvariants(s), []);
  });
});
