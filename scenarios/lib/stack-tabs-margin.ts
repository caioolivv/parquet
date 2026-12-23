// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";

import type { Rect, Session, WindowState } from "./session.js";
import { openInTurn } from "./steps.js";

export async function waitTabs(s: Session, count: number): Promise<void> {
  await s.waitFor(
    () => s.stackThumbnails(),
    (tabs) => tabs.filter((tab) => tab.visible).length === count,
    { what: `${count} visible stack tabs` },
  );
}

export async function openBlackBox(s: Session, count: number): Promise<WindowState> {
  await s.app("blackbox");
  await s.waitFor(
    () => s.windows(),
    (ws) => ws.length === count,
    { what: "Black Box mapped" },
  );
  const windows = await s.settled();
  const x = windows.find((win) => !win.title.startsWith("test-window"))!;
  assert.ok(x, "Black Box exists");
  await s.waitFor(
    async () => {
      const { tiles } = await s.snapshot();
      const ws = await s.windows();
      return (
        tiles.some((tile) => tile.id === x.id) &&
        tiles.every((tile) =>
          ws.some(
            (w) =>
              w.id === tile.id &&
              w.frame.x === tile.x &&
              w.frame.y === tile.y &&
              w.frame.width === tile.width &&
              w.frame.height === tile.height,
          ),
        )
      );
    },
    (placed) => placed,
    { what: "Black Box and its neighbors placed in their tiles" },
  );
  await s.settled();
  const margins = await s.eval<
    Record<number, number[]>
  >(`Object.fromEntries(global.get_window_actors().map(a => {
    const w = a.meta_window, f = w.get_frame_rect(), b = w.get_buffer_rect();
    return [Number(w.get_id()), [f.x - b.x, f.y - b.y]];
  }))`);
  for (const w of windows.filter((w) => w.id !== x.id)) {
    assert.notDeepEqual(margins[w.id], margins[x.id], `different window margins: ${JSON.stringify(margins)}`);
  }
  return x;
}

export async function join(s: Session, from: WindowState, target: WindowState): Promise<void> {
  const f = (await s.window(from.title)).frame;
  const to = (await s.window(target.title)).frame;
  const dx = to.x + to.width / 2 - f.x - f.width / 2;
  const dy = to.y + to.height / 2 - f.y - f.height / 2;
  await s.focus(from.title);
  await s.keys(
    "Super_L",
    "Shift_L",
    "Alt_L",
    Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? "h" : "l") : dy < 0 ? "k" : "j",
  );
}

export async function overview(s: Session): Promise<void> {
  await s.eval("Main.overview.show(); 0");
  await s.waitFor(
    () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
    (v) => v,
    { what: "overview open" },
  );
}

// Compare each copy's bar origin with the source's origin at the same paint.
// Undo the intentional fade scale so moving and resizing bars can be compared.
export async function overviewProbe(s: Session): Promise<void> {
  await s.eval(`globalThis.__parquetOverviewPaints = [];
    globalThis.__parquetOverviewId = global.stage.connect("after-paint", () => {
      const h = global.window_group.get_children().find(a => a.name === "parquet-stack-strip");
      const bar = h?.get_children().find(a => a.name === "parquet-stack-bar");
      const copy = Main.uiGroup.get_children().find(a => a.name === "parquet-overview-copy:parquet-stack-strip");
      if (!bar || !h || (!copy?.mapped && !h.mapped)) return;
      const origin = a => {
        const [x, y] = a.get_transformed_position();
        const [px, py] = a.get_pivot_point();
        return [x - px * a.width * (1 - a.scale_x) + bar.x,
          y - py * a.height * (1 - a.scale_y) + bar.y];
      };
      const expected = [h.x + h.translation_x + bar.x, h.y + h.translation_y + bar.y];
      const actual = origin(copy?.mapped ? copy : h);
      __parquetOverviewPaints.push({ copy: !!copy?.mapped, opacity: (copy ?? h).opacity, expected, actual, x: h.x, y: h.y });
    }); 0`);
}

type OverviewPaint = {
  copy: boolean;
  opacity: number;
  expected: number[];
  actual: number[];
  x: number;
  y: number;
};

