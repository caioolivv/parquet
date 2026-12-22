// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { Logger } from "../model/Logger.js";
import type { MetaWindow, MetaWindowActor } from "../model/types.js";
import { animationsEnabled } from "./Animations.js";

const SHAKE_MS = 200;
const SHAKE_PX = 6;
// The longest a shake waits for the window to come free, such as on a client
// that is slow to commit the move before it.
const WAIT_MS = 2000;

export interface RefusalShakeHooks {
  // Whether something of ours, or a grab, is still moving the window.
  isMoving: (window: MetaWindow) => boolean;
  // Whether relayouts place the window at all.
  isPlaced: (window: MetaWindow) => boolean;
}

interface Shake {
  window: MetaWindow;
  actor: MetaWindowActor;
  // Waits for the window to come free, then is replaced by the one that
  // shakes it.
  timeline: Clutter.Timeline;
  shaking: boolean;
  // A refused drop, whose window has yet to be sent back to its tile.
  awaitsPlacement: boolean;
}

// The short sideways shake that answers a change the layout has no room for.
// It offsets the window's actor only, so the chrome bound to it follows. One
// at a time.
export class RefusalShake {
  private readonly log = new Logger("RefusalShake");
  private current: Shake | null = null;
  private overviewId: number | null = null;

  constructor(private readonly hooks: RefusalShakeHooks) {}

  start(): void {
    this.overviewId = Main.overview.connect("showing", () => this.cancel());
  }

  // A window already waiting or shaking carries on: key repeat must not
  // restart it.
  shake(window: MetaWindow, awaitsPlacement: boolean): void {
    if (this.current?.window === window || !animationsEnabled() || Main.overview.visible) return;
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor || !actor.visible) return;
    this.cancel();
    // On the stage, not the actor, whose timelines stall while it is hidden.
    const timeline = new Clutter.Timeline({ actor: global.stage, duration: WAIT_MS });
    const shake: Shake = { window, actor, timeline, shaking: false, awaitsPlacement };
    this.current = shake;
    timeline.connect("new-frame", () => {
      if (this.isInterrupted(shake)) this.cancel();
      // A drop floated after its refusal gets no placement to wait for.
      else if (shake.awaitsPlacement && this.hooks.isPlaced(window)) return;
      else if (!this.hooks.isMoving(window) && isStill(actor)) this.run(shake);
    });
    timeline.connect("completed", () => this.cancel());
    timeline.start();
  }

  // A placement of `window`: the one a dropped window waits for, or else,
  // when it moves the window, the end of its shake.
  placed(window: MetaWindow, moved: boolean): void {
    const shake = this.current;
    if (shake?.window !== window) return;
    if (shake.awaitsPlacement) shake.awaitsPlacement = false;
    else if (moved) this.cancel();
  }

  private run(shake: Shake): void {
    shake.timeline.stop();
    const timeline = new Clutter.Timeline({ actor: global.stage, duration: SHAKE_MS });
    shake.timeline = timeline;
    shake.shaking = true;
    this.log.debug("shake %s", shake.window.get_title() ?? "?");
    timeline.connect("new-frame", () => {
      if (this.isInterrupted(shake)) {
        this.cancel();
        return;
      }
      const progress = timeline.get_progress();
      shake.actor.translation_x = SHAKE_PX * Math.sin(4 * Math.PI * progress) * (1 - progress);
    });
    timeline.connect("completed", () => this.cancel());
    timeline.start();
  }

  private isInterrupted({ actor }: Shake): boolean {
    return !actor.visible || !animationsEnabled();
  }

  // Ends the shake, of `window` only if one is given, leaving the actor
  // where it belongs. One still waiting has not touched it.
  cancel(window?: MetaWindow): void {
    const shake = this.current;
    if (!shake || (window && shake.window !== window)) return;
    this.current = null;
    shake.timeline.stop();
    // Also on a closing window, whose actor already counts as destroyed and
    // is about to be animated away.
    if (shake.shaking) shake.actor.translation_x = 0;
  }

  // As cancel(), but a shake still waiting survives: it follows the move.
  cancelRunning(window: MetaWindow): void {
    if (this.current?.shaking) this.cancel(window);
  }

  pendingSources(): number {
    return this.current ? 1 : 0;
  }

  destroy(): void {
    this.cancel();
    if (this.overviewId !== null) {
      Main.overview.disconnect(this.overviewId);
      this.overviewId = null;
    }
  }
}

// No ease of ours or the shell's is moving the actor.
function isStill(actor: MetaWindowActor): boolean {
  return (
    actor.translation_x === 0 &&
    actor.translation_y === 0 &&
    !actor.get_transition("translation-x") &&
    !actor.get_transition("translation-y")
  );
}
