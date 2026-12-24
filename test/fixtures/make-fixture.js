'use strict';

const crypto = require('crypto');
const sharp = require('sharp');
const pako = require('pako');
const {
  PDFDocument, StandardFonts, rgb, PDFName, PDFRawStream,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject,
} = require('pdf-lib');
const { predictPng } = require('../../src/predictors');

/** A photo-like image: random noise, blurred so it compresses like a real photo. */
async function photo(width, height, seed = 1) {
  const raw = Buffer.alloc(width * height * 3);
  let s = seed;
  for (let i = 0; i < raw.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = (s >>> 16) & 0xff; // high bits: low bits of an LCG repeat with a short period
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).blur(1.2);
}

function addText(page, font, lines) {
  lines.forEach((line, i) =>
    page.drawText(line, { x: 50, y: page.getHeight() - 60 - i * 18, size: 12, font, color: rgb(0, 0, 0) }));
}

/** PDF with text + a large high-quality JPEG + a lossless (Flate) PNG image. */
async function makeImagePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const jpg = await doc.embedJpg(await (await photo(2000, 1500, 7)).jpeg({ quality: 95 }).toBuffer());
  const png = await doc.embedPng(await (await photo(800, 600, 3)).png().toBuffer());

  const p1 = doc.addPage([595, 842]);
  addText(p1, font, ['Fixture page one', 'This text must survive compression unchanged.']);
  p1.drawImage(jpg, { x: 50, y: 300, width: 495, height: 371 });

  const p2 = doc.addPage([595, 842]);
  addText(p2, font, ['Fixture page two']);
  p2.drawImage(png, { x: 50, y: 300, width: 495, height: 371 });

  doc.setTitle('Fixture');
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/** Text-only PDF: nothing lossy is allowed, so large targets can't be met. */
async function makeTextPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  for (let p = 0; p < 5; p++) {
    const page = doc.addPage([595, 842]);
    const lines = Array.from({ length: 40 }, () => crypto.randomBytes(30).toString('hex'));
    addText(page, font, lines);
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/** Register a raw image stream and draw it on a page at (x, y, w, h) in points. */
function drawRawImage(doc, page, dict, bytes, x, y, w, h) {
  const ref = doc.context.register(PDFRawStream.of(doc.context.obj({ Type: 'XObject', Subtype: 'Image', ...dict }), bytes));
  const name = page.node.newXObject('Img', ref);
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(w, 0, 0, h, x, y), drawObject(name), popGraphicsState());
  return ref;
}

/**
 * "Scanned" document: grayscale JPEG pages plus one RGB image stored with
 * Flate + PNG predictor 15 (as most PDF producers write lossless images).
 */
async function makeScanPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 3; i++) {
    const page = doc.addPage([595, 842]);
    const jpg = await (await photo(1240, 1754, 11 + i)).greyscale().jpeg({ quality: 92 }).toBuffer();
    const img = await doc.embedJpg(jpg);
    page.drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
    addText(page, font, [`Scanned page ${i + 1}`]);
  }
  const w = 600;
  const h = 400;
  const raw = await (await photo(w, h, 99)).raw().toBuffer();
  const predicted = predictPng(raw, 3, w, 'mixed');
  const page = doc.getPage(0);
  drawRawImage(doc, page, {
    Width: w, Height: h, BitsPerComponent: 8, ColorSpace: 'DeviceRGB', Filter: 'FlateDecode',
    DecodeParms: { Predictor: 15, Colors: 3, BitsPerComponent: 8, Columns: w },
  }, pako.deflate(predicted), 100, 100, 300, 200);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/** The same photo embedded separately on 4 pages (like a logo on every slide). */
async function makeDuplicatePdf() {
  const doc = await PDFDocument.create();
  const jpg = await (await photo(900, 600, 5)).jpeg({ quality: 90 }).toBuffer();
  for (let i = 0; i < 4; i++) {
    const page = doc.addPage([595, 842]);
    const img = await doc.embedJpg(jpg); // embedded again each time -> duplicate objects
    page.drawImage(img, { x: 50, y: 400, width: 495, height: 330 });
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/** A print-ready style PDF with an Adobe CMYK JPEG. */
async function makeCmykPdf() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const w = 1500;
  const h = 1000;
  const jpg = await (await photo(w, h, 21)).toColourspace('cmyk').jpeg({ quality: 95 }).toBuffer();
  drawRawImage(doc, page, {
    Width: w, Height: h, BitsPerComponent: 8, ColorSpace: 'DeviceCMYK', Filter: 'DCTDecode',
  }, jpg, 50, 300, 495, 330);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/** A fillable form with an image. */
async function makeFormPdf() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const form = doc.getForm();
  const name = form.createTextField('applicant.name');
  name.setText('Ada Lovelace');
  name.addToPage(page, { x: 50, y: 760, width: 300, height: 24 });
  const agree = form.createCheckBox('applicant.agree');
  agree.check();
  agree.addToPage(page, { x: 50, y: 720, width: 18, height: 18 });
  const img = await doc.embedJpg(await (await photo(1600, 1000, 8)).jpeg({ quality: 95 }).toBuffer());
  page.drawImage(img, { x: 50, y: 200, width: 495, height: 309 });
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/** A PDF whose trailer declares encryption (pdf-lib refuses to open it). */
async function makeEncryptedPdf() {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  const enc = doc.context.register(doc.context.obj({ Filter: 'Standard', V: 2, R: 3, Length: 128, P: -4 }));
  doc.context.trailerInfo.Encrypt = enc;
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

module.exports = {
  makeImagePdf, makeTextPdf, makeScanPdf, makeDuplicatePdf, makeCmykPdf, makeFormPdf, makeEncryptedPdf, photo,
};

if (require.main === module) {
  const fs = require('fs');
  const path = require('path');
  (async () => {
    const samples = {
      'sample.pdf': makeImagePdf,
      'sample-scan.pdf': makeScanPdf,
      'sample-duplicates.pdf': makeDuplicatePdf,
      'sample-cmyk.pdf': makeCmykPdf,
      'sample-form.pdf': makeFormPdf,
      'sample-text.pdf': makeTextPdf,
    };
    for (const [file, make] of Object.entries(samples)) {
      const out = path.join(__dirname, file);
      fs.writeFileSync(out, await make());
      console.log(`Wrote ${out}`);
    }
  })();
}
