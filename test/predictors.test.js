'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { unpredict, predictPng, predictTiff } = require('../src/predictors');

const W = 37; // odd width to catch row-length mistakes
const H = 11;

for (const colors of [1, 3]) {
  const raw = crypto.randomBytes(W * H * colors);

  for (const type of [0, 1, 2, 3, 4, 'mixed']) {
    test(`PNG filter ${type} round-trips (${colors} channel${colors > 1 ? 's' : ''})`, () => {
      const predicted = predictPng(raw, colors, W, type);
      const out = unpredict(predicted, { predictor: 15, colors, bpc: 8, columns: W });
      assert.ok(out.equals(raw));
    });
  }

  test(`TIFF predictor 2 round-trips (${colors} channel${colors > 1 ? 's' : ''})`, () => {
    const out = unpredict(predictTiff(raw, colors, W), { predictor: 2, colors, bpc: 8, columns: W });
    assert.ok(out.equals(raw));
  });
}

test('predictor 1 is a no-op', () => {
  const raw = crypto.randomBytes(100);
  assert.ok(unpredict(raw, { predictor: 1 }).equals(raw));
});

test('unsupported predictor settings throw', () => {
  assert.throws(() => unpredict(Buffer.alloc(10), { predictor: 15, bpc: 16, columns: 5 }));
  assert.throws(() => unpredict(Buffer.alloc(10), { predictor: 7, columns: 5 }));
  assert.throws(() => unpredict(Buffer.from([9, 0, 0]), { predictor: 15, colors: 1, columns: 2 }));
});
