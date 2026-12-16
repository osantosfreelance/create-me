'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const root = path.join(__dirname, '..');

test('credits persist, serialize reservations and isolate sessions', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'credits-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  process.env.DATA_DIR = dir;
  delete process.env.CREDITS_BUCKET;
  const credits = require('../server/credits');
  assert.equal(await credits.get('first'), 0);
  assert.equal(await credits.set('first', 3), 3);
  assert.equal(await credits.get('second'), 0);
  const results = await Promise.all(Array.from({ length: 12 }, () => credits.reserve('first')));
  assert.equal(results.filter((value) => value !== null).length, 3);
  assert.equal(await credits.get('first'), 0);
  delete require.cache[require.resolve('../server/credits')];
  assert.equal(await require('../server/credits').get('first'), 0);
  assert.throws(() => credits.set('first', -1));
});

test('GCS generation preconditions prevent concurrent overspending', async (t) => {
  const { GoogleAuth } = require('google-auth-library');
  const originalClient = GoogleAuth.prototype.getClient;
  const originalFetch = global.fetch;
  const originalBucket = process.env.CREDITS_BUCKET;
  t.after(() => {
    GoogleAuth.prototype.getClient = originalClient;
    global.fetch = originalFetch;
    if (originalBucket === undefined) delete process.env.CREDITS_BUCKET;
    else process.env.CREDITS_BUCKET = originalBucket;
    delete require.cache[require.resolve('../server/credits')];
  });
  GoogleAuth.prototype.getClient = async () => ({ getRequestHeaders: async () => ({ Authorization: 'Bearer test' }) });
  let version = 0;
  const values = new Map();
  global.fetch = async (url, options = {}) => {
    assert.equal(options.headers.Authorization, 'Bearer test');
    const parsed = new URL(url);
    if (options.method === 'POST') {
      if (Number(parsed.searchParams.get('ifGenerationMatch')) !== version) return new Response('', { status: 412 });
      version += 1;
      values.set(String(version), options.body);
      return new Response('{}');
    }
    if (!version) return new Response('', { status: 404 });
    if (parsed.searchParams.get('alt') === 'media') return new Response(values.get(parsed.searchParams.get('generation')));
    return new Response(JSON.stringify({ generation: String(version) }));
  };
  process.env.CREDITS_BUCKET = 'test-bucket';
  delete require.cache[require.resolve('../server/credits')];
  const credits = require('../server/credits');
  await credits.set('demo', 2);
  const results = await Promise.all(Array.from({ length: 8 }, () => credits.reserve('demo')));
  assert.equal(results.filter((value) => value !== null).length, 2);
  assert.equal(await credits.get('demo'), 0);
});

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startCreditsApi(t, script) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'credits-api-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['-e', script], { cwd: root, env: { ...process.env, PORT: String(port), DATA_DIR: dir, CREDITS_BUCKET: '', OPERATOR_PIN: '2026', SESSION_CODES: 'demo:1,other:2' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    await fs.rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
    if (child.exitCode !== null) throw new Error(output);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  async function call(endpoint, body, session = 'demo') {
    const response = await fetch(`${base}${endpoint}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Session-Code': session }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  }
  call.base = base;
  async function reserve(session = 'demo') {
    const response = await fetch(`${base}/api/credits/reserve`, { method: 'POST', headers: { 'X-Session-Code': session } });
    return { status: response.status, body: await response.json() };
  }
  return { dir, child, base, call, reserve, getOutput: () => output };
}

async function createCreditKiosk(fetcher) {
  class Element {
    constructor() {
      this.children = [];
      this.listeners = {};
      this.style = { setProperty() {} };
      this.dataset = {};
      this.value = '';
      this.hidden = false;
      const classes = new Set();
      this.classList = {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
        toggle: (name, force) => {
          const enabled = force === undefined ? !classes.has(name) : force;
          if (enabled) classes.add(name);
          else classes.delete(name);
          return enabled;
        },
      };
    }
    set innerHTML(value) { this.html = value; this.children = []; }
    get innerHTML() { return this.html || ''; }
    appendChild(child) { this.children.push(child); return child; }
    querySelectorAll(selector) {
      return selector === '.variant-option' ? this.children.filter((child) => child.className === 'variant-option') : [];
    }
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    getBoundingClientRect() { return { height: 0 }; }
    async emit(type) {
      for (const callback of this.listeners[type] || []) await callback({ target: this, preventDefault() {} });
    }
  }

  const elements = new Map();
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    createElement() { return new Element(); },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const window = { localStorage: { getItem: () => null }, addEventListener() {}, matchMedia: () => ({ matches: true }) };
  const context = {
    document, window, console, fetch: fetcher, photoFraming: require('../public/framing'),
    cameraSelect: require('../public/camera-select'), faceCrop: require('../public/face-crop'),
    navigator: {}, Image: class { set src(value) { this.onerror(); } },
    getComputedStyle: () => ({ marginBottom: '0' }),
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}, cancelAnimationFrame() {},
  };
  const source = await fs.readFile(path.join(root, 'public/app.js'), 'utf8');
  const setup = `  currentSessionCode = 'demo';
  identityLevel = 'off';
  capturedImageDataUrl = 'data:image/png;base64,YWJj';
  composeFinalImage = async (image) => image;
  window.creditTest = {
    reset: clearAttendeeState,
    prepare: (image) => { capturedImageDataUrl = image; showScreen('prompt'); },
    receipt: () => saveReceipt,
  };
  showScreen('prompt');
`;
  assert.equal(source.split('  // Init').length, 2);
  vm.runInNewContext(source.replace('  // Init', `  // Init\n${setup}`).replace('  restoreSession();', ''), context);
  return { get: (id) => document.getElementById(id), state: window.creditTest };
}

test('Generate consumes one credit before Save for both variants', async (t) => {
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ ...require(p), generateImage:async () => { console.log('MOCKCALL'); return { imageBase64:'YWJj', mimeType:'image/png' }; }, verifyIdentity:async () => 9, isConfigured:async () => true } }; require('./server/index');`;
  const { base, call, getOutput } = await startCreditsApi(t, script);
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  const requests = [];
  const kiosk = await createCreditKiosk((url, options) => {
    requests.push(url);
    return fetch(`${base}${url}`, options);
  });
  const input = kiosk.get('prompt-input');
  input.value = 'blue sky';
  await input.emit('input');
  assert.equal(kiosk.get('btn-generate').textContent, 'Generate');
  await kiosk.get('btn-generate').emit('click');
  assert.deepEqual(requests, ['/api/generate']);
  assert.equal(kiosk.get('screen-result').classList.contains('active'), true, kiosk.get('fatal-error-text').textContent);
  assert.equal((await call('/api/credits')).body.remaining, 0);
  assert.equal((await call('/api/photos')).body.photos.length, 0);
  assert.equal((getOutput().match(/MOCKCALL/g) || []).length, 2);
});

test('Continue reserves once before saving and can save the last-credit photo', { timeout: 10000 }, async (t) => {
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async () => { throw new Error('unexpected provider call'); }, isConfigured:async () => true } }; require('./server/index');`;
  const { base, call } = await startCreditsApi(t, script);
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  let releaseReservation;
  let reservationReceived;
  const held = new Promise((resolve) => { releaseReservation = resolve; });
  const received = new Promise((resolve) => { reservationReceived = resolve; });
  const calls = [];
  const kiosk = await createCreditKiosk(async (url, options = {}) => {
    calls.push({ url, options });
    const response = await fetch(`${base}${url}`, options);
    if (url === '/api/credits/reserve') {
      reservationReceived();
      await held;
    }
    return response;
  });
  const button = kiosk.get('btn-generate');
  assert.equal(button.textContent, 'Continue');
  const pending = button.emit('click');
  await received;
  assert.equal(button.disabled, true);
  assert.equal(kiosk.get('btn-retake').disabled, true);
  assert.equal((await call('/api/credits')).body.remaining, 0);
  assert.equal((await call('/api/photos')).body.photos.length, 0);
  await button.emit('click');
  assert.equal(calls.length, 1);
  releaseReservation();
  await pending;

  assert.equal(calls[0].url, '/api/credits/reserve');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(kiosk.get('screen-result').classList.contains('active'), true);
  assert.equal(kiosk.get('result-photo').src, 'data:image/png;base64,YWJj');
  assert.ok(kiosk.state.receipt());
  assert.equal(button.disabled, false);
  assert.equal(kiosk.get('btn-retake').disabled, false);
  await kiosk.get('btn-save').emit('click');
  assert.equal(calls[1].url, '/api/photos');
  assert.equal(JSON.parse(calls[1].options.body).saveReceipt, kiosk.state.receipt());
  assert.equal(kiosk.get('save-modal').hidden, false);
  assert.equal((await call('/api/credits')).body.remaining, 0);
  assert.equal((await call('/api/photos')).body.photos.length, 1);

  await kiosk.get('btn-regenerate').emit('click');
  await button.emit('click');
  assert.equal(kiosk.get('screen-prompt').classList.contains('active'), true);
  assert.equal(kiosk.get('prompt-error').hidden, false);
  assert.match(kiosk.get('prompt-error').textContent, /No generations remaining/);
  assert.equal((await call('/api/credits')).body.remaining, 0);
  assert.equal((await call('/api/photos')).body.photos.length, 1);
});

