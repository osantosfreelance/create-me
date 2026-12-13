'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

const root = join(__dirname, '..');
const read = (path) => readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n');

test('root Cloud Build compatibility config matches the canonical config', () => {
  assert.equal(read('cloudbuild.yaml'), read('deploy/gcp/cloudbuild.yaml'));
});

test('Cloud Build source excludes the local .env file', () => {
  assert.ok(read('.gcloudignore').split('\n').includes('.env'));
});
