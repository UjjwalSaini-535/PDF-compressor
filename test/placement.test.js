'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const {
  PDFDocument, PDFName, PDFRawStream,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject,
} = require('pdf-lib');
const { findImagePlacements, effectiveDpi, refKey } = require('../src/placement');

async function jpeg(w, h) {
  return sharp({ create: { width: w, height: h, channels: 3, background: '#7799bb' } }).jpeg().toBuffer();
}

test('image drawn directly on a page: size in points and DPI', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const img = await doc.embedJpg(await jpeg(1200, 600));
  page.drawImage(img, { x: 72, y: 100, width: 288, height: 144 }); // 4in x 2in
  const bytes = await doc.save();

  const loaded = await PDFDocument.load(bytes);
  const placements = findImagePlacements(loaded);
  assert.equal(placements.size, 1);
  const [key, p] = [...placements.entries()][0];
  assert.ok(/^\d+ \d+$/.test(key));
  assert.ok(Math.abs(p.maxWidthPt - 288) < 0.01);
  assert.ok(Math.abs(p.maxHeightPt - 144) < 0.01);
  assert.ok(Math.abs(effectiveDpi(1200, 600, p) - 300) < 0.1); // 1200px / 4in
});

test('image used twice keeps the largest placement', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const img = await doc.embedJpg(await jpeg(400, 400));
  page.drawImage(img, { x: 0, y: 0, width: 72, height: 72 });
  page.drawImage(img, { x: 100, y: 100, width: 288, height: 288 });
  const loaded = await PDFDocument.load(await doc.save());
  const [p] = [...findImagePlacements(loaded).values()];
  assert.ok(Math.abs(p.maxWidthPt - 288) < 0.01);
  assert.ok(Math.abs(effectiveDpi(400, 400, p) - 100) < 0.1);
});

test('image inside a scaled Form XObject', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const img = await doc.embedJpg(await jpeg(600, 600));
  const imgRef = img.ref;

  // Form draws the image at 100x100 in its own space, form /Matrix scales by 2.
  const formContent = Buffer.from('q 100 0 0 100 0 0 cm /Im0 Do Q');
  const form = PDFRawStream.of(
    doc.context.obj({
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100], Matrix: [2, 0, 0, 2, 0, 0],
      Resources: { XObject: { Im0: imgRef } },
    }),
    formContent
  );
  const formRef = doc.context.register(form);
  const name = page.node.newXObject('Fm', formRef);
  // Page additionally scales by 1.5 -> image drawn at 100 * 2 * 1.5 = 300pt.
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(1.5, 0, 0, 1.5, 50, 50), drawObject(name), popGraphicsState());

  const loaded = await PDFDocument.load(await doc.save());
  const p = findImagePlacements(loaded).get(refKey(imgRef));
  assert.ok(p, 'image placement found through the form');
  assert.ok(Math.abs(p.maxWidthPt - 300) < 0.01, `got ${p.maxWidthPt}`);
});

test('unplaced image has no placement and unknown DPI', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  await doc.embedJpg(await jpeg(100, 100)); // embedded but never drawn
  const loaded = await PDFDocument.load(await doc.save());
  assert.equal(findImagePlacements(loaded).size, 0);
  assert.equal(effectiveDpi(100, 100, undefined), null);
  assert.ok(PDFName.of('Image')); // sanity
});