test('late Continue responses cannot affect the next attendee', async () => {
  const pending = [];
  const kiosk = await createCreditKiosk((url) => {
    assert.equal(url, '/api/credits/reserve');
    return new Promise((resolve) => pending.push(resolve));
  });
  const button = kiosk.get('btn-generate');
  const oldRequest = button.emit('click');
  assert.equal(pending.length, 1);
  kiosk.state.reset();
  kiosk.state.prepare('data:image/png;base64,ZGVm');
  const newRequest = button.emit('click');
  assert.equal(pending.length, 2);
  pending[0]({ ok: true, json: async () => ({ remaining: 0, saveReceipt: 'old-receipt' }) });
  await oldRequest;
  assert.equal(button.disabled, true);
  assert.equal(kiosk.get('screen-result').classList.contains('active'), false);
  assert.equal(kiosk.state.receipt(), null);
  pending[1]({ ok: true, json: async () => ({ remaining: 0, saveReceipt: 'new-receipt' }) });
  await newRequest;
  assert.equal(button.disabled, false);
  assert.equal(kiosk.get('screen-result').classList.contains('active'), true);
  assert.equal(kiosk.get('result-photo').src, 'data:image/png;base64,ZGVm');
  assert.equal(kiosk.state.receipt(), 'new-receipt');
});

