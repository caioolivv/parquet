// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from "gi://Gio";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import Meta from "gi://Meta";
import Mtk from "gi://Mtk";

import { AppSizes, isGame, type Size } from "../model/AppSizes.js";
import { Logger } from "../model/Logger.js";
import type { MetaWindow, MetaWindowActor, MetaWindowConfig, WorkAreaRect } from "../model/types.js";
import { identifiersOf } from "../model/WindowRules.js";

// Owns initial window size negotiation and the remembered app sizes that
// let a new client open directly at its predicted tile.

// Where a window will be tiled.
export interface Place {
  tile: WorkAreaRect;
  monitorIndex: number;
}

export interface PresizeHooks {
  // The tile `window` would get if it entered the layout now, after the
  // windows of `ahead`, which are opening too; null when it would get none.
  predict(window: MetaWindow, ahead: MetaWindow[]): Place | null;
  // Whether another window of the same app is open.
  hasSibling(window: MetaWindow): boolean;
  // A window given a tile turned out not to belong in the layout. `own` is
  // the size its app picks, or null for a dialog, whose size nobody knows.
  rejected(window: MetaWindow, own: Size | null): void;
}

// What a window that was pre-sized got.
export interface Presized extends Place {
  own: Size;
}

interface Spawn {
  // Its client has been told its first size, so it will be drawn next.
  configured: boolean;
  given: Presized | null;
  constraint: SpawnConstraint | null;
  configureId: number;
  unmanagedId: number;
  firstFrame: { actor: MetaWindowActor; id: number } | null;
}

interface Constraint {
  tile: WorkAreaRect | null;
}
type SpawnConstraint = Constraint & Meta.ExternalConstraint;

let constraintClass: (new () => SpawnConstraint) | null = null;

function newConstraint(): SpawnConstraint {
  // registerClass's Implements does not show in the class's type.
  constraintClass ??= GObject.registerClass(
    { GTypeName: "ParquetSpawnConstraint", Implements: [Meta.ExternalConstraint] },
    class ParquetSpawnConstraint extends GObject.Object implements Constraint {
      tile: WorkAreaRect | null = null;

      vfunc_constrain(window: MetaWindow, info: { set_rect(rect: unknown): void }): boolean {
        // A maximize or full screen is the client's to ask for.
        if (this.tile && !isExpanded(window)) info.set_rect(new Mtk.Rectangle({ ...this.tile }));
        return true;
      }
    },
  ) as unknown as new () => SpawnConstraint;
  return new constraintClass();
}

function isExpanded(window: MetaWindow): boolean {
  return window.maximized_horizontally || window.maximized_vertically || window.is_fullscreen();
}

// Few windows accept a tile smaller than this. What a window accepts is not
// known until it has drawn, so it would open at its minimum, over whatever is
// beside the tile.
const MIN_TILE: Size = { width: 240, height: 160 };

const STATE_DIR = "parquet";
const STATE_FILE = "app-sizes.json";

// Gives a new window its tile before its client has drawn anything, so its
// first buffer is the tile and GNOME's open animation plays there (see
// docs/mutter.md, "First frame and spawn"). A window whose app size is not
// known opens at its own size, hidden by SpawnHold; that window teaches it (see
// AppSizes). An X11 window states its size, so it needs no teaching.
export class SpawnPresize {
  private readonly log = new Logger("SpawnPresize");
  // In the order their clients were configured, once they were.
  private readonly spawns = new Map<MetaWindow, Spawn>();
  private readonly sizes = new AppSizes();
  private createdId = 0;
  // Whether there is something to save, and whether a save is under way.
  private dirty = false;
  private saving = false;
  // Nothing is written before the file has been read, which would lose it.
  private loaded = false;
  // Told once the file no longer holds the sizes that were forgotten.
  private onForgotten: (() => void) | null = null;

  constructor(private readonly hooks: PresizeHooks) {}

  // After the tracker has started, so that at a window's first frame the
  // tracker has decided about it before `firstFrame` runs here.
  start(): void {
    this.load();
    this.createdId = global.display.connect("window-created", (_display: unknown, window: unknown) =>
      this.watch(window as MetaWindow),
    );
  }

