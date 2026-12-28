'use strict';

const crypto = require('crypto');
const { identityVerdict } = require('./identity');

// Background state for one /api/generate request. The request answers as soon
// as the first variant is ready; the other variants and the identity check
// keep running here and the kiosk long-polls /api/generate/status for them.
// In memory on purpose: the service runs as a single Cloud Run instance
// (max-instances=1), like the save receipts.
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

class VariantJob {
  constructor({ sessionCode, count, minScore, expires }) {
    this.token = crypto.randomBytes(24).toString('hex');
    this.sessionCode = sessionCode;
    this.minScore = minScore;
    this.expires = expires;
    this.version = 0;
    this.onReady = null;
    this.waiters = new Set();
    // identity: off | pending (not generated yet) | checking | ok | warn | unknown (checker failed)
    this.variants = Array.from({ length: count }, () => ({
      status: 'pending',
      image: null,
      error: null,
      identity: minScore === null ? 'off' : 'pending',
    }));
  }

  changed() {
    this.version += 1;
    const waiters = [...this.waiters];
    this.waiters.clear();
    waiters.forEach((wake) => wake());
  }

  setImage(i, image) {
    const v = this.variants[i];
    v.status = 'ready';
    v.image = image;
    if (v.identity === 'pending') v.identity = 'checking';
    this.changed();
    if (this.onReady) this.onReady(i);
  }

  setFailed(i, error) {
    const v = this.variants[i];
    v.status = 'failed';
    v.error = error;
    if (v.identity !== 'off') v.identity = 'unknown';
    this.changed();
  }

  setScore(i, score) {
    this.variants[i].identity = identityVerdict(score, this.minScore);
    this.changed();
  }

  get readyCount() {
    return this.variants.filter((v) => v.status === 'ready').length;
  }

  get done() {
    return this.variants.every((v) => v.status === 'failed' || (v.status === 'ready' && v.identity !== 'checking'));
  }

  // Resolves when the version moves past `since`, the job is done, or after
  // timeoutMs (long-poll).
  waitForChange(since, timeoutMs) {
    if (this.version > since || this.done) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, timeoutMs);
      this.waiters.add(wake);
    });
  }

  // Resolves once at least one variant is ready or all of them failed.
  async firstResult() {
    while (!this.readyCount && !this.variants.every((v) => v.status === 'failed')) {
      await this.waitForChange(this.version, 60 * 1000);
    }
  }

  // Image data is only included for ready variants the kiosk doesn't have yet.
  snapshot(have = []) {
    return {
      version: this.version,
      done: this.done,
      variants: this.variants.map((v, index) => {
        const entry = { index, status: v.status, identity: v.identity };
        if (v.status === 'ready' && !have.includes(index)) {
          entry.imageBase64 = v.image.imageBase64;
          entry.mimeType = v.image.mimeType;
        }
        return entry;
      }),
    };
  }
}

function createJobStore({ ttlMs = JOB_TTL_MS, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const jobs = new Map();
  let expiryTimer = null;

  function pruneExpired(t) {
    for (const [token, job] of jobs) if (job.expires < t) jobs.delete(token);
  }

  function scheduleExpiry() {
    if (expiryTimer !== null) clearTimer(expiryTimer);
    expiryTimer = null;
    let earliest = Infinity;
    for (const job of jobs.values()) if (job.expires < earliest) earliest = job.expires;
    if (earliest === Infinity) return;
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(1, Math.floor(earliest - now()) + 1));
    expiryTimer = setTimer(expireJobs, delay);
    expiryTimer.unref();
  }

  function expireJobs() {
    expiryTimer = null;
    pruneExpired(now());
    scheduleExpiry();
  }

  function create({ sessionCode, count, minScore }) {
    const t = now();
    pruneExpired(t);
    const job = new VariantJob({ sessionCode, count, minScore, expires: t + ttlMs });
    jobs.set(job.token, job);
    scheduleExpiry();
    return job;
  }

  function get(token, sessionCode) {
    const job = typeof token === 'string' ? jobs.get(token) : null;
    if (!job) return null;
    const t = now();
    if (job.expires < t) {
      jobs.delete(token);
      scheduleExpiry();
      return null;
    }
    return job.sessionCode === sessionCode && job.expires >= t ? job : null;
  }

  return { create, get };
}

module.exports = { createJobStore };
