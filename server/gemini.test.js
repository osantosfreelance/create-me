'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { GoogleAuth } = require('google-auth-library');

const originalClient = GoogleAuth.prototype.getClient;
const originalProject = GoogleAuth.prototype.getProjectId;
const originalFetch = global.fetch;
const originalEnv = { ...process.env };
let authCalls = 0;
GoogleAuth.prototype.getClient = async () => {
  authCalls += 1;
  return { getAccessToken: async () => ({ token: 'fake-token' }) };
};
GoogleAuth.prototype.getProjectId = async () => 'fake-project';
const { generateImage, isConfigured } = require('./gemini');
const input = { imageBase64: 'fake-image', mimeType: 'image/png', prompt: 'blue background' };
const image = { candidates: [{ content: { parts: [{ inlineData: { data: 'result', mimeType: 'image/png' } }] } }] };

function reset() {
  for (const key of ['IMAGE_PROVIDER', 'GEMINI_API_KEY', 'GEMINI_API_KEY_FILE', 'GEMINI_IMAGE_MODEL', 'VERTEX_IMAGE_MODEL', 'VERTEX_PROJECT_ID', 'VERTEX_LOCATION']) delete process.env[key];
  authCalls = 0;
}

function response(status, data) {
  return { status, ok: status >= 200 && status < 300, text: async () => typeof data === 'string' ? data : JSON.stringify(data), json: async () => data };
}

after(() => {
  GoogleAuth.prototype.getClient = originalClient;
  GoogleAuth.prototype.getProjectId = originalProject;
  global.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});

test('default Vertex uses ADC, endpoint and original generation configuration', async () => {
  reset();
  process.env.GEMINI_API_KEY = 'fake-key';
  process.env.VERTEX_PROJECT_ID = 'vertex-project';
  let call;
  global.fetch = async (url, options) => { call = { url, ...options }; return response(200, image); };
  assert.equal(await isConfigured(), true);
  assert.deepEqual(await generateImage(input), { imageBase64: 'result', mimeType: 'image/png' });
  assert.match(call.url, /^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/vertex-project\/locations\/global\/publishers\/google\/models\/gemini-nano-banana-2\.1:generateContent$/);
  assert.equal(call.headers.Authorization, 'Bearer fake-token');
  const body = JSON.parse(call.body);
  assert.equal(body.generationConfig.thinkingLevel, 'minimal');
  assert.equal(body.safetySettings.length, 4);
  assert.equal(body.contents[0].parts[1].inlineData.data, 'fake-image');
});

test('Vertex invalid model override retains default fallback', async () => {
  reset();
  process.env.VERTEX_PROJECT_ID = 'vertex-project';
  process.env.VERTEX_IMAGE_MODEL = '../invalid';
  global.fetch = async (url) => {
    assert.match(url, /models\/gemini-nano-banana-2\.1:generateContent$/);
    return response(200, image);
  };
  await generateImage(input);
});

