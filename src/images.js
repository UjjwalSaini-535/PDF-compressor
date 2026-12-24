'use strict';

const sharp = require('sharp');
const pako = require('pako');
const { PDFName, PDFNumber, PDFArray, PDFRawStream, PDFDict, PDFRef } = require('pdf-lib');
const { loadPdf, savePdf } = require('./lossless');
const { unpredict } = require('./predictors');
const { findImagePlacements, effectiveDpi, refKey } = require('./placement');

const MIN_IMAGE_BYTES = 10 * 1024; // tiny images aren't worth touching
const MIN_DIMENSION = 16;
const MAX_PIXELS = 60_000_000; // decompression-bomb guard
const PIXEL_CACHE_BUDGET = 512 * 1024 * 1024; // decoded pixels kept in RAM across trials
const CMYK_MAX_CHANNEL_SHIFT = 6; // round-trip colour check for CMYK re-encodes (0-255 scale)

const N = (s) => PDFName.of(s);

/**
 * JPEG encoder profiles. Both produce standard progressive JPEGs (DCTDecode,
 * supported since PDF 1.3); they differ only in how hard the encoder works.
 *  fast:  Huffman optimisation + progressive  (~4x faster, used while searching)
 *  best:  + trellis quantisation              (~7% smaller at the same quality)
 */
const ENCODERS = {
  fast: { optimiseCoding: true, progressive: true },
  best: { optimiseCoding: true, progressive: true, trellisQuantisation: true },
};

// CMYK has 4 full-resolution channels (no chroma subsampling), so the
// expensive options cost ~5-10x more there; use lighter profiles.
const CMYK_ENCODERS = {
  fast: { optimiseCoding: true },
  best: { optimiseCoding: true, progressive: true },
};

const SHARP_OPTS = { failOn: 'none', limitInputPixels: MAX_PIXELS };

function filtersOf(dict) {
  const f = dict.lookup(N('Filter'));
  if (!f) return [];
  if (f instanceof PDFArray) return f.asArray().map((x) => x.toString());
  return [f.toString()];
}

function num(dict, key) {
  const v = dict.lookup(N(key));
  return v instanceof PDFNumber ? v.asNumber() : undefined;
}

/** Number of colour components for supported colour spaces, else null. */
function colorComponents(dict) {
  const cs = dict.lookup(N('ColorSpace'));
  if (!cs) return null;
  const name = cs.toString();
  if (name === '/DeviceRGB' || name === '/CalRGB') return 3;
  if (name === '/DeviceGray' || name === '/CalGray') return 1;
  if (name === '/DeviceCMYK') return 4;
  if (cs instanceof PDFArray && cs.size() >= 2) {
    const kind = cs.get(0).toString();
    if (kind === '/ICCBased') {
      const profile = cs.lookup(1);
      const n = profile && profile.dict ? num(profile.dict, 'N') : undefined;
      if (n === 1 || n === 3 || n === 4) return n;
    }
    if (kind === '/CalRGB') return 3;
    if (kind === '/CalGray') return 1;
  }
  return null; // Indexed, Separation, DeviceN, Lab ... -> leave alone
}

/**
 * Decide whether an image stream can be re-encoded safely. Returns a
 * description (without decoded pixels) or null if it must be left untouched.
 */
function describeImage(stream) {
  const d = stream.dict;
  if (stream.contents.length < MIN_IMAGE_BYTES) return null;
  if (d.has(N('ImageMask')) && d.lookup(N('ImageMask')).toString() === 'true') return null;
  if (d.has(N('Decode'))) return null;
  if (d.has(N('Mask'))) return null; // colour-key / stencil masks depend on exact pixel values

  const smask = d.lookup(N('SMask'));
  if (smask && smask.dict && smask.dict.has(N('Matte'))) return null; // Matte requires identical dims

  const width = num(d, 'Width');
  const height = num(d, 'Height');
  const bpc = num(d, 'BitsPerComponent');
  if (!width || !height || width * height > MAX_PIXELS) return null;

  const components = colorComponents(d);
  if (!components) return null;

  const filters = filtersOf(d);
  if (filters.length !== 1) return null;

  if (filters[0] === '/DCTDecode') {
    if (components === 4) {
      // Only Adobe-marked CMYK JPEGs: our encoder writes the same marker, so the
      // (inverted) colour convention is preserved exactly.
      const head = Buffer.from(stream.contents.subarray(0, 64 * 1024));
      if (head.indexOf('Adobe', 0, 'latin1') < 0) return null;
      return { kind: 'cmyk-jpeg', width, height, components };
    }
    return { kind: 'jpeg', width, height, components };
  }

  if (filters[0] === '/FlateDecode' && bpc === 8 && components !== 4) {
    const parms = d.lookup(N('DecodeParms'));
    let predict = { predictor: 1 };
    if (parms instanceof PDFDict) {
      const predictor = num(parms, 'Predictor') || 1;
      const colors = num(parms, 'Colors') || 1;
      const pbpc = num(parms, 'BitsPerComponent') || 8;
      const columns = num(parms, 'Columns') || 1;
      if (predictor > 1) {
        if (pbpc !== 8 || colors !== components || columns !== width) return null;
        if (predictor !== 2 && (predictor < 10 || predictor > 15)) return null;
      }
      predict = { predictor, colors, bpc: pbpc, columns };
    } else if (parms) {
      return null;
    }
    return { kind: 'flate', width, height, components, predict };
  }

  return null; // JBIG2, JPX, CCITT, LZW, raw CMYK ... untouched
}

