// SPDX-License-Identifier: GPL-3.0-or-later

import { sameRect, withinPixel } from "../model/Rect.js";
import { type BarFlight, roomInFlight } from "../model/StripLayout.js";
import type { MetaWindow, MetaWindowActor, WindowGrab, WorkAreaRect } from "../model/types.js";
import { drawnFrame } from "../model/VisualFrame.js";
import { bufferOf, frameOf } from "./Thumbnail.js";

// Where a stack's bar goes over the window it follows, in the coordinates of
// that window's frame as drawn. A window that fills its room, the tile below
// the bar, carries the bar by itself; one its client's maximum size keeps
// smaller does not, and the bar has a way of its own to the tile (BarFlight).

interface Shown {
  window: MetaWindow;
  actor: MetaWindowActor;
}

interface Flight extends BarFlight {
  // Whether the relayout that began it has placed the window: until then a
  // moved frame is no landing.
  placed: boolean;
}

export class BarSpot {
  // Where the room starts from the window's drawn corner, and how wide it is
  // drawn against the layout's: 1 once the window is at its tile, another while
  // it waits at its old size for its client or a crossfade scales it.
  private x = 0;
  private y = 0;
  private xScale = 1;
  // The same with the window at rest. `wide` and `tall`: it fills the room that
  // way, so its edges are the room's, and the bar is as wide as it is drawn.
  private rest = { x: 0, y: 0, wide: true, tall: true };
  private flight: Flight | null = null;

  constructor(
    // The room in the layout.
    private room: WorkAreaRect,
    private readonly isAnimating: (window: MetaWindow) => boolean,
    // Where an animation of ours has the window seen, null at its frame: while
    // it waits for its client, that is the snapshot standing in for it.
    private readonly seenAt: (window: MetaWindow) => WorkAreaRect | null,
    // What the pointer has the window for, which is then not placed.
    private readonly grabOn: (window: MetaWindow) => WindowGrab | null,
  ) {}

  // Where `rect`, in the stage's coordinates once the window is at its tile, is
  // from the window's corner. In flight that corner is between pixels, and what
  // goes with it must be too.
  local(rect: WorkAreaRect): WorkAreaRect {
    const whole = (at: number): number => (this.flight ? at : Math.round(at));
    return {
      x: whole(this.x + (rect.x - this.room.x) * this.xScale),
      y: whole(this.y + rect.y - this.room.y),
      width: Math.max(1, whole(rect.width * this.xScale)),
      height: rect.height,
    };
  }

  // The corner of the window's frame at rest.
  corner(): { x: number; y: number } {
    return { x: this.room.x - this.rest.x, y: this.room.y - this.rest.y };
  }

  // Reads where the window is drawn; whether the bar's place over it changed.
  measure(window: MetaWindow, actor: MetaWindowActor | null): boolean {
    const was = { x: this.x, y: this.y, xScale: this.xScale };
    const { room } = this;
    if (actor && this.grabOn(window) === "resize") this.pin({ window, actor });
    else if (actor && this.hasLanded(window, actor)) this.flight = null;
    if (this.flight && actor) {
      const drawn = this.drawn({ window, actor });
      // Hidden, the window is behind its snapshot, still where it was.
      const hidden = this.isAnimating(window) && actor.opacity === 0;
      const at = roomInFlight(this.flight, hidden ? this.flight.window.from : drawn);
      this.x = at.x - drawn.x;
      this.y = at.y - drawn.y;
      this.xScale = at.width / room.width;
    } else {
      // The holder goes with the actor, which a snapshot need not stand over.
      const own = actor ? this.drawn({ window, actor }) : frameOf(window);
      const seen = (actor && this.seenAt(window)) ?? own;
      this.x = this.rest.x + seen.x - own.x;
      this.y = this.rest.y + seen.y - own.y;
      this.xScale = this.rest.wide && seen.width > 0 && room.width > 0 ? seen.width / room.width : 1;
    }
    return this.x !== was.x || this.y !== was.y || this.xScale !== was.xScale;
  }

  // Takes in a new layout before the window is placed: `frame` is where `shown`
  // goes in `room`, and `followed` what the bar has gone with until now.
  aim(room: WorkAreaRect, frame: WorkAreaRect, followed: Shown | null, shown: Shown | null): void {
    const from = followed ? this.roomDrawn(followed) : room;
    const moved = !sameRect(this.room, room);
    const { rest, flight } = this;
    this.room = room;
    this.flight = null;
    const fits = sameRect(frame, room) && rest.wide && rest.tall;
    if (shown && !fits && this.grabOn(shown.window)) {
      // A drag of the window takes the bar along, from the tile if that moved.
      if (moved) this.pin(shown);
      return;
    }
    this.rest = {
      x: room.x - frame.x,
      y: room.y - frame.y,
      wide: frame.width === room.width,
      tall: frame.height === room.height,
    };
    if (!shown || (fits && !flight)) return;
    const at = this.seenAt(shown.window) ?? this.drawn(shown);
    if (withinPixel(at, frame)) return;
    this.flight = {
      window: { from: at, to: frame },
      room: { from, to: room },
      placed: false,
    };
  }

  // The relayout has placed the window.
  placed(): void {
    if (this.flight) this.flight.placed = true;
  }

  // Puts the bar on the tile whatever the window's corner does, as an edge drag
  // moves that alone, on the ways the window does not fill it.
  private pin(shown: Shown): void {
    const { room, rest } = this;
    if (rest.wide && rest.tall) return;
    this.flight = null;
    const at = this.drawn(shown);
    this.rest = {
      ...rest,
      x: rest.wide ? 0 : room.x - at.x,
      y: rest.tall ? 0 : room.y - at.y,
    };
  }

  // Whether the window is done moving, or something else has it: the bar goes
  // with it from here. One whose slow client has yet to answer is not, nor one
  // that has only answered an earlier request.
  private hasLanded(window: MetaWindow, actor: MetaWindowActor): boolean {
    const { flight } = this;
    if (!flight?.placed || this.isAnimating(window)) return false;
    if (actor.scale_x !== 1 || actor.scale_y !== 1) return true;
    if (this.grabOn(window)) return true;
    if (actor.translation_x !== 0 || actor.translation_y !== 0) return false;
    const { x, y } = frameOf(window);
    const { to } = flight.window;
    return Math.abs(x - to.x) <= 1 && Math.abs(y - to.y) <= 1;
  }

  // Where the window's frame is drawn. The shell's own effects scale the bar
  // with the window, so their scale is left out.
  private drawn({ window, actor }: Shown): WorkAreaRect {
    const scaled = this.isAnimating(window);
    return drawnFrame(frameOf(window), bufferOf(window), {
      translationX: actor.translation_x,
      translationY: actor.translation_y,
      scaleX: scaled ? actor.scale_x : 1,
      scaleY: scaled ? actor.scale_y : 1,
    });
  }

  // The room as the bar is drawn along it now.
  private roomDrawn(followed: Shown): WorkAreaRect {
    if (followed.actor.is_destroyed()) return this.room;
    const at = this.drawn(followed);
    const { width, height } = this.room;
    return { x: at.x + this.x, y: at.y + this.y, width: width * this.xScale, height };
  }
}
