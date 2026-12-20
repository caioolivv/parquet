// SPDX-License-Identifier: GPL-3.0-or-later

// Scenario-test harness (PR-59): starts a sandboxed headless shell through
// scripts/test-session.sh, drives it and reads its state back through Eval.
//
// Every interaction with the shell goes through test-session.sh, never through
// gdbus directly: the script is what checks that a call reaches the test
// session and not the user's real one (see its header). Each scenario gets a
// fresh private directory. The directory is written by the sandbox, so
// everything in it, including the log, is read as data only.
//
// Waits are on conditions read from the shell, never on fixed sleeps. The one
// fixed delay is the polling interval.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { Snapshot } from "../../src/model/DebugSnapshot.js";
import type { AnimationRecord, WorkReport } from "../../src/model/Stats.js";
import { EvalBridge } from "./bridge.js";
import { findProblems } from "./logProblems.js";
import { countCall, newTiming, parseScriptTiming, type Timing, writeTiming } from "./timing.js";
import { Turn } from "./turns.js";

export const UUID = "parquet@caioolivv.github.io";
export const POLL_MS = 50;
// While a trace runs, reads are spaced out: each one runs on the compositor's
// thread, and at POLL_MS they delayed frames enough to change what was being
// traced (PR-33's scenario saw a second stray paint in 8 runs of 30, and in
// none of 50 with this, PR-69).
const TRACE_POLL_MS = 150;
// What one poll of settled() counts for in time: a read and its delay took
// about this long while every read forked test-session.sh.
const POLL_WINDOW_MS = 70;

function findRepoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, "scripts", "test-session.sh"))) {
    const up = dirname(dir);
    if (up === dir) throw new Error("cannot find scripts/test-session.sh above " + import.meta.url);
    dir = up;
  }
  return dir;
}

export const REPO = findRepoRoot();
const SCRIPT = join(REPO, "scripts", "test-session.sh");

// Start options, passed through to `test-session.sh start`.
export type StartOptions = {
  monitors?: number;
  // `flatpak`, `screencast`, `size=WxH[@R],...`
  flags?: string[];
};

export type Rect = { x: number; y: number; width: number; height: number };

// What Mutter says about one window: the source of truth for "where is it".
export type WindowState = {
  id: number;
  title: string;
  frame: Rect;
  monitor: number;
  workspace: number;
  maximized: boolean;
  minimized: boolean;
  transientFor: number | null;
  minSize: [number, number] | null;
  actor: {
    opacity: number;
    scaleX: number;
    scaleY: number;
    translationX: number;
    translationY: number;
    visible: boolean;
  } | null;
};