test('reservation immediately consumes a credit and authorizes one last-credit save', async (t) => {
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async () => { console.log('MOCKCALL'); throw new Error('unexpected provider call'); }, isConfigured:async () => true } }; require('./server/index');`;
  const { call, reserve, getOutput } = await startCreditsApi(t, script);
  const image = { imageBase64: 'YWJj', mimeType: 'image/png' };
  assert.equal((await reserve('invalid')).status, 401);
  assert.equal((await reserve()).status, 403);
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 2 })).status, 200);
  const first = await reserve();
  assert.equal(first.status, 200);
  assert.equal(first.body.remaining, 1);
  assert.equal(typeof first.body.saveReceipt, 'string');
  assert.equal((await call('/api/credits')).body.remaining, 1);
  assert.equal((await call('/api/photos')).body.photos.length, 0);
  const last = await reserve();
  assert.equal(last.status, 200);
  assert.equal(last.body.remaining, 0);
  assert.notEqual(first.body.saveReceipt, last.body.saveReceipt);
  assert.equal((await call('/api/credits')).body.remaining, 0);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: last.body.saveReceipt }, 'other')).status, 403);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: last.body.saveReceipt })).status, 200);
  assert.equal((await call('/api/credits')).body.remaining, 0);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: last.body.saveReceipt })).status, 403);
  assert.equal((await reserve()).status, 403);
  assert.equal(getOutput().includes('MOCKCALL'), false);
  assert.equal(getOutput().includes(image.imageBase64), false);
  assert.equal(getOutput().includes(first.body.saveReceipt), false);
  assert.equal(getOutput().includes(last.body.saveReceipt), false);
});

test('concurrent reservations cannot overspend and each receipt permits one save', async (t) => {
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async () => { throw new Error('unexpected provider call'); }, isConfigured:async () => true } }; require('./server/index');`;
  const { call, reserve } = await startCreditsApi(t, script);
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 2 })).status, 200);
  const results = await Promise.all(Array.from({ length: 5 }, () => reserve()));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 200, 403, 403, 403]);
  const successes = results.filter((result) => result.status === 200);
  assert.deepEqual(successes.map((result) => result.body.remaining).sort(), [0, 1]);
  assert.notEqual(successes[0].body.saveReceipt, successes[1].body.saveReceipt);
  assert.equal((await call('/api/credits')).body.remaining, 0);
  const image = { imageBase64: 'YWJj', mimeType: 'image/png' };
  const saves = await Promise.all(Array.from({ length: 2 }, () => call('/api/photos', { ...image, saveReceipt: successes[0].body.saveReceipt })));
  assert.deepEqual(saves.map((result) => result.status).sort(), [200, 403]);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: successes[1].body.saveReceipt })).status, 200);
  assert.equal((await call('/api/credits')).body.remaining, 0);
});

test('reservation receipts expire after 30 minutes', async (t) => {
  const script = `const originalNow = Date.now; let offset = 0; Date.now = () => originalNow() + offset; process.on('message', (value) => { offset = value; process.send('clock-set'); }); require('./server/index');`;
  const { child, call, reserve } = await startCreditsApi(t, script);
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 2 })).status, 200);
  const first = await reserve();
  const second = await reserve();
  async function setClock(offset) {
    const reply = once(child, 'message');
    child.send(offset);
    await reply;
  }
  const image = { imageBase64: 'YWJj', mimeType: 'image/png' };
  await setClock(29 * 60 * 1000 + 50000);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: first.body.saveReceipt })).status, 200);
  await setClock(30 * 60 * 1000 + 10000);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: second.body.saveReceipt })).status, 403);
});

test('reservation reports credit storage failures', async (t) => {
  const script = `const credits = require('./server/credits'); credits.reserve = async () => { throw new Error('injected failure'); }; require('./server/index');`;
  const { reserve } = await startCreditsApi(t, script);
  assert.equal((await reserve()).status, 503);
});