/**
 * Decode an image stream to what the encoder needs: raw interleaved 8-bit
 * pixels, or (for CMYK JPEG) the original JPEG bytes. Null if not possible.
 */
async function decodePixels(stream, info) {
  const { width, height, components } = info;
  if (info.kind === 'cmyk-jpeg') {
    const input = Buffer.from(stream.contents);
    const meta = await sharp(input, SHARP_OPTS).metadata();
    if (meta.channels !== 4 || meta.space !== 'cmyk' || meta.width !== width || meta.height !== height) return null;
    return input;
  }
  if (info.kind === 'jpeg') {
    const input = Buffer.from(stream.contents);
    const meta = await sharp(input, SHARP_OPTS).metadata();
    if (meta.channels !== components) return null;
    const { data, info: out } = await sharp(input, SHARP_OPTS).raw().toBuffer({ resolveWithObject: true });
    if (out.width !== width || out.height !== height || out.channels !== components) return null;
    return data;
  }
  let raw;
  try {
    raw = unpredict(pako.inflate(stream.contents), info.predict);
  } catch {
    return null;
  }
  const need = width * height * components;
  return raw.length < need ? null : raw.subarray(0, need);
}

/** Refs of streams used as soft masks (alpha channels) by other images. */
function softMaskRefs(context) {
  const refs = new Set();
  for (const [, obj] of context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const sm = obj.dict.get(N('SMask'));
    if (sm instanceof PDFRef) refs.add(refKey(sm));
  }
  return refs;
}

/**
 * Scan a PDF once and collect the images the image pass may work on.
 * Decoded pixels are cached (within a memory budget) so that each trial of
 * the quality search only has to encode, not decode.
 *
 * @returns {Promise<{images: Array, skipped: number}>}
 */
async function prepareImages(bytes) {
  const pdfDoc = await loadPdf(bytes);
  const { context } = pdfDoc;
  const placements = findImagePlacements(pdfDoc);
  const masks = softMaskRefs(context);
  const images = [];
  let skipped = 0;
  let cached = 0;

  for (const [ref, obj] of context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || obj.dict.get(N('Subtype')) !== N('Image')) continue;
    if (masks.has(refKey(ref))) continue; // alpha masks stay lossless
    const info = describeImage(obj);
    let pixels = null;
    if (info) {
      try {
        pixels = await decodePixels(obj, info);
        // CMYK: verify once that our decode/encode keeps the colour convention.
        if (pixels && info.kind === 'cmyk-jpeg') {
          const probe = await encode(pixels, info, 75, 1, 'fast');
          if (!(await cmykRoundTripOk(pixels, probe.data))) pixels = null;
        }
      } catch {
        pixels = null;
      }
    }
    if (!pixels) {
      if (obj.contents.length >= MIN_IMAGE_BYTES) skipped++;
      continue;
    }
    const entry = {
      objectNumber: ref.objectNumber,
      generationNumber: ref.generationNumber,
      ...info,
      effectiveDpi: effectiveDpi(info.width, info.height, placements.get(refKey(ref))),
    };
    if (info.kind === 'cmyk-jpeg' || cached + pixels.length <= PIXEL_CACHE_BUDGET) {
      entry.pixels = pixels;
      if (info.kind !== 'cmyk-jpeg') cached += pixels.length;
    }
    images.push(entry);
  }
  return { images, skipped };
}

/**
 * Pixel scale to use for one image: the level's scale, but never below what
 * the minimum-DPI floor allows, and never upscaled.
 */
function imageScale(img, levelScale, minDpi) {
  if (!minDpi) return levelScale;
  if (!img.effectiveDpi) return 1; // placement unknown: don't risk going below the floor
  return Math.min(1, Math.max(levelScale, minDpi / img.effectiveDpi));
}

