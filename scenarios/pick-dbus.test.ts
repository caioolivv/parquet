// SPDX-License-Identifier: GPL-3.0-or-later

// The preferences ask for a window pick over D-Bus and hide until PickEnded.
// Every ending must send it, once, and a refusal must not. The last scenario
// drives the preferences themselves; their settings never reach the shell
// here, so only the window's comings and goings are checked there. #190.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  PICK_BUS_NAME,
  PICK_INTERFACE,
  PICK_METHOD,
  PICK_PATH,
  PICK_SIGNAL,
  PICK_XML,
} from "../src/model/PickInterface.js";
import {
  answer,
  BUTTON,
  frames,
  type RuleWindow,
  ruleWindow,
  ruleWindowGone,
  ruleWindowShown,
  slowClick,
} from "./lib/pick.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// Counts the PickEnded signals from now on.
async function listen(s: Session): Promise<void> {
  await s.eval(`global._pickEnded = 0;
    imports.gi.Gio.DBus.session.signal_subscribe("${PICK_BUS_NAME}", "${PICK_INTERFACE}", "${PICK_SIGNAL}",
      "${PICK_PATH}", null, 0, () => { global._pickEnded += 1; }); 0`);
}

// Calls the method as the preferences do: whether a pick started.
function callPick(s: Session): Promise<boolean> {
  return s.evalAsync(`imports.gi.Gio.DBus.session.call("${PICK_BUS_NAME}", "${PICK_PATH}",
    "${PICK_INTERFACE}", "${PICK_METHOD}", null, null, 0, 5000, null, (bus, result) => {
      try { done(bus.call_finish(result).deepUnpack()[0]); } catch (e) { fail(e); }
    });`);
}

// The shell leaves unsafe mode, in which the extension checks no caller, and
// takes Eval again from a timer or the call's reply.
const CHECKED = "global.context.unsafe_mode = false;";
const UNCHECKED = "global.context.unsafe_mode = true";

// The signal arrives after whatever ended the pick, so it is waited for, and a
// few frames later there is still only that many.
async function ended(s: Session, times: number): Promise<void> {
  await s.waitFor(
    () => s.eval<number>("global._pickEnded"),
    (n) => n >= times,
    { what: `${times} PickEnded signals` },
  );
  await frames(s, 5);
  assert.equal(await s.eval<number>("global._pickEnded"), times);
}

async function startPick(s: Session): Promise<void> {
  const mark = s.logMark();
  assert.equal(await callPick(s), true);
  await s.waitForLog(/picking a window/, mark);
}

const center = (w: WindowState): [number, number] => [
  w.frame.x + Math.round(w.frame.width / 2),
  w.frame.y + Math.round(w.frame.height / 2),
];

// Starts a pick and clicks the window, on top and focused already.
async function pickToRules(s: Session, window: WindowState): Promise<RuleWindow> {
  await startPick(s);
  await slowClick(s, ...center((await s.settled()).find((w) => w.id === window.id)!));
  return ruleWindowShown(s);
}

const rules = (s: Session): Promise<string[]> =>
  s.eval(`Main.extensionManager.lookup("${UUID}").stateObj.getSettings()
    .get_strv("float-list-wm-classes").filter(e => e.startsWith("gjs"))`);

const extension = (s: Session, method: "enableExtension" | "disableExtension"): Promise<void> =>
  s.eval(`Main.extensionManager.${method}("${UUID}"); 0`);

test("pick over D-Bus: with the top-bar button hidden, applies the rule and ends", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setSetting("show-panel-indicator", "b", false);
    await s.waitFor(
      () => s.eval<boolean>(`!${BUTTON}`),
      (gone) => gone,
      { what: "the button gone" },
    );
    const ws = await openInTurn(s, 2);
    await listen(s);
    const window = await pickToRules(s, ws[1]);
    assert.equal(await s.eval<number>("global._pickEnded"), 0);
    await answer(s, window, "f", "a");
    await ended(s, 1);
    assert.deepEqual(await rules(s), ["gjs"]);
  });
});

test("pick over D-Bus: ends on Escape, a click on nothing and a closed window", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    await listen(s);
    await startPick(s);
    await s.keys("Escape");
    await ended(s, 1);
    await startPick(s);
    await slowClick(s, 2, 1000);
    await ended(s, 2);
    const window = await pickToRules(s, ws[1]);
    await s.keys("Escape");
    await ruleWindowGone(s, window.pid);
    await ended(s, 3);
    assert.deepEqual(await rules(s), []);
  });
});

