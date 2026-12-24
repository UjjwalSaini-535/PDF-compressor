'use strict';

const pako = require('pako');
const { PDFName, PDFRef, PDFDict, PDFArray, PDFNumber, PDFRawStream, PDFStream } = require('pdf-lib');

/**
 * Find how large each image XObject is drawn on the pages, so the effective
 * resolution (DPI) of every image can be computed.
 *
 * A deliberately small content-stream interpreter: it only tracks the
 * graphics-state matrix (q / Q / cm) and image/form placement (Do).
 *
 * @param {import('pdf-lib').PDFDocument} pdfDoc
 * @returns {Map<string, {maxWidthPt:number, maxHeightPt:number}>} key = "objNum gen"
 */
function findImagePlacements(pdfDoc) {
  const { context } = pdfDoc;
  const placements = new Map();

  const record = (ref, m) => {
    // An image occupies the unit square; its drawn size is the length of the transformed axes.
    const w = Math.hypot(m[0], m[1]);
    const h = Math.hypot(m[2], m[3]);
    const key = refKey(ref);
    const prev = placements.get(key);
    if (!prev) placements.set(key, { maxWidthPt: w, maxHeightPt: h });
    else {
      prev.maxWidthPt = Math.max(prev.maxWidthPt, w);
      prev.maxHeightPt = Math.max(prev.maxHeightPt, h);
    }
  };

  const run = (contentBytes, resources, ctm, depth, visiting) => {
    if (!contentBytes || depth > 12) return;
    const xobjects = resources instanceof PDFDict ? resources.lookup(PDFName.of('XObject')) : undefined;
    const stack = [];
    let m = ctm;
    const operands = [];

    for (const tok of tokenize(contentBytes)) {
      if (tok.type === 'op') {
        const op = tok.value;
        if (op === 'q') stack.push(m);
        else if (op === 'Q') m = stack.length ? stack.pop() : ctm;
        else if (op === 'cm' && operands.length >= 6) {
          const n = operands.slice(-6).map((o) => (o.type === 'num' ? o.value : 0));
          m = multiply(n, m);
        } else if (op === 'Do' && operands.length && xobjects instanceof PDFDict) {
          const nameTok = operands[operands.length - 1];
          if (nameTok.type === 'name') {
            const raw = xobjects.get(PDFName.of(nameTok.value));
            const xobj = raw instanceof PDFRef ? context.lookup(raw) : raw;
            if (xobj instanceof PDFStream) {
              const subtype = xobj.dict.lookup(PDFName.of('Subtype'));
              if (subtype === PDFName.of('Image') && raw instanceof PDFRef) record(raw, m);
              else if (subtype === PDFName.of('Form')) {
                const key = raw instanceof PDFRef ? refKey(raw) : null;
                if (!key || !visiting.has(key)) {
                  if (key) visiting.add(key);
                  const matrix = numbers(xobj.dict.lookup(PDFName.of('Matrix'))) || [1, 0, 0, 1, 0, 0];
                  const res = xobj.dict.lookup(PDFName.of('Resources')) || resources;
                  run(decodeStream(xobj), res, multiply(matrix, m), depth + 1, visiting);
                  if (key) visiting.delete(key);
                }
              }
            }
          }
        }
        operands.length = 0;
      } else {
        operands.push(tok);
        if (operands.length > 64) operands.shift();
      }
    }
  };

  for (const page of pdfDoc.getPages()) {
    const node = page.node;
    const resources = node.Resources();
    const contents = node.Contents();
    let bytes = null;
    if (contents instanceof PDFStream) bytes = decodeStream(contents);
    else if (contents instanceof PDFArray) {
      const parts = contents
        .asArray()
        .map((r) => context.lookup(r))
        .filter((s) => s instanceof PDFStream)
        .map(decodeStream)
        .filter(Boolean);
      // Content arrays are concatenated with whitespace between parts.
      bytes = Buffer.concat(parts.flatMap((p) => [p, Buffer.from('\n')]));
    }
    run(bytes, resources, [1, 0, 0, 1, 0, 0], 0, new Set());
  }

  return placements;
}

