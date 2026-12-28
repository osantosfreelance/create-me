'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { resolveIdentityLevel, identityVerdict } = require('../server/identity');
const { createJobStore } = require('../server/variant-jobs');
const faceCrop = require('../public/face-crop');

function fakeJobClock() {
  let wallTime = 0;
  let elapsed = 0;
  let maxActive = 0;
  const timers = new Set();
  const scheduled = [];
  return {
    now: () => wallTime,
    setTime: (value) => { wallTime = value; },
    setTimer(callback, delay) {
      assert.ok(Number.isFinite(delay) && delay >= 1 && delay <= 2 ** 31 - 1);
      const timer = {
        callback,
        delay,
        at: elapsed + delay,
        unrefed: false,
        unref() { this.unrefed = true; return this; },
      };
      timers.add(timer);
      scheduled.push(timer);
      maxActive = Math.max(maxActive, timers.size);
      return timer;
    },
    clearTimer: (timer) => { timers.delete(timer); },
    advance(ms) {
      const end = elapsed + ms;
      for (;;) {
        const timer = [...timers].filter((entry) => entry.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!timer) break;
        wallTime += timer.at - elapsed;
        elapsed = timer.at;
        timers.delete(timer);
        timer.callback();
      }
      wallTime += end - elapsed;
      elapsed = end;
    },
    get timers() { return [...timers]; },
    get scheduled() { return scheduled; },
    get maxActive() { return maxActive; },
  };
}

