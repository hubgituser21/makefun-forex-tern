// Draws assets/avatar.png for the agent in src/plan.mjs, in flat colour: B is a shearwater climbing off a wave,
// C a godwit turning back under the moon.
// No image library: shapes are flattened to polygons, filled with 4x4 supersampling and written as a PNG.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { PLAN } from '../src/plan.mjs';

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

function shearwater() {
  // Morning sky, sun, swell.
  fill(path('M0 0 L512 0 L512 512 L0 512 Z'), '#FFE3A8');
  fill(path('M0 0 L512 0 L512 236 Q256 292 0 236 Z'), '#8FD3C8');
  fill(path('M0 0 L512 0 L512 122 Q256 178 0 122 Z'), '#4FB0AE');
  fill(circle(118, 300, 58), '#FFF6DC');
  fill(path('M0 352 Q120 318 236 356 Q372 398 512 330 L512 512 L0 512 Z'), '#1C6E8C');
  fill(path('M0 414 Q150 368 292 416 Q410 452 512 398 L512 512 L0 512 Z'), '#155270');
  fill(path('M0 470 Q140 436 268 470 Q400 500 512 456 L512 512 L0 512 Z'), '#0E3A54');
  fill(path('M0 414 Q150 368 292 416 Q220 392 150 392 Q70 394 0 428 Z'), '#DDF3F2', 0.85);
  fill(path('M0 352 Q120 318 236 356 Q180 340 120 340 Q56 342 0 364 Z'), '#DDF3F2', 0.6);
  // The climb it follows.
  fill(ribbon('M26 446 C120 438 190 400 236 340 C262 306 300 282 344 262', 2, 18), '#FFFFFF', 0.7);
  // The bird, seen from the side and below: long stiff wings, dark back, pale under-wing.
  fill(path('M292 262 C250 214 196 156 104 92 C150 168 196 238 244 296 Z'), '#4A3B36');
  fill(path('M104 92 C150 168 196 238 244 296 L262 280 C212 218 164 156 104 92 Z'), '#C9B8A8');
  fill(path('M212 332 C244 296 300 258 356 238 C388 226 420 222 438 232 C424 256 392 278 356 294 C308 316 254 334 212 332 Z'), '#33282A');
  fill(path('M212 332 C254 334 308 316 356 294 C330 300 282 312 244 316 Z'), '#7A6A62');
  fill(path('M212 332 L168 352 L196 326 L180 312 L232 308 Z'), '#33282A');
  fill(path('M430 226 C446 224 462 230 474 244 C468 246 462 246 458 244 C450 242 440 242 432 240 Z'), '#1D1718');
  fill(path('M352 246 C372 300 392 368 402 452 C364 398 326 346 288 306 C306 280 328 258 352 246 Z'), '#33282A');
  fill(path('M402 452 C364 398 326 346 288 306 L304 296 C340 336 374 388 402 452 Z'), '#8C7B70');
  fill(circle(420, 238, 4), '#FFF6DC');
}

function godwit() {
  // Night over a tidal flat.
  fill(path('M0 0 L512 0 L512 512 L0 512 Z'), '#3B2F63');
  fill(path('M0 0 L512 0 L512 210 Q256 250 0 210 Z'), '#2A2350');
  fill(path('M0 262 Q256 236 512 262 L512 512 L0 512 Z'), '#6A4A7C');
  fill(circle(362, 146, 84), '#FBEBC8');
  fill(circle(336, 126, 13), '#EBD5A6');
  fill(circle(388, 168, 19), '#EBD5A6');
  fill(circle(372, 104, 8), '#EBD5A6');
  for (const [x, y, r] of [[60, 60, 2.6], [128, 118, 2], [208, 48, 2.4], [92, 188, 1.8], [474, 40, 2.2], [246, 104, 1.6], [28, 132, 1.8]]) fill(circle(x, y, r), '#FFFFFF');
  fill(path('M0 366 Q130 348 270 362 Q400 376 512 356 L512 512 L0 512 Z'), '#2F6C7A');
  fill(path('M0 436 Q150 414 300 430 Q420 442 512 424 L512 512 L0 512 Z'), '#1E4A5A');
  fill(path('M300 380 L424 380 L412 388 L312 388 Z'), '#FBEBC8', 0.75);
  fill(path('M320 398 L404 398 L394 405 L330 405 Z'), '#FBEBC8', 0.5);
  fill(path('M0 480 Q90 456 190 472 Q260 484 300 512 L0 512 Z'), '#7C5B45');
  // The way out, and back.
  fill(ribbon('M40 322 C150 350 420 352 452 288 C470 250 420 232 372 240', 1, 14), '#F6B26B', 0.85);
  // The bird, flying left: long upturned bill, chestnut breast, barred wing raised.
  fill(path('M236 232 C262 170 312 104 396 48 C392 122 366 190 318 252 Z'), '#8A4B2A');
  fill(path('M396 48 C392 122 366 190 318 252 L300 246 C346 184 374 118 396 48 Z'), '#4B2A1C');
  fill(path('M288 176 L352 152 L348 164 L280 188 Z'), '#F3D9B4');
  fill(path('M264 204 L336 186 L330 198 L258 216 Z'), '#F3D9B4');
  fill(path('M168 232 C196 214 250 214 304 232 C346 246 380 262 408 286 C352 300 270 304 214 286 C186 276 170 256 168 232 Z'), '#C8683A');
  fill(path('M214 286 C270 304 352 300 408 286 C380 276 340 274 300 276 C266 278 236 280 214 286 Z'), '#F3D9B4');
  fill(path('M396 274 L452 278 L424 290 L450 304 L392 294 Z'), '#4B2A1C');
  fill(circle(172, 226, 25), '#C8683A');
  fill(path('M154 212 C164 200 184 198 196 208 C184 210 168 214 152 220 Z'), '#8A4B2A');
  fill(path('M152 220 C116 220 76 212 36 192 C72 220 112 234 152 236 Z'), '#F29A4A');
  fill(path('M36 192 C52 206 72 216 92 222 L84 210 C66 206 50 200 36 192 Z'), '#2A1A16');
  fill(circle(164, 221, 4), '#1D1210');
}

({ B: shearwater, C: godwit })[PLAN.letter]();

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
