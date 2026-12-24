'use strict';

/**
 * Undo PDF/PNG/TIFF predictors applied before Flate compression
 * (PDF 32000-1 §7.4.4.4). Only 8 bits per component is supported.
 *
 * @param {Buffer|Uint8Array} data  inflated stream data
 * @param {{predictor?:number, colors?:number, bpc?:number, columns?:number}} parms
 * @returns {Buffer} raw interleaved pixel bytes
 */
function unpredict(data, { predictor = 1, colors = 1, bpc = 8, columns = 1 } = {}) {
  if (predictor === 1) return Buffer.from(data);
  if (bpc !== 8) throw new Error(`Unsupported BitsPerComponent ${bpc} with predictor`);

  const bpp = colors; // bytes per pixel at 8 bpc
  const rowLen = colors * columns;

  if (predictor === 2) {
    // TIFF: each sample is the difference from the same sample of the previous pixel.
    const out = Buffer.from(data);
    for (let row = 0; row + rowLen <= out.length; row += rowLen) {
      for (let i = bpp; i < rowLen; i++) out[row + i] = (out[row + i] + out[row + i - bpp]) & 0xff;
    }
    return out;
  }

  if (predictor >= 10 && predictor <= 15) {
    // PNG: every row starts with a filter-type byte.
    const stride = rowLen + 1;
    const rows = Math.floor(data.length / stride);
    const out = Buffer.alloc(rows * rowLen);
    let prev = Buffer.alloc(rowLen); // row above the first row is all zeros
    for (let r = 0; r < rows; r++) {
      const type = data[r * stride];
      const src = data.subarray(r * stride + 1, (r + 1) * stride);
      const cur = out.subarray(r * rowLen, (r + 1) * rowLen);
      for (let i = 0; i < rowLen; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev[i];
        const upLeft = i >= bpp ? prev[i - bpp] : 0;
        let v;
        switch (type) {
          case 0: v = src[i]; break;
          case 1: v = src[i] + left; break;
          case 2: v = src[i] + up; break;
          case 3: v = src[i] + ((left + up) >> 1); break;
          case 4: v = src[i] + paeth(left, up, upLeft); break;
          default: throw new Error(`Invalid PNG filter type ${type}`);
        }
        cur[i] = v & 0xff;
      }
      prev = cur;
    }
    return out;
  }

  throw new Error(`Unsupported predictor ${predictor}`);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Apply a PNG predictor (used by tests and fixtures to create predicted data).
 * @param {Buffer} raw  interleaved pixels
 * @param {number} type 0..4 filter type for every row, or 'mixed' to cycle 0..4
 */
function predictPng(raw, colors, columns, type) {
  const bpp = colors;
  const rowLen = colors * columns;
  const rows = raw.length / rowLen;
  const out = Buffer.alloc(rows * (rowLen + 1));
  for (let r = 0; r < rows; r++) {
    const t = type === 'mixed' ? r % 5 : type;
    out[r * (rowLen + 1)] = t;
    for (let i = 0; i < rowLen; i++) {
      const x = raw[r * rowLen + i];
      const left = i >= bpp ? raw[r * rowLen + i - bpp] : 0;
      const up = r > 0 ? raw[(r - 1) * rowLen + i] : 0;
      const upLeft = r > 0 && i >= bpp ? raw[(r - 1) * rowLen + i - bpp] : 0;
      const pred = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][t];
      out[r * (rowLen + 1) + 1 + i] = (x - pred) & 0xff;
    }
  }
  return out;
}

/** Apply TIFF predictor 2 (for tests). */
function predictTiff(raw, colors, columns) {
  const rowLen = colors * columns;
  const out = Buffer.from(raw);
  for (let row = 0; row + rowLen <= raw.length; row += rowLen) {
    for (let i = colors; i < rowLen; i++) out[row + i] = (raw[row + i] - raw[row + i - colors]) & 0xff;
  }
  return out;
}

module.exports = { unpredict, predictPng, predictTiff };