test('API enforces credits and allows the last generated result to be saved', async (t) => {
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async ({ prompt, requestId }) => { console.log('MOCKCALL'); if (prompt.includes('partial success') && requestId.endsWith('#2')) throw new Error('mock failure'); return { imageBase64:requestId.endsWith('#1') ? 'YWJj' : 'ZGVm', mimeType:'image/png' }; }, verifyIdentity:async ({ requestId }) => (requestId.endsWith('#1') ? 9 : 2), isConfigured:async () => true } }; require('./server/index');`;
  const { dir, call, getOutput } = await startCreditsApi(t, script);
  // Follows /api/generate/status until every variant and verdict is in.
  async function allVariants(generation) {
    const images = new Map();
    let snapshot = generation.body;
    for (;;) {
      for (const v of snapshot.variants) if (v.imageBase64) images.set(v.index, { imageBase64: v.imageBase64, mimeType: v.mimeType });
      if (snapshot.done) return { images: [...images.entries()].sort((a, b) => a[0] - b[0]).map(([, img]) => img), identity: snapshot.variants.map((v) => v.identity) };
      snapshot = (await call('/api/generate/status', { jobToken: generation.body.jobToken, version: snapshot.version, have: [...images.keys()] })).body;
    }
  }
  const framing = '/api/operator/framing';
  const defaultZoom = (await call('/api/kiosk-config')).body.photoZoom;
  const photoZoom = { scale: 1.1, marginTop: -0.08 };
  assert.equal((await call(framing, { pin: 'wrong', photoZoom })).status, 401);
  assert.equal((await call(framing, { pin: '2026', photoZoom }, 'invalid')).status, 401);
  assert.equal((await call(framing, { pin: '2026', photoZoom: { scale: 1.21, marginTop: 0 } })).status, 400);
  assert.deepEqual(await call(framing, { pin: '2026', photoZoom }), { status: 200, body: { photoZoom } });
  assert.deepEqual((await call('/api/kiosk-config')).body.photoZoom, photoZoom);
  assert.deepEqual((await call('/api/kiosk-config', null, 'other')).body.photoZoom, defaultZoom);
  const [savedFraming] = await fs.readdir(path.join(dir, 'framing'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'framing', savedFraming), 'utf8')), photoZoom);
  assert.deepEqual(await call(framing, { pin: '2026', photoZoom: null }), { status: 200, body: { photoZoom: defaultZoom } });
  assert.deepEqual((await call('/api/kiosk-config')).body.photoZoom, defaultZoom);
  const image = { imageBase64: 'YWJj', mimeType: 'image/png' };
  assert.equal((await call('/api/credits')).body.remaining, 0);
  assert.equal((await call('/api/operator/credits', { pin: 'wrong', remaining: 1 })).status, 401);
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: -1 })).status, 400);
  assert.equal((await call('/api/generate', { ...image, prompt: 'blue sky' })).status, 403);
  assert.equal((await call('/api/photos', image)).status, 403);
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  assert.equal((await call('/api/credits', null, 'other')).body.remaining, 0);
  assert.equal((await call('/api/generate', { ...image, prompt: 'x' })).status, 400);
  const requests = await Promise.all([call('/api/generate', { ...image, prompt: 'blue sky' }), call('/api/generate', { ...image, prompt: 'blue sky' })]);
  const success = requests.find((result) => result.status === 200);
  assert.ok(success);
  assert.equal(requests.filter((result) => result.status === 403).length, 1);
  assert.equal((await call('/api/generate/status', { jobToken: success.body.jobToken }, 'other')).status, 404);
  const { images: successImages, identity } = await allVariants(success);
  assert.equal(successImages.length, 2);
  assert.deepEqual(identity, ['ok', 'warn']);
  assert.equal(success.body.remaining, 0);
  assert.equal((getOutput().match(/MOCKCALL/g) || []).length, 2);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: success.body.saveReceipt }, 'other')).status, 403);
  const firstSave = await call('/api/photos', { ...successImages[0], saveReceipt: success.body.saveReceipt });
  const secondSave = await call('/api/photos', { ...successImages[1], saveReceipt: success.body.saveReceipt });
  assert.equal(firstSave.status, 200);
  assert.equal(secondSave.status, 200);
  assert.notEqual(firstSave.body.id, secondSave.body.id);
  for (const [saved, variant] of [[firstSave, successImages[0]], [secondSave, successImages[1]]]) {
    const response = await fetch(`${saved.body.url}/image`);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(variant.imageBase64, 'base64'));
  }
  assert.equal((await call('/api/photos', { ...image, saveReceipt: success.body.saveReceipt })).status, 403);
  assert.equal(getOutput().includes(success.body.saveReceipt), false);
  for (const variant of successImages) assert.equal(getOutput().includes(variant.imageBase64), false);

  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  const concurrentGeneration = await call('/api/generate', { ...image, prompt: 'blue sky' });
  assert.equal(concurrentGeneration.status, 200);
  await allVariants(concurrentGeneration);
  const saves = await Promise.all(Array.from({ length: 3 }, () => call('/api/photos', { ...image, saveReceipt: concurrentGeneration.body.saveReceipt })));
  assert.deepEqual(saves.map((result) => result.status).sort(), [200, 200, 403]);

  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  const partialGeneration = await call('/api/generate', { ...image, prompt: 'partial success' });
  assert.equal(partialGeneration.status, 200);
  assert.equal((await allVariants(partialGeneration)).images.length, 1);
  assert.equal(partialGeneration.body.remaining, 0);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: partialGeneration.body.saveReceipt })).status, 200);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: partialGeneration.body.saveReceipt })).status, 403);
});

test('a late variant stays saveable after the first one was saved', async (t) => {
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async ({ requestId }) => { if (requestId.endsWith('#2')) await new Promise((r) => setTimeout(r, 400)); return { imageBase64:'YWJj', mimeType:'image/png' }; }, isConfigured:async () => true } }; require('./server/index');`;
  const { call } = await startCreditsApi(t, script);
  const image = { imageBase64: 'YWJj', mimeType: 'image/png' };
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  const generation = await call('/api/generate', { ...image, prompt: 'blue sky', identityCheck: 'off' });
  assert.equal(generation.status, 200);
  assert.deepEqual(generation.body.variants.map((v) => v.status), ['ready', 'pending']);
  const { saveReceipt, jobToken } = generation.body;
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 200);
  let snapshot = generation.body;
  while (!snapshot.done) snapshot = (await call('/api/generate/status', { jobToken, version: snapshot.version, have: [0] })).body;
  assert.equal(snapshot.variants[1].imageBase64, 'YWJj');
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 200);
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 403);
});

