'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const framing = require('../public/framing');
const cameraSelect = require('../public/camera-select');
const faceCrop = require('../public/face-crop');

test('operator preview uses draft geometry without saving or consuming credits', async () => {
  class Element {
    constructor() {
      this.listeners = {};
      this.style = { setProperty() {} };
      this.dataset = {};
      this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
      this.hidden = false;
      this.value = '';
    }
    get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
    appendChild() {}
    replaceChildren() {}
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    removeAttribute(name) { delete this[name]; }
    setAttribute(name, value) { this[name] = value; }
    getBoundingClientRect() { return { height: 0 }; }
    querySelectorAll() { return []; }
    async emit(type) { for (const callback of this.listeners[type] || []) await callback({ preventDefault() {}, target: this }); }
  }
  const elements = new Map();
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    createElement() { return new Element(); },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const calls = [];
  const context = {
    document,
    window: { localStorage: { getItem: () => null }, addEventListener() {} },
    console,
    photoFraming: framing,
    cameraSelect,
    faceCrop,
    navigator: {},
    getComputedStyle: () => ({ marginBottom: '0' }),
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}, cancelAnimationFrame() {},
    fetch: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({ photoZoom: calls.at(-1).body.photoZoom || { scale: 0.75, marginTop: 0.06 } }) };
    },
  };
  const source = await fs.readFile(path.join(__dirname, '../public/app.js'), 'utf8');
  const setup = `  currentSessionCode = 'demo';
  operatorPin = '1234';
  kioskConfig = { samples: [{ after: '/samples/example.png' }], photoZoom: { scale: 0.75, marginTop: 0.06 } };
  frameOpening = { left: 0.2, top: 0.2, right: 0.8, bottom: 0.8 };
  readCredits = async () => 7;
  globalThis.openPreviewTest = openAdminMenu;
`;
  assert.equal(source.split('  // Init').length, 2);
  vm.runInNewContext(source.replace('  // Init', `  // Init\n${setup}`).replace('  restoreSession();', ''), context);
  await context.openPreviewTest();
  const get = (id) => document.getElementById(id);
  const scale = get('admin-photo-scale');
  const offset = get('admin-photo-offset');
  const form = get('admin-framing');
  const status = get('admin-preview-status');
  const photo = get('admin-preview-photo');
  assert.equal(get('admin-preview-sample').src, '/samples/example.png');
  assert.equal(status.textContent, 'Saved framing preview.');
  scale.value = '1.1';
  offset.value = '-0.08';
  await form.emit('input');
  const expected = framing.placement({ scale: 1.1, marginTop: -0.08 }, { left: 0.2, top: 0.2, right: 0.8, bottom: 0.8 });
  assert.equal(photo.style.left, `${expected.left * 100}%`);
  assert.equal(photo.style.top, `${expected.top * 100}%`);
  assert.equal(photo.style.width, `${expected.scale * 100}%`);
  assert.match(status.textContent, /Draft/);
  assert.equal(calls.length, 0);
  scale.value = '';
  await form.emit('input');
  assert.match(status.textContent, /valid/);
  await context.openPreviewTest();
  assert.equal(scale.value, '0.75');
  assert.equal(status.textContent, 'Saved framing preview.');
  scale.value = '1.1';
  offset.value = '-0.08';
  await form.emit('submit');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/operator/framing');
  assert.deepEqual(calls[0].body.photoZoom, { scale: 1.1, marginTop: -0.08 });
  assert.equal(status.textContent, 'Saved framing preview.');
  await get('btn-admin-framing-reset').emit('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.photoZoom, null);
  assert.equal(scale.value, '0.75');
});
