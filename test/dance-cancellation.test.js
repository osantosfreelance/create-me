'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const gifEncoder = require('../public/gif-encoder');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function expectSettled(promise, expected) {
  let settled = false;
  let value;
  let error;
  promise.then((result) => { settled = true; value = result; }, (err) => { settled = true; error = err; });
  await flush();
  assert.equal(settled, true, 'promise should settle without waiting for more work');
  if (error) throw error;
  assert.equal(value, expected);
}

function createClock() {
  let now = 0;
  let nextId = 0;
  const pending = new Map();
  const delays = [];
  return {
    get now() { return now; },
    get size() { return pending.size; },
    delays,
    setTimeout(callback, ms) {
      const id = ++nextId;
      const delay = Math.max(0, Number(ms) || 0);
      pending.set(id, { callback, at: now + delay });
      delays.push(delay);
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
    async next() {
      assert.ok(pending.size, 'expected a scheduled timer');
      const [id, timer] = [...pending].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      pending.delete(id);
      now = timer.at;
      timer.callback();
      await flush();
    },
  };
}

async function createDanceKiosk(encode = async () => Uint8Array.of(71, 73, 70)) {
  const clock = createClock();
  const frameTimes = [];
  const beeps = [];
  const restarts = [];
  const warnings = [];
  const encodes = [];
  class Element {
    constructor() {
      this.style = { setProperty(name, value) { this[name] = value; } };
      this.dataset = {};
      this.hidden = false;
      this.value = '';
      this.textContent = '';
      const classes = new Set();
      this.classList = {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, force) => {
          const enabled = force === undefined ? !classes.has(name) : force;
          if (enabled) classes.add(name);
          else classes.delete(name);
          return enabled;
        },
      };
    }
    addEventListener() {}
    querySelectorAll() { return []; }
    appendChild() {}
    replaceChildren() {}
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    getBoundingClientRect() { return { height: 0 }; }
    play() { return Promise.resolve(); }
    getContext() {
      return {
        canvas: this,
        setTransform() {}, fillRect() {}, translate() {}, scale() {}, drawImage() {},
        getImageData() {
          frameTimes.push(clock.now);
          return { data: Uint8ClampedArray.of(0, 0, 0, 255) };
        },
      };
    }
  }
  const elements = new Map();
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    createElement() { return new Element(); },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const window = {
    localStorage: { getItem: () => null },
    addEventListener() {},
    btoa: (binary) => Buffer.from(binary, 'binary').toString('base64'),
    gifEncoder: {
      boomerangOrder: gifEncoder.boomerangOrder,
      encodeAsync(options, controls) {
        encodes.push({ options, controls });
        return encode(options, controls, encodes.length);
      },
    },
  };
  const context = {
    document, window, beeps, restarts,
    console: { warn: (...args) => warnings.push(args) },
    photoFraming: require('../public/framing'),
    cameraSelect: require('../public/camera-select'),
    faceCrop: require('../public/face-crop'),
    navigator: {},
    performance: { now: () => clock.now },
    getComputedStyle: () => ({ marginBottom: '0' }),
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: () => 1, clearInterval() {}, cancelAnimationFrame() {},
  };
  const source = await fs.readFile(path.join(__dirname, '../public/app.js'), 'utf8');
  const marker = '  // Init';
  assert.equal(source.split(marker).length, 2);
  assert.equal(source.split('  restoreSession();').length, 2);
  const setup = `  mediaStream = {};
  playBeep = (...args) => beeps.push(args);
  restartCamera = () => restarts.push(performance.now());
  window.danceTest = {
    start: startDance,
    stop: stopDance,
    answer: answerDance,
    current: () => dance,
    requestRestart: restartCameraWhenIdle,
    assets: (frame, watermark) => { photoFrameImagePromise = frame; watermarkImagePromise = watermark; },
  };
`;
  vm.runInNewContext(source.replace(marker, `${marker}\n${setup}`).replace('  restoreSession();', ''), context, { filename: 'public/app.js' });
  const video = document.getElementById('dance-video');
  video.videoWidth = 640;
  video.videoHeight = 480;
  return { clock, frameTimes, beeps, restarts, warnings, encodes, dance: window.danceTest, get: (id) => document.getElementById(id) };
}