  destroy(): void {
    if (this.createdId !== 0) global.display.disconnect(this.createdId);
    this.createdId = 0;
    for (const window of [...this.spawns.keys()]) this.end(window);
    if (this.dirty && this.loaded) this.saveNow();
    this.dirty = false;
    this.loaded = false;
    this.onForgotten = null;
    this.sizes.clear();
  }

  // The window has entered the layout at its first frame, so its geometry is
  // the layout's from here. Returns what it was given, if it was pre-sized.
  settle(window: MetaWindow): Presized | null {
    const given = this.spawns.get(window)?.given ?? null;
    this.end(window);
    return given;
  }

  // A window opened at the size its app picked: remember it.
  learn(window: MetaWindow, size: Size): void {
    const app = identifiersOf(window)[0];
    if (app === undefined || isGame(identifiersOf(window)) || !this.sizes.learn(app, size)) return;
    this.log.debug("%s picks %dx%d for itself", app, size.width, size.height);
    this.save();
  }

  // Forgets every app's size. `done` is called once that is written, so a
  // reset cut short by disable() is asked for again.
  forget(done: () => void): void {
    this.log.info("forgetting the saved window sizes");
    this.sizes.clear();
    this.onForgotten = done;
    // What the file holds is not wanted, so a load under way is not either.
    this.loaded = true;
    this.save();
  }

