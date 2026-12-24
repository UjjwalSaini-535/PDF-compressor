'use strict';

const crypto = require('crypto');
const pako = require('pako');
const {
  PDFDocument,
  PDFName,
  PDFRef,
  PDFDict,
  PDFArray,
  PDFRawStream,
  PDFStream,
} = require('pdf-lib');

/**
 * Load a PDF for editing. Throws a user-friendly error for encrypted/broken files.
 */
async function loadPdf(bytes) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (err && /encrypt/i.test(err.message)) {
      const e = new Error('This PDF is password-protected; remove the password first (e.g. open it and "Print to PDF") and try again.');
      e.status = 400;
      throw e;
    }
    const e = new Error('The file could not be read as a valid PDF.');
    e.status = 400;
    throw e;
  }
}

/** Remove document-level metadata and page thumbnails (no visual impact). */
function stripMetadata(pdfDoc) {
  const { context, catalog } = pdfDoc;
  delete context.trailerInfo.Info;
  catalog.delete(PDFName.of('Metadata'));
  catalog.delete(PDFName.of('PieceInfo'));
  for (const page of pdfDoc.getPages()) {
    page.node.delete(PDFName.of('Thumb'));
    page.node.delete(PDFName.of('PieceInfo'));
  }
}

/**
 * Delete indirect objects that cannot be reached from the trailer
 * (left-over revisions, orphaned resources, etc.).
 */
function removeUnreachableObjects(pdfDoc) {
  const { context } = pdfDoc;
  const reachable = new Set();
  const stack = [];
  const roots = [context.trailerInfo.Root, context.trailerInfo.Info, context.trailerInfo.Encrypt];
  for (const r of roots) if (r) stack.push(r);

  while (stack.length) {
    const obj = stack.pop();
    if (obj instanceof PDFRef) {
      const key = obj.toString();
      if (reachable.has(key)) continue;
      reachable.add(key);
      const target = context.lookup(obj);
      if (target) stack.push(target);
    } else if (obj instanceof PDFDict) {
      for (const [, v] of obj.entries()) stack.push(v);
    } else if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i++) stack.push(obj.get(i));
    } else if (obj instanceof PDFStream) {
      stack.push(obj.dict);
    }
  }

  for (const [ref] of context.enumerateIndirectObjects()) {
    if (!reachable.has(ref.toString())) context.delete(ref);
  }
}

/**
 * Merge byte-identical streams (the same image, font or content stream stored
 * several times) into one shared object. Only streams are merged, never
 * dictionaries such as pages, so the document structure stays valid.
 * @returns {number} number of duplicate objects removed
 */
function dedupeStreams(pdfDoc) {
  const { context } = pdfDoc;
  let removed = 0;

  for (let pass = 0; pass < 3; pass++) {
    const firstByHash = new Map();
    const replace = new Map(); // dup ref string -> canonical PDFRef
    for (const [ref, obj] of context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      const hash = crypto
        .createHash('sha1')
        .update(obj.dict.toString())
        .update('\0')
        .update(obj.contents)
        .digest('hex');
      const first = firstByHash.get(hash);
      if (first) replace.set(ref.toString(), first);
      else firstByHash.set(hash, ref);
    }
    if (replace.size === 0) break;

    const swap = (v) => (v instanceof PDFRef && replace.has(v.toString()) ? replace.get(v.toString()) : null);
    const rewrite = (obj) => {
      if (obj instanceof PDFDict) {
        for (const [k, v] of obj.entries()) {
          const r = swap(v);
          if (r) obj.set(k, r);
          else if (v instanceof PDFDict || v instanceof PDFArray) rewrite(v);
        }
      } else if (obj instanceof PDFArray) {
        for (let i = 0; i < obj.size(); i++) {
          const v = obj.get(i);
          const r = swap(v);
          if (r) obj.set(i, r);
          else if (v instanceof PDFDict || v instanceof PDFArray) rewrite(v);
        }
      } else if (obj instanceof PDFStream) {
        rewrite(obj.dict);
      }
    };
    for (const [, obj] of context.enumerateIndirectObjects()) rewrite(obj);
    for (const key of ['Root', 'Info']) {
      const r = swap(context.trailerInfo[key]);
      if (r) context.trailerInfo[key] = r;
    }
    for (const [ref] of context.enumerateIndirectObjects()) {
      if (replace.has(ref.toString())) context.delete(ref);
    }
    removed += replace.size;
  }
  return removed;
}

/** Flate-compress any stream that is currently stored without a filter. */
function deflateUncompressedStreams(pdfDoc) {
  const { context } = pdfDoc;
  for (const [ref, obj] of context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    if (obj.dict.has(PDFName.of('Filter'))) continue;
    const raw = obj.contents;
    if (raw.length < 64) continue;
    const packed = pako.deflate(raw, { level: 9 });
    if (packed.length >= raw.length) continue;
    const dict = obj.dict.clone(context);
    dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
    dict.delete(PDFName.of('DecodeParms'));
    context.assign(ref, PDFRawStream.of(dict, packed));
  }
}

/** Serialize compactly (cross-reference + object streams). */
async function savePdf(pdfDoc) {
  return Buffer.from(
    await pdfDoc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false })
  );
}

/**
 * Lossless pass: nothing that affects rendering is touched.
 * @param {Buffer} bytes
 * @returns {Promise<{buffer: Buffer, duplicatesRemoved: number}>}
 */
async function losslessOptimize(bytes) {
  const pdfDoc = await loadPdf(bytes);
  stripMetadata(pdfDoc);
  removeUnreachableObjects(pdfDoc);
  const duplicatesRemoved = dedupeStreams(pdfDoc);
  deflateUncompressedStreams(pdfDoc);
  return { buffer: await savePdf(pdfDoc), duplicatesRemoved };
}

module.exports = { loadPdf, savePdf, losslessOptimize, dedupeStreams };