export async function closingPaints(s: Session): Promise<OverviewPaint[]> {
  await s.waitFor(
    () => s.eval<boolean>("Main.overview.visible || Main.overview.animationInProgress"),
    (v) => !v,
    { what: "overview closed" },
  );
  await s.settled();
  const paints = await s.eval<OverviewPaint[]>(
    "global.stage.disconnect(__parquetOverviewId); __parquetOverviewPaints",
  );
  assert.ok(
    paints.some((p) => p.copy && p.opacity > 0),
    "overview copy drawn",
  );
  assert.ok(
    paints.some((p) => !p.copy),
    "real bar drawn",
  );
  return paints;
}

export function assertCopyPosition(paints: OverviewPaint[]): void {
  const faults = paints.filter(
    (p) => p.opacity > 0 && p.actual.some((v, i) => Math.abs(v - p.expected[i]) > 2),
  );
  assert.deepEqual(faults, [], "overview copy stays over the bar");
}

export async function assertMovingCopy(s: Session, flags: string[]): Promise<void> {
  await s.setAnimations(true);
  const [a, b] = (await openInTurn(s, 2, flags)).sort((a, b) => a.frame.x - b.frame.x);
  await s.focus(b.title);
  const x = await openBlackBox(s, 3);
  await join(s, x, b);
  await waitTabs(s, 2);
  await s.settled();
  await overview(s);
  await overviewProbe(s);
  await s.eval(
    `Main.overview.hide(); global.get_window_actors().find(a => Number(a.meta_window.get_id()) === ${a.id}).meta_window.delete(global.get_current_time()); 0`,
  );
  const paints = await closingPaints(s);
  assert.ok(
    new Set(paints.filter((p) => p.copy).map((p) => `${p.x},${p.y}`)).size > 1,
    "holder moved while copied",
  );
  assertCopyPosition(paints);
}

const read = (anchor: number): string => `(() => {
  const rect = a => {
    const e = a.get_transformed_extents();
    return { x: e.get_x(), y: e.get_y(), width: e.get_width(), height: e.get_height() };
  };
  const holder = global.window_group.get_children().find(a => a.name === "parquet-stack-strip" && a.mapped &&
    a.get_children().some(c => c.name === "parquet-stack:${anchor}"));
  const children = holder?.get_children().filter(a => a.mapped) ?? [];
  const bar = children.find(a => a.name === "parquet-stack-bar");
  const chrome = actors => actors.filter(a => a.mapped && a.get_paint_opacity() > 0 &&
    (a.name === "parquet-stack-bar" || a.name?.startsWith("parquet-stack:") || a.name?.startsWith("parquet-mark:")))
    .map(a => ({ name: a.name, rect: rect(a) }));
  const tabs = children.filter(a => a.name?.startsWith("parquet-stack:"))
    .map(a => ({ id: Number(a.name.split(":")[1]), rect: rect(a) }));
  return { focus: global.display.focus_window ? Number(global.display.focus_window.get_id()) : null,
    bar: bar ? rect(bar) : null, tabs, chrome: chrome(children), fading: chrome(global.window_group.get_children()) };
})()`;

type TabPaint = { id: number; rect: Rect };
type ChromePaint = { name: string; rect: Rect };
export type Paint = {
  focus: number | null;
  bar: Rect | null;
  tabs: TabPaint[];
  chrome: ChromePaint[];
  fading: ChromePaint[];
};