test('Gemini uses key only, model override and Developer API schema', async () => {
  reset();
  process.env.IMAGE_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'fake-key';
  process.env.GEMINI_IMAGE_MODEL = 'gemini-test-image';
  let call;
  global.fetch = async (url, options) => { call = { url, ...options }; return response(200, image); };
  assert.equal(await isConfigured(), true);
  await generateImage(input);
  assert.equal(authCalls, 0);
  assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test-image:generateContent');
  assert.equal(call.headers['x-goog-api-key'], 'fake-key');
  assert.equal(call.headers.Authorization, undefined);
  const body = JSON.parse(call.body);
  assert.deepEqual(body.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
  assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  assert.equal(body.safetySettings.length, 4);
});

test('file key takes precedence and unreadable or empty file fails closed', async () => {
  reset();
  process.env.IMAGE_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'env-key';
  const dir = await mkdtemp(join(tmpdir(), 'gemini-test-'));
  const file = join(dir, 'key');
  try {
    process.env.GEMINI_API_KEY_FILE = file;
    assert.equal(await isConfigured(), false);
    await assert.rejects(generateImage(input), { statusCode: 500 });
    await writeFile(file, ' file-key\n');
    global.fetch = async (url, options) => { assert.equal(options.headers['x-goog-api-key'], 'file-key'); return response(200, image); };
    assert.equal(await isConfigured(), true);
    await generateImage(input);
    await writeFile(file, '  ');
    assert.equal(await isConfigured(), false);
    await assert.rejects(generateImage(input), { statusCode: 500 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('invalid provider, model and missing credentials fail without fallback', async () => {
  reset();
  process.env.IMAGE_PROVIDER = 'other';
  assert.equal(await isConfigured(), false);
  await assert.rejects(generateImage(input), { statusCode: 500 });
  process.env.IMAGE_PROVIDER = 'gemini';
  await assert.rejects(generateImage(input), { statusCode: 500 });
  process.env.GEMINI_API_KEY = 'fake-key';
  process.env.GEMINI_IMAGE_MODEL = '../invalid';
  assert.equal(await isConfigured(), false);
  await assert.rejects(generateImage(input), { statusCode: 500 });
  assert.equal(authCalls, 0);
});

test('optional retries are bounded and cached separately by endpoint', async () => {
  reset();
  process.env.IMAGE_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'fake-key';
  process.env.GEMINI_IMAGE_MODEL = 'retry-image';
  const calls = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    if (body.generationConfig.thinkingConfig) return response(400, 'Unknown name "thinking_config" at generation_config');
    if (body.generationConfig.imageConfig) return response(400, 'Unknown name "image_config" at generation_config');
    return response(200, image);
  };
  await generateImage(input);
  await generateImage(input);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].body.generationConfig.thinkingConfig, undefined);
  assert.equal(calls[3].body.generationConfig.imageConfig, undefined);
  assert.equal(calls[3].body.safetySettings.length, 4);
  process.env.GEMINI_IMAGE_MODEL = 'other-image';
  await generateImage(input);
  assert.equal(calls.length, 7);
  process.env.IMAGE_PROVIDER = 'vertex';
  process.env.VERTEX_PROJECT_ID = 'vertex-project';
  process.env.VERTEX_IMAGE_MODEL = 'retry-image';
  await generateImage(input);
  assert.ok(calls[7].body.generationConfig.imageConfig);
});

test('Gemini retries when a nested thinking level is unsupported', async () => {
  reset();
  process.env.IMAGE_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'fake-key';
  process.env.GEMINI_IMAGE_MODEL = 'nested-retry-image';
  let calls = 0;
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls += 1;
    if (body.generationConfig.thinkingConfig) {
      return response(400, 'Unknown name "thinking_level" at generation_config.thinking_config');
    }
    assert.equal(body.safetySettings.length, 4);
    return response(200, image);
  };
  await generateImage(input);
  assert.equal(calls, 2);
});

test('safety, status mapping, partial failures and redaction', async () => {
  reset();
  process.env.IMAGE_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'secret-placeholder';
  const originalError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args.join(' '));
  try {
    global.fetch = async () => response(200, { promptFeedback: { blockReason: 'secret-placeholder' } });
    await assert.rejects(generateImage(input), (err) => err.statusCode === 400 && !err.message.includes('secret-placeholder'));
    global.fetch = async () => response(200, { candidates: [{ finishReason: 'SAFETY' }] });
    await assert.rejects(generateImage(input), { statusCode: 400 });
    global.fetch = async () => response(200, { candidates: [{ content: { parts: [{ text: 'secret-placeholder' }] } }] });
    await assert.rejects(generateImage(input), (err) => err.statusCode === 502 && !err.publicMessage.includes('secret-placeholder'));
    for (const [status, expected] of [[429, 429], [404, 502], [500, 502]]) {
      global.fetch = async () => response(status, 'secret-placeholder fake-image');
      await assert.rejects(generateImage(input), { statusCode: expected });
    }
    global.fetch = async () => { throw new Error('secret-placeholder fake-image'); };
    await assert.rejects(generateImage(input), (err) => err.statusCode === 502 && !err.message.includes('secret-placeholder'));
    let count = 0;
    global.fetch = async () => ++count === 1 ? response(200, image) : response(429, 'secret-placeholder');
    const results = await Promise.allSettled([generateImage(input), generateImage(input)]);
    assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
    assert.ok(!logs.join(' ').includes('secret-placeholder'));
    assert.ok(!logs.join(' ').includes('fake-image'));
  } finally {
    console.error = originalError;
  }
});
