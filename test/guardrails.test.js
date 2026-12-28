'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateImage, validateSavedImage, MAX_IMAGE_BYTES } = require('../server/guardrails');

test('image validation rejects oversized input before checking base64', () => {
  const oversized = '!'.repeat(Math.ceil((MAX_IMAGE_BYTES + 1) * 4 / 3));
  assert.deepEqual(validateImage('image/png', oversized), { ok: false, error: 'Image is too large (max 10MB).' });
  assert.deepEqual(validateSavedImage('image/gif', oversized), { ok: false, error: 'Image is too large (max 10MB).' });
});

test('image validation still checks allowed types and base64 syntax', () => {
  assert.deepEqual(validateImage('image/png', 'YWJj'), { ok: true });
  assert.deepEqual(validateImage('image/png', '%%%'), { ok: false, error: 'Image data is not valid base64.' });
  assert.deepEqual(validateImage('image/gif', 'R0lGODlh'), { ok: false, error: 'Unsupported image type.' });
  assert.deepEqual(validateSavedImage('image/gif', 'R0lGODlh'), { ok: true });
});
