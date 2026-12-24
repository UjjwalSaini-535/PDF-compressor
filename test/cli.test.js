'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { PDFDocument } = require('pdf-lib');
const { parseSize } = require('../bin/pdfcompress');
const fx = require('./fixtures/make-fixture');

const CLI = path.join(__dirname, '..', 'bin', 'pdfcompress.js');
let dir;

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfcompress-cli-'));
  fs.mkdirSync(path.join(dir, 'in'));
  fs.writeFileSync(path.join(dir, 'in', 'photo.pdf'), await fx.makeImagePdf());
  fs.writeFileSync(path.join(dir, 'in', 'slides.pdf'), await fx.makeDuplicatePdf());
  fs.writeFileSync(path.join(dir, 'in', 'notes.txt'), 'not a pdf');
});
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { timeout: 120000 }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

test('compresses a folder by percentage into an output folder', async () => {
  const out = path.join(dir, 'out');
  const r = await run([path.join(dir, 'in'), '-p', '40', '-o', out]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /photo\.pdf/);
  assert.match(r.stdout, /slides\.pdf/);
  for (const name of ['photo', 'slides']) {
    const src = fs.statSync(path.join(dir, 'in', `${name}.pdf`)).size;
    const outFile = path.join(out, `${name}-compressed.pdf`);
    const dst = fs.readFileSync(outFile);
    assert.ok(dst.length <= src * 0.6, `${name}: ${dst.length} vs ${src}`);
    await PDFDocument.load(dst);
  }
});

test('target size mode', async () => {
  const out = path.join(dir, 'out-size');
  const r = await run([path.join(dir, 'in', 'photo.pdf'), '-s', '700KB', '-o', out]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.statSync(path.join(out, 'photo-compressed.pdf')).size <= 700 * 1024);
});

test('bad input exits non-zero with a message', async () => {
  const missing = await run([path.join(dir, 'nope.pdf')]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Not found/);
  const badSize = await run([path.join(dir, 'in'), '-s', 'lots']);
  assert.equal(badSize.code, 2);
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage/);
});

test('parseSize understands units', () => {
  assert.equal(parseSize('2MB'), 2 * 1024 * 1024);
  assert.equal(parseSize('800kb'), 800 * 1024);
  assert.equal(parseSize('1.5'), Math.floor(1.5 * 1024 * 1024));
  assert.ok(Number.isNaN(parseSize('big')));
});
