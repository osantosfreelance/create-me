'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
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

test('API enforces credits and allows the last generated result to be saved', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'credits-api-'));
  const port = await freePort();
  const script = `const p = require.resolve('./server/gemini'); require.cache[p] = { id:p, filename:p, loaded:true, exports:{ generateImage:async () => { console.log('MOCKCALL'); return { imageBase64:'YWJj', mimeType:'image/png' }; }, isConfigured:async () => true } }; require('./server/index');`;
  const child = spawn(process.execPath, ['-e', script], { cwd: root, env: { ...process.env, PORT: String(port), DATA_DIR: dir, CREDITS_BUCKET: '', OPERATOR_PIN: '2026', SESSION_CODES: 'demo:1,other:2' }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  assert.equal(success.body.images.length, 2);
  assert.equal(success.body.remaining, 0);
  assert.equal((output.match(/MOCKCALL/g) || []).length, 2);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: success.body.saveReceipt }, 'other')).status, 403);
  assert.equal((await call('/api/photos', { ...image, saveReceipt: success.body.saveReceipt })).status, 200);
  assert.equal((await call('/api/photos', image)).status, 403);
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

test('frame mapping uses the provided index-one asset and retains legacy fallback', async () => {
  const app = await fs.readFile(path.join(root, 'public/app.js'), 'utf8');
  await fs.access(path.join(root, 'public/photo-frame-1.png'));
  assert.ok(app.includes('/photo-frame-${sessionAssetIndex}.png'));
  assert.ok(app.includes('/${index}-photo-frame.png'));
});
