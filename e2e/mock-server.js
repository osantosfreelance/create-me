'use strict';

// Boots the real server (server/index.js) with the Gemini module replaced by a
// fast, deterministic fake, so the e2e suite costs nothing and needs no cloud
// credentials. Behaviour is configured per scenario through env vars:
//   E2E_GEN_DELAYS  per-variant generation delay in ms, e.g. "1000,4000"
//   E2E_SCORES      per-variant identity score (1-10),  e.g. "9,2"
//   E2E_GEN_FAIL    "1" makes every generation fail
//   E2E_GEN_FAIL_CALLS  N: only the first N image generations fail (after their delay)
// Every fake call is logged as a "MOCK <name> <json>" line on stdout; the
// runner parses those lines to assert what the server asked the AI to do.
const path = require('path');
const { gradientPng } = require('./fixtures');

const root = path.join(__dirname, '..');
const geminiPath = require.resolve(path.join(root, 'server', 'gemini'));
const real = require(geminiPath);

const list = (value, fallback) => (value ? value.split(',').map(Number) : fallback);
const delays = list(process.env.E2E_GEN_DELAYS, [1000, 3000]);
const scores = list(process.env.E2E_SCORES, [9, 2]);
const fail = process.env.E2E_GEN_FAIL === '1';
let failCalls = Number(process.env.E2E_GEN_FAIL_CALLS) || 0;

const images = [
  gradientPng(512, [240, 180, 120], [120, 60, 40]),
  gradientPng(512, [90, 140, 220], [20, 30, 90]),
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const variantIndex = (requestId) => {
  const match = /#(\d+)$/.exec(String(requestId || ''));
  return match ? Number(match[1]) - 1 : 0;
};
const log = (name, data) => console.log(`MOCK ${name} ${JSON.stringify(data)}`);

require.cache[geminiPath].exports = {
  ...real,
  isConfigured: async () => true,
  detectFace: async ({ requestId } = {}) => {
    log('detectFace', { requestId });
    return { top: 0.3, left: 0.35, bottom: 0.6, right: 0.65 };
  },
  generateImage: async ({ requestId, imageSize, prompt } = {}) => {
    const index = variantIndex(requestId);
    log('generateImage', { requestId, index, imageSize, prompt });
    await sleep(delays[index] ?? delays[delays.length - 1]);
    if (failCalls > 0) {
      failCalls -= 1;
      throw new Error('Mock generation failure');
    }
    if (fail) throw new Error('Mock generation failure');
    return { imageBase64: images[index % images.length].toString('base64'), mimeType: 'image/png' };
  },
  verifyIdentity: async ({ requestId } = {}) => {
    const index = variantIndex(requestId);
    log('verifyIdentity', { requestId, index });
    await sleep(500);
    return scores[index] ?? scores[scores.length - 1];
  },
};

require(path.join(root, 'server', 'index'));
