// Draws assets/avatar.png: an Arctic tern banking hard over an ice sea, in flat colour.
// No image library: shapes are flattened to polygons, filled with 4x4 supersampling and written as a PNG.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const SIZE = 512;
const SS = 4;
const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'assets', 'avatar.png');

const pixels = new Float64Array(SIZE * SIZE * 3);

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Flattens an SVG-like path of absolute M, L, C, Q, Z commands into one polygon. */
function path(text) {
  const t = text.match(/[MLCQZ]|-?\d+(?:\.\d+)?/g);
  const pts = [];
  let i = 0;
  let cmd = '';
  const num = () => Number(t[i++]);
  while (i < t.length) {
    if (/[MLCQZ]/.test(t[i])) cmd = t[i++];
    if (cmd === 'Z') continue;
    if (cmd === 'M' || cmd === 'L') {
      pts.push([num(), num()]);
      continue;
    }
    const [x0, y0] = pts.at(-1);
    const c = cmd === 'C' ? [num(), num(), num(), num(), num(), num()] : [num(), num(), num(), num()];
    for (let k = 1; k <= 24; k++) {
      const s = k / 24;
      const r = 1 - s;
      if (cmd === 'C') {
        pts.push([
          r ** 3 * x0 + 3 * r * r * s * c[0] + 3 * r * s * s * c[2] + s ** 3 * c[4],
          r ** 3 * y0 + 3 * r * r * s * c[1] + 3 * r * s * s * c[3] + s ** 3 * c[5],
        ]);
      } else {
        pts.push([r * r * x0 + 2 * r * s * c[0] + s * s * c[2], r * r * y0 + 2 * r * s * c[1] + s * s * c[3]]);
      }
    }
  }
  return pts;
}

function circle(cx, cy, r) {
  return Array.from({ length: 96 }, (_, k) => [cx + r * Math.cos((k * Math.PI) / 48), cy + r * Math.sin((k * Math.PI) / 48)]);
}

/** Fills a polygon (non-zero winding) over what is there. */
function fill(poly, hex, alpha = 1) {
  const colour = rgb(hex);
  const cover = new Map();
  const ys = poly.map((p) => p[1]);
  const top = Math.max(0, Math.floor(Math.min(...ys) * SS));
  const bottom = Math.min(SIZE * SS - 1, Math.ceil(Math.max(...ys) * SS));
  for (let sy = top; sy <= bottom; sy++) {
    const y = (sy + 0.5) / SS;
    const hits = [];
    for (let k = 0; k < poly.length; k++) {
      const [x1, y1] = poly[k];
      const [x2, y2] = poly[(k + 1) % poly.length];
      if (y1 <= y === y2 <= y) continue;
      hits.push([x1 + ((y - y1) / (y2 - y1)) * (x2 - x1), y1 < y2 ? 1 : -1]);
    }
    hits.sort((a, b) => a[0] - b[0]);
    let wind = 0;
    for (let k = 0; k < hits.length - 1; k++) {
      wind += hits[k][1];
      if (wind === 0) continue;
      const from = Math.max(0, Math.ceil(hits[k][0] * SS - 0.5));
      const to = Math.min(SIZE * SS - 1, Math.ceil(hits[k + 1][0] * SS - 0.5) - 1);
      for (let sx = from; sx <= to; sx++) {
        const id = Math.floor(sy / SS) * SIZE + Math.floor(sx / SS);
        cover.set(id, (cover.get(id) ?? 0) + 1);
      }
    }
  }
  for (const [id, n] of cover) {
    const a = (alpha * n) / (SS * SS);
    for (let c = 0; c < 3; c++) pixels[id * 3 + c] = pixels[id * 3 + c] * (1 - a) + colour[c] * a;
  }
}

/** A ribbon of growing width along a curve: the track the bird has just flown. */
function ribbon(text, w0, w1) {
  const mid = path(text);
  const left = [];
  const right = [];
  mid.forEach(([x, y], k) => {
    const [ax, ay] = mid[Math.max(0, k - 1)];
    const [bx, by] = mid[Math.min(mid.length - 1, k + 1)];
    const len = Math.hypot(bx - ax, by - ay) || 1;
    const w = (w0 + ((w1 - w0) * k) / (mid.length - 1)) / 2;
    left.push([x - ((by - ay) / len) * w, y + ((bx - ax) / len) * w]);
    right.push([x + ((by - ay) / len) * w, y - ((bx - ax) / len) * w]);
  });
  return [...left, ...right.reverse()];
}

