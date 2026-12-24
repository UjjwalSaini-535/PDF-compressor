'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument, PDFName, PDFRawStream } = require('pdf-lib');
const { compressPdf } = require('../src/compressor');
const { makeImagePdf, makeTextPdf } = require('./fixtures/make-fixture');

let imagePdf;
let textPdf;

test.before(async () => {
  imagePdf = await makeImagePdf();
  textPdf = await makeTextPdf();
});

async function fontsAndPages(bytes) {
  const doc = await PDFDocument.load(bytes);
  let fonts = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFRawStream ? obj.dict : obj;
    if (dict && dict.get && dict.get(PDFName.of('Type')) === PDFName.of('Font')) fonts++;
  }
  return { pages: doc.getPageCount(), fonts };
}

test('small target is met and the document structure is preserved', async () => {
  const r = await compressPdf(imagePdf, 10);
  assert.equal(r.targetMet, true);
  assert.ok(r.finalSize <= r.targetSize);
  assert.deepEqual(await fontsAndPages(r.buffer), await fontsAndPages(imagePdf));
});

test('50% target is met via the image pass and output is a valid PDF', async () => {
  const r = await compressPdf(imagePdf, 50);
  assert.equal(r.targetMet, true, `achieved only ${r.achievedPercent}%`);
  assert.ok(r.finalSize <= r.targetSize);
  assert.match(r.level, /^q\d+@\d+%$/);
  assert.ok(r.imagesChanged >= 1);
  const before = await fontsAndPages(imagePdf);
  assert.deepEqual(await fontsAndPages(r.buffer), before);
});

test('picks the least aggressive level: a lower target never yields worse quality', async () => {
  const a = await compressPdf(imagePdf, 40);
  const b = await compressPdf(imagePdf, 70);
  const q = (r) => (r.level.startsWith('q') ? Number(r.level.slice(1, r.level.indexOf('@'))) : 100);
  assert.ok(q(a) >= q(b), `${a.level} vs ${b.level}`);
  assert.ok(a.finalSize >= b.finalSize);
});

async function pageContentBytes(bytes) {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => {
    const c = page.node.Contents();
    const streams = c instanceof PDFRawStream ? [c] : c.asArray().map((r) => doc.context.lookup(r));
    return Buffer.concat(streams.map((s) => Buffer.from(s.contents))).toString('base64');
  });
}

test('text and vector drawing commands are byte-identical after heavy compression', async () => {
  const r = await compressPdf(imagePdf, 80);
  assert.equal(r.targetMet, true);
  assert.deepEqual(await pageContentBytes(r.buffer), await pageContentBytes(imagePdf));
});

test('text-only PDF: unreachable target is reported, output never grows', async () => {
  const r = await compressPdf(textPdf, 90);
  assert.equal(r.targetMet, false);
  assert.ok(r.finalSize <= textPdf.length);
  assert.equal((await fontsAndPages(r.buffer)).pages, 5);
});

test('rejects non-PDF input', async () => {
  await assert.rejects(compressPdf(Buffer.from('hello world, not a pdf'), 20), { status: 400 });
});

test('rejects invalid percentages', async () => {
  for (const p of [0, 95, -5, 12.5, NaN, 'abc']) {
    await assert.rejects(compressPdf(imagePdf, p), { status: 400 }, `percent=${p}`);
  }
});