  private watch(window: MetaWindow): void {
    if (window.get_window_type() !== Meta.WindowType.NORMAL || window.is_override_redirect()) return;
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor) return;
    const spawn: Spawn = {
      configured: false,
      given: null,
      constraint: null,
      configureId: 0,
      unmanagedId: 0,
      firstFrame: null,
    };
    this.spawns.set(window, spawn);
    spawn.configureId = window.connect("configure", (_window: unknown, config: unknown) =>
      this.configure(window, spawn, config as MetaWindowConfig),
    );
    // A client can go before it has drawn anything.
    spawn.unmanagedId = window.connect("unmanaged", () => this.end(window, true));
    spawn.firstFrame = { actor, id: actor.connect("first-frame", () => this.firstFrame(window)) };
  }

  private configure(window: MetaWindow, spawn: Spawn, config: MetaWindowConfig): void {
    if (!config.get_is_initial()) return;
    const ahead = [...this.spawns].filter(([w, s]) => w !== window && s.configured).map(([w]) => w);
    spawn.configured = true;
    this.spawns.delete(window);
    this.spawns.set(window, spawn);

    const name = identifiersOf(window)[0] ?? "a window with no app id";
    const own = this.ownSize(window);
    if (!own) {
      this.log.debug("not pre-sizing %s: the size it picks is not known yet", name);
      return;
    }
    const refused = this.refusal(window, config);
    if (refused) {
      this.log.debug("not pre-sizing %s: %s", name, refused);
      return;
    }
    const place = this.hooks.predict(window, ahead);
    if (!place) return;
    const { tile } = place;
    if (tile.width < MIN_TILE.width || tile.height < MIN_TILE.height) {
      this.log.debug("not pre-sizing %s: its tile is only %dx%d", name, tile.width, tile.height);
      return;
    }
    const constraint = newConstraint();
    constraint.tile = tile;
    window.add_external_constraint(constraint);
    spawn.constraint = constraint;
    spawn.given = { ...place, own };
    config.set_position(tile.x, tile.y);
    config.set_size(tile.width, tile.height);
    this.log.debug("pre-sized %s to %dx%d+%d+%d", name, tile.width, tile.height, tile.x, tile.y);
  }

  private refusal(window: MetaWindow, config: MetaWindowConfig): string | null {
    const ids = identifiersOf(window);
    if (isGame(ids)) return "a game";
    if (isExpanded(window) || config.get_is_fullscreen()) return "it opens maximized or full screen";
    if (ids[0] !== undefined && this.sizes.opensLateDialogs(ids[0]) && this.hooks.hasSibling(window)) {
      return "it could be a dialog of its app";
    }
    return null;
  }

  // The size the window would open at by itself, if known.
  private ownSize(window: MetaWindow): Size | null {
    if (window.get_client_type() === Meta.WindowClientType.X11) {
      const frame = window.get_frame_rect();
      return frame.width > 0 && frame.height > 0 ? { width: frame.width, height: frame.height } : null;
    }
    const app = identifiersOf(window)[0];
    return app === undefined ? null : this.sizes.sizeOf(app);
  }

  // A window that entered the layout has been settled already. One still here
  // was turned away, at a tile nothing will ever move it from.
  private firstFrame(window: MetaWindow): void {
    const given = this.settle(window);
    if (!given) return;
    const dialog = window.get_transient_for() != null;
    const app = identifiersOf(window)[0];
    this.log.debug(
      "%s was pre-sized but is not tiled%s",
      app ?? "a window",
      dialog ? ", it is a dialog" : "",
    );
    if (dialog && app !== undefined && this.sizes.noteLateDialog(app)) this.save();
    this.hooks.rejected(window, dialog ? null : given.own);
  }

  // `gone`: the window is closing, and its actor, disposed by now, has taken
  // its handler with it.
  private end(window: MetaWindow, gone = false): void {
    const spawn = this.spawns.get(window);
    if (!spawn) return;
    this.spawns.delete(window);
    try {
      window.disconnect(spawn.configureId);
      window.disconnect(spawn.unmanagedId);
      if (spawn.constraint) window.remove_external_constraint(spawn.constraint);
    } catch {
      // The window may already be gone.
    }
    try {
      if (!gone && spawn.firstFrame) spawn.firstFrame.actor.disconnect(spawn.firstFrame.id);
    } catch {
      // So may its actor.
    }
  }

  // ---- The file ---------------------------------------------------------------

  private dir(): string {
    return GLib.build_filenamev([GLib.get_user_state_dir(), STATE_DIR]);
  }

  private path(): string {
    return GLib.build_filenamev([this.dir(), STATE_FILE]);
  }

  private load(): void {
    const file = Gio.File.new_for_path(this.path());
    file.load_contents_async(null, (_file, res) => {
      let text = "";
      try {
        text = new TextDecoder().decode(file.load_contents_finish(res)[1]);
      } catch (e) {
        // No file yet, the first time.
        this.log.debug("no app sizes loaded: %s", String(e));
      }
      // Loaded already: forget() got here first.
      if (this.createdId === 0 || this.loaded) return;
      this.sizes.load(text);
      this.loaded = true;
      if (this.dirty) this.save();
    });
  }

  private bytes(): Uint8Array {
    return new TextEncoder().encode(this.sizes.serialize());
  }

  // One write at a time; what changes meanwhile is written after it.
  private save(): void {
    this.dirty = true;
    if (this.saving || !this.loaded) return;
    this.dirty = false;
    this.saving = true;
    GLib.mkdir_with_parents(this.dir(), 0o700);
    const file = Gio.File.new_for_path(this.path());
    file.replace_contents_bytes_async(
      this.bytes(),
      null,
      false,
      Gio.FileCreateFlags.REPLACE_DESTINATION,
      null,
      (_file, res) => {
        this.saving = false;
        let written = false;
        try {
          [written] = file.replace_contents_finish(res);
        } catch (e) {
          this.log.warn("could not save app sizes: %s", String(e));
        }
        // destroy() may have written while this was under way, and lost.
        if (this.createdId === 0) return;
        if (this.dirty) this.save();
        else if (written) {
          this.onForgotten?.();
          this.onForgotten = null;
        }
      },
    );
  }

  private saveNow(): void {
    this.dirty = false;
    try {
      Gio.File.new_for_path(this.path()).replace_contents(
        this.bytes(),
        null,
        false,
        Gio.FileCreateFlags.REPLACE_DESTINATION,
        null,
      );
    } catch (e) {
      this.log.warn("could not save app sizes: %s", String(e));
    }
  }
}