function targetDims(img, scale) {
  if (scale >= 1) return { width: img.width, height: img.height };
  const w = Math.round(img.width * scale);
  const h = Math.round(img.height * scale);
  if (w < MIN_DIMENSION || h < MIN_DIMENSION) return { width: img.width, height: img.height };
  return { width: w, height: h };
}

async function encode(pixels, img, quality, scale, encoder) {
  const { width, height } = targetDims(img, scale);
  const resized = width !== img.width;
  const jpegOpts = { quality, ...(img.kind === 'cmyk-jpeg' ? CMYK_ENCODERS : ENCODERS)[encoder] };

  if (img.kind === 'cmyk-jpeg') {
    let pipe = sharp(pixels, SHARP_OPTS).pipelineColourspace('cmyk');
    if (resized) pipe = pipe.resize(width, height, { kernel: 'lanczos3', fit: 'fill' });
    const data = await pipe.toColourspace('cmyk').jpeg(jpegOpts).toBuffer();
    return { data, width, height };
  }

  let pipe = sharp(pixels, { raw: { width: img.width, height: img.height, channels: img.components } });
  if (resized) pipe = pipe.resize(width, height, { kernel: 'lanczos3', fit: 'fill' });
  if (img.components === 1) pipe = pipe.toColourspace('b-w');
  const data = await pipe.jpeg(jpegOpts).toBuffer();
  return { data, width, height };
}

/**
 * Decode both CMYK JPEGs the same way and make sure the colours still match:
 * the average of every ink channel must stay put. An inverted or misread
 * CMYK image shifts these averages by ~100+, normal JPEG loss by ~1.
 */
async function cmykRoundTripOk(original, encoded) {
  const channelMeans = async (buf) => {
    const { data, info } = await sharp(buf, SHARP_OPTS)
      .pipelineColourspace('cmyk')
      .toColourspace('cmyk')
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 4) return null;
    const sums = [0, 0, 0, 0];
    for (let i = 0; i < data.length; i += 4) {
      sums[0] += data[i];
      sums[1] += data[i + 1];
      sums[2] += data[i + 2];
      sums[3] += data[i + 3];
    }
    const px = data.length / 4;
    return sums.map((s) => s / px);
  };
  const [a, b] = await Promise.all([channelMeans(original), channelMeans(encoded)]);
  if (!a || !b) return false;
  return a.every((m, i) => Math.abs(m - b[i]) <= CMYK_MAX_CHANNEL_SHIFT);
}

/**
 * Re-encode the prepared images of a PDF at a given quality level.
 * Text, fonts and vector content are never modified. An image is only
 * replaced if the new encoding is smaller than what is already there.
 *
 * @param {Buffer} bytes  lossless-optimized PDF (the one passed to prepareImages)
 * @param {{quality:number, scale:number}} level
 * @param {Array} images  `images` from prepareImages(bytes)
 * @param {'fast'|'best'} [encoder]
 * @param {{minDpi?: number}} [opts]
 */
async function compressImages(bytes, level, images, encoder = 'best', opts = {}) {
  const pdfDoc = await loadPdf(bytes);
  const { context } = pdfDoc;

  const results = await Promise.all(
    images.map(async (img) => {
      const ref = PDFRef.of(img.objectNumber, img.generationNumber);
      const stream = context.lookup(ref);
      if (!(stream instanceof PDFRawStream)) return 0;
      try {
        const pixels = img.pixels || (await decodePixels(stream, img));
        if (!pixels) return 0;
        const scale = imageScale(img, level.scale, opts.minDpi);
        const out = await encode(pixels, img, level.quality, scale, encoder);
        if (!out || out.data.length >= stream.contents.length) return 0;

        const dict = stream.dict.clone(context);
        dict.set(N('Filter'), N('DCTDecode'));
        dict.delete(N('DecodeParms'));
        dict.set(N('Width'), PDFNumber.of(out.width));
        dict.set(N('Height'), PDFNumber.of(out.height));
        dict.set(N('BitsPerComponent'), PDFNumber.of(8));
        context.assign(ref, PDFRawStream.of(dict, out.data));
        return 1;
      } catch (err) {
        if (process.env.PDFC_DEBUG) console.error(`[images] ${ref}:`, err);
        return 0; // undecodable/unencodable image: leave as-is
      }
    })
  );

  const imagesChanged = results.reduce((a, b) => a + b, 0);
  return { buffer: await savePdf(pdfDoc), imagesChanged };
}

module.exports = { prepareImages, compressImages, imageScale, describeImage };