test('save receipts reserve in flight, restore failures and enforce expiry', { timeout: 10000 }, async (t) => {
  const script = `
    const originalNow = Date.now;
    let clockOffset = 0;
    let releaseFailure;
    Date.now = () => originalNow() + clockOffset;
    const storage = require('./server/storage');
    const savePhoto = storage.savePhoto;
    storage.savePhoto = async (data) => {
      if (data.imageBase64 === 'ZmFpbA==') {
        process.send({ type: 'storage-pending' });
        await new Promise((resolve) => { releaseFailure = resolve; });
        throw new Error('injected storage failure');
      }
      return savePhoto(data);
    };
    process.on('message', (message) => {
      if (message.type === 'release-failure') releaseFailure();
      if (message.type === 'clock') {
        clockOffset = message.offset;
        process.send({ type: 'clock-set' });
      }
    });
    const p = require.resolve('./server/gemini');
    require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async () => ({ imageBase64:'YWJj', mimeType:'image/png' }), isConfigured:async () => true } };
    require('./server/index');
  `;
  const { child, call } = await startCreditsApi(t, script);
  async function setClock(offset) {
    const reply = once(child, 'message');
    child.send({ type: 'clock', offset });
    assert.deepEqual((await reply)[0], { type: 'clock-set' });
  }
  const image = { imageBase64: 'YWJj', mimeType: 'image/png' };
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  const generation = await call('/api/generate', { ...image, prompt: 'blue sky' });
  assert.equal(generation.status, 200);
  assert.equal(generation.body.remaining, 0);
  const saveReceipt = generation.body.saveReceipt;
  assert.equal((await call('/api/photos', { ...image, imageBase64: '!', saveReceipt })).status, 400);

  const started = once(child, 'message');
  const failedSave = call('/api/photos', { ...image, imageBase64: 'ZmFpbA==', saveReceipt });
  assert.deepEqual((await started)[0], { type: 'storage-pending' });
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 200);
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 403);
  child.send({ type: 'release-failure' });
  assert.equal((await failedSave).status, 500);
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 200);
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 403);

  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 200);
  assert.equal((await call('/api/credits')).body.remaining, 1);
  const nextGeneration = await call('/api/generate', { ...image, prompt: 'blue sky' });
  assert.equal(nextGeneration.status, 200);
  assert.equal(nextGeneration.body.remaining, 0);
  await setClock(29 * 60 * 1000 + 50000);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: nextGeneration.body.saveReceipt })).status, 200);
  await setClock(30 * 60 * 1000 + 10000);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: nextGeneration.body.saveReceipt })).status, 403);
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 1 })).status, 200);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: nextGeneration.body.saveReceipt })).status, 403);
  assert.equal((await call('/api/photos', image)).status, 200);
  assert.equal((await call('/api/credits')).body.remaining, 1);
});

test('framing covers the measured demo alpha bounds even at extreme requested offsets', () => {
  const { alphaBounds, placement } = require('../public/framing');
  const width = 1024;
  const rgba = new Uint8Array(width * width * 4).fill(255);
  rgba[(72 * width + 33) * 4 + 3] = 254;
  rgba[(969 * width + 976) * 4 + 3] = 0;
  const opening = alphaBounds(rgba, width, width);
  assert.deepEqual(opening, { left: 32 / width, top: 71 / width, right: 978 / width, bottom: 971 / width });
  for (const scale of [0.3, 0.75, 1.2]) {
    for (const marginTop of [-0.5, 0.06, 0.5]) {
      const photo = placement({ scale, marginTop }, opening);
      assert.ok(photo.left <= opening.left && photo.left + photo.scale >= opening.right);
      assert.ok(photo.top <= opening.top && photo.top + photo.scale >= opening.bottom);
      assert.ok(photo.scale >= scale);
    }
  }
});

test('unframed photos cover the whole stage and supported zoom and offset still apply', () => {
  const { defaults, placement } = require('../public/framing');
  assert.deepEqual(placement(defaults), { scale: 1, left: 0, top: 0 });
  const zoom = { scale: 1.125, marginTop: 0.03125 };
  assert.deepEqual(placement(zoom), { scale: 1.125, left: -0.0625, top: -0.03125 });
});

