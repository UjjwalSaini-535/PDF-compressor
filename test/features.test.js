'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { PDFDocument, PDFName, PDFRawStream, PDFNumber } = require('pdf-lib');
const { compressPdf } = require('../src/compressor');
const { findImagePlacements, effectiveDpi, refKey } = require('../src/placement');
const fx = require('./fixtures/make-fixture');

const fixtures = {};
test.before(async () => {
  fixtures.image = await fx.makeImagePdf();
  fixtures.scan = await fx.makeScanPdf();
  fixtures.dup = await fx.makeDuplicatePdf();
  fixtures.cmyk = await fx.makeCmykPdf();
  fixtures.form = await fx.makeFormPdf();
  fixtures.encrypted = await fx.makeEncryptedPdf();
});

/** All image XObjects of a PDF: { key, dict, contents }. */
async function images(bytes) {
  const doc = await PDFDocument.load(bytes);
  const out = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) {
      out.push({ key: refKey(ref), dict: obj.dict, contents: Buffer.from(obj.contents), doc });
    }
  }
  return out;
}
const dictNum = (d, k) => d.lookup(PDFName.of(k), PDFNumber).asNumber();

/** JPEG quality is not stored in the file; estimate it from the luminance quantisation table. */
function estimateJpegQuality(jpg) {
  const i = jpg.indexOf(Buffer.from([0xff, 0xdb]));
  const table = jpg.subarray(i + 5, i + 5 + 64); // 8-bit table 0, zig-zag order
  const std = [16, 11, 12, 14, 12, 10, 16, 14, 13, 14, 18, 17, 16, 19, 24, 40, 26, 24, 22, 22, 24, 49, 35, 37, 29, 40,
    58, 51, 61, 60, 57, 51, 56, 55, 64, 72, 92, 78, 64, 68, 87, 69, 55, 56, 80, 109, 81, 87, 95, 98, 103, 104, 103, 62, 77,
    113, 121, 112, 100, 120, 92, 101, 103, 99];
  let ratio = 0;
  for (let k = 0; k < 64; k++) ratio += (table[k] * 100) / std[k];
  const s = ratio / 64; // IJG scale factor
  return s <= 100 ? Math.round((200 - s) / 2) : Math.round(5000 / s);
}

test('duplicate images are merged into one object', async () => {
  const before = await images(fixtures.dup);
  const r = await compressPdf(fixtures.dup, 10);
  const after = await images(r.buffer);
  assert.equal(before.length, 4);
  assert.equal(after.length, 1);
  assert.equal(r.duplicatesRemoved, 3);
  assert.equal(r.level, 'lossless');
  assert.ok(r.achievedPercent > 60);
  assert.equal((await PDFDocument.load(r.buffer)).getPageCount(), 4);
});

test('scanned PDF: grayscale pages and the PNG-predictor image are compressed', async () => {
  const r = await compressPdf(fixtures.scan, 50);
  assert.equal(r.targetMet, true);
  const after = await images(r.buffer);
  const predictorImg = after.find((im) => dictNum(im.dict, 'Width') === 600 || im.dict.has(PDFName.of('DecodeParms')));
  assert.ok(predictorImg, 'predictor image still present');
  assert.equal(String(predictorImg.dict.get(PDFName.of('Filter'))), '/DCTDecode', 'predictor image was re-encoded');
  assert.equal(r.imagesSkipped, 0);
  for (const im of after.filter((x) => String(x.dict.get(PDFName.of('ColorSpace'))) === '/DeviceGray')) {
    assert.equal((await sharp(im.contents).metadata()).channels, 1, 'grayscale stays grayscale');
  }
});

test('CMYK JPEG is re-encoded, stays CMYK and keeps its colours', async () => {
  const before = (await images(fixtures.cmyk))[0];
  const r = await compressPdf(fixtures.cmyk, 50);
  assert.equal(r.targetMet, true);
  assert.equal(r.imagesChanged, 1);
  const after = (await images(r.buffer))[0];
  assert.equal(String(after.dict.get(PDFName.of('ColorSpace'))), '/DeviceCMYK');
  const meta = await sharp(after.contents).metadata();
  assert.equal(meta.space, 'cmyk');
  const mean = async (buf) => (await sharp(buf).pipelineColourspace('cmyk').toColourspace('cmyk').stats()).channels.map((c) => c.mean);
  const [a, b] = [await mean(before.contents), await mean(after.contents)];
  a.forEach((m, i) => assert.ok(Math.abs(m - b[i]) < 6, `channel ${i}: ${m} vs ${b[i]}`));
});

