'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

async function startServer(t, dir, script, extraEnv = {}) {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const args = script ? ['-e', script] : ['server/index.js'];
  const child = spawn(process.execPath, args, { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), DATA_DIR: dir, CREDITS_BUCKET: '', SESSION_CODES: 'demo:1,other:2', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
    await fs.rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 400; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(output);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, output);
  return { base, child };
}

function waitForMessage(child, type, id) {
  return new Promise((resolve, reject) => {
    const onMessage = (message) => {
      if (message.type !== type || message.id !== id) return;
      child.off('message', onMessage);
      child.off('exit', onExit);
      resolve(message);
    };
    const onExit = () => {
      child.off('message', onMessage);
      reject(new Error('Server exited before expected message'));
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
}

test('saved photo viewer and streamed images handle concurrent requests and disappearing files', { timeout: 60000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'saved-photo-'));
  const photoDir = path.join(dir, 'photos', crypto.createHash('sha256').update('demo').digest('hex'));
  await fs.mkdir(photoDir, { recursive: true });
  const id = crypto.randomUUID();
  const vanished = crypto.randomUUID();
  const directories = Array.from({ length: 4 }, () => crypto.randomUUID());
  const bytes = crypto.randomBytes(1024 * 1024 + 123);
  for (const photoId of [id, vanished, ...directories]) {
    await fs.writeFile(path.join(photoDir, `${photoId}.png`), bytes);
    await fs.writeFile(path.join(photoDir, `${photoId}.json`), JSON.stringify({ id: photoId, mimeType: 'image/png', sessionCode: 'demo', createdAt: new Date().toISOString() }));
  }
  const { base } = await startServer(t, dir);
  const viewer = await fetch(`${base}/${id}`);
  assert.equal(viewer.status, 200);
  assert.equal(viewer.headers.get('cache-control'), 'private, no-cache');
  assert.match(await viewer.text(), /photo\.js/);
  const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => fetch(`${base}/${id}/image${i === 0 ? '?download=1' : ''}`, { method: i === 1 ? 'HEAD' : 'GET' })));
  for (const [i, response] of responses.entries()) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(response.headers.get('content-type'), 'image/png');
    if (i === 0) assert.match(response.headers.get('content-disposition'), new RegExp(`create-me-${id.slice(0, 8)}\\.png`));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), i === 1 ? Buffer.alloc(0) : bytes);
  }
  const etag = responses[0].headers.get('etag');
  assert.ok(etag);
  assert.equal(responses[1].headers.get('content-length'), String(bytes.length));
  assert.equal((await fetch(`${base}/${id}/image`, { headers: { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' } })).status, 304);
  assert.equal((await fetch(`${base}/${id}/image`, { method: 'HEAD', headers: { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' } })).status, 304);
  for (const photoId of directories) {
    await fs.unlink(path.join(photoDir, `${photoId}.png`));
    await fs.mkdir(path.join(photoDir, `${photoId}.png`));
  }
  const directoryRequests = [
    { url: `/${directories[0]}`, method: 'GET' },
    { url: `/${directories[1]}`, method: 'HEAD' },
    { url: `/${directories[2]}/image`, method: 'GET' },
    { url: `/${directories[3]}/image`, method: 'HEAD' },
  ];
  const directoryResponses = await Promise.all(directoryRequests.map(({ url, method }) => fetch(`${base}${url}`, { method })));
  for (const response of directoryResponses) {
    assert.equal(response.status, 404);
    assert.notEqual(response.headers.get('cache-control'), 'private, max-age=3600');
  }
  const listing = await fetch(`${base}/api/photos`, { headers: { 'X-Session-Code': 'demo' } });
  const listedIds = (await listing.json()).photos.map((photo) => photo.id);
  for (const photoId of directories) assert.ok(!listedIds.includes(photoId));
  assert.equal((await fetch(`${base}/not-a-uuid/image`)).status, 404);
  assert.equal((await fetch(`${base}/${crypto.randomUUID()}`)).status, 404);
  await fs.unlink(path.join(photoDir, `${vanished}.png`));
  assert.equal((await fetch(`${base}/${vanished}/image`)).status, 404);
  assert.equal((await fetch(`${base}/${vanished}`)).status, 404);
  const deleted = await fetch(`${base}/api/photos/${id}`, { method: 'DELETE', headers: { 'X-Session-Code': 'demo' } });
  assert.equal(deleted.status, 200);
  assert.equal((await fetch(`${base}/${id}/image`, { method: 'HEAD' })).status, 404);
  assert.equal((await fetch(`${base}/${id}`)).status, 404);
});

test('storage compatibility and invalidation preserve newer records and close handles', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'saved-photo-storage-'));
  const originalDataDir = process.env.DATA_DIR;
  const originalOpen = fs.open;
  const originalRandomUUID = crypto.randomUUID;
  const handles = [];
  let failure = '';
  t.after(async () => {
    fs.open = originalOpen;
    crypto.randomUUID = originalRandomUUID;
    await Promise.all(handles.map((handle) => handle.close().catch(() => {})));
    delete require.cache[require.resolve('../server/storage')];
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    await fs.rm(dir, { recursive: true, force: true });
  });
  process.env.DATA_DIR = dir;
  delete require.cache[require.resolve('../server/storage')];
  const storage = require('../server/storage');
  fs.open = async (...args) => {
    const handle = await originalOpen(...args);
    handles.push(handle);
    if (failure === 'read') handle.readFile = async () => { throw new Error('injected read failure'); };
    if (failure === 'stat') handle.stat = async () => { throw new Error('injected stat failure'); };
    return handle;
  };
  const save = (text) => storage.savePhoto({ imageBase64: Buffer.from(text).toString('base64'), mimeType: 'image/png', sessionCode: 'demo' });
  const saved = await save('original');
  assert.deepEqual(await storage.findPhoto(saved.id), { buffer: Buffer.from('original'), mimeType: 'image/png' });
  assert.equal(handles.at(-1).fd, -1);
  assert.equal(await storage.findPhoto('invalid'), null);

  const unreadable = await save('unreadable');
  failure = 'read';
  assert.equal(await storage.findPhoto(unreadable.id), null);
  assert.equal(handles.at(-1).fd, -1);
  failure = '';
  assert.ok(!(await storage.listPhotosForSession('demo')).some((photo) => photo.id === unreadable.id));

  const unstatable = await save('unstatable');
  failure = 'stat';
  assert.equal(await storage.openPhoto(unstatable.id), null);
  assert.equal(handles.at(-1).fd, -1);
  failure = '';
  assert.ok(!(await storage.listPhotosForSession('demo')).some((photo) => photo.id === unstatable.id));

  const directory = await save('directory');
  const directoryPath = path.join(dir, 'photos', crypto.createHash('sha256').update('demo').digest('hex'), `${directory.id}.png`);
  await fs.unlink(directoryPath);
  await fs.mkdir(directoryPath);
  const handleCount = handles.length;
  assert.equal(await storage.openPhoto(directory.id), null);
  if (handles.length > handleCount) assert.equal(handles.at(-1).fd, -1);
  assert.ok(!(await storage.listPhotosForSession('demo')).some((photo) => photo.id === directory.id));

  const hidden = await save('hidden');
  const hiddenHandle = await storage.openPhoto(hidden.id);
  const concurrentHandle = await storage.openPhoto(hidden.id);
  assert.deepEqual(await storage.setHidden('demo', hidden.id, true), { id: hidden.id, hidden: true });
  hiddenHandle.invalidate(new Error('injected read failure'));
  await hiddenHandle.handle.close();
  assert.deepEqual(await concurrentHandle.handle.readFile(), Buffer.from('hidden'));
  await concurrentHandle.handle.close();
  assert.ok(!(await storage.listPhotosForSession('demo')).some((photo) => photo.id === hidden.id));

  const previous = await save('old');
  const oldHandle = await storage.openPhoto(previous.id);
  assert.equal(await storage.deletePhoto('demo', previous.id), true);
  crypto.randomUUID = () => previous.id;
  try {
    assert.equal((await save('replacement')).id, previous.id);
  } finally {
    crypto.randomUUID = originalRandomUUID;
  }
  oldHandle.invalidate(new Error('injected old read failure'));
  await oldHandle.handle.close();
  assert.deepEqual(await storage.findPhoto(previous.id), { buffer: Buffer.from('replacement'), mimeType: 'image/png' });
  assert.equal(handles.at(-1).fd, -1);
});

test('stream failures evict their record and client cancellation only closes the handle', { timeout: 60000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'saved-photo-errors-'));
  const photoDir = path.join(dir, 'photos', crypto.createHash('sha256').update('demo').digest('hex'));
  await fs.mkdir(photoDir, { recursive: true });
  const before = crypto.randomUUID();
  const after = crypto.randomUUID();
  const aborted = crypto.randomUUID();
  const createFailure = crypto.randomUUID();
  const bytes = crypto.randomBytes(1024 * 1024);
  for (const id of [before, after, aborted, createFailure]) {
    await fs.writeFile(path.join(photoDir, `${id}.png`), bytes);
    await fs.writeFile(path.join(photoDir, `${id}.json`), JSON.stringify({ id, mimeType: 'image/png', sessionCode: 'demo', createdAt: new Date().toISOString() }));
  }
  const script = `
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const { Transform } = require('node:stream');
    const originalOpen = fs.open;
    const streams = new Map();
    const ids = new Set([process.env.FAIL_BEFORE, process.env.FAIL_AFTER, process.env.ABORT_ID, process.env.FAIL_CREATE]);
    fs.open = async (...args) => {
      const handle = await originalOpen(...args);
      const id = path.basename(String(args[0]), '.png');
      if (!ids.has(id)) return handle;
      handle.once('close', () => process.send({ type: 'handle-closed', id, fd: handle.fd }));
      const createReadStream = handle.createReadStream.bind(handle);
      handle.createReadStream = (...options) => {
        if (id === process.env.FAIL_CREATE) throw new Error('injected stream setup failure');
        const source = createReadStream(...options);
        if (id === process.env.FAIL_BEFORE) {
          process.nextTick(() => source.destroy(new Error('injected early read failure')));
          return source;
        }
        const stream = new Transform({
          transform(chunk) {
            this.push(chunk);
            process.send({ type: 'stream-paused', id });
          },
          destroy(err, callback) {
            source.destroy();
            callback(err);
          },
        });
        source.on('error', (err) => stream.destroy(err));
        source.pipe(stream);
        streams.set(id, stream);
        return stream;
      };
      return handle;
    };
    process.on('message', (message) => {
      if (message.type === 'fail-stream') streams.get(message.id).destroy(new Error('injected late read failure'));
    });
    require('./server/index');
  `;
  const { base, child } = await startServer(t, dir, script, { FAIL_BEFORE: before, FAIL_AFTER: after, ABORT_ID: aborted, FAIL_CREATE: createFailure });
  const viewerClosed = waitForMessage(child, 'handle-closed', createFailure);
  assert.equal((await fetch(`${base}/${createFailure}`)).status, 200);
  assert.equal((await viewerClosed).fd, -1);
  const headClosed = waitForMessage(child, 'handle-closed', createFailure);
  const head = await fetch(`${base}/${createFailure}/image`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await headClosed).fd, -1);
  const conditionalClosed = waitForMessage(child, 'handle-closed', createFailure);
  const conditional = await fetch(`${base}/${createFailure}/image`, { headers: { 'If-None-Match': head.headers.get('etag'), 'Cache-Control': 'max-age=0' } });
  assert.equal(conditional.status, 304);
  assert.equal((await conditionalClosed).fd, -1);
  const setupClosed = waitForMessage(child, 'handle-closed', createFailure);
  const setupFailure = await fetch(`${base}/${createFailure}/image?download=1`);
  assert.equal(setupFailure.status, 500);
  assert.match(setupFailure.headers.get('content-type'), /^text\/html/);
  assert.equal(setupFailure.headers.get('content-disposition'), null);
  assert.notEqual(setupFailure.headers.get('cache-control'), 'private, max-age=3600');
  assert.equal(await setupFailure.text(), 'Could not load photo.');
  assert.equal((await setupClosed).fd, -1);
  const beforeClosed = waitForMessage(child, 'handle-closed', before);
  const early = await fetch(`${base}/${before}/image?download=1`);
  assert.equal(early.status, 404);
  assert.equal(await early.text(), 'Photo not found.');
  assert.equal(early.headers.get('content-disposition'), null);
  assert.notEqual(early.headers.get('cache-control'), 'private, max-age=3600');
  assert.equal((await beforeClosed).fd, -1);
  assert.equal((await fetch(`${base}/${before}`)).status, 404);

  const afterPaused = waitForMessage(child, 'stream-paused', after);
  const afterClosed = waitForMessage(child, 'handle-closed', after);
  const late = await fetch(`${base}/${after}/image`);
  assert.equal(late.status, 200);
  await afterPaused;
  const hidden = await fetch(`${base}/api/photos/${after}`, { method: 'PATCH', headers: { 'X-Session-Code': 'demo', 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden: true }) });
  assert.equal(hidden.status, 200);
  child.send({ type: 'fail-stream', id: after });
  await assert.rejects(late.arrayBuffer());
  assert.equal((await afterClosed).fd, -1);
  assert.equal((await fetch(`${base}/${after}/image`, { method: 'HEAD' })).status, 404);

  const abortedPaused = waitForMessage(child, 'stream-paused', aborted);
  const abortedClosed = waitForMessage(child, 'handle-closed', aborted);
  const cancelled = await fetch(`${base}/${aborted}/image`);
  assert.equal(cancelled.status, 200);
  await abortedPaused;
  await cancelled.body.cancel();
  assert.equal((await abortedClosed).fd, -1);
  const listing = await fetch(`${base}/api/photos`, { headers: { 'X-Session-Code': 'demo' } });
  const listedIds = (await listing.json()).photos.map((photo) => photo.id);
  assert.ok(!listedIds.includes(before));
  assert.ok(!listedIds.includes(after));
  assert.ok(listedIds.includes(aborted));
  assert.equal((await fetch(`${base}/${aborted}/image`, { method: 'HEAD' })).status, 200);
});