test("pick over D-Bus: a second one is refused while picking and while asking", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    await listen(s);
    await startPick(s);
    assert.equal(await callPick(s), false);
    await slowClick(s, ...center(ws[1]));
    const window = await ruleWindowShown(s);
    assert.equal(await callPick(s), false);
    assert.equal((await ruleWindow(s))?.pid, window.pid);
    assert.equal(await s.eval<number>("global._pickEnded"), 0);
    await s.keys("Escape");
    await ended(s, 1);
  });
});

// The pick outline's left edge and width, or null while it is hidden.
const outline = (s: Session): Promise<[number, number] | null> =>
  s.eval(`(() => {
    const h = Main.uiGroup.get_children().find(a => a.name === "parquet-pick-highlight");
    return h?.visible ? [h.x, h.width] : null;
  })()`);

test("pick over D-Bus: the outline follows what comes under a resting pointer", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    const closing = (await s.settled()).find((w) => w.id === ws[1].id)!;
    const at = center(closing);
    await s.pointTo(...at);
    await startPick(s);
    await s.waitFor(
      () => outline(s),
      (o) => o?.[0] === closing.frame.x && o[1] === closing.frame.width,
      { what: "the outline on the second window" },
    );
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => w.get_id() === ${closing.id}).delete(global.get_current_time()); 0`);
    await s.waitFor(
      () => outline(s),
      (o) => o !== null && o[0] < closing.frame.x && o[1] > closing.frame.width,
      { what: "the outline on the window that took its place" },
    );
    await s.keys("Escape");
  });
});

test("pick over D-Bus: ends when the picked window closes", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    await listen(s);
    const window = await pickToRules(s, ws[1]);
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => w.get_id() === ${ws[1].id}).delete(global.get_current_time()); 0`);
    await ruleWindowGone(s, window.pid);
    await ended(s, 1);
    await startPick(s);
    await s.keys("Escape");
    await ended(s, 2);
  });
});

test("pick over D-Bus: ends when the rule window crashes", async (t) => {
  await withSession(t, { allowProblems: [/the rule window ended in an error/] }, async (s) => {
    const [w] = await openInTurn(s, 1);
    await listen(s);
    const window = await pickToRules(s, w);
    await s.eval(`imports.gi.Gio.Subprocess.new(["kill", "-KILL", "${window.pid}"], 0); 0`);
    await ended(s, 1);
    await startPick(s);
    await s.keys("Escape");
    await ended(s, 2);
  });
});

test("pick over D-Bus: disabling ends it and takes the interface away", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    await listen(s);
    await startPick(s);
    await extension(s, "disableExtension");
    await ended(s, 1);
    await assert.rejects(callPick(s), /UnknownMethod|does not exist|No such/);
    await extension(s, "enableExtension");
    const window = await pickToRules(s, ws[1]);
    await extension(s, "disableExtension");
    await ruleWindowGone(s, window.pid);
    await ended(s, 2);
  });
});

test("pick over D-Bus: refused while locked, and locking ends one", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 1);
    await listen(s);
    await s.lock();
    assert.equal(await callPick(s), false);
    assert.equal(await s.eval<number>("global._pickEnded"), 0);
    await s.unlock();
    await startPick(s);
    await s.lock();
    await ended(s, 1);
    await s.unlock();
  });
});

test("pick over D-Bus: refused to a caller other than the preferences", async (t) => {
  await withSession(t, {}, async (s) => {
    await listen(s);
    const error = await s.evalAsync<string>(`const G = imports.gi.GLib;
      ${CHECKED}
      const restore = G.timeout_add(0, 5000, () => { ${UNCHECKED}; return false; });
      imports.gi.Gio.DBus.session.call("${PICK_BUS_NAME}", "${PICK_PATH}", "${PICK_INTERFACE}",
        "${PICK_METHOD}", null, null, 0, 4000, null, (bus, result) => {
          ${UNCHECKED};
          G.source_remove(restore);
          try { bus.call_finish(result); done("accepted"); } catch (e) { done(e.message); }
        });`);
    assert.match(error, /AccessDenied/);
    assert.equal(await s.eval<number>("global._pickEnded"), 0);
  });
});