test('form fields survive compression', async () => {
  const r = await compressPdf(fixtures.form, 50);
  assert.equal(r.targetMet, true);
  const form = (await PDFDocument.load(r.buffer)).getForm();
  assert.equal(form.getTextField('applicant.name').getText(), 'Ada Lovelace');
  assert.equal(form.getCheckBox('applicant.agree').isChecked(), true);
});

test('password-protected PDFs get a clear error', async () => {
  await assert.rejects(compressPdf(fixtures.encrypted, 30), (e) => e.status === 400 && /password/i.test(e.message));
});

test('target by size (bytes) is met', async () => {
  const target = 600 * 1024;
  const r = await compressPdf(fixtures.image, { targetBytes: target });
  assert.equal(r.targetMet, true);
  assert.ok(r.finalSize <= target);
  assert.ok(r.finalSize > target * 0.85, 'does not overshoot wildly');
});

test('target size validation', async () => {
  await assert.rejects(compressPdf(fixtures.image, { targetBytes: fixtures.image.length + 1 }), { status: 400 });
  await assert.rejects(compressPdf(fixtures.image, { targetBytes: 10 }), { status: 400 });
});

test('minimum JPEG quality is never violated', async () => {
  const r = await compressPdf(fixtures.image, { percent: 85, minQuality: 80 });
  const m = /^q(\d+)@/.exec(r.level);
  assert.ok(m && Number(m[1]) >= 80, r.level);
  for (const im of await images(r.buffer)) {
    if (String(im.dict.get(PDFName.of('Filter'))) === '/DCTDecode') {
      assert.ok(estimateJpegQuality(im.contents) >= 78, `estimated quality ${estimateJpegQuality(im.contents)}`);
    }
  }
});

test('minimum DPI floor keeps every image at or above it', async () => {
  const minDpi = 200;
  const r = await compressPdf(fixtures.image, { percent: 90, minDpi });
  const dpiOf = async (bytes) => {
    const doc = await PDFDocument.load(bytes);
    const placements = findImagePlacements(doc);
    const out = new Map();
    for (const im of await images(bytes)) {
      const w = dictNum(im.dict, 'Width');
      out.set(im.key, { w, dpi: effectiveDpi(w, dictNum(im.dict, 'Height'), placements.get(im.key)) });
    }
    return out;
  };
  const before = await dpiOf(fixtures.image);
  const after = await dpiOf(r.buffer);
  assert.ok(after.size > 0);
  for (const [key, a] of after) {
    const b = before.get(key); // pdf-lib keeps object numbers when saving
    assert.ok(b, `image ${key} exists in the original`);
    if (b.dpi < minDpi) assert.equal(a.w, b.w, `image ${key} was already below the floor and must not be resized`);
    else assert.ok(a.dpi >= minDpi - 1, `image ${key} at ${a.dpi.toFixed(1)} DPI`);
  }
});

test('deadline: returns a valid PDF and reports the timeout', async () => {
  const r = await compressPdf(fixtures.image, { percent: 50, deadlineMs: 1 });
  assert.equal(r.timedOut, true);
  assert.ok(r.finalSize <= fixtures.image.length);
  await PDFDocument.load(r.buffer);
});

test('progress callback reports stages in order and ends at 100%', async () => {
  const events = [];
  await compressPdf(fixtures.image, { percent: 50, onProgress: (p) => events.push(p) });
  const stages = [...new Set(events.map((e) => e.stage))];
  assert.deepEqual(stages, ['lossless', 'analyzing', 'searching', 'done']);
  assert.equal(events.at(-1).fraction, 1);
  for (let i = 1; i < events.length; i++) assert.ok(events[i].fraction >= events[i - 1].fraction);
});

test('image quality at a 50% target stays high (PSNR >= 30 dB)', async () => {
  const before = (await images(fixtures.image)).find((im) => dictNum(im.dict, 'Width') === 2000);
  const r = await compressPdf(fixtures.image, 50);
  const after = (await images(r.buffer)).find((im) => im.key === before.key) ||
    (await images(r.buffer)).sort((a, b) => b.contents.length - a.contents.length)[0];
  const w = dictNum(before.dict, 'Width');
  const h = dictNum(before.dict, 'Height');
  const a = await sharp(before.contents).raw().toBuffer();
  const b = await sharp(after.contents).resize(w, h, { fit: 'fill' }).raw().toBuffer();
  let mse = 0;
  for (let i = 0; i < a.length; i++) mse += (a[i] - b[i]) ** 2;
  mse /= a.length;
  const psnr = 10 * Math.log10((255 * 255) / mse);
  assert.ok(psnr >= 30, `PSNR ${psnr.toFixed(1)} dB`);
});