test('variant save reuses each photo URL and QR after switching', async (t) => {
  class Element {
    constructor() {
      this.children = [];
      this.listeners = new Map();
      this.dataset = {};
      this.style = { setProperty() {} };
      this.value = '';
      this.hidden = false;
      const classes = new Set();
      this.classList = {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
        toggle: (name, force) => {
          const enabled = force === undefined ? !classes.has(name) : force;
          if (enabled) classes.add(name);
          else classes.delete(name);
          return enabled;
        },
      };
    }
    set innerHTML(value) { this.html = value; this.children = []; }
    get innerHTML() { return this.html || ''; }
    appendChild(child) { this.children.push(child); return child; }
    querySelectorAll(selector) {
      if (selector === '.variant-option') return this.children.filter((child) => child.className === 'variant-option');
      return [];
    }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    getBoundingClientRect() { return { height: 0 }; }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }
    async click() {
      if (this.disabled) return;
      for (const listener of this.listeners.get('click') || []) await listener({ target: this });
    }
  }

  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    createElement: () => new Element(),
    addEventListener() {},
  };
  const variants = ['data:image/png;base64,QQ==', 'data:image/png;base64,Qg=='];
  const posts = [];
  const qrUrls = [];
  const pendingSaves = [];
  let deferNextSave = false;
  let failNextSave = false;
  let failQr = false;
  const qrContext = {};
  vm.runInNewContext(await fs.readFile(path.join(root, 'public/vendor/qrcode.js'), 'utf8'), qrContext);
  const window = {
    localStorage: { getItem: () => null },
    addEventListener() {},
    qrcode(...args) {
      if (failQr) throw new Error('synthetic QR error');
      const qr = qrContext.qrcode(...args);
      const addData = qr.addData;
      qr.addData = (value, ...rest) => { qrUrls.push(value); return addData(value, ...rest); };
      return qr;
    },
  };
  const context = {
    document,
    window,
    console,
    variants,
    photoFraming: require('../public/framing'),
    cameraSelect: require('../public/camera-select'),
    faceCrop: require('../public/face-crop'),
    navigator: {},
    Image: class { set src(value) { this.onerror(); } },
    getComputedStyle: () => ({ marginBottom: '0' }),
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    cancelAnimationFrame() {},
    fetch: async (url, options) => {
      assert.equal(url, '/api/photos');
      assert.equal(options.method, 'POST');
      const payload = JSON.parse(options.body);
      const variant = variants.findIndex((value) => value.endsWith(`,${payload.imageBase64}`));
      assert.notEqual(variant, -1);
      const id = `synthetic-${posts.length + 1}`;
      const savedUrl = `https://example.test/${id}`;
      posts.push({ variant: variant === 0 ? 'A' : 'B', id, url: savedUrl });
      const response = failNextSave
        ? { ok: false, json: async () => ({ error: 'Synthetic save failed.' }) }
        : { ok: true, json: async () => ({ id, url: savedUrl }) };
      failNextSave = false;
      if (deferNextSave) {
        deferNextSave = false;
        return new Promise((resolve) => pendingSaves.push(() => resolve(response)));
      }
      return response;
    },
  };
  const source = await fs.readFile(path.join(root, 'public/app.js'), 'utf8');
  const marker = '  // Init';
  assert.equal(source.split(marker).length, 2);
  assert.equal(source.split('  restoreSession();').length, 2);
  const setup = `  composeFinalImage = async (dataUrl) => dataUrl;
  currentSessionCode = 'synthetic-session';
  saveReceipt = 'synthetic-receipt';
  window.testKiosk = { clear: clearAttendeeState, load: loadImage, show: () => showResult(variants, { compare: false }) };
  showResult(variants, { compare: false });
`;
  vm.runInNewContext(source.replace(marker, `${marker}\n${setup}`).replace('  restoreSession();', ''), context, { filename: 'public/app.js' });

  const picker = document.getElementById('variant-picker');
  const save = document.getElementById('btn-save');
  const done = document.getElementById('btn-save-modal-close');
  const modal = document.getElementById('save-modal');
  const link = document.getElementById('save-link');
  const qr = document.getElementById('save-qr');
  assert.equal(picker.children.length, 2);
  const observations = [];
  for (const [index, variant] of [[0, 'A'], [1, 'B'], [0, 'A'], [0, 'A']]) {
    await picker.children[index].click();
    assert.equal(document.getElementById('result-photo').src, variants[index]);
    await save.click();
    assert.equal(modal.hidden, false, document.getElementById('save-error').textContent);
    observations.push({ variant, url: link.textContent, qr: qr.innerHTML, qrUrl: qrUrls[qrUrls.length - 1] });
    await done.click();
    assert.equal(modal.hidden, true);
  }
  t.diagnostic(`selected/returned: ${observations.map(({ variant, url }) => `${variant}=${url.split('/').pop()}`).join(', ')}; POSTs: ${posts.length}; POST variants: ${posts.map(({ variant }) => variant).join(', ')}`);
  for (const observation of observations) {
    assert.equal(observation.qrUrl, observation.url);
    assert.ok(observation.qr.startsWith('<svg'));
  }
  assert.notEqual(observations[0].qr, observations[1].qr);
  assert.equal(posts[0].variant, 'A');
  assert.equal(posts[1].variant, 'B');
  assert.notEqual(observations[0].url, observations[1].url);
  assert.equal(observations[2].url, observations[0].url);
  assert.equal(observations[2].qr, observations[0].qr);
  assert.equal(observations[2].qrUrl, observations[0].url);
  assert.equal(observations[3].url, observations[0].url);
  assert.equal(observations[3].qr, observations[0].qr);
  assert.equal(observations[3].qrUrl, observations[0].url);
  assert.equal(posts.length, 2);

  // A QR renderer failure must still expose the existing saved link.
  failQr = true;
  await save.click();
  assert.equal(modal.hidden, false);
  assert.equal(link.textContent, observations[0].url);
  assert.equal(qr.textContent, 'QR code unavailable. Use the link below.');
  assert.equal(posts.length, 2);
  failQr = false;
  await done.click();

  const imageError = await window.testKiosk.load(variants[0]).then(() => null, (err) => err);
  assert.equal(imageError.message, 'Failed to load image.');
  assert.equal(imageError.message.includes(variants[0]), false);

  // A new result must not inherit a previous result's saved URLs.
  window.testKiosk.show();
  await save.click();
  assert.equal(posts.length, 3);
  assert.notEqual(link.textContent, observations[0].url);
  await done.click();

  // Switching variants during a save must associate its reply with the
  // originally selected photo, rather than displaying it for the new one.
  window.testKiosk.show();
  deferNextSave = true;
  const firstSave = save.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pendingSaves.length, 1);
  const firstUrl = posts[posts.length - 1].url;
  await picker.children[1].click();
  pendingSaves.shift()();
  await firstSave;
  assert.equal(modal.hidden, true);
  await picker.children[0].click();
  const countBeforeReuse = posts.length;
  await save.click();
  assert.equal(link.textContent, firstUrl);
  assert.equal(posts.length, countBeforeReuse);
  await done.click();

  // A delayed save must not open its modal after leaving the result screen.
  window.testKiosk.show();
  deferNextSave = true;
  const leavingSave = save.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pendingSaves.length, 1);
  await document.getElementById('btn-regenerate').click();
  pendingSaves.shift()();
  await leavingSave;
  t.diagnostic(`after navigating back during save: modal.hidden=${modal.hidden}`);
  assert.equal(modal.hidden, true);

  // Preserve a failed save on its variant when another is selected in flight.
  window.testKiosk.show();
  deferNextSave = true;
  failNextSave = true;
  const failingSave = save.click();
  await new Promise((resolve) => setImmediate(resolve));
  await picker.children[1].click();
  pendingSaves.shift()();
  await failingSave;
  const saveError = document.getElementById('save-error');
  assert.equal(saveError.hidden, true);
  await picker.children[0].click();
  assert.equal(saveError.hidden, false);
  assert.equal(saveError.textContent, 'Synthetic save failed.');
  await picker.children[1].click();
  assert.equal(saveError.hidden, true);
  await picker.children[0].click();
  await save.click();
  assert.equal(saveError.hidden, true);
  await done.click();

  // A response from a previous attendee must not reveal their QR or unlock
  // Save while the next attendee's request is still in flight.
  window.testKiosk.show();
  deferNextSave = true;
  const oldSave = save.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pendingSaves.length, 1);
  const releaseOld = pendingSaves.shift();
  window.testKiosk.clear();
  assert.equal(link.textContent, '');
  assert.equal(qr.innerHTML, '');
  assert.equal(saveError.textContent, '');
  assert.equal(modal.hidden, true);
  window.testKiosk.show();
  deferNextSave = true;
  const newSave = save.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pendingSaves.length, 1);
  const newUrl = posts[posts.length - 1].url;
  releaseOld();
  await oldSave;
  assert.equal(save.disabled, true);
  assert.equal(modal.hidden, true);
  pendingSaves.shift()();
  await newSave;
  assert.equal(link.textContent, newUrl);
  assert.equal(modal.hidden, false);
  assert.equal(save.disabled, false);
});

