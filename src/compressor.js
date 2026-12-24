'use strict';

const { losslessOptimize } = require('./lossless');
const { prepareImages, compressImages } = require('./images');

/**
 * Build the image quality ladder, from best quality to most aggressive.
 * quality = JPEG quality, scale = fraction of original pixel dimensions.
 *
 * It is fine-grained so the result lands just past the requested size
 * instead of overshooting it (and losing more image quality than needed):
 *   1. full resolution, JPEG quality 95 -> 50 in steps of 1
 *   2. then quality 50, resolution 95% -> 35% in steps of 5%
 * Output size shrinks (near-)monotonically along the ladder, so a binary
 * search needs only a handful of trial encodes.
 *
 * @param {number} minQuality  JPEG quality floor (0 = none)
 */
function buildLadder(minQuality = 0) {
  const floorQ = Math.max(50, minQuality);
  const ladder = [];
  for (let q = 95; q >= floorQ; q--) ladder.push({ quality: q, scale: 1 });
  for (let s = 95; s >= 35; s -= 5) ladder.push({ quality: floorQ, scale: s / 100 });
  return ladder;
}

const LADDER = buildLadder();
const MIN_PERCENT = 1;
const MAX_PERCENT = 90;
const MIN_TARGET_BYTES = 1024;
const DEFAULT_DEADLINE_MS = 3 * 60 * 1000;
const EXPECTED_TRIALS = 11; // for the progress estimate

const levelLabel = (l) => `q${l.quality}@${Math.round(l.scale * 100)}%`;

function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

function normalizeOptions(input, options) {
  const opts = typeof options === 'object' && options !== null ? { ...options } : { percent: options };
  const originalSize = input.length;

  let targetSize;
  let requestedPercent;
  if (opts.targetBytes !== undefined && opts.targetBytes !== null && opts.targetBytes !== '') {
    const t = Number(opts.targetBytes);
    if (!Number.isFinite(t) || t < MIN_TARGET_BYTES) {
      throw badRequest('Target size must be at least 1 KB.');
    }
    if (t >= originalSize) {
      throw badRequest('Target size must be smaller than the current file size.');
    }
    targetSize = Math.floor(t);
    requestedPercent = Math.round((1 - targetSize / originalSize) * 1000) / 10;
  } else {
    const pct = Number(opts.percent);
    if (!Number.isInteger(pct) || pct < MIN_PERCENT || pct > MAX_PERCENT) {
      throw badRequest(`Compression percentage must be a whole number between ${MIN_PERCENT} and ${MAX_PERCENT}.`);
    }
    targetSize = Math.floor(originalSize * (1 - pct / 100));
    requestedPercent = pct;
  }

  const minQuality = Number(opts.minQuality) || 0;
  const minDpi = Number(opts.minDpi) || 0;
  if (minQuality < 0 || minQuality > 95) throw badRequest('Minimum quality must be between 0 and 95.');
  if (minDpi < 0 || minDpi > 1200) throw badRequest('Minimum DPI must be between 0 and 1200.');

  return {
    targetSize,
    requestedPercent,
    minQuality,
    minDpi,
    onProgress: typeof opts.onProgress === 'function' ? opts.onProgress : () => {},
    deadlineMs: Number(opts.deadlineMs) > 0 ? Number(opts.deadlineMs) : DEFAULT_DEADLINE_MS,
  };
}

/**
 * Compress a PDF to a target size using the least aggressive settings that
 * reach it. Text, fonts and vector graphics are never modified.
 *
 * @param {Buffer} input
 * @param {number | {
 *   percent?: number, targetBytes?: number,
 *   minQuality?: number, minDpi?: number,
 *   onProgress?: (p:{stage:string, message:string, fraction:number}) => void,
 *   deadlineMs?: number
 * }} options  a plain number is treated as `percent`
 */