/** Effective resolution of an image drawn at the given size. */
function effectiveDpi(pixelWidth, pixelHeight, placement) {
  if (!placement || placement.maxWidthPt <= 0 || placement.maxHeightPt <= 0) return null;
  const dx = pixelWidth / (placement.maxWidthPt / 72);
  const dy = pixelHeight / (placement.maxHeightPt / 72);
  return Math.min(dx, dy);
}

const refKey = (ref) => `${ref.objectNumber} ${ref.generationNumber}`;

function numbers(arr) {
  if (!(arr instanceof PDFArray) || arr.size() !== 6) return null;
  const out = arr.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN));
  return out.some(Number.isNaN) ? null : out;
}

/** a × b for PDF 3x2 affine matrices [a b c d e f]. */
function multiply(a, b) {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

/** Decode a content stream; returns null for filters we don't handle. */
function decodeStream(stream) {
  try {
    if (!(stream instanceof PDFRawStream)) {
      return stream.getContents ? Buffer.from(stream.getContents()) : null;
    }
    const f = stream.dict.lookup(PDFName.of('Filter'));
    const filters = !f ? [] : f instanceof PDFArray ? f.asArray().map(String) : [String(f)];
    let data = stream.contents;
    for (const name of filters) {
      if (name === '/FlateDecode' || name === '/Fl') data = pako.inflate(data);
      else return null;
    }
    return Buffer.from(data);
  } catch {
    return null;
  }
}

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

/**
 * Minimal PDF content-stream tokenizer. Yields {type:'num'|'name'|'op'|'other', value}.
 * Strings, arrays, dicts and inline image data are consumed and reported as 'other'.
 */
function* tokenize(buf) {
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const c = buf[i];
    if (WS.has(c)) { i++; continue; }
    if (c === 0x25) { // % comment
      while (i < n && buf[i] !== 0x0a && buf[i] !== 0x0d) i++;
      continue;
    }
    if (c === 0x2f) { // /Name
      let j = i + 1;
      while (j < n && !WS.has(buf[j]) && !DELIM.has(buf[j])) j++;
      yield { type: 'name', value: decodeName(buf.toString('latin1', i + 1, j)) };
      i = j;
      continue;
    }
    if (c === 0x28) { // (string) with nesting and escapes
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        if (buf[i] === 0x5c) i += 2;
        else {
          if (buf[i] === 0x28) depth++;
          else if (buf[i] === 0x29) depth--;
          i++;
        }
      }
      yield { type: 'other' };
      continue;
    }
    if (c === 0x3c) {
      if (buf[i + 1] === 0x3c) { i += 2; yield { type: 'other' }; continue; } // << (dict open)
      while (i < n && buf[i] !== 0x3e) i++; // <hex>
      i++;
      yield { type: 'other' };
      continue;
    }
    if (c === 0x3e) { i += buf[i + 1] === 0x3e ? 2 : 1; yield { type: 'other' }; continue; }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) { i++; yield { type: 'other' }; continue; }

    // number or operator keyword
    let j = i;
    while (j < n && !WS.has(buf[j]) && !DELIM.has(buf[j])) j++;
    if (j === i) { i++; continue; }
    const word = buf.toString('latin1', i, j);
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      yield { type: 'num', value: parseFloat(word) };
    } else if (word === 'BI') {
      // Inline image: skip to "ID", then binary data up to whitespace + "EI" + whitespace/end.
      const id = indexOfWord(buf, 'ID', i);
      if (id < 0) return;
      let k = id + 3;
      while (k < n) {
        if (buf[k] === 0x45 && buf[k + 1] === 0x49 && WS.has(buf[k - 1]) && (k + 2 >= n || WS.has(buf[k + 2]))) break;
        k++;
      }
      i = k + 2;
      yield { type: 'other' };
    } else {
      yield { type: 'op', value: word };
    }
  }
}

function indexOfWord(buf, word, from) {
  let k = from;
  while ((k = buf.indexOf(word, k, 'latin1')) >= 0) {
    if ((k === 0 || WS.has(buf[k - 1])) && (k + word.length >= buf.length || WS.has(buf[k + word.length]))) return k;
    k += word.length;
  }
  return -1;
}

const decodeName = (s) => s.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

module.exports = { findImagePlacements, effectiveDpi, refKey, tokenize };