test('frame mapping uses the provided index-one asset and retains legacy fallback', async () => {
  const app = await fs.readFile(path.join(root, 'public/app.js'), 'utf8');
  await fs.access(path.join(root, 'public/photo-frame-1.png'));
  assert.ok(app.includes('/photo-frame-${sessionAssetIndex}.png'));
  assert.ok(app.includes('/${index}-photo-frame.png'));
});

test('shared kiosk settings are PIN-protected, per session and pushed live', async (t) => {
  const { dir, call } = await startCreditsApi(t, "require('./server/index');");
  // version 0 = nothing stored yet (kiosks keep their local settings).
  const defaults = { identityCheck: 'balanced', imageSize: '2K', mirror: true, danceGif: true, danceCountdown: 3, photoCountdown: 3, muted: false, version: 0 };
  assert.deepEqual((await call('/api/kiosk-settings')).body.settings, defaults);
  assert.deepEqual((await call('/api/kiosk-config')).body.settings, defaults);
  const endpoint = '/api/operator/settings';
  assert.equal((await call(endpoint, { pin: 'wrong', settings: { mirror: false } })).status, 401);
  assert.equal((await call(endpoint, { pin: '2026', settings: { mirror: false } }, 'invalid')).status, 401);
  assert.equal((await call(endpoint, { pin: '2026', settings: { colour: 'red' } })).status, 400);
  assert.equal((await call(endpoint, { pin: '2026', settings: { mirror: 'no' } })).status, 400);
  assert.equal((await call(endpoint, { pin: '2026', settings: { danceCountdown: 4 } })).status, 400);
  assert.equal((await call(endpoint, { pin: '2026', settings: { photoCountdown: 0 } })).status, 400);
  // The camera is per kiosk, never shared.
  assert.equal((await call(endpoint, { pin: '2026', settings: { camera: { label: 'USB Capture' } } })).status, 400);

  // A second kiosk of the same session hears about the change straight away.
  const pushed = [];
  const ws = new WebSocket(call.base.replace('http', 'ws') + '/ws');
  t.after(() => ws.close());
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const subscribed = new Promise((resolve) => {
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'subscribed') resolve();
      else pushed.push(message);
    };
  });
  ws.send(JSON.stringify({ type: 'subscribe', sessionCode: 'demo' }));
  await subscribed;

  const update = { mirror: false, danceGif: false, danceCountdown: 10, photoCountdown: 5, identityCheck: 'strict' };
  const expected = { ...defaults, ...update, version: 1 };
  assert.deepEqual(await call(endpoint, { pin: '2026', settings: update }), { status: 200, body: { settings: expected } });
  for (let i = 0; i < 50 && !pushed.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(pushed, [{ type: 'settings', settings: expected }]);
  assert.deepEqual((await call('/api/kiosk-settings')).body.settings, expected);
  assert.deepEqual((await call('/api/kiosk-settings', null, 'other')).body.settings, defaults);
  assert.equal((await fs.readdir(path.join(dir, 'settings'))).length, 1);
  // Partial updates keep the rest.
  const reset = await call(endpoint, { pin: '2026', settings: { imageSize: '1K' } });
  assert.deepEqual(reset.body.settings, { ...expected, imageSize: '1K', version: 2 });

  // Failed PIN attempts share one budget across all operator endpoints
  // (7 failures above + 3 here), so this endpoint doesn't add guesses.
  for (let i = 0; i < 3; i += 1) assert.equal((await call('/api/operator/verify', { pin: 'wrong' })).status, 401);
  assert.equal((await call(endpoint, { pin: '2026', settings: { muted: true } })).status, 429);
});