async function beginRecording(kiosk) {
  kiosk.dance.answer(true);
  await flush();
  for (let i = 0; i < 3; i += 1) await kiosk.clock.next();
}

async function finishRecording(kiosk) {
  await beginRecording(kiosk);
  for (let i = 0; i < 52; i += 1) await kiosk.clock.next();
}

test('cancellation settles filming and GIF while assets are still pending', async () => {
  const kiosk = await createDanceKiosk();
  const frame = deferred();
  const watermark = deferred();
  kiosk.dance.assets(frame.promise, watermark.promise);
  const run = kiosk.dance.start();
  kiosk.dance.stop();
  await expectSettled(run.filmed, undefined);
  await expectSettled(run.gif, null);
  assert.equal(kiosk.clock.size, 0);
  assert.equal(kiosk.get('dance-countdown').hidden, true);
  assert.equal(kiosk.dance.current(), null);
});

test('late assets cannot reveal a cancelled countdown or disturb a newer run', async () => {
  const kiosk = await createDanceKiosk();
  const oldFrame = deferred();
  const oldWatermark = deferred();
  const newFrame = deferred();
  kiosk.dance.assets(oldFrame.promise, oldWatermark.promise);
  const old = kiosk.dance.start();
  kiosk.dance.stop();
  kiosk.dance.assets(newFrame.promise, Promise.resolve(null));
  const current = kiosk.dance.start();
  kiosk.dance.answer(true);
  assert.equal(kiosk.get('dance-countdown').hidden, true);
  oldFrame.resolve(null);
  oldWatermark.resolve(null);
  await flush();
  assert.equal(kiosk.get('dance-countdown').hidden, true);
  assert.equal(kiosk.get('dance-count').textContent, '');
  assert.equal(kiosk.clock.size, 0);
  assert.equal(kiosk.beeps.length, 0);
  assert.equal(kiosk.dance.current(), current);
  await expectSettled(old.gif, null);
  newFrame.resolve(null);
  await flush();
  assert.equal(kiosk.get('dance-countdown').hidden, false);
  assert.equal(kiosk.get('dance-count').textContent, '3');
  assert.equal(kiosk.clock.size, 1);
  kiosk.dance.stop();
  await expectSettled(current.gif, null);
});

test('late asset rejection after cancellation is ignored', async () => {
  const kiosk = await createDanceKiosk();
  const frame = deferred();
  kiosk.dance.assets(frame.promise, Promise.resolve(null));
  const run = kiosk.dance.start();
  kiosk.dance.answer(true);
  kiosk.dance.stop();
  await expectSettled(run.gif, null);
  frame.promise.catch(() => {}); // the race already settled; suppress orphaned Promise.all rejection
  frame.reject(new Error('late asset failure'));
  await flush();
  assert.equal(kiosk.warnings.length, 0);
  assert.equal(kiosk.get('dance-countdown').hidden, true);
  assert.equal(kiosk.clock.size, 0);
});

test('cancellation wins when assets settle in the same turn', async () => {
  const kiosk = await createDanceKiosk();
  const run = kiosk.dance.start();
  kiosk.dance.stop();
  await expectSettled(run.gif, null);
  assert.equal(kiosk.get('dance-countdown').hidden, true);
  assert.equal(kiosk.clock.size, 0);
  assert.equal(kiosk.beeps.length, 0);
});