// Sky, low sun, sea.
fill(path('M0 0 L512 0 L512 512 L0 512 Z'), '#F6C9A0');
fill(path('M0 0 L512 0 L512 250 Q256 205 0 250 Z'), '#F2A98B');
fill(path('M0 0 L512 0 L512 150 Q256 105 0 150 Z'), '#D9808A');
fill(circle(388, 318, 66), '#FFF0D2');
fill(path('M0 340 L512 340 L512 512 L0 512 Z'), '#1F5673');
fill(path('M0 398 Q130 384 256 398 Q390 412 512 396 L512 512 L0 512 Z'), '#17455F');
fill(path('M0 458 Q140 446 270 460 Q400 472 512 456 L512 512 L0 512 Z'), '#10344A');
fill(path('M330 352 L446 352 L438 358 L338 358 Z'), '#F9D9B0', 0.8);
fill(path('M348 368 L428 368 L420 374 L356 374 Z'), '#F9D9B0', 0.6);

// Ice.
fill(path('M0 340 L0 296 L34 282 L62 304 L96 298 L128 340 Z'), '#E9F4F8');
fill(path('M34 282 L62 304 L56 340 L22 340 Z'), '#BFDDE8');
fill(path('M24 424 L120 412 L176 426 L132 442 L46 444 Z'), '#E9F4F8');
fill(path('M46 444 L132 442 L176 426 L172 436 L134 454 L50 456 Z'), '#8FBFD1');
fill(path('M330 434 L424 422 L492 436 L446 452 L352 454 Z'), '#E9F4F8');
fill(path('M352 454 L446 452 L492 436 L488 446 L448 464 L356 466 Z'), '#8FBFD1');
fill(path('M190 484 L268 476 L318 488 L262 500 L206 500 Z'), '#CFE7EF');

// The turn: out to the right, then sharply back.
fill(ribbon('M20 118 C180 60 470 70 452 196 C444 254 372 262 316 246', 1, 15), '#FFF7EC', 0.75);

// The tern, banked: far wing, forked tail, body, near wing, cap, bill.
fill(path('M262 226 C286 176 330 120 398 60 C372 132 340 196 300 250 Z'), '#C9D6DF');
fill(path('M398 60 C382 104 364 142 344 176 L352 150 C366 118 382 88 398 60 Z'), '#33404D');
fill(path('M306 236 C352 244 402 262 462 300 C408 284 362 274 322 272 C364 288 398 312 424 346 C374 314 330 294 288 284 Z'), '#F4F8FA');
fill(path('M136 214 C170 196 214 196 258 214 C296 230 318 250 326 270 C286 290 226 284 184 262 C160 250 142 234 136 214 Z'), '#FFFFFF');
fill(path('M184 262 C226 284 286 290 326 270 C318 262 308 256 298 252 C262 266 222 268 184 262 Z'), '#D7E3EA');
fill(path('M206 232 C176 286 150 352 142 442 C178 372 226 312 292 262 C268 240 234 228 206 232 Z'), '#EDF3F6');
fill(path('M142 442 C146 394 156 350 170 312 L176 330 C164 364 152 402 142 442 Z'), '#33404D');
fill(path('M206 232 C192 256 180 282 170 312 C206 282 246 262 292 262 C268 240 234 228 206 232 Z'), '#FFFFFF');
fill(path('M137 212 C146 190 172 182 198 192 C208 196 214 202 216 208 C190 206 166 210 137 212 Z'), '#1B2530');
fill(path('M142 206 C124 206 102 214 80 230 C104 232 126 230 142 224 Z'), '#D7263D');
fill(circle(160, 204, 3.2), '#FFFFFF');

const raw = Buffer.alloc(SIZE * (SIZE * 3 + 1));
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE * 3; x++) raw[y * (SIZE * 3 + 1) + 1 + x] = Math.round(Math.min(255, Math.max(0, pixels[y * SIZE * 3 + x])));
}
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr.set([8, 2, 0, 0, 0], 8);
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, png);
console.log(`assets/avatar.png ${png.length} bytes`);
