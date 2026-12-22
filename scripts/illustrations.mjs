#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later

// Writes the simplified desktop drawings of the welcome slides and the Modes
// page into illustrations/: a screen with a top bar, white windows with a
// few grey lines, GNOME's accent blue for what the drawing is about.
// Run after changing a drawing: node scripts/illustrations.mjs

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "illustrations");
const W = 320;
const H = 200;
const BAR = 12;
const GAP = 6;
const ACCENT = "#3584e4";

const BACKGROUNDS = {
  teal: ["#2a6fd0", "#1fb3a6"],
  sunset: ["#8e3d91", "#f08a3c"],
  blue: ["#3f63b8", "#6f9ce2"],
  green: ["#2e7d5b", "#7cc47a"],
  purple: ["#4b3f9e", "#b06ad8"],
  slate: ["#36414f", "#6a7f96"],
};

function screen(background, body) {
  const [from, to] = BACKGROUNDS[background];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient>
  <clipPath id="screen"><rect width="${W}" height="${H}" rx="12"/></clipPath>
  <filter id="shadow" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-opacity="0.25"/></filter>
</defs>
<g clip-path="url(#screen)">
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  <rect width="${W}" height="${BAR}" fill="#151515"/>
  <rect x="8" y="4" width="14" height="4" rx="2" fill="#fff"/>
  <rect x="${W / 2 - 12}" y="4" width="24" height="4" rx="2" fill="#bbb"/>
  <circle cx="${W - 26}" cy="6" r="2" fill="#bbb"/><circle cx="${W - 19}" cy="6" r="2" fill="#bbb"/><circle cx="${W - 12}" cy="6" r="2" fill="#bbb"/>
${body}
</g>
</svg>
`;
}

// A window: white, three dots at the top right, a few lines of content.
function win(x, y, w, h, { focused = false, faded = false, shadow = true, lines = 3, buttons = true } = {}) {
  const dots = buttons ? [0, 1, 2].map((i) => `<circle cx="${x + w - 8 - i * 6}" cy="${y + 7}" r="1.6" fill="#c0c0c0"/>`).join("") : "";
  const rows = [];
  for (let i = 0; i < lines; i++) {
    const lw = Math.max(8, (w - 20) * [0.55, 0.8, 0.45, 0.7][i % 4]);
    const ly = y + 18 + i * 8;
    if (ly + 3 < y + h - 6) rows.push(`<rect x="${x + 10}" y="${ly}" width="${lw}" height="3" rx="1.5" fill="#cfcfcf"/>`);
  }
  const ring = focused ? `<rect x="${x - 2}" y="${y - 2}" width="${w + 4}" height="${h + 4}" rx="7" fill="none" stroke="${ACCENT}" stroke-width="2.5"/>` : "";
  return `<g opacity="${faded ? 0.55 : 1}"${shadow ? ' filter="url(#shadow)"' : ""}><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="#fafafa"/>${dots}${rows.join("")}</g>${ring}`;
}

function cursor(x, y) {
  return `<path d="M${x} ${y} l0 15 l4 -4 l3 7 l3 -1.4 l-3 -6.6 l5.5 0 z" fill="#111" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/>`;
}

const top = BAR + GAP;
const inner = H - top - GAP;
const half = (W - 3 * GAP) / 2;

// Three windows tiled: one on the left, two stacked on the right.
function tiled({ focusedIndex = -1 } = {}) {
  const rightH = (inner - GAP) / 2;
  return [
    win(GAP, top, half, inner, { focused: focusedIndex === 0, lines: 4 }),
    win(GAP * 2 + half, top, half, rightH, { focused: focusedIndex === 1 }),
    win(GAP * 2 + half, top + rightH + GAP, half, rightH, { focused: focusedIndex === 2 }),
  ].join("\n");
}

// The focused window with a neighbour on each side, and an arrow towards each.
// The arrows stand for directions, not keys, which the text below names.
function directions() {
  const side = 80;
  const x = GAP * 2 + side;
  const w = W - 2 * x;
  const short = 44;
  const h = inner - 2 * (short + GAP);
  const y = top + short + GAP;
  const windows = [
    win(GAP, top, side, inner, { lines: 4 }),
    win(x, top, w, short, { lines: 2 }),
    win(x, y, w, h, { focused: true }),
    win(x, y + h + GAP, w, short, { lines: 2 }),
    win(W - GAP - side, top, side, inner, { lines: 4 }),
  ];
  const cx = x + w / 2;
  const cy = y + h / 2;
  const arrows = [[x, cy, 180], [cx, y + h + GAP / 2, 90], [cx, y - GAP / 2, 270], [x + w, cy, 0]]
    .map(([ax, ay, turn]) => `<g transform="translate(${ax} ${ay}) rotate(${turn})"><circle r="11" fill="${ACCENT}" stroke="#fff" stroke-width="1.5"/>` +
      `<path d="M-2.5 -5 L2.5 0 L-2.5 5" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></g>`);
  return [...windows, ...arrows].join("\n");
}

function scattered() {
  return [
    win(30, 36, 150, 95),
    win(150, 60, 140, 90),
    win(85, 92, 150, 90, { focused: true }),
  ].join("\n");
}

// One window in the middle, the rest as thumbnails along the right.
function focusMode() {
  const strip = 54;
  const thumbs = [0, 1, 2].map((i) => win(W - strip + 4, top + 8 + i * 44, strip - 14, 34, { lines: 1 })).join("\n");
  const mw = W - strip - 3 * GAP - 20;
  return `${win(GAP + 10, top + 10, mw, inner - 20, { focused: true, lines: 4 })}\n${thumbs}`;
}

const drawings = {
  "mode-tiling": screen("teal", tiled()),
  "mode-none": screen("sunset", scattered()),
  "mode-focus": screen("blue", focusMode()),

  "welcome-keyboard": screen("purple", directions()),
  "welcome-mouse": screen("green", `${win(GAP, top, half, inner)}
<rect x="${GAP * 2 + half}" y="${top}" width="${half}" height="${inner}" rx="5" fill="${ACCENT}" opacity="0.45"/>
<rect x="${GAP * 2 + half}" y="${top}" width="${half}" height="${inner}" rx="5" fill="none" stroke="${ACCENT}" stroke-width="2"/>
${win(120, 70, 120, 80, { faded: true })}
${cursor(200, 100)}`),
  "welcome-float": screen("slate", `<rect x="${GAP}" y="${top}" width="${half}" height="16" rx="5" fill="#e6e6e6"/>
<rect x="${GAP + 3}" y="${top + 3}" width="${half / 2 - 4}" height="10" rx="3" fill="#fafafa"/>
<rect x="${GAP + half / 2 + 6}" y="${top + 6}" width="${half / 2 - 20}" height="4" rx="2" fill="#bdbdbd"/>
<rect x="${GAP + 10}" y="${top + 7}" width="${half / 2 - 22}" height="3" rx="1.5" fill="#999"/>
${win(GAP, top + 18, half, inner - 18, { lines: 4 })}
${win(GAP * 2 + half, top, half, inner)}
${win(95, 55, 130, 95, { focused: true })}`),
  "welcome-modes": screen("blue", `${["teal", "sunset", "blue"].map((_, i) => {
    const x = 14 + i * 100;
    const body = i === 0
      ? `${win(x + 4, 52, 40, 86, { shadow: false, lines: 2 })}${win(x + 48, 52, 40, 41, { shadow: false, lines: 1 })}${win(x + 48, 97, 40, 41, { shadow: false, lines: 1 })}`
      : i === 1
        ? `${win(x + 6, 58, 52, 40, { shadow: false, lines: 1 })}${win(x + 34, 82, 54, 44, { lines: 1 })}`
        : `${win(x + 6, 56, 60, 78, { shadow: false, lines: 3 })}${[0, 1, 2].map((j) => win(x + 71, 58 + j * 26, 16, 20, { shadow: false, lines: 0, buttons: false })).join("")}`;
    return `<rect x="${x}" y="44" width="92" height="102" rx="8" fill="#000" opacity="0.25"/>${body}`;
  }).join("\n")}`),
  "welcome-rules": screen("sunset", `${tiled()}
${win(110, 64, 120, 84, { focused: true })}
<circle cx="226" cy="68" r="13" fill="#e01b24"/>
<rect x="218" y="66" width="16" height="4" rx="2" fill="#fff"/>
${cursor(170, 120)}`),
};

mkdirSync(OUT, { recursive: true });
for (const [name, svg] of Object.entries(drawings)) {
  writeFileSync(join(OUT, `${name}.svg`), svg);
}
console.log(`wrote ${Object.keys(drawings).length} drawings to ${OUT}`);
