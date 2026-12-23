// SPDX-License-Identifier: GPL-3.0-or-later

// #240, #247: tabs must stay on the bar when its holder follows another window
// with a different shadow margin. Serial: samples every paint.

import assert from "node:assert/strict";
import { test } from "node:test";

import { needs, type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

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
  return { bar: bar ? rect(bar) : null, tabs, chrome: chrome(children), fading: chrome(global.window_group.get_children()) };
})()`;

type TabPaint = { id: number; rect: Rect };
type ChromePaint = { name: string; rect: Rect };
type Paint = { bar: Rect | null; tabs: TabPaint[]; chrome: ChromePaint[]; fading: ChromePaint[] };

async function capture(
  s: Session,
  expectedBefore: number[],
  expectedAfter: number[],
  action: () => Promise<void>,
  allowHidden = false,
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
  const samples = await s.eval<Paint[]>("global.stage.disconnect(__parquetTabProbeId); __parquetTabProbe");
  assert.ok(samples.length >= 2, "sampled paints");
  const after = await s.eval<Paint>(probe);
  assert.equal(!!after.bar, expectedAfter.length > 0, "bar drawn after action");
  assert.deepEqual(after.tabs.map((tab) => tab.id).sort(), [...expectedAfter].sort(), "tabs after action");
  const persistent = expectedBefore.filter((id) => expectedAfter.includes(id));
  for (const paint of samples) {
    if (persistent.length > 0 && !allowHidden) assert.ok(paint.bar, "bar drawn on every paint");
    for (const id of paint.bar ? persistent : []) {
      assert.ok(
        paint.tabs.some((tab) => tab.id === id),
        `tab ${id} drawn on every paint`,
      );
    }
  }
  return { before, paints: samples };
}

async function waitTabs(s: Session, count: number): Promise<void> {
  await s.waitFor(
    () => s.stackThumbnails(),
    (tabs) => tabs.filter((tab) => tab.visible).length === count,
    { what: `${count} visible stack tabs` },
  );
}

async function waitFocus(s: Session, id: number): Promise<void> {
  await s.waitFor(
    () => s.focusedId(),
    (focus) => focus === id,
    { what: `window ${id} shown` },
  );
}

async function openBlackBox(s: Session, count: number): Promise<WindowState> {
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

async function join(s: Session, from: WindowState, target: WindowState): Promise<void> {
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

// Joining and leaving can resize the bar and change the tab slots. Their
// horizontal glides are intentional, but their vertical inset is constant.
function aligned(name: string, before: Paint, paints: Paint[]): string[] {
  assert.ok(before.bar);
  const inset = (before.tabs[0].rect.y - before.bar.y) / before.bar.height;
  return paints.flatMap((paint) =>
    paint.tabs.flatMap((tab) => {
      assert.ok(paint.bar);
      const expected = paint.bar.y + inset * paint.bar.height;
      return Math.abs(tab.rect.y - expected) > 1
        ? [`${name}: tab ${tab.id} at y=${tab.rect.y}, expected ${expected}`]
        : [];
    }),
  );
}

// The fade shrinks around the tab's center, which must stay at its last
// position inside the holder, including on the first paint outside it.
function fadingInPlace(name: string, actor: string, before: Paint, paints: Paint[]): string[] {
  let last = before.chrome.find((c) => c.name === actor)!.rect;
  const faults: string[] = [];
  let seen = false;
  for (const paint of paints) {
    const attached = paint.chrome.find((c) => c.name === actor);
    if (attached) last = attached.rect;
    const fading = paint.fading.find((c) => c.name === actor);
    if (!fading) continue;
    seen = true;
    for (const [axis, size] of [
      ["x", "width"],
      ["y", "height"],
    ] as const) {
      const expected = last[axis] + last[size] / 2;
      const actual = fading.rect[axis] + fading.rect[size] / 2;
      if (Math.abs(actual - expected) > 1) {
        faults.push(`${name}: fading ${actor} center on ${axis}: ${expected} → ${actual}`);
      }
    }
  }
  assert.ok(seen, `${name}: ${actor} painted during fade`);
  return faults;
}

for (const slow of [false, true]) {
  const client = slow ? ", slow client" : "";
  const flags = slow ? ["--slow-commit", "150"] : [];
  const skip = !needs.command("blackbox-terminal").ok() && "needs Black Box";
  test(`stack bar: tabs stay in place across different margins${client}`, { skip }, async (t) => {
    await withSession(t, {}, async (s) => {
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
    });
  });

  test(
    `stack bar: tabs stay aligned as a different-margin window joins, leaves and closes${client}`,
    { skip },
    async (t) => {
      await withSession(t, {}, async (s) => {
        await s.setAnimations(true);
        const [a, b] = (await openInTurn(s, 2, flags)).sort((a, b) => a.title.localeCompare(b.title));
        await join(s, b, a);
        await waitTabs(s, 2);
        await s.settled();
        const x = await openBlackBox(s, 3);
        const faults: string[] = [];
        let previous = [a.id, b.id];
        for (const [name, count, action] of [
          ["join", 3, (): Promise<void> => join(s, x, b)],
          ["leave", 2, (): Promise<void> => s.keys("Super_L", "Shift_L", "Alt_L", "l")],
          ["rejoin", 3, (): Promise<void> => join(s, x, b)],
          ["float", 2, (): Promise<void> => s.keys("Super_L", "BackSpace")],
          [
            "unfloat and rejoin",
            3,
            async (): Promise<void> => {
              await s.keys("Super_L", "BackSpace");
              await s.waitFor(
                () => s.snapshot(),
                (snap) => !snap.floating.some((f) => f.id === x.id),
                { what: "window retiled" },
              );
              await s.settled();
              await join(s, x, b);
            },
          ],
          [
            "workspace",
            2,
            async (): Promise<void> => {
              await s.eval(`global.display.focus_window.change_workspace_by_index(1, false); 0`);
            },
          ],
          [
            "return",
            3,
            async (): Promise<void> => {
              await s.eval(
                `global.get_window_actors().find(a => Number(a.meta_window.get_id()) === ${x.id}).meta_window.change_workspace_by_index(0, false); 0`,
              );
              await s.waitFor(
                () => s.windows(),
                (ws) => ws.find((w) => w.id === x.id)?.workspace === 0,
                { what: "window returned" },
              );
              await s.settled();
              await join(s, x, b);
            },
          ],
          ["close", 2, (): Promise<void> => s.closeWindow(x.id)],
        ] as const) {
          const next = count === 3 ? [a.id, b.id, x.id] : [a.id, b.id];
          const { before, paints } = await capture(
            s,
            previous,
            next,
            async () => {
              await action();
              await waitTabs(s, count);
            },
            name === "workspace",
          );
          previous = next;
          faults.push(...aligned(name, before, paints));
          if (count === 2) faults.push(...fadingInPlace(name, `parquet-stack:${x.id}`, before, paints));
        }
        const dissolved = await capture(s, previous, [], async () => {
          await s.keys("Super_L", "Shift_L", "Alt_L", "l");
          await waitTabs(s, 0);
        });
        assert.deepEqual(
          dissolved.before.chrome.map((c) => c.name).sort(),
          ["parquet-stack-bar", ...previous.map((id) => `parquet-stack:${id}`)].sort(),
          "the bar and both tabs are there to fade",
        );
        for (const actor of dissolved.before.chrome) {
          faults.push(...fadingInPlace("dissolve", actor.name, dissolved.before, dissolved.paints));
        }
        assert.deepEqual(faults, []);
      });
    },
  );
  test(`stack bar: a tab fades in place on a drag to another stack${client}`, { skip }, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [a, b] = (await openInTurn(s, 2, flags)).sort((a, b) => a.title.localeCompare(b.title));
      await join(s, b, a);
      await waitTabs(s, 2);
      await s.settled();
      const x = await openBlackBox(s, 3);
      await join(s, x, b);
      await waitTabs(s, 3);
      await s.settled();
      s.spawn("1", "0", "1", "--first-index", "4", ...flags);
      await s.waitForWindows(3);
      await s.settled();
      await s.focus(x.title);
      const windows = await s.settled();
      const from = windows.find((w) => w.id === x.id)!.frame;
      const to = windows.find((w) => w.id !== a.id && w.id !== b.id && w.id !== x.id)!.frame;
      const { before, paints } = await capture(s, [a.id, b.id, x.id], [a.id, b.id], async () => {
        const mark = s.logMark();
        await s.drag(
          x.id,
          [from.x + Math.round(from.width / 2), from.y + 12],
          [to.x + Math.round(to.width / 2), to.y + Math.round(to.height / 2)],
          { ctrl: true },
        );
        await s.waitForLog(/drag end: .* -> stack/, mark);
        await waitTabs(s, 4);
      });
      assert.deepEqual(fadingInPlace("drag", `parquet-stack:${x.id}`, before, paints), []);
    });
  });
  test(`stack bar: overflow marks fade in place when the bar goes away${client}`, async (t) => {
    await withSession(t, { flags: ["size=640x480"] }, async (s) => {
      await s.setAnimations(true);
      const [a, b, c] = (await openInTurn(s, 4, flags)).sort((a, b) => a.title.localeCompare(b.title));
      for (const window of [b, c]) {
        const from = (await s.window(window.title)).frame;
        const to = (await s.window(a.title)).frame;
        const mark = s.logMark();
        await s.drag(
          window.id,
          [from.x + Math.round(from.width / 2), from.y + 12],
          [to.x + Math.round(to.width / 2), to.y + Math.round(to.height / 2)],
          { ctrl: true },
        );
        await s.waitForLog(/drag end: .* -> stack/, mark);
        await s.settled();
      }
      await waitTabs(s, 1);
      const { before, paints } = await capture(s, [c.id], [], async () => {
        await s.setSetting("default-layout-mode", "s", "focus");
        await waitTabs(s, 0);
      });
      assert.ok(
        before.chrome.some((c) => c.name.startsWith("parquet-mark:")),
        "overflow mark drawn",
      );
      assert.deepEqual(
        before.chrome.flatMap((c) => fadingInPlace("bar removed", c.name, before, paints)),
        [],
      );
    });
  });
}

async function overview(s: Session): Promise<void> {
  await s.eval("Main.overview.show(); 0");
  await s.waitFor(
    () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
    (v) => v,
    { what: "overview open" },
  );
}

// Compare each copy's bar origin with the source's origin at the same paint.
// Undo the intentional fade scale so moving and resizing bars can be compared.
async function overviewProbe(s: Session): Promise<void> {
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

async function closingPaints(s: Session): Promise<OverviewPaint[]> {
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

function assertCopyPosition(paints: OverviewPaint[]): void {
  const faults = paints.filter(
    (p) => p.opacity > 0 && p.actual.some((v, i) => Math.abs(v - p.expected[i]) > 2),
  );
  assert.deepEqual(faults, [], "overview copy stays over the bar");
}

for (const slow of [false, true]) {
  const client = slow ? ", slow client" : "";
  const flags = slow ? ["--slow-commit", "150"] : [];
  const skip = !needs.command("blackbox-terminal").ok() && "needs Black Box";
  test(`stack bar: overview copy follows a moving bar with shadow margins${client}`, { skip }, async (t) => {
    await withSession(t, {}, async (s) => {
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
    });
  });
  test(`stack bar: overview copy of a bar made while overview is open${client}`, { skip }, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [w] = await openInTurn(s, 1, flags);
      const x = await openBlackBox(s, 2);
      await join(s, x, w);
      await waitTabs(s, 2);
      await s.settled();
      await s.setSetting("default-layout-mode", "s", "focus");
      await s.waitFor(
        () =>
          s.eval<boolean>('!global.window_group.get_children().some(a => a.name === "parquet-stack-strip")'),
        (v) => v,
        { what: "bar removed in focus mode" },
      );
      await s.settled();
      await overview(s);
      await s.setSetting("default-layout-mode", "s", "tiling");
      await s.waitFor(
        () =>
          s.eval<boolean>(
            'global.window_group.get_children().some(a => a.name === "parquet-stack-strip" && a.visible)',
          ),
        (v) => v,
        { what: "bar created in overview" },
      );
      assert.equal(
        await s.eval<boolean>(
          'global.window_group.get_children().find(a => a.name === "parquet-stack-strip").has_allocation()',
        ),
        false,
        "bar not yet allocated",
      );
      await overviewProbe(s);
      await s.eval("Main.overview.hide(); 0");
      assertCopyPosition(await closingPaints(s));
    });
  });
}
