'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { GoogleAuth } = require('google-auth-library');

const directory = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'credits');
const bucket = process.env.CREDITS_BUCKET || '';
const auth = bucket ? new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/devstorage.read_write'] }) : null;

function key(session) {
  return crypto.createHash('sha256').update(session).digest('hex');
}

function parse(raw) {
  const value = JSON.parse(raw);
  if (!Number.isSafeInteger(value.remaining) || value.remaining < 0) throw new Error('Invalid credit balance');
  return value.remaining;
}

async function gcsRequest(url, options = {}) {
  const client = await auth.getClient();
  const headers = await client.getRequestHeaders();
  return fetch(url, { ...options, headers: { ...headers, ...options.headers } });
}

async function gcsRead(name) {
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(`credits/${name}.json`)}`;
  const metadata = await gcsRequest(url);
  if (metadata.status === 404) return { remaining: 0, generation: '0' };
  if (!metadata.ok) throw new Error(`Credit metadata read failed: ${metadata.status}`);
  const { generation } = await metadata.json();
  const content = await gcsRequest(`${url}?alt=media&generation=${encodeURIComponent(generation)}`);
  if (!content.ok) throw new Error(`Credit read failed: ${content.status}`);
  return { remaining: parse(await content.text()), generation };
}

async function localRead(name) {
  try {
    return parse(await fs.readFile(path.join(directory, `${name}.json`), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
}

async function get(session) {
  const name = key(session);
  return bucket ? (await gcsRead(name)).remaining : localRead(name);
}

async function update(session, transform) {
  const name = key(session);
  if (bucket) {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const current = await gcsRead(name);
      const next = transform(current.remaining);
      if (next === null) return null;
      const object = encodeURIComponent(`credits/${name}.json`);
      const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${object}&ifGenerationMatch=${current.generation}`;
      const response = await gcsRequest(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ remaining: next }) });
      if (response.status === 412) continue;
      if (!response.ok) throw new Error(`Credit write failed: ${response.status}`);
      return next;
    }
    throw new Error('Credit update contention');
  }
  await fs.mkdir(directory, { recursive: true });
  const lock = path.join(directory, `${name}.lock`);
  let handle;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      handle = await fs.open(lock, 'wx');
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  if (!handle) throw new Error('Credit lock unavailable');
  const target = path.join(directory, `${name}.json`);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    const current = await localRead(name);
    const next = transform(current);
    if (next === null) return null;
    await fs.writeFile(temporary, JSON.stringify({ remaining: next }));
    await fs.rename(temporary, target);
    return next;
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
    await handle.close();
    await fs.rm(lock, { force: true });
  }
}

function set(session, remaining) {
  if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > 1000000) throw new Error('Invalid credit balance');
  return update(session, () => remaining);
}

function reserve(session) {
  return update(session, (remaining) => remaining > 0 ? remaining - 1 : null);
}

module.exports = { get, set, reserve };
