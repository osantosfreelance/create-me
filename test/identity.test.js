'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveIdentityLevel, selectVariants } = require('../server/identity');
const faceCrop = require('../public/face-crop');

test('identity level defaults to balanced and rejects unknown values', () => {
  assert.equal(resolveIdentityLevel(undefined), 'balanced');
  assert.equal(resolveIdentityLevel('off'), 'off');
  assert.equal(resolveIdentityLevel('strict'), 'strict');
  assert.equal(resolveIdentityLevel('toString'), null);
  assert.equal(resolveIdentityLevel(5), null);
});

test('selectVariants keeps passing variants best first', () => {
  const { selected, warning } = selectVariants([{ image: 'a', score: 6 }, { image: 'b', score: 3 }, { image: 'c', score: 9 }], 6);
  assert.deepEqual(selected.map((r) => r.image), ['c', 'a']);
  assert.equal(warning, false);
});

test('selectVariants returns everything with a warning when all fail', () => {
  const { selected, warning } = selectVariants([{ image: 'a', score: 2 }, { image: 'b', score: 4 }], 6);
  assert.deepEqual(selected.map((r) => r.image), ['b', 'a']);
  assert.equal(warning, true);
});

test('selectVariants fails open when the checker errored', () => {
  const { selected, warning } = selectVariants([{ image: 'a', score: 2 }, { image: 'b', score: null }], 6);
  assert.deepEqual(selected.map((r) => r.image), ['b']);
  assert.equal(warning, false);
});

test('face crop is a padded square clamped to the image', () => {
  assert.deepEqual(faceCrop.cropRect({ top: 0.4, left: 0.4, bottom: 0.6, right: 0.6 }, 1000, 1000), { x: 330, y: 330, size: 340, outputSize: 340 });
  const edge = faceCrop.cropRect({ top: 0, left: 0.9, bottom: 0.3, right: 1 }, 1000, 1000);
  assert.deepEqual(edge, { x: 490, y: 0, size: 510, outputSize: 510 });
  assert.equal(faceCrop.cropRect({ top: 0.5, left: 0.5, bottom: 0.5, right: 0.6 }, 1000, 1000), null);
  assert.equal(faceCrop.cropRect(null, 1000, 1000), null);
  assert.equal(faceCrop.parseLevel('nonsense'), 'balanced');
});