export async function capture(
  s: Session,
  expectedBefore: number[],
  expectedAfter: number[],
  action: () => Promise<void>,
  // `glides` is false for a client that outlasts the commit wait, which has no glide.
  { allowHidden = false, glides = true } = {},
): Promise<{ before: Paint; paints: Paint[] }> {
  const probe = read(expectedBefore[0]);
  const before = await s.eval<Paint>(probe);
  assert.ok(before.bar);
  assert.deepEqual(before.tabs.map((tab) => tab.id).sort(), [...expectedBefore].sort(), "tabs before action");
  await s.eval(`globalThis.__parquetTabProbe = [];
    globalThis.__parquetTabProbeId = global.stage.connect("after-paint", () => {
      const paint = ${probe};
      __parquetTabProbe.push(paint);
    }); 0`);
  await action();
  await s.settled();
  const paints = await s.eval<Paint[]>("global.stage.disconnect(__parquetTabProbeId); __parquetTabProbe");
  assert.ok(paints.length >= 2, "sampled paints");
  const after = await s.eval<Paint>(probe);
  assert.equal(!!after.bar, expectedAfter.length > 0, "bar drawn after action");
  assert.deepEqual(after.tabs.map((tab) => tab.id).sort(), [...expectedAfter].sort(), "tabs after action");
  const persistent = expectedBefore.filter((id) => expectedAfter.includes(id));
  for (const paint of paints) {
    if (persistent.length > 0 && !allowHidden) assert.ok(paint.bar, "bar drawn on every paint");
    for (const id of paint.bar ? persistent : []) {
      assert.ok(
        paint.tabs.some((tab) => tab.id === id),
        `tab ${id} drawn on every paint`,
      );
    }
  }
  assert.ok(
    paints.some(
      (paint) =>
        paint.focus === after.focus &&
        paint.tabs
          .map((tab) => tab.id)
          .sort()
          .join() === [...expectedAfter].sort().join(),
    ),
    "the resulting bar was painted",
  );
  const resized = persistent.length !== expectedBefore.length || persistent.length !== expectedAfter.length;
  if (glides && resized && persistent.length > 0) {
    const positions = (paint: Paint, id: number): number[] => {
      const tab = paint.tabs.find((t) => t.id === id);
      if (!tab || !paint.bar) return [];
      return [tab.rect.x, tab.rect.width, paint.bar.x, paint.bar.width];
    };
    assert.ok(
      persistent.some((id) => {
        const start = positions(before, id);
        const end = positions(after, id);
        return paints.some((paint) =>
          positions(paint, id).some(
            (v, i) =>
              Math.abs(v - start[i]) > 1 &&
              Math.abs(v - end[i]) > 1 &&
              v > Math.min(start[i], end[i]) &&
              v < Math.max(start[i], end[i]),
          ),
        );
      }),
      "a persistent tab or its bar was painted between its old and new geometry",
    );
  }
  return { before, paints };
}

async function waitFocus(s: Session, id: number): Promise<void> {
  await s.waitFor(
    () => s.focusedId(),
    (focus) => focus === id,
    { what: `window ${id} shown` },
  );
}

function stationary(name: string, before: Paint, paints: Paint[]): string[] {
  return paints.flatMap((paint) =>
    paint.tabs.flatMap((tab) => {
      const start = before.tabs.find((t) => t.id === tab.id)!;
      return ["x", "y"].flatMap((axis) => {
        const key = axis as "x" | "y";
        return Math.abs(tab.rect[key] - start.rect[key]) > 1
          ? [`${name}: tab ${tab.id} moved on ${key}: ${start.rect[key]} → ${tab.rect[key]}`]
          : [];
      });
    }),
  );
}

export async function assertTabPositions(s: Session, flags: string[]): Promise<void> {
  await s.setAnimations(true);
  const [w] = await openInTurn(s, 1, flags);
  const x = await openBlackBox(s, 2);
  await join(s, x, w);
  await waitTabs(s, 2);
  await s.settled();
  const faults: string[] = [];
  for (const [name, target, action] of [
    ["shortcut", w.id, (): Promise<void> => s.keys("Super_L", "bracketleft")],
    [
      "tab click",
      x.id,
      async (): Promise<void> => {
        const tab = (await s.stackThumbnails()).find((tab) => tab.id === x.id)!;
        await s.click(tab.rect.x + tab.rect.width / 2, tab.rect.y + tab.rect.height / 2);
      },
    ],
    ["Alt+Tab", w.id, (): Promise<void> => s.keys("Alt_L", "Tab")],
  ] as const) {
    const { before, paints } = await capture(s, [w.id, x.id], [w.id, x.id], async () => {
      await action();
      await waitFocus(s, target);
    });
    faults.push(...stationary(name, before, paints));
  }
  assert.deepEqual(faults, []);
}