test('the dance GIF gets its own save allowance and must be a real GIF', async (t) => {
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async () => ({ imageBase64:'YWJj', mimeType:'image/png' }), verifyIdentity:async () => 9, isConfigured:async () => true } }; require('./server/index');`;
  const { call } = await startCreditsApi(t, script);
  const image = { imageBase64: 'YWJj', mimeType: 'image/png' };
  const gif = { imageBase64: 'R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', mimeType: 'image/gif' };
  // GIFs are never sent to the model.
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 2 })).status, 200);
  assert.equal((await call('/api/generate', { ...gif, prompt: 'blue sky' })).status, 400);

  const withDance = await call('/api/generate', { ...image, prompt: 'blue sky', identityCheck: 'off', danceGif: true });
  assert.equal(withDance.status, 200);
  const { saveReceipt } = withDance.body;
  assert.equal((await call('/api/photos', { imageBase64: 'YWJj', mimeType: 'image/gif', saveReceipt })).status, 400);
  const savedGif = await call('/api/photos', { ...gif, saveReceipt });
  assert.equal(savedGif.status, 200);
  const response = await fetch(`${savedGif.body.url}/image`);
  assert.equal(response.headers.get('content-type'), 'image/gif');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(gif.imageBase64, 'base64'));
  assert.equal((await call('/api/photos', { ...gif, saveReceipt })).status, 403);
  // The GIF did not use up the photo saves.
  assert.equal((await call('/api/photos', { ...image, saveReceipt })).status, 200);

  const withoutDance = await call('/api/generate', { ...image, prompt: 'blue sky', identityCheck: 'off' });
  assert.equal(withoutDance.status, 200);
  assert.equal((await call('/api/photos', { ...gif, saveReceipt: withoutDance.body.saveReceipt })).status, 403);
});

test('the wall holds a just-saved photo until that kiosk releases it', async (t) => {
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async () => ({ imageBase64:'YWJj', mimeType:'image/png' }), verifyIdentity:async () => 9, isConfigured:async () => true } }; require('./server/index');`;
  const { call } = await startCreditsApi(t, script);
  const image = { imageBase64: 'YWJj', mimeType: 'image/png' };
  const spotlight = async () => (await call('/api/photos')).body.spotlight;
  assert.equal((await call('/api/operator/credits', { pin: '2026', remaining: 2 })).status, 200);
  assert.equal(await spotlight(), null);

  const first = await call('/api/generate', { ...image, prompt: 'blue sky', identityCheck: 'off' });
  const saved = await call('/api/photos', { ...image, saveReceipt: first.body.saveReceipt });
  assert.equal(saved.status, 200);
  assert.equal(await spotlight(), saved.body.id);

  // Another kiosk's release (different ids) leaves it on the wall.
  const other = await call('/api/wall/release', { ids: ['00000000-0000-4000-8000-000000000000'] });
  assert.deepEqual([other.status, other.body.released], [200, false]);
  assert.equal(await spotlight(), saved.body.id);

  const mine = await call('/api/wall/release', { ids: [saved.body.id] });
  assert.deepEqual([mine.status, mine.body.released], [200, true]);
  assert.equal(await spotlight(), null);
});
