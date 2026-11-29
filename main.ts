// main.ts — png-squeeze-01 entry: re-encode each screenshot losslessly in the smallest form this encoder finds.
//
// squeeze.mjs screens every lossless form (palette by count, luminance or first appearance; grey or
// grey-and-alpha; RGB or RGBA, with a tRNS key where one transparent value can stand in for alpha) with
// every fixed filter plus the minimum-sum and fewest-pairs heuristics, ranks the candidates with zlib at
// level 6, runs per-row brute force once on the best-screened form where rows are one or two bytes a
// pixel, then re-deflates the best two at level 9, the filtered strategy joining where a level-6 trial
// prefers it; the smallest whole file wins. Every answer is verified by decoding it back with the
// checker's own decoder and comparing RGBA; the work is fixed by the input, never by the clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.mjs';
import { squeeze } from './squeeze.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  // /input holds only instance directories on the server; skip anything else defensively.
  if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const png = squeeze(image.rgba, image.width, image.height);
  const back = decodePng(new Uint8Array(png), { width: image.width, height: image.height });
  if (!back.ok) throw new Error(`${id}: the answer does not decode (${back.why})`);
  if (back.rgba.length !== image.rgba.length) throw new Error(`${id}: the answer differs in size`);
  for (let i = 0; i < image.rgba.length; i++) {
    if (back.rgba[i] !== image.rgba[i]) throw new Error(`${id}: the answer differs at byte ${i}`);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