test('cancelling a countdown settles its wait without changing a new countdown', async () => {
  const kiosk = await createDanceKiosk();
  const old = kiosk.dance.start();
  kiosk.dance.answer(true);
  await flush();
  assert.equal(kiosk.get('dance-count').textContent, '3');
  assert.equal(kiosk.clock.size, 1);
  kiosk.dance.stop();
  assert.equal(kiosk.clock.size, 0);
  const current = kiosk.dance.start();
  kiosk.dance.answer(true);
  await expectSettled(old.filmed, undefined);
  await expectSettled(old.gif, null);
  assert.equal(kiosk.dance.current(), current);
  assert.equal(current.phase, 'countdown');
  assert.equal(kiosk.get('dance-count').textContent, '3');
  assert.equal(kiosk.clock.size, 1);
  kiosk.dance.stop();
  await expectSettled(current.gif, null);
});

test('cancelling recording settles its wait and captures no further frames', async () => {
  const kiosk = await createDanceKiosk();
  const run = kiosk.dance.start();
  await beginRecording(kiosk);
  await kiosk.clock.next();
  assert.equal(run.phase, 'recording');
  assert.equal(kiosk.frameTimes.length, 1);
  assert.equal(kiosk.clock.size, 1);
  kiosk.dance.stop();
  await expectSettled(run.filmed, undefined);
  await expectSettled(run.gif, null);
  assert.equal(kiosk.clock.size, 0);
  assert.equal(kiosk.frameTimes.length, 1);
  assert.equal(kiosk.encodes.length, 0);
  assert.equal(kiosk.get('dance-rec').hidden, true);
  assert.equal(kiosk.get('dance-progress').hidden, true);
});

test('deferred camera restarts still run after cancellation or completed filming', async () => {
  const kiosk = await createDanceKiosk();
  const cancelled = kiosk.dance.start();
  await flush();
  kiosk.dance.requestRestart();
  assert.deepEqual(kiosk.restarts, []);
  kiosk.dance.stop();
  await expectSettled(cancelled.gif, null);
  assert.deepEqual(kiosk.restarts, [0]);
  const completed = kiosk.dance.start();
  await beginRecording(kiosk);
  kiosk.dance.requestRestart();
  assert.deepEqual(kiosk.restarts, [0]);
  for (let i = 0; i < 52; i += 1) await kiosk.clock.next();
  assert.equal(await completed.gif, 'data:image/gif;base64,R0lG');
  assert.equal(kiosk.restarts.length, 2);
  assert.equal(kiosk.restarts[1], kiosk.clock.now);
});

test('normal capture keeps countdown, frame timing, encoding, and filmed resolution', async () => {
  const encoding = deferred();
  const kiosk = await createDanceKiosk(() => encoding.promise);
  const run = kiosk.dance.start();
  kiosk.dance.answer(true);
  let filmed = false;
  run.filmed.then(() => { filmed = true; });
  await flush();
  assert.equal(kiosk.get('dance-count').textContent, '3');
  await kiosk.clock.next();
  assert.equal(kiosk.get('dance-count').textContent, '2');
  await kiosk.clock.next();
  assert.equal(kiosk.get('dance-count').textContent, '1');
  await kiosk.clock.next();
  assert.equal(run.phase, 'recording');
  assert.equal(kiosk.clock.now, 3000);
  for (let i = 0; i < 100 && !filmed; i += 1) await kiosk.clock.next();
  assert.equal(filmed, true);
  assert.equal(run.phase, 'encoding');
  assert.deepEqual(kiosk.frameTimes, Array.from({ length: 50 }, (_, i) => 3000 + i * 100));
  assert.deepEqual(kiosk.clock.delays, [1000, 1000, 1000, 0, ...Array(49).fill(100), 180, 1200]);
  assert.deepEqual(kiosk.beeps.map((args) => args.join(',')), ['880', '880', '1175', '1568,160', '1175,120', '1568,220']);
  assert.equal(kiosk.get('dance-progress-bar').style.width, '100%');
  assert.equal(kiosk.encodes.length, 1);
  const { options, controls } = kiosk.encodes[0];
  assert.equal(options.width, 480);
  assert.equal(options.height, 480);
  assert.equal(options.frames.length, 50);
  assert.deepEqual(options.order, gifEncoder.boomerangOrder(50));
  assert.equal(options.delayCs, 4);
  assert.equal(controls.shouldContinue(), true);
  encoding.resolve(Uint8Array.of(71, 73, 70));
  assert.equal(await run.gif, 'data:image/gif;base64,R0lG');
  assert.equal(run.phase, 'done');
  assert.match(kiosk.get('dance-status').textContent, /GIF is ready/);
});

