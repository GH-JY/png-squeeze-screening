// squeeze.mjs — lossless PNG re-encoder for png-squeeze-01.
//
// Every lossless form the image can take is screened: a palette (ordered by count, by luminance, or by first
// appearance), grey or grey-and-alpha, RGB or RGBA, each with a tRNS key when one fully transparent value
// stands in for an alpha channel. A form is filtered by every fixed PNG filter and by the minimum-sum and
// fewest-distinct-pairs heuristics. The whole candidates are ranked by zlib at level 6; then per-row brute
// force (each candidate filtered row weighed by zlib after the 32 KiB already written) is run once, on the
// form the cheap screen liked best and only where rows are one or two bytes a pixel, since it costs seconds
// per form and rarely changes the order elsewhere. The best two candidates are deflated again at level 9,
// the filtered strategy joining only where a level-6 trial prefers it, the smallest complete file winning.
// The screening follows the kit's scale.mjs (MIT); the encoder, the extra palette order, the two-stage
// budget and the level-9 final are this entry's own. Losslessness is by construction: every form carries
// the exact RGBA of every pixel.

import { constants, deflateSync } from 'node:zlib';
import { filterRow, ihdrOf, pngOf, signedSum } from './png.mjs';

/** The image's pixels as 32-bit words (a copy when its bytes do not start on a word boundary). */
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** What the image holds: every pixel opaque, every pixel grey, and its colours when at most 256. */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  const first = [];
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else {
          counts.set(c, 1);
          first.push(c);
        }
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : first.map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/** The one fully transparent value (grey or RGB) the image may key by tRNS instead of an alpha channel, else null. */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
export function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette's entries as a trial writes them: the transparent ones first (by alpha), then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const seq = order === 'appearance' ? [...colours] : [...colours].sort((x, y) => {
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const transparent = seq.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
  const opaque = seq.filter((c) => c.rgba[3] === 255);
  return [...transparent, ...opaque];
}

/** The palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/** How many bytes written before a row brute force compresses its trials after. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/** The fewest-distinct-pairs heuristic's cost. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row behind its filter byte,
 * by `choice`: a fixed filter type (0 to 4) or 'minsum', 'pairs' or 'brute', the lower type on a tie.
 */
export function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The filter choices each form is screened with before the brute-force pass. */
const PALETTE_FILTERS = Object.freeze([0, 'minsum']);
/** The filter choices the grey and RGB forms are screened with. */
const CHANNELS_FILTERS = Object.freeze([0, 1, 2, 4, 'minsum', 'pairs']);

/** The forms the image is screened in: each {colourType, bpp, samples, plte, trns, filters, tags}. */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'appearance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: PALETTE_FILTERS, tag: 'palette-' + order });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNELS_FILTERS, tag: 'channels-' + ct });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take. */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screening settings and the final level-9 settings. */
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL = Object.freeze({ level: 9, memLevel: 8 });
/** Z_RLE is never smaller on filtered rows; Z_FILTERED is tried only where a level-6 trial prefers it. */
const FILTERED_TRIAL = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_FILTERED });
/** How many screened candidates are re-deflated at level 9. */
const FINALISTS = 2;

/** The PNG of an image of `form` whose IDAT holds `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The smallest PNG this encoder finds for the image. */
export function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  const screen = (form, choice) => {
    const size = height * (width * form.bpp + 1);
    const data = filtered(form.samples, width, height, form.bpp, choice, new Uint8Array(size));
    const zlib = deflateSync(data, SCREEN);
    return { form, choice, data, zlib: zlib.length, bytes: zlib.length + chunkBytes(form) };
  };
  // Stage one: every form, every cheap filter.
  const candidates = [];
  for (const form of forms) {
    for (const choice of form.filters) candidates.push(screen(form, choice));
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  // Stage two: per-row brute force costs seconds per form, so it runs once, on the form the cheap screen
  // liked best, and only where rows are one or two bytes a pixel (palette and grey, where it has paid).
  if (candidates[0].form.bpp <= 2) {
    const brute = screen(candidates[0].form, 'brute');
    candidates.push(brute);
    candidates.sort((a, b) => a.bytes - b.bytes);
  }
  let best = null;
  const take = (c, strategy) => {
    const idat = new Uint8Array(deflateSync(c.data, { ...FINAL, strategy }));
    const bytes = idat.length + chunkBytes(c.form);
    if (best === null || bytes < best.bytes) best = { form: c.form, idat, bytes };
  };
  for (const c of candidates.slice(0, FINALISTS)) {
    take(c, constants.Z_DEFAULT_STRATEGY);
    // The deflate strategy that wins at level 9 is nearly always the one that wins a level-6 trial,
    // which costs a fraction of the level-9 pass; run the filtered strategy only when it so prefers.
    if (deflateSync(c.data, FILTERED_TRIAL).length < c.zlib) take(c, constants.Z_FILTERED);
  }
  return pngOfForm(width, height, best.form, best.idat);
}