function run(args: string[], timeoutMs = 15000): Promise<string> {
  return new Promise((ok, fail) => {
    execFile(SCRIPT, args, { timeout: timeoutMs, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
      if (err) fail(new Error(`test-session.sh ${args[0]} failed: ${stderr.trim() || err.message}`));
      else ok(stdout);
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Kills a process group we started (detached), by its leader's PID. Never by
// name: gjs also runs the user's own desktop services.
function killGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

function waitExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((ok) => {
    const t = setTimeout(() => ok(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(t);
      ok(true);
    });
  });
}

// Evaluates to a WindowState per normal window (see windows()).
const WINDOWS_JS = `global.get_window_actors()
  .map(a => [a, a.meta_window])
  .filter(([a, w]) => {
    const T = imports.gi.Meta.WindowType;
    return w && [T.NORMAL, T.DIALOG, T.MODAL_DIALOG].includes(w.get_window_type());
  })
  .map(([a, w]) => {
    const f = w.get_frame_rect();
    const t = w.get_transient_for();
    const m = w.get_min_size ? w.get_min_size() : null;
    return {
      id: Number(w.get_id()),
      title: w.get_title() ?? "",
      frame: { x: f.x, y: f.y, width: f.width, height: f.height },
      monitor: w.get_monitor(),
      workspace: w.get_workspace() ? w.get_workspace().index() : -1,
      maximized: w.maximized_horizontally && w.maximized_vertically,
      minimized: w.minimized,
      transientFor: t ? Number(t.get_id()) : null,
      minSize: m && m[0] ? [m[1], m[2]] : null,
      actor: {
        opacity: a.opacity, scaleX: a.scale_x, scaleY: a.scale_y,
        translationX: a.translation_x, translationY: a.translation_y, visible: a.visible,
      },
    };
  })`;

// What the shell has cost so far, and what the extension has done, read at
// one instant (PR-67). Every field only grows: compare two reads.
export type Cost = {
  atUs: number;
  // Time on a CPU of the shell's main thread, which runs the extension.
  mainNs: number;
  // User and system time of the whole shell process, in 10ms ticks.
  processTicks: number;
  // Times the main thread went to sleep, so was woken again.
  wakeups: number;
  // Null with the extension disabled, or one that predates the counters.
  report: WorkReport | null;
};

export type WaitOptions = { timeoutMs?: number; what?: string };

export class SpawnedClient {
  constructor(readonly child: ChildProcess, readonly args: string[]) {}

  // Closes its windows by ending the client, and waits until it has exited.
  async close(): Promise<void> {
    killGroup(this.child);
    if (!(await waitExit(this.child, 5000))) {
      killGroup(this.child, "SIGKILL");
      await waitExit(this.child, 2000);
    }
  }
}

export class Session {
  readonly dir: string;
  private starter: ChildProcess | null = null;
  private bridge: EvalBridge | null = null;
  private keyboard = false;
  private pointer = false;
  private readonly clients: SpawnedClient[] = [];
  private asyncSerial = 0;
  tracing = false;
  readonly timing: Timing;

  constructor(readonly name: string) {
    this.timing = newTiming(name);
    // Kept short: the Wayland socket's path, <dir>/run/parquet-test, must
    // fit a Unix socket address (108 bytes), or clients cannot connect.
    const base = resolve(process.env.SCENARIO_DIR ?? tmpdir());
    const slug = name.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 16);
    mkdirSync(base, { recursive: true });
    this.dir = mkdtempSync(join(base, `sc-${slug}-`));
    if (join(this.dir, "run", "parquet-test").length > 100) {
      rmSync(this.dir, { recursive: true, force: true });
      throw new Error(`scenario dir ${this.dir} is too long for a socket path; set SCENARIO_DIR shorter`);
    }
    writeFileSync(join(this.dir, "scenario.txt"), name + "\n");
  }

  async start(opts: StartOptions = {}): Promise<void> {
    const args = ["start", this.dir, String(opts.monitors ?? 1), ...(opts.flags ?? [])];
    // Its own process group, so teardown takes the script, bwrap and the shell
    // together (bwrap's --die-with-parent covers the rest).
    const child = spawn(SCRIPT, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    this.starter = child;
    let out = "";
    let err = "";
    child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
    const limit = (Number(process.env.TEST_SESSION_START_TIMEOUT) || 30) * 2000 + 5000;
    const t0 = Date.now();
    while (!out.includes("ready:")) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`session did not start: ${err.trim() || out.trim()}`);
      }
      if (Date.now() - t0 > limit) throw new Error("session did not report ready in time");
      await delay(POLL_MS);
    }
    const ready = Date.now();
    this.timing.startReady = ready - t0;
    parseScriptTiming(this.timing, err);
    this.bridge = await EvalBridge.open(SCRIPT, this.dir);
    // `start` hides the overview but answers before its animation ends, and
    // until then the shell holds new windows at opacity 0.
    await this.waitFor(
      () => this.eval<boolean>("!Main.overview.visible && !Main.overview.animationInProgress"),
      (hidden) => hidden,
      { what: "the overview to finish hiding" },
    );
    this.timing.startOverview = Date.now() - ready;
  }

  // Evaluates `js` in the shell. Its completion value is returned, through
  // JSON (Eval stringifies it): plain data only. Throws on a JS exception.
  async eval<T = unknown>(js: string): Promise<T> {
    if (!this.bridge) throw new Error("eval: the session is not running");
    const t0 = performance.now();
    const reply = await this.bridge.eval(js).finally(() => countCall(this.timing, "eval", performance.now() - t0));
    if (!reply.ok) throw new Error(`eval threw: ${reply.text}\n--- code:\n${js}`);
    return (reply.text === "" ? undefined : JSON.parse(reply.text)) as T;
  }

  // One `test-session.sh` call, timed by its subcommand.
  private async call(args: string[]): Promise<string> {
    const t0 = performance.now();
    try {
      return await run(args);
    } finally {
      countCall(this.timing, args[0], performance.now() - t0);
    }
  }

  // Evaluates code that ends by calling `done(value)` (or `fail(error)`),
  // possibly later, and waits for it: for asynchronous calls such as D-Bus,
  // which must not block the shell.
  async evalAsync<T = unknown>(js: string, opts: WaitOptions = {}): Promise<T> {
    const id = ++this.asyncSerial;
    await this.eval(`global._scenarioAsync ??= {};
      global._scenarioAsync[${id}] = { done: false };
      const done = (v) => { global._scenarioAsync[${id}] = { done: true, value: v }; };
      const fail = (e) => { global._scenarioAsync[${id}] = { done: true, error: String(e) }; };
      try { ${js} } catch (e) { fail(e); }
      0`);
    const res = await this.waitFor(
      () => this.eval<{ done: boolean; value?: T; error?: string }>(
        `const r = global._scenarioAsync[${id}]; if (r.done) delete global._scenarioAsync[${id}]; r`),
      (r) => r.done,
      { what: "async eval to finish", ...opts },
    );
    if (res.error !== undefined) throw new Error(`async eval failed: ${res.error}`);
    return res.value as T;
  }

  // Polls `read` until `ok` holds for its value; returns that value. On a
  // timeout, the error carries the last value read (or the last error).
  async waitFor<V>(
    read: () => Promise<V>,
    ok: (v: V) => boolean,
    opts: WaitOptions = {},
  ): Promise<V> {
    const timeoutMs = opts.timeoutMs ?? 10000;
    const t0 = Date.now();
    let last: string;
    for (;;) {
      this.timing.polls += 1;
      // A read that throws (the window does not exist yet) is "not yet".
      try {
        const v = await read();
        if (ok(v)) return v;
        last = JSON.stringify(v, null, 1);
      } catch (e) {
        last = `error: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (Date.now() - t0 > timeoutMs) {
        throw new Error(
          `timed out after ${timeoutMs}ms waiting for ${opts.what ?? "condition"}; last read:\n${last}`,
        );
      }
      await delay(this.tracing ? TRACE_POLL_MS : POLL_MS);
    }
  }

  // ---- State ----------------------------------------------------------------

  snapshot(): Promise<Snapshot> {
    return this.eval<Snapshot>(
      `Main.extensionManager.lookup("${UUID}").stateObj.debugSnapshot()`,
    );
  }

  // Null when the installed extension predates the snapshot (a fix's parent
  // commit, when showing that a scenario catches its bug).
  async snapshotOrNull(): Promise<Snapshot | null> {
    return (await this.eval<Snapshot | null>(
      `const s = Main.extensionManager.lookup("${UUID}").stateObj;
       typeof s.debugSnapshot === "function" ? s.debugSnapshot() : null`,
    )) ?? null;
  }

  // Reading costs the shell a little itself: a caller measuring small amounts
  // subtracts the difference of two reads made back to back.
  cost(): Promise<Cost> {
    return this.eval<Cost>(`const G = imports.gi.GLib;
      const read = (p) => new TextDecoder().decode(G.file_get_contents(p)[1]);
      const status = read("/proc/thread-self/status").split(String.fromCharCode(10));
      const stat = read("/proc/self/stat");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ext = Main.extensionManager.lookup("${UUID}")?.stateObj;
      ({
        atUs: G.get_monotonic_time(),
        mainNs: Number(read("/proc/thread-self/schedstat").split(" ")[0]),
        processTicks: Number(fields[11]) + Number(fields[12]),
        wakeups: Number(status.find((l) => l.startsWith("voluntary_ctxt_switches:")).split(":")[1]),
        report: typeof ext?.debugWork === "function" ? ext.debugWork() : null,
      })`);
  }

  // The animations finished after `since` (a record's seq), and times those
  // to come: call once before the first one of interest (PR-68). Empty on a
  // build without it.
  animations(since = 0): Promise<AnimationRecord[]> {
    return this.eval<AnimationRecord[]>(
      `const e = Main.extensionManager.lookup("${UUID}").stateObj;
       typeof e.debugAnimations === "function" ? e.debugAnimations(${since}) : []`,
    );
  }

  // Every normal window Mutter knows, in stacking order of its actors.
  windows(): Promise<WindowState[]> {
    return this.eval<WindowState[]>(WINDOWS_JS);
  }

  async window(title: string): Promise<WindowState> {
    const w = (await this.windows()).find((x) => x.title === title);
    if (!w) throw new Error(`no window titled ${JSON.stringify(title)}`);
    return w;
  }

  // Waits until `count` windows (titles starting with `prefix`) are mapped.
  waitForWindows(count: number, prefix = "test-window", opts: WaitOptions = {}): Promise<WindowState[]> {
    return this.waitFor(
      async () => (await this.windows()).filter((w) => w.title.startsWith(prefix)),
      (ws) => ws.length === count,
      { what: `${count} windows titled ${prefix}*`, ...opts },
    );
  }

  // At rest: no window animating (every actor fully opaque, unscaled and
  // untranslated), no WindowTransition snapshot clone left in the window
  // group, and every frame unchanged over `stablePolls` consecutive polls and
  // for at least stablePolls * POLL_WINDOW_MS. The duration is what counts: a
  // resize still waiting on its client's commit leaves the frames unchanged,
  // however many times they are read meanwhile (PR-69).
  // A condition, not a sleep: it returns as soon as that holds.
  async settled(opts: WaitOptions & { stablePolls?: number } = {}): Promise<WindowState[]> {
    const need = opts.stablePolls ?? 3;
    let prev = "";
    let streak = 0;
    let stillSince = 0;
    const read = async (): Promise<{ ws: WindowState[]; rest: boolean }> => {
      const { ws, clones } = await this.eval<{ ws: WindowState[]; clones: number }>(`({
        ws: ${WINDOWS_JS},
        clones: global.window_group.get_children()
          .filter(a => a.visible && !(a instanceof imports.gi.Meta.WindowActor) && a.content).length,
      })`);
      const still = ws.every((w) => !w.actor || w.minimized || (
        w.actor.opacity === 255 && w.actor.scaleX === 1 && w.actor.scaleY === 1 &&
        w.actor.translationX === 0 && w.actor.translationY === 0));
      const key = JSON.stringify(ws.map((w) => [w.id, w.frame, w.monitor, w.maximized]));
      streak = still && clones === 0 && key === prev ? streak + 1 : 0;
      if (streak === 0) stillSince = performance.now();
      prev = key;
      return { ws, rest: streak >= need && performance.now() - stillSince >= need * POLL_WINDOW_MS };
    };
    const r = await this.waitFor(read, (v) => v.rest, { what: "windows at rest", ...opts });
    this.timing.settled.push(performance.now() - stillSince);
    return r.ws;
  }

  // ---- Driving --------------------------------------------------------------

  // Presses a chord (Clutter KEY_* names) and waits until every event of it
  // has been sent. What the chord *does* is then waited on by the caller.
  async keys(...names: string[]): Promise<void> {
    for (const k of names) {
      if (!/^[A-Za-z0-9_]+$/.test(k)) throw new Error(`bad key name: ${k}`);
    }
    await this.addKeyboard();
    // As `test-session.sh keys` does it: keys 30ms apart (chords sent in a
    // single instant were not recognised), counted down as they are sent.
    await this.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      const ks = ${JSON.stringify(names)}.map(n => C["KEY_" + n]);
      const evs = [...ks.map(k => [k, C.KeyState.PRESSED]), ...[...ks].reverse().map(k => [k, C.KeyState.RELEASED])];
      global._testKeysPending = (global._testKeysPending ?? 0) + evs.length;
      evs.forEach(([k, st], i) => G.timeout_add(G.PRIORITY_DEFAULT, i * 30, () => {
        global._testKb.notify_keyval(G.get_monotonic_time(), k, st);
        global._testKeysPending -= 1; return G.SOURCE_REMOVE; }));
      0`);
    await this.waitFor(
      () => this.eval<number>("global._testKeysPending ?? 0"),
      (n) => n === 0,
      { what: "key events to be sent" },
    );
  }

  // The virtual keyboard belongs to the test compositor's own seat. The seat
  // adds a new device asynchronously, and events sent before it is listed can
  // be dropped (a lost Super turns a chord into something else), so the first
  // call waits for it.
  private async addKeyboard(): Promise<void> {
    if (this.keyboard) return;
    await this.eval(`const C = imports.gi.Clutter;
      global._testKb ??= global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(C.InputDeviceType.KEYBOARD_DEVICE); 0`);
    await this.waitFor(
      () => this.eval<boolean>(`const C = imports.gi.Clutter;
        global.stage.context.get_backend().get_default_seat().list_devices().some(d =>
          d.get_device_type() === C.InputDeviceType.KEYBOARD_DEVICE &&
          d.get_device_name().startsWith("Virtual keyboard"))`),
      (listed) => listed,
      { what: "the virtual keyboard to appear on the seat" },
    );
    this.keyboard = true;
  }

  // Presses chords at exact intervals, `gapMs` apart, timed by the shell
  // rather than by separate `keys` calls (whose round trips vary): for faults
  // that need one action to land while the previous one is still animating.
  // Each chord's keys are 10ms apart. Waits until every event is sent.
  //
  // A chord must be over before the next one starts: Mutter ignores a second
  // press of a key the virtual keyboard still holds ("Received multiple
  // virtual key presses"), so overlapping chords silently lose their effect.
  async keySequence(chords: string[][], gapMs: number): Promise<void> {
    for (const k of chords.flat()) {
      if (!/^[A-Za-z0-9_]+$/.test(k)) throw new Error(`bad key name: ${k}`);
    }
    const chordMs = Math.max(...chords.map((c) => 2 * c.length * 10));
    if (chords.length > 1 && gapMs < chordMs) {
      throw new Error(`keySequence: ${gapMs}ms between chords, but a chord takes ${chordMs}ms to send`);
    }
    // Through `keys` once, so the virtual keyboard exists and is on the seat.
    await this.keys("Shift_L");
    await this.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      const chords = ${JSON.stringify(chords)};
      chords.forEach((names, i) => {
        const ks = names.map(n => C["KEY_" + n]);
        const evs = [...ks.map(k => [k, C.KeyState.PRESSED]), ...[...ks].reverse().map(k => [k, C.KeyState.RELEASED])];
        evs.forEach(([k, st], j) => {
          global._testKeysPending += 1;
          G.timeout_add(G.PRIORITY_DEFAULT, i * ${gapMs} + j * 10, () => {
            global._testKb.notify_keyval(G.get_monotonic_time(), k, st);
            global._testKeysPending -= 1; return G.SOURCE_REMOVE; });
        });
      });
      0`);
    await this.waitFor(
      () => this.eval<number>("global._testKeysPending ?? 0"),
      (n) => n === 0,
      { what: "the key sequence to be sent", timeoutMs: chords.length * gapMs + 10000 },
    );
  }

  // Drags the window `id` with a virtual pointer: presses the button at
  // `from`, starts the grab, moves to `to` in `steps` steps `stepMs` apart,
  // and releases. `path` replaces the straight line with these pointer
  // positions, one per step, ending at its last (`to` and `steps` are then
  // unused). `op` is a Meta.GrabOp name: MOVING for a drag-to-move,
  // RESIZING_E / RESIZING_W / ... for a drag-resize, with `from` on that
  // edge. `ctrl` holds Control throughout (a floating window tiles on drop
  // only with Ctrl). Returns once the button is released; wait for the
  // effect next (`drag end`, `resize end`, `refused drop` in the log).
  //
  // A synthetic press does not start a grab by itself: a window's title bar
  // and resize edges belong to its client, which would have to ask for the
  // grab. So the grab is started here, the way the shell's own top-bar drag
  // does (ui/panel.js): begin_grab_op with the pointer's sprite and position.
  // A null sprite segfaults the shell, although Mutter's introspection data
  // marks it nullable.
  //
  // Hot corners are turned off first: a new virtual pointer starts at (0, 0),
  // the hot corner, so the overview would open, skew the grab and take the
  // keyboard focus for its search.
  async drag(
    id: number,
    from: [number, number],
    to: [number, number],
    opts: {
      op?: string; ctrl?: boolean; shift?: boolean; steps?: number; stepMs?: number;
      path?: Array<[number, number]>;
    } = {},
  ): Promise<void> {
    const op = opts.op ?? "MOVING";
    if (!/^[A-Z_]+$/.test(op)) throw new Error(`bad grab op: ${op}`);
    const count = Math.max(1, opts.steps ?? 8);
    const path = opts.path ?? Array.from({ length: count }, (_, i): [number, number] => [
      from[0] + (to[0] - from[0]) * (i + 1) / count,
      from[1] + (to[1] - from[1]) * (i + 1) / count,
    ]);
    const steps = path.length;
    const stepMs = Math.max(1, opts.stepMs ?? 40);
    const ctrl = opts.ctrl ?? false;
    const shift = opts.shift ?? false;
    // Modifiers held through the whole drag, pressed with the button.
    const held = [...(ctrl ? ["C.KEY_Control_L"] : []), ...(shift ? ["C.KEY_Shift_L"] : [])];
    const press = held.map((k) => `global._testKb.notify_keyval(now(), ${k}, C.KeyState.PRESSED);`).join(" ");
    const release = held.map((k) => `global._testKb.notify_keyval(now(), ${k}, C.KeyState.RELEASED);`).join(" ");
    // Through `keys` once, so the virtual keyboard exists for the modifiers.
    if (held.length > 0) await this.keys("Shift_L");
    await this.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      new imports.gi.Gio.Settings({ schema_id: "org.gnome.desktop.interface" })
        .set_boolean("enable-hot-corners", false);
      global._testPtr ??= global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(C.InputDeviceType.POINTER_DEVICE);
      const now = () => G.get_monotonic_time();
      global._testPtr.notify_absolute_motion(now(), ${from[0]}, ${from[1]});
      ${press}
      global._testPressed = false;
      global._testPressFilter = C.Event.add_filter(global.stage, (e) => {
        if (e.type() === C.EventType.BUTTON_PRESS) global._testPressed = true;
        return false;
      });
      global._testPtr.notify_button(now(), C.BUTTON_PRIMARY, C.ButtonState.PRESSED);
      0`);
    // The press is delivered on a later turn. A grab started before it is
    // ended by it at once (drag end -> none, a few ms after drag begin).
    // global.get_pointer() shows the button down first, from the input
    // thread's state, while the event can still be on its way to the stage:
    // so the wait is for both. A press right after the virtual keyboard is
    // created (a session's first keys, which recompiles the keymap) never
    // reaches the stage at all, so the second wait gives up after a while
    // and the grab starts anyway, which works since no press can end it.
    const button1 = 1 << 8; // Clutter.ModifierType.BUTTON1_MASK
    try {
      await this.waitFor(
        () => this.eval<number[]>("global.get_pointer()"),
        ([x, y, mods]) => x === from[0] && y === from[1] && (mods & button1) !== 0,
        { what: "the virtual button to be down" },
      );
      await this.waitFor(
        () => this.eval<boolean>("global._testPressed === true"),
        (pressed) => pressed,
        { what: "the virtual button press to be dispatched", timeoutMs: 500 },
      ).catch(() => undefined);
    } finally {
      await this.eval(`imports.gi.Clutter.Event.remove_filter(global._testPressFilter); 0`);
    }
    // Before the grab, not before the press: a client that already had the
    // pointer got the press and could ask for a grab of its own.
    await this.addPointer();
    const started = await this.eval<boolean>(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      const Meta = imports.gi.Meta, Graphene = imports.gi.Graphene;
      const backend = global.stage.get_context().get_backend();
      const w = global.get_window_actors().map(a => a.meta_window)
        .find(w => Number(w.get_id()) === ${id});
      if (!w) throw new Error("no window ${id}");
      const now = () => G.get_monotonic_time();
      const ok = w.begin_grab_op(Meta.GrabOp.${op}, backend.get_pointer_sprite(global.stage),
        global.get_current_time(), new Graphene.Point({ x: ${from[0]}, y: ${from[1]} }));
      if (!ok) {
        global._testPtr.notify_button(now(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED);
        ${release}
      } else {
        global._testDragPending = ${steps + 1};
        const path = ${JSON.stringify(path)};
        for (let i = 1; i <= ${steps}; i++) {
          const [x, y] = path[i - 1];
          G.timeout_add(G.PRIORITY_DEFAULT, i * ${stepMs}, () => {
            global._testPtr.notify_absolute_motion(now(), Math.round(x), Math.round(y));
            global._testDragPending -= 1; return G.SOURCE_REMOVE; });
        }
        // Held a little past the last step, so the drag's tick sees it.
        G.timeout_add(G.PRIORITY_DEFAULT, ${steps * stepMs + 100}, () => {
          global._testPtr.notify_button(now(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED);
          ${release}
          global._testDragPending -= 1; return G.SOURCE_REMOVE; });
      }
      ok`);
    if (!started) throw new Error(`begin_grab_op(${op}) refused for window ${id}`);
    await this.waitFor(
      () => this.eval<number>("global._testDragPending ?? 0"),
      (n) => n === 0,
      { what: "the drag to be released", timeoutMs: steps * stepMs + 10000 },
    );
  }

  // A primary-button click at (x, y), from the virtual pointer drag() uses
  // (hot corners off for the same reason). Returns once the release is sent;
  // wait for its effect next.
  async click(x: number, y: number): Promise<void> {
    await this.pointTo(x, y);
    await this.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.PRESSED);
      global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED);
      0`);
  }

  // Moves the virtual pointer to (x, y), without a click, and waits until the
  // shell has it there.
  async pointTo(x: number, y: number): Promise<void> {
    await this.addPointer();
    await this.eval(`global._testPtr.notify_absolute_motion(
      imports.gi.GLib.get_monotonic_time(), ${Math.round(x)}, ${Math.round(y)}); 0`);
    await this.waitFor(
      () => this.eval<number[]>("global.get_pointer()"),
      ([px, py]) => px === Math.round(x) && py === Math.round(y),
      { what: "the virtual pointer to arrive" },
    );
  }

  // The virtual pointer, with hot corners off first (a new pointer starts at
  // (0, 0)). Like the keyboard, the seat adds it asynchronously: a press sent
  // before it is listed could end the grab started right after it (PR-69:
  // hidden while every step forked a script).
  private async addPointer(): Promise<void> {
    if (this.pointer) return;
    await this.eval(`const C = imports.gi.Clutter;
      new imports.gi.Gio.Settings({ schema_id: "org.gnome.desktop.interface" })
        .set_boolean("enable-hot-corners", false);
      global._testPtr ??= global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(C.InputDeviceType.POINTER_DEVICE); 0`);
    await this.waitFor(
      () => this.eval<boolean>(`global.stage.context.get_backend().get_default_seat().list_devices()
        .some(d => d.get_device_name().startsWith("Virtual") &&
          d.get_device_type() === imports.gi.Clutter.InputDeviceType.POINTER_DEVICE)`),
      (listed) => listed,
      { what: "the virtual pointer to appear on the seat" },
    );
    this.pointer = true;
  }

  // Focus mode's thumbnails (PR-57): each clone's window id and where it is
  // drawn on the stage, read from the clone actors themselves.
  thumbnails(prefix = "parquet-thumb:"): Promise<Array<{ id: number; rect: Rect; visible: boolean }>> {
    return this.eval(`global.window_group.get_children()
      .filter(c => (c.name ?? "").startsWith(${JSON.stringify(prefix)}))
      .map(c => {
        const [x, y] = c.get_transformed_position(), [w, h] = c.get_transformed_size();
        return { id: Number(c.name.split(":")[1]), visible: c.visible,
          rect: { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) } };
      })`);
  }

  // The tabs of stacks' bars (PR-39), read as thumbnails() reads those.
  stackThumbnails(): Promise<Array<{ id: number; rect: Rect; visible: boolean }>> {
    return this.thumbnails("parquet-stack:");
  }

  // Runs scripts/spawn-windows.js in the session. Its windows live until the
  // returned client is closed (teardown closes any left open).
  spawn(...args: string[]): SpawnedClient {
    // The client's output goes to <dir>/spawn-N.log, kept with the rest.
    const log = openSync(join(this.dir, `spawn-${this.clients.length + 1}.log`), "w");
    const child = spawn(SCRIPT, ["spawn", this.dir, ...args], {
      detached: true,
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    const client = new SpawnedClient(child, args);
    this.clients.push(client);
    return client;
  }

  // Focuses (activates) the window with this title, and waits until it is the
  // focus window.
  async focus(title: string): Promise<void> {
    await this.eval(`const w = global.get_window_actors().map(a => a.meta_window)
        .find(w => w.get_title() === ${JSON.stringify(title)});
      if (!w) throw new Error("no window " + ${JSON.stringify(title)});
      w.activate(global.get_current_time()); 0`);
    await this.waitFor(
      () => this.eval<string | null>("global.display.focus_window?.get_title() ?? null"),
      (t) => t === title,
      { what: `${title} to have focus` },
    );
  }

  // Launches an allowlisted app (`test-session.sh app`).
  async app(name: string): Promise<void> {
    await this.call(["app", this.dir, name]);
  }

  async screenshot(file: string): Promise<string> {
    return (await this.call(["shot", this.dir, join(this.dir, file)])).trim();
  }

  async traceStart(): Promise<void> {
    await this.call(["trace", this.dir, "start"]);
    this.tracing = true;
  }

  // Records the screen with GNOME's screencast (a session started with the
  // `screencast` flag). `name` has no extension: the recorder adds one, and
  // the real path is returned.
  async recStart(name: string): Promise<string> {
    return (await this.call(["rec", this.dir, "start", join(this.dir, name)])).trim();
  }

  async recStop(): Promise<void> {
    await this.call(["rec", this.dir, "stop"]);
  }

  // Stops the trace and returns its lines.
  async traceStop(file = "trace.txt"): Promise<string[]> {
    const path = join(this.dir, file);
    await this.call(["trace", this.dir, "stop", path]);
    this.tracing = false;
    return readFileSync(path, "utf8").split("\n").filter((l) => l !== "");
  }

  // ---- Settings -------------------------------------------------------------

  // Sets one of the extension's GSettings keys, through the extension's own
  // settings object, so its change handlers see it (the session keeps
  // settings in memory: nothing outlives the session). `type` is a GVariant
  // type string: "as", "i", "b", "d".
  async setSetting(key: string, type: string, value: unknown): Promise<void> {
    await this.eval(`Main.extensionManager.lookup("${UUID}").stateObj.getSettings()
      .set_value(${JSON.stringify(key)}, new imports.gi.GLib.Variant(${JSON.stringify(type)}, ${JSON.stringify(value)})); 0`);
  }

  // GNOME's own animation switch, the only one there is (PR-67). Returns once
  // the shell has taken it in.
  async setAnimations(on: boolean): Promise<void> {
    await this.eval(`new imports.gi.Gio.Settings({schema_id: "org.gnome.desktop.interface"})
      .set_boolean("enable-animations", ${on}); 0`);
    await this.waitFor(
      () => this.eval<boolean>("imports.gi.St.Settings.get().enable_animations"),
      (v) => v === on,
      { what: `the shell's animations ${on ? "on" : "off"}` },
    );
  }

  // Locks and unlocks the session as the extension sees it. The sandbox has
  // no logind, so the shell builds no screen shield and cannot really lock;
  // what reaches the extension is the session mode switching to and from
  // `unlock-dialog`, which these drive directly. That switch is what PR-41
  // broke on: the shell disables any extension that does not list the mode
  // in its metadata's session-modes. Not covered: the shield itself, and
  // what a real lock does to the monitors (simulate a monitor going away
  // with applyMonitors instead, as the PR-52/53 scenarios do).
  async lock(): Promise<void> {
    await this.eval(`Main.sessionMode.pushMode("unlock-dialog"); 0`);
    await this.waitFor(() => this.eval<boolean>("Main.sessionMode.isLocked"), (v) => v === true, {
      what: "the session to lock",
    });
  }

  async unlock(): Promise<void> {
    await this.eval(`Main.sessionMode.popMode("unlock-dialog"); 0`);
    await this.waitFor(() => this.eval<boolean>("Main.sessionMode.isLocked"), (v) => v === false, {
      what: "the session to unlock",
    });
  }

  // The extension's state as the shell's extension manager reports it:
  // 1 is ACTIVE (ExtensionState in extensionUtils.js).
  extensionState(): Promise<number> {
    return this.eval<number>(`Main.extensionManager.lookup("${UUID}").state`);
  }

  // GNOME binds Super+H to minimize, which fires along with our focus-left
  // in the sandbox (schema-default keybindings). Clear it before driving H.
  async clearMinimizeBinding(): Promise<void> {
    await this.eval(`new imports.gi.Gio.Settings({ schema_id: "org.gnome.desktop.wm.keybindings" })
      .set_strv("minimize", []); 0`);
  }

  // Monitor geometries and work areas, by index.
  monitors(): Promise<Array<{ geometry: Rect; workArea: Rect }>> {
    return this.eval(`Array.from({ length: global.display.get_n_monitors() }, (_, i) => {
      const g = global.display.get_monitor_geometry(i);
      const a = global.workspace_manager.get_active_workspace().get_work_area_for_monitor(i);
      return { geometry: { x: g.x, y: g.y, width: g.width, height: g.height },
               workArea: { x: a.x, y: a.y, width: a.width, height: a.height } };
    })`);
  }

  async focusedId(): Promise<number | null> {
    return this.eval<number | null>("global.display.focus_window ? Number(global.display.focus_window.get_id()) : null");
  }

  // Closes the window with this id (as its close button would).
  async closeWindow(id: number): Promise<void> {
    await this.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${id})?.delete(global.get_current_time()); 0`);
    await this.waitFor(() => this.windows(), (ws) => !ws.some((w) => w.id === id), {
      what: `window ${id} to close`,
    });
  }

  // ---- Monitors (Mutter's DisplayConfig, called by the shell itself) --------

  // GetCurrentState, reduced to what ApplyMonitorsConfig needs.
  displayState(): Promise<{
    serial: number;
    monitors: Array<{ connector: string; currentMode: string }>;
    logical: Array<{ x: number; y: number; scale: number; primary: boolean; connectors: string[] }>;
  }> {
    return this.evalAsync(`
      const Gio = imports.gi.Gio, GLib = imports.gi.GLib;
      Gio.DBus.session.call("org.gnome.Mutter.DisplayConfig", "/org/gnome/Mutter/DisplayConfig",
        "org.gnome.Mutter.DisplayConfig", "GetCurrentState", null, null,
        Gio.DBusCallFlags.NONE, -1, null, (c, res) => {
          try {
            const [serial, monitors, logical] = c.call_finish(res).deepUnpack();
            done({
              serial,
              monitors: monitors.map(([[connector], modes]) => ({
                connector,
                currentMode: (modes.find(m => m[6]["is-current"]?.deepUnpack()) ?? modes[0])[0],
              })),
              logical: logical.map(([x, y, scale, , primary, mons]) => ({
                x, y, scale, primary, connectors: mons.map(m => m[0]),
              })),
            });
          } catch (e) { fail(e); }
        });`);
  }

  // ApplyMonitorsConfig, method 1 (temporary). Each logical monitor is placed
  // at (x, y) with one connector in its current mode.
  async applyMonitors(
    logical: Array<{ x: number; y: number; scale?: number; primary: boolean; connector: string }>,
  ): Promise<void> {
    const state = await this.displayState();
    const mode = new Map(state.monitors.map((m) => [m.connector, m.currentMode]));
    const lm = logical.map((l) => [
      l.x, l.y, l.scale ?? 1, 0, l.primary,
      [[l.connector, mode.get(l.connector) ?? "1920x1080@60.000", {}]],
    ]);
    await this.evalAsync(`
      const Gio = imports.gi.Gio, GLib = imports.gi.GLib;
      Gio.DBus.session.call("org.gnome.Mutter.DisplayConfig", "/org/gnome/Mutter/DisplayConfig",
        "org.gnome.Mutter.DisplayConfig", "ApplyMonitorsConfig",
        new GLib.Variant("(uua(iiduba(ssa{sv}))a{sv})", [${state.serial}, 1, ${JSON.stringify(lm)}, {}]),
        null, Gio.DBusCallFlags.NONE, -1, null, (c, res) => {
          try { c.call_finish(res); done(true); } catch (e) { fail(e); }
        });`);
  }

  monitorCount(): Promise<number> {
    return this.eval<number>("global.display.get_n_monitors()");
  }

  // ---- Log ------------------------------------------------------------------

  logLines(): string[] {
    const path = join(this.dir, "session.log");
    return existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  }

  // A position in the log, for slicing out what one step produced.
  logMark(): number {
    return this.logLines().length;
  }

  logSince(mark: number): string[] {
    return this.logLines().slice(Math.max(0, mark - 1));
  }

  // The extension's own lines since `since` (by default, the whole session).
  tilingLog(since = 0): string[] {
    return this.logSince(since).filter((l) => l.includes("[parquet]") || l.includes(UUID));
  }

  // Waits for a log line matching `re` after `mark`; returns it.
  async waitForLog(re: RegExp, mark: number, opts: WaitOptions = {}): Promise<string> {
    const hits = await this.waitFor(
      async () => this.logSince(mark).filter((l) => re.test(l)),
      (h) => h.length > 0,
      { what: `a log line matching ${re}`, ...opts },
    );
    return hits[0];
  }

  // The extension's warnings and errors over the whole session, its first
  // enable() included (see logProblems.ts).
  problems(allow: RegExp[] = []): string[] {
    return findProblems(this.logLines(), UUID, allow);
  }

  // ---- Teardown -------------------------------------------------------------

  async stop(): Promise<void> {
    for (const c of this.clients) await c.close();
    await this.bridge?.close();
    this.bridge = null;
    if (this.starter) {
      killGroup(this.starter);
      if (!(await waitExit(this.starter, 5000))) {
        killGroup(this.starter, "SIGKILL");
        await waitExit(this.starter, 2000);
      }
      this.starter = null;
    }
  }

  removeDir(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export type ScenarioOptions = StartOptions & {
  // Log lines (warnings/errors of ours) this scenario expects; anything else
  // fails it.
  allowProblems?: RegExp[];
  // Requirements checked before starting; an unmet one skips the scenario
  // with its reason.
  requires?: Requirement[];
};

// Runs `body` against a fresh session and always tears it down. On failure,
// a screenshot (and the trace, if one was running) is saved in the session's
// directory, which is kept; its path and the extension's log lines are added
// to the error. On success the directory is removed unless
// KEEP_SCENARIO_DIRS=1.
export async function withSession(
  t: TestContext,
  opts: ScenarioOptions,
  body: (s: Session) => Promise<void>,
): Promise<void> {
  for (const r of opts.requires ?? []) {
    if (!r.ok()) {
      t.skip(r.reason);
      return;
    }
  }
  const turn = await Turn.toStart();
  try {
    await inSession(new Session(t.name), opts, body, turn);
  } finally {
    turn.end();
  }
}

async function inSession(
  s: Session,
  opts: ScenarioOptions,
  body: (s: Session) => Promise<void>,
  turn: Turn,
): Promise<void> {
  let failure: unknown = null;
  let started = 0;
  try {
    await s.start(opts);
    await turn.alone();
    started = Date.now();
    await body(s);
    const problems = s.problems(opts.allowProblems);
    if (problems.length > 0) {
      throw new Error(`extension logged warnings or errors:\n${problems.join("\n")}`);
    }
  } catch (e) {
    failure = e;
  }
  if (failure !== null) {
    try {
      await s.screenshot("failure.png");
      if (s.tracing) await s.traceStop("failure-trace.txt");
    } catch {
      // The session may be what failed.
    }
  }
  const done = Date.now();
  await s.stop();
  s.timing.body = started ? done - started : 0;
  s.timing.teardown = Date.now() - done;
  s.timing.failed = failure !== null;
  writeTiming(s.timing);
  if (failure !== null) {
    const log = s.tilingLog().slice(-40).join("\n");
    const msg = failure instanceof Error ? failure.message : String(failure);
    const err = new Error(
      `${msg}\n\nartifacts kept in ${s.dir} (session.log, failure.png)\n` +
        `--- last [parquet] log lines ---\n${log}`,
    );
    if (failure instanceof Error) err.stack = `${err.message}\n${failure.stack ?? ""}`;
    throw err;
  }
  if (process.env.KEEP_SCENARIO_DIRS !== "1") s.removeDir();
}

// Requirement helpers.
export type Requirement = { ok: () => boolean; reason: string };

export const needs = {
  flatpakApp: (appId: string): Requirement => ({
    ok: (): boolean => existsSync(join(process.env.HOME ?? "", ".local/share/flatpak/app", appId)),
    reason: `needs the Flatpak app ${appId}, not installed for this user`,
  }),
  command: (cmd: string): Requirement => ({
    ok: (): boolean => (process.env.PATH ?? "").split(":").some((p) => existsSync(join(p, cmd))),
    reason: `needs ${cmd} on PATH`,
  }),
};