test('cancelling a pending encoder settles the GIF and ignores late completion', async () => {
  const encoding = deferred();
  const kiosk = await createDanceKiosk(() => encoding.promise);
  const run = kiosk.dance.start();
  await finishRecording(kiosk);
  assert.equal(run.phase, 'encoding');
  kiosk.dance.stop();
  await expectSettled(run.gif, null);
  assert.equal(kiosk.encodes[0].controls.shouldContinue(), false);
  const current = kiosk.dance.start();
  kiosk.dance.answer(true);
  await flush();
  const status = kiosk.get('dance-status').textContent;
  encoding.resolve(new Uint8Array(9 * 1024 * 1024 + 1));
  await flush();
  assert.equal(kiosk.encodes.length, 1);
  assert.equal(kiosk.get('dance-status').textContent, status);
  assert.equal(kiosk.dance.current(), current);
  assert.equal(kiosk.get('dance-count').textContent, '3');
  kiosk.dance.stop();
  await expectSettled(current.gif, null);
});

test('cancellation prevents a fallback when oversized encoding settles in the same turn', async () => {
  const encoding = deferred();
  const kiosk = await createDanceKiosk(() => encoding.promise);
  const run = kiosk.dance.start();
  await finishRecording(kiosk);
  encoding.resolve(new Uint8Array(9 * 1024 * 1024 + 1));
  kiosk.dance.stop();
  await expectSettled(run.gif, null);
  assert.equal(kiosk.encodes.length, 1);
  assert.equal(kiosk.get('dance').hidden, true);
});

test('oversized output falls back to a normal GIF with half the frames', async () => {
  const kiosk = await createDanceKiosk((options, controls, count) => Promise.resolve(
    count === 1 ? new Uint8Array(9 * 1024 * 1024 + 1) : Uint8Array.of(71, 73, 70),
  ));
  const run = kiosk.dance.start();
  await finishRecording(kiosk);
  assert.equal(await run.gif, 'data:image/gif;base64,R0lG');
  assert.equal(kiosk.encodes.length, 2);
  assert.equal(kiosk.encodes[1].options.frames.length, 25);
  assert.equal(kiosk.encodes[1].options.delayCs, 8);
  assert.deepEqual(kiosk.encodes[1].options.order, gifEncoder.boomerangOrder(25));
  assert.equal(run.phase, 'done');
});

test('fallback encoding preserves its parameters and settles if cancelled', async () => {
  const fallback = deferred();
  const kiosk = await createDanceKiosk((options, controls, count) => (
    count === 1 ? Promise.resolve(new Uint8Array(9 * 1024 * 1024 + 1)) : fallback.promise
  ));
  const run = kiosk.dance.start();
  await finishRecording(kiosk);
  assert.equal(kiosk.encodes.length, 2);
  assert.equal(kiosk.encodes[1].options.frames.length, 25);
  assert.equal(kiosk.encodes[1].options.delayCs, 8);
  assert.deepEqual(kiosk.encodes[1].options.order, gifEncoder.boomerangOrder(25));
  kiosk.dance.stop();
  await expectSettled(run.gif, null);
  assert.equal(kiosk.encodes[1].controls.shouldContinue(), false);
  fallback.reject(new Error('late encoder failure'));
  await flush();
  assert.equal(kiosk.warnings.length, 0);
});