test("pick over D-Bus: refused under another modal, allowed over the overview", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 1);
    await listen(s);
    await s.eval("Main.openRunDialog(); 0");
    await s.waitFor(
      () => s.eval<number>("Main.modalCount"),
      (n) => n === 1,
      { what: "the run dialog" },
    );
    assert.equal(await callPick(s), false);
    await s.keys("Escape");
    await s.waitFor(
      () => s.eval<number>("Main.modalCount"),
      (n) => n === 0,
      { what: "the run dialog gone" },
    );
    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (shown) => shown,
      { what: "the overview" },
    );
    await startPick(s);
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible"),
      (shown) => !shown,
      { what: "the overview hidden" },
    );
    await s.keys("Escape");
    await ended(s, 1);
  });
});

type Frame = { x: number; y: number; width: number };

// The preferences window's frame while it is shown, and whether it has focus.
const prefs = (s: Session): Promise<(Frame & { focused: boolean }) | null> =>
  s.eval(`(() => {
    const w = global.get_window_actors().map(a => a.meta_window)
      .find(w => w?.get_wm_class() === "org.gnome.Shell.Extensions");
    if (!w) return null;
    const { x, y, width } = w.get_frame_rect();
    return { x, y, width, focused: w === global.display.focus_window };
  })()`);

async function prefsShown(s: Session): Promise<Frame> {
  const shown = await s.waitFor(
    () => prefs(s),
    (w) => w?.focused === true,
    { what: "the preferences to have focus", timeoutMs: 15_000 },
  );
  await s.settled();
  await frames(s, 30);
  return shown!;
}

// The Window Rules page's tab and its "Pick a Window…" row, within the window.
const rulesTab = (f: Frame): [number, number] => [f.x + 670, f.y + 22];
const pickRow = (f: Frame): [number, number] => [f.x + 260, f.y + 91];

test("preferences: hide for a pick and come back, or stay if it cannot start", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 2);
    await s.eval(`Main.extensionManager.openExtensionPrefs("${UUID}", "", {}); 0`);
    let frame = await prefsShown(s);
    // The welcome slides, then the page.
    await s.keys("Escape");
    await frames(s, 30);
    await slowClick(s, ...rulesTab(frame));
    await frames(s, 30);

    await listen(s);
    // With callers checked, the preferences' own process still passes.
    let mark = s.logMark();
    await s.pointTo(...pickRow(frame));
    await frames(s, 3);
    await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      ${CHECKED}
      G.timeout_add(0, 3000, () => { ${UNCHECKED}; return false; });
      global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.PRESSED);
      global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED); 0`);
    await s.waitForLog(/picking a window/, mark);
    await s.waitFor(
      () => prefs(s),
      (w) => w === null,
      { what: "the preferences hidden" },
    );
    await s.keys("Escape");
    await ended(s, 1);
    frame = await prefsShown(s);

    // Refused while the rule window asks about another pick.
    await startPick(s);
    await slowClick(s, 100, 500);
    const window = await ruleWindowShown(s);
    mark = s.logMark();
    await slowClick(s, ...pickRow(frame));
    await s.waitForLog(/asked for a pick: refused/, mark);
    await frames(s, 30);
    assert.notEqual(await prefs(s), null);
    assert.equal((await ruleWindow(s))?.pid, window.pid);

    // A shell that never answers: the window stays, and once the call has
    // timed out the button asks again.
    await extension(s, "disableExtension");
    await ended(s, 2);
    await s.eval(`const Gio = imports.gi.Gio;
      global._asked = 0;
      global._mute = Gio.DBusExportedObject.wrapJSObject(\`${PICK_XML}\`,
        { ${PICK_METHOD}Async: () => { global._asked += 1; } });
      global._mute.export(Gio.DBus.session, "${PICK_PATH}"); 0`);
    const asked = (): Promise<number> => s.eval("global._asked");
    await slowClick(s, ...pickRow(frame));
    await s.waitFor(asked, (n) => n === 1, { what: "the call" });
    // Each click away from the last: GTK counts clicks in one place in quick
    // succession as a double click, which activates a row only once.
    let shift = 0;
    await s.waitFor(
      async () => {
        const [x, y] = pickRow(frame);
        shift = shift === 0 ? 200 : 0;
        await slowClick(s, x + shift, y);
        return asked();
      },
      (n) => n === 2,
      { what: "a second call, after the first timed out", timeoutMs: 15_000 },
    );
    assert.notEqual(await prefs(s), null);
    await s.eval("global._mute.unexport(); 0");
    await extension(s, "enableExtension");
  });
});