function timedJobStore(clock, ttlMs = 10) {
  return createJobStore({ ttlMs, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
}

test('identity level defaults to balanced and rejects unknown values', () => {
  assert.equal(resolveIdentityLevel(undefined), 'balanced');
  assert.equal(resolveIdentityLevel('off'), 'off');
  assert.equal(resolveIdentityLevel('strict'), 'strict');
  assert.equal(resolveIdentityLevel('toString'), null);
  assert.equal(resolveIdentityLevel(5), null);
});

test('identityVerdict flags low scores and fails open on checker errors', () => {
  assert.equal(identityVerdict(6, 6), 'ok');
  assert.equal(identityVerdict(5, 6), 'warn');
  assert.equal(identityVerdict(null, 6), 'unknown');
  assert.equal(identityVerdict(2, null), 'off');
});

test('variant job delivers the first result, then the rest via long-poll', async () => {
  const store = createJobStore();
  const job = store.create({ sessionCode: 'demo', count: 2, minScore: 6 });
  assert.equal(store.get(job.token, 'other'), null);
  assert.equal(store.get(job.token, 'demo'), job);

  const first = job.firstResult();
  job.setImage(1, { imageBase64: 'Yg==', mimeType: 'image/png' });
  await first;
  let snap = job.snapshot();
  assert.deepEqual(snap.variants.map((v) => [v.status, v.identity]), [['pending', 'pending'], ['ready', 'checking']]);
  assert.equal(snap.variants[1].imageBase64, 'Yg==');
  assert.equal(snap.done, false);

  const waiting = job.waitForChange(snap.version, 5000);
  job.setScore(1, 3);
  await waiting;
  job.setImage(0, { imageBase64: 'YQ==', mimeType: 'image/png' });
  job.setScore(0, 9);
  snap = job.snapshot([1]);
  assert.equal(snap.done, true);
  assert.deepEqual(snap.variants.map((v) => v.identity), ['ok', 'warn']);
  assert.equal(snap.variants[0].imageBase64, 'YQ==');
  assert.equal(snap.variants[1].imageBase64, undefined);
});

test('variant job settles when every variant fails', async () => {
  const job = createJobStore().create({ sessionCode: 'demo', count: 2, minScore: null });
  const first = job.firstResult();
  job.setFailed(0, new Error('a'));
  job.setFailed(1, new Error('b'));
  await first;
  assert.equal(job.readyCount, 0);
  assert.equal(job.done, true);
});

test('completed image jobs expire without further store activity', () => {
  const clock = fakeJobClock();
  const store = timedJobStore(clock);
  const job = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  assert.equal(job.expires, 10);
  assert.equal(clock.timers.length, 1);
  assert.equal(clock.timers[0].delay, 11);
  assert.equal(clock.timers[0].unrefed, true);
  clock.advance(9);
  job.setImage(0, { imageBase64: 'YQ==', mimeType: 'image/png' });
  assert.equal(job.done, true);
  clock.advance(1);
  assert.equal(store.get(job.token, 'demo'), job);
  clock.advance(1);
  assert.equal(clock.timers.length, 0);
  clock.setTime(10);
  assert.equal(store.get(job.token, 'demo'), null);
});

test('one unrefed store timer handles staggered and simultaneous expirations', () => {
  const clock = fakeJobClock();
  const store = timedJobStore(clock);
  const first = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  clock.advance(2);
  const second = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  const third = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  assert.equal(clock.timers.length, 1);
  assert.equal(clock.maxActive, 1);
  clock.advance(9);
  assert.equal(clock.timers.length, 1);
  clock.setTime(10);
  assert.equal(store.get(first.token, 'demo'), null);
  assert.equal(store.get(second.token, 'demo'), second);
  assert.equal(store.get(third.token, 'demo'), third);
  clock.setTime(11);
  clock.advance(1);
  assert.equal(store.get(second.token, 'demo'), second);
  clock.advance(1);
  assert.equal(clock.timers.length, 0);
  clock.setTime(12);
  assert.equal(store.get(second.token, 'demo'), null);
  assert.equal(store.get(third.token, 'demo'), null);
  assert.equal(clock.scheduled.every((timer) => timer.unrefed), true);
});

test('lookup deletes expired jobs even for a different session', () => {
  const clock = fakeJobClock();
  const store = timedJobStore(clock);
  const first = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  const second = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  const initialTimer = clock.timers[0];
  assert.equal(store.get(first.token, 'other'), null);
  assert.equal(store.get(null, 'demo'), null);
  assert.equal(store.get('missing', 'demo'), null);
  assert.equal(clock.timers[0], initialTimer);
  clock.advance(5);
  const live = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  clock.setTime(11);
  assert.equal(store.get(first.token, 'demo'), null);
  assert.equal(store.get(second.token, 'other'), null);
  assert.equal(clock.timers.length, 1);
  clock.setTime(10);
  assert.equal(store.get(first.token, 'demo'), null);
  assert.equal(store.get(second.token, 'demo'), null);
  assert.equal(store.get(live.token, 'demo'), live);
  clock.setTime(11);
  clock.advance(5);
  assert.equal(clock.timers.length, 0);
  assert.equal(clock.maxActive, 1);
});

test('creating a job still prunes expired jobs before a delayed timer fires', () => {
  const clock = fakeJobClock();
  const store = timedJobStore(clock);
  const old = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  old.setImage(0, { imageBase64: 'YQ==', mimeType: 'image/png' });
  clock.setTime(11);
  const fresh = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  assert.equal(clock.timers.length, 1);
  clock.setTime(10);
  assert.equal(store.get(old.token, 'demo'), null);
  assert.equal(store.get(fresh.token, 'demo'), fresh);
  clock.setTime(11);
  clock.advance(11);
  assert.equal(clock.timers.length, 0);
});

test('an early timer after a backward clock jump does not expire a job', () => {
  const clock = fakeJobClock();
  const store = timedJobStore(clock);
  const job = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  clock.setTime(-100);
  clock.advance(11);
  assert.equal(store.get(job.token, 'demo'), job);
  assert.equal(clock.timers.length, 1);
  assert.equal(clock.timers[0].delay, 100);
  clock.advance(99);
  assert.equal(store.get(job.token, 'demo'), job);
  clock.advance(1);
  assert.equal(clock.timers.length, 0);
  clock.setTime(10);
  assert.equal(store.get(job.token, 'demo'), null);
});

test('a new earlier expiry reschedules the store timer', () => {
  const clock = fakeJobClock();
  const store = timedJobStore(clock);
  const old = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  clock.advance(4);
  clock.setTime(-8);
  const earlier = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  assert.equal(clock.timers.length, 1);
  assert.equal(clock.timers[0].delay, 11);
  clock.advance(10);
  assert.equal(store.get(earlier.token, 'demo'), earlier);
  clock.advance(1);
  clock.setTime(2);
  assert.equal(store.get(earlier.token, 'demo'), null);
  assert.equal(store.get(old.token, 'demo'), old);
  clock.setTime(3);
  clock.advance(8);
  assert.equal(clock.timers.length, 0);
  assert.equal(clock.maxActive, 1);
});

test('stores keep independent expiry timers', () => {
  const clock = fakeJobClock();
  const firstStore = timedJobStore(clock, 10);
  const secondStore = timedJobStore(clock, 20);
  const first = firstStore.create({ sessionCode: 'demo', count: 1, minScore: null });
  const second = secondStore.create({ sessionCode: 'demo', count: 1, minScore: null });
  assert.equal(clock.timers.length, 2);
  clock.advance(11);
  assert.equal(clock.timers.length, 1);
  clock.setTime(10);
  assert.equal(firstStore.get(first.token, 'demo'), null);
  assert.equal(secondStore.get(second.token, 'demo'), second);
  clock.setTime(11);
  clock.advance(10);
  assert.equal(clock.timers.length, 0);
  clock.setTime(20);
  assert.equal(secondStore.get(second.token, 'demo'), null);
  assert.equal(clock.maxActive, 2);
  assert.equal(clock.scheduled.every((timer) => timer.unrefed), true);
});

test('long TTLs rearm within the Node timer limit without shortening expiry', () => {
  const clock = fakeJobClock();
  const maxDelay = 2 ** 31 - 1;
  const store = timedJobStore(clock, maxDelay + 25);
  const job = store.create({ sessionCode: 'demo', count: 1, minScore: null });
  assert.equal(clock.timers[0].delay, maxDelay);
  clock.advance(maxDelay);
  assert.equal(store.get(job.token, 'demo'), job);
  assert.equal(clock.timers[0].delay, 26);
  clock.advance(25);
  assert.equal(store.get(job.token, 'demo'), job);
  clock.advance(1);
  assert.equal(clock.timers.length, 0);
  clock.setTime(job.expires);
  assert.equal(store.get(job.token, 'demo'), null);
});

test('job expiry timers do not keep Node running', () => {
  const modulePath = JSON.stringify(require.resolve('../server/variant-jobs'));
  const script = `require(${modulePath}).createJobStore().create({ sessionCode: 'demo', count: 1, minScore: null });`;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('expiry does not interrupt active generation or existing long polls', async (t) => {
  const clock = fakeJobClock();
  const store = timedJobStore(clock);
  const job = store.create({ sessionCode: 'demo', count: 2, minScore: 6 });
  t.after(() => {
    for (let i = 0; i < job.variants.length; i += 1) {
      if (job.variants[i].status === 'pending') job.setFailed(i, new Error('test cleanup'));
    }
    for (const wake of [...job.waiters]) wake();
  });
  let readyCalls = 0;
  let firstSettled = false;
  let pollSettled = false;
  const first = job.firstResult().then(() => { firstSettled = true; });
  const poll = job.waitForChange(job.version, 1000).then(() => { pollSettled = true; });
  assert.equal(job.waiters.size, 2);
  clock.advance(11);
  assert.equal(clock.timers.length, 0);
  clock.setTime(10);
  assert.equal(store.get(job.token, 'demo'), null);
  clock.setTime(11);
  await Promise.resolve();
  assert.equal(firstSettled, false);
  assert.equal(pollSettled, false);
  assert.equal(job.waiters.size, 2);
  job.setImage(0, { imageBase64: 'YQ==', mimeType: 'image/png' });
  assert.equal(job.waiters.size, 0);
  await Promise.all([first, poll]);
  assert.equal(job.done, false);
  job.onReady = () => { readyCalls += 1; };
  const verdictPoll = job.waitForChange(job.version, 1000);
  job.setScore(0, 9);
  assert.equal(job.waiters.size, 0);
  await verdictPoll;
  job.setImage(1, { imageBase64: 'Yg==', mimeType: 'image/png' });
  job.setScore(1, 2);
  assert.equal(readyCalls, 1);
  assert.equal(job.done, true);
  assert.deepEqual(job.snapshot([0]).variants.map((v) => [v.identity, v.imageBase64]), [['ok', undefined], ['warn', 'Yg==']]);
});

test('face crop is a padded square clamped to the image', () => {
  assert.deepEqual(faceCrop.cropRect({ top: 0.4, left: 0.4, bottom: 0.6, right: 0.6 }, 1000, 1000), { x: 330, y: 330, size: 340, outputSize: 340 });
  const edge = faceCrop.cropRect({ top: 0, left: 0.9, bottom: 0.3, right: 1 }, 1000, 1000);
  assert.deepEqual(edge, { x: 490, y: 0, size: 510, outputSize: 510 });
  assert.equal(faceCrop.cropRect({ top: 0.5, left: 0.5, bottom: 0.5, right: 0.6 }, 1000, 1000), null);
  assert.equal(faceCrop.cropRect(null, 1000, 1000), null);
  assert.equal(faceCrop.parseLevel('nonsense'), 'balanced');
});
