'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveIdentityLevel, identityVerdict } = require('../server/identity');
const { createJobStore } = require('../server/variant-jobs');
const faceCrop = require('../public/face-crop');

test('identity level defaults to balanced and rejects unknown values', () => {
  assert.equal(resolveIdentityLevel(undefined), 'balanced');
  assert.equal(resolveIdentityLevel('off'), 'off');
  assert.equal(resolveIdentityLevel('strict'), 'strict');
  assert.equal(resolveIdentityLevel('toString'), null);
  assert.equal(resolveIdentityLevel(5), null);
});

test('identityVerdict flags low scores and fails open on checker errors', () => {
  assert.equal(identityVerdict(6, 6), 'ok');
  assert.equal(identityVerdict(5, 6), 'warn');
  assert.equal(identityVerdict(null, 6), 'unknown');
  assert.equal(identityVerdict(2, null), 'off');
});

test('variant job delivers the first result, then the rest via long-poll', async () => {
  const store = createJobStore();
  const job = store.create({ sessionCode: 'demo', count: 2, minScore: 6 });
  assert.equal(store.get(job.token, 'other'), null);
  assert.equal(store.get(job.token, 'demo'), job);

  const first = job.firstResult();
  job.setImage(1, { imageBase64: 'Yg==', mimeType: 'image/png' });
  await first;
  let snap = job.snapshot();
  assert.deepEqual(snap.variants.map((v) => [v.status, v.identity]), [['pending', 'pending'], ['ready', 'checking']]);
  assert.equal(snap.variants[1].imageBase64, 'Yg==');
  assert.equal(snap.done, false);

  const waiting = job.waitForChange(snap.version, 5000);
  job.setScore(1, 3);
  await waiting;
  job.setImage(0, { imageBase64: 'YQ==', mimeType: 'image/png' });
  job.setScore(0, 9);
  snap = job.snapshot([1]);
  assert.equal(snap.done, true);
  assert.deepEqual(snap.variants.map((v) => v.identity), ['ok', 'warn']);
  assert.equal(snap.variants[0].imageBase64, 'YQ==');
  assert.equal(snap.variants[1].imageBase64, undefined);
});

test('variant job settles when every variant fails', async () => {
  const job = createJobStore().create({ sessionCode: 'demo', count: 2, minScore: null });
  const first = job.firstResult();
  job.setFailed(0, new Error('a'));
  job.setFailed(1, new Error('b'));
  await first;
  assert.equal(job.readyCount, 0);
  assert.equal(job.done, true);
});

test('face crop is a padded square clamped to the image', () => {
  assert.deepEqual(faceCrop.cropRect({ top: 0.4, left: 0.4, bottom: 0.6, right: 0.6 }, 1000, 1000), { x: 330, y: 330, size: 340, outputSize: 340 });
  const edge = faceCrop.cropRect({ top: 0, left: 0.9, bottom: 0.3, right: 1 }, 1000, 1000);
  assert.deepEqual(edge, { x: 490, y: 0, size: 510, outputSize: 510 });
  assert.equal(faceCrop.cropRect({ top: 0.5, left: 0.5, bottom: 0.5, right: 0.6 }, 1000, 1000), null);
  assert.equal(faceCrop.cropRect(null, 1000, 1000), null);
  assert.equal(faceCrop.parseLevel('nonsense'), 'balanced');
});