async function compressPdf(input, options) {
  if (!Buffer.isBuffer(input) || input.length < 5 || input.subarray(0, 1024).indexOf('%PDF') === -1) {
    throw badRequest('The uploaded file is not a PDF.');
  }
  const { targetSize, requestedPercent, minQuality, minDpi, onProgress, deadlineMs } = normalizeOptions(input, options);
  const started = Date.now();
  const outOfTime = () => Date.now() - started > deadlineMs;
  const originalSize = input.length;
  const progress = (stage, message, fraction) => {
    try {
      onProgress({ stage, message, fraction: Math.max(0, Math.min(1, fraction)) });
    } catch {
      /* a broken listener must not break compression */
    }
  };

  let duplicatesRemoved = 0;
  let imagesSkipped = 0;
  let timedOut = false;

  const finish = (buffer, level, imagesChanged = 0) => {
    // Never hand back something bigger than what we were given.
    if (buffer.length >= originalSize) {
      buffer = input;
      level = 'original';
      imagesChanged = 0;
    }
    const finalSize = buffer.length;
    progress('done', 'Done', 1);
    return {
      buffer,
      originalSize,
      targetSize,
      finalSize,
      requestedPercent,
      achievedPercent: Math.round((1 - finalSize / originalSize) * 1000) / 10,
      targetMet: finalSize <= targetSize,
      level,
      imagesChanged,
      imagesSkipped,
      duplicatesRemoved,
      timedOut,
    };
  };

  // 1. Lossless pass (metadata, unused objects, duplicate streams, object streams)
  progress('lossless', 'Optimizing document structure (lossless)…', 0.02);
  const lossless = await losslessOptimize(input);
  duplicatesRemoved = lossless.duplicatesRemoved;
  if (lossless.buffer.length <= targetSize) return finish(lossless.buffer, 'lossless');

  // 2. Image pass – only if there is something to work on
  progress('analyzing', 'Analyzing images…', 0.08);
  const prepared = await prepareImages(lossless.buffer);
  imagesSkipped = prepared.skipped;
  const images = prepared.images;
  if (images.length === 0) return finish(lossless.buffer, 'lossless');

  const ladder = buildLadder(minQuality);
  const cache = new Map();
  let trials = 0;
  const trial = async (i, encoder) => {
    const key = `${encoder}:${i}`;
    if (!cache.has(key)) {
      trials++;
      const l = ladder[i];
      const res = l.scale < 1 ? `, ${Math.round(l.scale * 100)}% resolution` : '';
      progress('searching', `Trying JPEG quality ${l.quality}${res} (trial ${trials})…`, 0.12 + 0.85 * Math.min(trials / EXPECTED_TRIALS, 0.98));
      cache.set(key, { ...(await compressImages(lossless.buffer, l, images, encoder, { minDpi })), index: i });
      if (outOfTime()) timedOut = true;
    }
    return cache.get(key);
  };
  const meets = async (i, encoder) => (await trial(i, encoder)).buffer.length <= targetSize;

  /** Best result found so far: least aggressive one that meets the target, else the smallest. */
  const bestSoFar = () => {
    const all = [...cache.values()];
    const ok = all.filter((r) => r.buffer.length <= targetSize).sort((a, b) => a.index - b.index);
    if (ok.length) return ok[0];
    const smallest = all.sort((a, b) => a.buffer.length - b.buffer.length)[0];
    return smallest && smallest.buffer.length < lossless.buffer.length ? smallest : null;
  };
  const finishBest = () => {
    const b = bestSoFar();
    return b ? finish(b.buffer, levelLabel(ladder[b.index]), b.imagesChanged) : finish(lossless.buffer, 'lossless');
  };

  /** Least index in [lo, hi] meeting the target, given that `hi` meets it. */
  const search = async (lo, hi, encoder) => {
    while (lo < hi && !timedOut) {
      const mid = (lo + hi) >> 1;
      if (await meets(mid, encoder)) hi = mid;
      else lo = mid + 1;
    }
    return hi;
  };

  // Most aggressive allowed level can't reach target -> return the smallest we have.
  const last = ladder.length - 1;
  const worst = await trial(last, 'best');
  if (worst.buffer.length > targetSize || timedOut) return finishBest();

  // 1. Coarse binary search with the fast encoder.
  let h = await search(0, last, 'fast');
  if (timedOut) return finishBest();

  // 2. The thorough encoder is smaller at the same quality, so a slightly
  //    *better* level may still fit: refine just above the fast result.
  while (!(await meets(h, 'best'))) {
    h++; // rare; terminates because `last` meets
    if (timedOut) return finishBest();
  }
  const REFINE_WINDOW = 10;
  h = await search(Math.max(0, h - REFINE_WINDOW), h, 'best');
  // If the window was too narrow (h sits on its lower edge and the next level
  // up still fits), keep widening. When h is inside the window, h-1 was already
  // tested and cached, so this check is free.
  while (!timedOut && h > 0 && (await meets(h - 1, 'best'))) {
    h = await search(Math.max(0, h - REFINE_WINDOW), h - 1, 'best');
  }
  if (timedOut) return finishBest();

  const chosen = await trial(h, 'best');
  return finish(chosen.buffer, levelLabel(ladder[h]), chosen.imagesChanged);
}

module.exports = { compressPdf, buildLadder, LADDER, MIN_PERCENT, MAX_PERCENT };
