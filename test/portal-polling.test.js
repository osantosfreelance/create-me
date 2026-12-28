'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');

async function setup() {
  class Element {
    constructor() {
      this.listeners = {};
      this.dataset = {};
      this.children = [];
      this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
      this.hidden = false;
    }
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    appendChild(child) { this.children.push(child); }
    insertBefore(child, before) { this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child); }
    querySelector() { return new Element(); }
    setAttribute() {}
  }
  const elements = new Map();
  const listeners = {};
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    createElement() { return new Element(); },
    addEventListener(type, callback) { (listeners[type] ||= []).push(callback); },
    visibilityState: 'visible',
  };
  const requests = [];
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimer = 0;
  const context = {
    document,
    window: { location: { protocol: 'https:', host: 'example.test', origin: 'https://example.test' } },
    AbortController,
    fetch(url, options) {
      return new Promise((resolve, reject) => requests.push({ url, options, resolve, reject }));
    },
    setInterval(callback, delay) { const id = ++nextTimer; intervals.set(id, { callback, delay }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(callback, delay) { const id = ++nextTimer; timeouts.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
  };
  const source = await fs.readFile(path.join(__dirname, '../public/portal.js'), 'utf8');
  const end = '\n})();';
  assert.equal(source.split(end).length, 2);
  vm.runInNewContext(source.replace(end, '\n  globalThis.pollTest = { startPolling, stopPolling };' + end), context);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const respond = (request, photos = []) => request.resolve({ ok: true, json: async () => ({ photos }) });
  const fireTimeout = (delay) => {
    const entry = [...timeouts].find(([, timer]) => timer.delay === delay);
    assert.ok(entry, `No timeout scheduled for ${delay}ms`);
    timeouts.delete(entry[0]);
    entry[1].callback();
  };
  return { ...context.pollTest, elements, listeners, requests, intervals, timeouts, flush, respond, fireTimeout };
}

test('fallback polls sequentially and coalesces missed ticks and visibility refreshes', async () => {
  const app = await setup();
  app.startPolling();
  assert.equal(app.requests.length, 1);
  const timer = [...app.intervals.values()][0];
  assert.equal(timer.delay, 5000);
  timer.callback();
  timer.callback();
  app.listeners.visibilitychange[0]();
  assert.equal(app.requests.length, 1);
  app.respond(app.requests[0]);
  await app.flush();
  assert.equal(app.requests.length, 2);
  app.respond(app.requests[1], [{ id: 'new', createdAt: '2026-01-01T00:00:00Z' }]);
  await app.flush();
  assert.equal(app.elements.get('gallery-grid').children[0].dataset.id, 'new');
  assert.equal(app.requests.length, 2);
  timer.callback();
  assert.equal(app.requests.length, 3);
  app.stopPolling();
});

test('stopping and restarting invalidates stale success and failure responses', async () => {
  const app = await setup();
  app.startPolling();
  const old = app.requests[0];
  app.stopPolling();
  assert.equal(old.options.signal.aborted, true);
  app.startPolling();
  const current = app.requests[1];
  app.respond(current, [{ id: 'fresh', createdAt: '2026-01-01T00:00:00Z' }]);
  await app.flush();
  app.respond(old);
  await app.flush();
  assert.equal(app.elements.get('gallery-grid').children[0].dataset.id, 'fresh');
  assert.equal(app.elements.get('connection-status').dataset.state, 'polling');
  app.intervals.values().next().value.callback();
  const failed = app.requests[2];
  app.stopPolling();
  app.elements.get('connection-status').dataset.state = 'live';
  failed.reject(new Error('late failure'));
  await app.flush();
  assert.equal(app.elements.get('connection-status').dataset.state, 'live');
  assert.equal(app.intervals.size, 0);
  assert.equal(app.timeouts.size, 0);
});

test('a hung poll times out, aborts, and runs one queued fresh poll', async () => {
  const app = await setup();
  app.startPolling();
  const hung = app.requests[0];
  const timer = [...app.intervals.values()][0];
  timer.callback();
  timer.callback();
  assert.equal(app.requests.length, 1);
  app.fireTimeout(15000);
  assert.equal(hung.options.signal.aborted, true);
  await app.flush();
  assert.equal(app.requests.length, 2);
  assert.equal(app.elements.get('connection-status').dataset.state, 'offline');
  app.respond(app.requests[1], [{ id: 'fresh', createdAt: '2026-01-01T00:00:00Z' }]);
  await app.flush();
  assert.equal(app.elements.get('connection-status').dataset.state, 'polling');
  app.respond(hung, [{ id: 'stale', createdAt: '2025-01-01T00:00:00Z' }]);
  await app.flush();
  assert.equal(app.elements.get('gallery-grid').children.length, 1);
  assert.equal(app.elements.get('gallery-grid').children[0].dataset.id, 'fresh');
  assert.equal(app.requests.length, 2);
  assert.equal(app.timeouts.size, 0);
  app.stopPolling();
});

test('a stalled response body also times out and cannot overwrite a later poll', async () => {
  const app = await setup();
  app.startPolling();
  let finishBody;
  app.requests[0].resolve({
    ok: true,
    json: () => new Promise((resolve) => { finishBody = resolve; }),
  });
  await app.flush();
  app.fireTimeout(15000);
  await app.flush();
  assert.equal(app.requests[0].options.signal.aborted, true);
  assert.equal(app.requests.length, 1);
  app.intervals.values().next().value.callback();
  assert.equal(app.requests.length, 2);
  app.respond(app.requests[1], [{ id: 'fresh', createdAt: '2026-01-01T00:00:00Z' }]);
  await app.flush();
  finishBody({ photos: [{ id: 'stale', createdAt: '2025-01-01T00:00:00Z' }] });
  await app.flush();
  assert.equal(app.elements.get('gallery-grid').children.length, 1);
  assert.equal(app.elements.get('gallery-grid').children[0].dataset.id, 'fresh');
  app.stopPolling();
});

test('manual refresh without an active poll displays foreground errors', async () => {
  const app = await setup();
  app.startPolling();
  app.respond(app.requests[0]);
  await app.flush();
  app.elements.get('btn-refresh').listeners.click[0]();
  assert.equal(app.requests.length, 2);
  app.requests[1].reject(new Error('manual refresh failed'));
  await app.flush();
  const error = app.elements.get('gallery-error');
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, 'manual refresh failed');
  app.stopPolling();
});

test('manual refresh queued behind a poll retains foreground errors', async () => {
  const app = await setup();
  app.startPolling();
  const refresh = app.elements.get('btn-refresh');
  refresh.listeners.click[0]();
  app.intervals.values().next().value.callback();
  assert.equal(app.requests.length, 1);
  app.respond(app.requests[0]);
  await app.flush();
  assert.equal(app.requests.length, 2);
  app.requests[1].reject(new Error('manual refresh failed'));
  await app.flush();
  const error = app.elements.get('gallery-error');
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, 'manual refresh failed');
  assert.equal(app.elements.get('connection-status').dataset.state, 'polling');
  assert.equal(app.requests.length, 2);
  app.stopPolling();
});

test('a queued manual refresh proceeds after a timeout and reports its own timeout', async () => {
  const app = await setup();
  app.startPolling();
  app.elements.get('btn-refresh').listeners.click[0]();
  app.fireTimeout(15000);
  await app.flush();
  assert.equal(app.requests.length, 2);
  assert.equal(app.requests[0].options.signal.aborted, true);
  app.fireTimeout(15000);
  await app.flush();
  const error = app.elements.get('gallery-error');
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, 'Photo refresh timed out.');
  assert.equal(app.requests[1].options.signal.aborted, true);
  assert.equal(app.timeouts.size, 0);
  app.stopPolling();
});
