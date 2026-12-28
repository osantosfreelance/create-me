'use strict';

/**
 * create-me — event photo booth server.
 *
 * Privacy design: this server keeps nothing by default.
 *  - Request bodies (which contain image bytes) are never logged.
 *  - The Gemini API key lives only in process env and is never sent to the browser.
 *  - Images pass through memory for the lifetime of a single request only,
 *    UNLESS an attendee explicitly taps "Save" — that photo is then written to
 *    durable storage under DATA_DIR (see server/storage.js) and kept until an
 *    operator clears the data directory / bucket.
 */

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { generateImage, detectFace, verifyIdentity, isConfigured, parseImageSize } = require('./gemini');
const { validatePrompt, validateImage, validateSavedImage } = require('./guardrails');
const { IDENTITY_LEVELS, resolveIdentityLevel } = require('./identity');
const { createJobStore } = require('./variant-jobs');
const storage = require('./storage');
const credits = require('./credits');
const saveReceipts = new Map();
const variantJobs = createJobStore();
const { savePhoto, openPhoto, findPhoto, listPhotosForSession, setHidden, deletePhoto, UUID_PATTERN, MIME_EXTENSIONS } = storage;
const { attachRealtime, broadcastPhoto, broadcastPhotoUpdated, broadcastPhotoDeleted, broadcastSettings, broadcastSpotlight } = require('./realtime');
const wallSpotlight = require('./wall-spotlight');
const { configForSession, findPreset, readFraming, writeFraming, validatePhotoZoom } = require('./kiosk-config');
const kioskSettings = require('./kiosk-settings');

const app = express();
const PORT = process.env.PORT || 3000;

// Security headers. CSP is scoped to this app's own same-origin assets since
// the frontend only ever talks to its own backend (Gemini calls happen
// server-side), plus camera access which browsers gate separately via
// Permissions Policy, not CSP. connect-src also allows same-origin WebSockets
// for the operator portal's live gallery; browsers don't treat 'self' as
// covering ws:/wss:, so those schemes are listed explicitly.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
  })
);
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Generated images (base64) can be a couple MB; allow a generous but bounded body size.
const MAX_BODY_SIZE = '15mb';
app.use(express.json({ limit: MAX_BODY_SIZE }));

function makeRequestId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

app.use((req, res, next) => {
  const incoming = typeof req.get('x-client-request-id') === 'string' ? req.get('x-client-request-id').trim() : '';
  // Accept a simple client-provided id for correlation, otherwise issue one.
  req.requestId = /^[A-Za-z0-9._:-]{8,80}$/.test(incoming) ? incoming : makeRequestId();
  res.setHeader('x-request-id', req.requestId);
  next();
});

// Basic request logging that deliberately excludes body content.
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(
      `[${req.requestId}] ${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - start}ms)`
    );
  });
  next();
});

// Serve static files with no-cache for CSS/JS to ensure updates are fetched
app.use((req, res, next) => {
  if (req.path.match(/\.(css|js|html)$/i)) {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  }
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public')));

// Rate limiting: /api/generate calls a paid API, so cap it tightly per-IP to
// contain both cost abuse and denial-of-service. A booth is normally used by
// one attendee at a time, so this ceiling is generous for real use but
// meaningfully blocks scripted abuse. Each request makes VARIANT_COUNT model
// calls, so this caps model calls at 6 x VARIANT_COUNT per minute per IP.
const generateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment and try again.' },
});

// A looser global limiter as a backstop against blunt-force traffic floods.
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use(globalLimiter);

// Session code validation. Each valid code maps to an asset index, which selects the
// branding assets served to the browser (`public/<index>-photo-frame.png` and
// `public/<index>-watermark.png`). Assets that don't exist are simply skipped client-side.
// A single well-known demo code so the app works out of the box. Always set
// SESSION_CODES for a real deployment — anyone who knows "demo" can use it.
const DEFAULT_SESSIONS = {
  demo: 1,
};

// SESSION_CODES overrides the defaults: a list of `code:index` pairs separated by
// commas or `|` (the `|` form is handy for tools like gcloud that treat commas as
// their own delimiter). The index is optional and falls back to the entry's position
// (1-based). Legacy SESSION_CODE (a single code) is still honoured when SESSION_CODES
// is unset.
function buildSessions() {
  const raw = process.env.SESSION_CODES || process.env.SESSION_CODE;
  if (!raw || !raw.trim()) return { ...DEFAULT_SESSIONS };

  const sessions = {};
  raw
    .split(/[,|]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .forEach((entry, position) => {
      const sep = entry.lastIndexOf(':');
      const code = sep === -1 ? entry : entry.slice(0, sep).trim();
      const rawIndex = sep === -1 ? '' : entry.slice(sep + 1).trim();
      const parsedIndex = Number.parseInt(rawIndex, 10);
      if (!code) return;
      sessions[code] = Number.isInteger(parsedIndex) && parsedIndex > 0 ? parsedIndex : position + 1;
    });

  return Object.keys(sessions).length ? sessions : { ...DEFAULT_SESSIONS };
}

const SESSIONS = buildSessions();
console.log(`session codes configured: ${Object.keys(SESSIONS).length}`);
if (!(process.env.SESSION_CODES || process.env.SESSION_CODE || '').trim()) {
  console.warn('SESSION_CODES is not set - using the built-in "demo" code. Set SESSION_CODES for real events.');
}

function resolveSession(req) {
  const sessionCode = req.get('x-session-code') || (req.body && req.body.sessionCode);
  const assetIndex = isValidSessionCode(sessionCode) ? SESSIONS[sessionCode] : undefined;
  return { sessionCode, valid: assetIndex !== undefined, assetIndex };
}

// Own-property check only: a plain `SESSIONS[code]` lookup would also resolve
// inherited Object.prototype keys ("constructor", "toString", ...) and let
// them pass as valid session codes.
function isValidSessionCode(sessionCode) {
  return typeof sessionCode === 'string' && Object.prototype.hasOwnProperty.call(SESSIONS, sessionCode);
}

function sessionCodeMiddleware(req, res, next) {
  const { valid, sessionCode } = resolveSession(req);
  if (!valid) {
    console.warn(`[${req.requestId}] session-code validation failed: received "${sessionCode || 'none'}"`);
    return res.status(401).json({ error: 'Invalid or missing session code.' });
  }
  next();
}

// Validation endpoint for early feedback on session code
app.post('/api/validate-session', (req, res) => {
  const { valid, sessionCode, assetIndex } = resolveSession(req);
  if (!valid) {
    console.warn(`[${req.requestId}] session-code validation failed: received "${sessionCode || 'none'}"`);
    return res.status(401).json({ error: 'Invalid or missing session code.' });
  }
  res.json({ ok: true, assetIndex });
});

// Presets and attract-screen samples for the caller's session (config/kiosk.json).
app.get('/api/kiosk-config', sessionCodeMiddleware, async (req, res) => {
  const { assetIndex, sessionCode } = resolveSession(req);
  const cfg = configForSession(assetIndex);
  const override = await readFraming(sessionCode).catch((err) => {
    console.error(`[${req.requestId}] framing:read-failed`, err.message);
    return null;
  });
  const settings = await kioskSettings.readSettings(sessionCode).catch((err) => {
    console.error(`[${req.requestId}] settings:read-failed`, err.message);
    return null;
  });
  res.set('Cache-Control', 'no-store');
  res.json({
    attractShowsRecentPhotos: cfg.attractShowsRecentPhotos,
    samples: cfg.samples,
    presets: cfg.presets,
    photoZoom: override || cfg.photoZoom,
    settings,
  });
});

// Shared operator settings for the caller's session (see server/kiosk-settings.js).
// Kiosks re-read them when the operator menu opens and when an attendee starts.
app.get('/api/kiosk-settings', sessionCodeMiddleware, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ settings: await kioskSettings.readSettings(resolveSession(req).sessionCode) });
  } catch (err) {
    console.error(`[${req.requestId}] settings:read-failed`, err.message);
    res.status(503).json({ error: 'Could not load kiosk settings.' });
  }
});

// Operator PIN unlocks the kiosk's hidden admin sheet (change session, exit
// fullscreen, ...). Without OPERATOR_PIN the admin sheet is disabled. Tight
// limiter because a short numeric PIN is otherwise trivially brute-forced.
const OPERATOR_PIN = (process.env.OPERATOR_PIN || '').trim();
const operatorLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes.' },
});

// Failed PIN attempts are counted once across every PIN-protected endpoint,
// so adding endpoints never multiplies the guessing rate. Settings uses only
// this one, so an operator flipping several settings is never locked out.
const pinFailureLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes.' },
});

function pinMatches(candidate) {
  // Hash both sides so timingSafeEqual gets equal-length buffers and the
  // comparison time doesn't leak the PIN's length either.
  const a = crypto.createHash('sha256').update(String(candidate)).digest();
  const b = crypto.createHash('sha256').update(OPERATOR_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

app.post('/api/operator/verify', operatorLimiter, pinFailureLimiter, (req, res) => {
  if (!OPERATOR_PIN) {
    return res.status(404).json({ error: 'Operator panel is disabled (OPERATOR_PIN is not set).' });
  }
  const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin.trim() : '';
  if (!pin || pin.length > 64 || !pinMatches(pin)) {
    console.warn(`[${req.requestId}] operator:verify rejected`);
    return res.status(401).json({ error: 'Incorrect PIN.' });
  }
  console.log(`[${req.requestId}] operator:verify ok`);
  res.json({ ok: true });
});

app.post('/api/operator/framing', operatorLimiter, pinFailureLimiter, sessionCodeMiddleware, async (req, res) => {
  const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin.trim() : '';
  if (!OPERATOR_PIN) return res.status(404).json({ error: 'Operator panel is disabled.' });
  if (!pin || pin.length > 64 || !pinMatches(pin)) return res.status(401).json({ error: 'Incorrect PIN.' });
  const requested = req.body.photoZoom;
  const zoom = validatePhotoZoom(requested);
  if (requested !== null && !zoom) return res.status(400).json({ error: 'Invalid framing settings.' });
  const { sessionCode, assetIndex } = resolveSession(req);
  try {
    await writeFraming(sessionCode, zoom);
    res.json({ photoZoom: zoom || configForSession(assetIndex).photoZoom });
  } catch (err) {
    console.error(`[${req.requestId}] framing:write-failed`, err.message);
    res.status(503).json({ error: 'Could not update framing.' });
  }
});

app.post('/api/operator/settings', pinFailureLimiter, sessionCodeMiddleware, async (req, res) => {
  const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin.trim() : '';
  if (!OPERATOR_PIN) return res.status(404).json({ error: 'Operator panel is disabled.' });
  if (!pin || pin.length > 64 || !pinMatches(pin)) return res.status(401).json({ error: 'Incorrect PIN.' });
  const check = kioskSettings.validateUpdate(req.body.settings);
  if (!check.ok) return res.status(400).json({ error: check.error });
  const { sessionCode } = resolveSession(req);
  try {
    const settings = await kioskSettings.updateSettings(sessionCode, check.value);
    console.log(`[${req.requestId}] settings:updated keys=${Object.keys(check.value).join(',') || 'none'}`);
    broadcastSettings(sessionCode, settings);
    res.json({ settings });
  } catch (err) {
    console.error(`[${req.requestId}] settings:write-failed`, err.message);
    res.status(503).json({ error: 'Could not save settings.' });
  }
});

app.get('/api/credits', sessionCodeMiddleware, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ remaining: await credits.get(resolveSession(req).sessionCode) });
  } catch (err) {
    console.error(`[${req.requestId}] credits:read-failed`, err.message);
    res.status(503).json({ error: 'Could not check remaining generations. Please ask the operator.' });
  }
});

function createSaveReceipt(sessionCode, remaining, gifRemaining = 0) {
  const receipt = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  for (const [token, entry] of saveReceipts) if (entry.expires < now) saveReceipts.delete(token);
  const receiptEntry = { sessionCode, expires: now + 30 * 60 * 1000, remaining, gifRemaining };
  saveReceipts.set(receipt, receiptEntry);
  return { receipt, receiptEntry };
}

// Continue without AI still consumes one generation and can save its original
// photo even when this reservation uses the last available credit.
app.post('/api/credits/reserve', generateLimiter, sessionCodeMiddleware, async (req, res) => {
  const { sessionCode } = resolveSession(req);
  try {
    const remaining = await credits.reserve(sessionCode);
    if (remaining === null) return res.status(403).json({ error: 'No generations remaining. Please ask the operator.' });
    const { receipt } = createSaveReceipt(sessionCode, 1);
    res.json({ remaining, saveReceipt: receipt });
  } catch (err) {
    console.error(`[${req.requestId}] credits:reserve-failed`, err.message);
    res.status(503).json({ error: 'Could not reserve a generation. Please ask the operator.' });
  }
});

app.post('/api/operator/credits', operatorLimiter, pinFailureLimiter, sessionCodeMiddleware, async (req, res) => {
  const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin.trim() : '';
  if (!OPERATOR_PIN) return res.status(404).json({ error: 'Operator panel is disabled.' });
  if (!pin || pin.length > 64 || !pinMatches(pin)) return res.status(401).json({ error: 'Incorrect PIN.' });
  const remaining = req.body.remaining;
  if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > 1000000) {
    return res.status(400).json({ error: 'Enter a whole number between 0 and 1000000.' });
  }
  try {
    res.json({ remaining: await credits.set(resolveSession(req).sessionCode, remaining) });
  } catch (err) {
    console.error(`[${req.requestId}] credits:write-failed`, err.message);
    res.status(503).json({ error: 'Could not update remaining generations.' });
  }
});

// Each attendee gets this many images to pick from. Every generation request
// therefore costs VARIANT_COUNT model calls — see the README cost estimate.
const VARIANT_COUNT = 2;

// Combines the (server-resolved) preset text with the attendee's free text.
// Returns { ok, prompt } or { ok: false, error } like validatePrompt.
function buildPrompt(assetIndex, presetId, freeText) {
  let presetPrompt = '';
  if (presetId !== undefined && presetId !== null && presetId !== '') {
    const preset = findPreset(assetIndex, presetId);
    if (!preset) return { ok: false, error: 'That style is not available. Please pick another one.' };
    presetPrompt = preset.prompt;
  }
  const text = typeof freeText === 'string' ? freeText.trim() : '';
  const combined = [presetPrompt, text].filter(Boolean).join('. ');
  return validatePrompt(combined);
}

app.post('/api/generate', generateLimiter, sessionCodeMiddleware, async (req, res) => {
  const opStart = Date.now();
  try {
    const { imageBase64, mimeType, prompt, presetId, faceImageBase64, faceMimeType, identityCheck, imageSize: imageSizeRaw, danceGif } = req.body || {};
    const { assetIndex, sessionCode } = resolveSession(req);
    const promptChars = typeof prompt === 'string' ? prompt.length : 0;
    const imageBytesApprox = typeof imageBase64 === 'string' ? Math.floor((imageBase64.length * 3) / 4) : 0;
    const identityLevel = resolveIdentityLevel(identityCheck);

    console.log(
      `[${req.requestId}] generate:start mime=${String(mimeType || '').toLowerCase() || 'unknown'} promptChars=${promptChars} preset=${typeof presetId === 'string' && presetId ? 'yes' : 'no'} imageBytesApprox=${imageBytesApprox} identity=${identityLevel || 'invalid'} faceRef=${faceImageBase64 ? 'yes' : 'no'}`
    );

    const imageCheck = validateImage(mimeType, imageBase64);
    if (!imageCheck.ok) {
      console.warn(`[${req.requestId}] generate:reject image validation failed: ${imageCheck.error}`);
      return res.status(400).json({ error: imageCheck.error });
    }

    if (!identityLevel) return res.status(400).json({ error: 'Invalid identity check setting.' });

    // Output size chosen in the operator menu; absent = server default.
    const imageSize = imageSizeRaw === undefined || imageSizeRaw === null || imageSizeRaw === ''
      ? undefined
      : parseImageSize(imageSizeRaw);
    if (imageSize === null) return res.status(400).json({ error: 'Invalid image size setting.' });

    // The face close-up is an optional identity reference cropped by the
    // kiosk from the same capture; only used when the identity check is on.
    let faceReference = null;
    if (faceImageBase64 !== undefined && faceImageBase64 !== null && faceImageBase64 !== '' && IDENTITY_LEVELS[identityLevel] !== null) {
      const faceCheck = validateImage(faceMimeType, faceImageBase64);
      if (!faceCheck.ok) {
        console.warn(`[${req.requestId}] generate:reject face image validation failed: ${faceCheck.error}`);
        return res.status(400).json({ error: faceCheck.error });
      }
      faceReference = { imageBase64: faceImageBase64, mimeType: faceMimeType.toLowerCase() };
    }

    const promptCheck = buildPrompt(assetIndex, presetId, prompt);
    if (!promptCheck.ok) {
      console.warn(`[${req.requestId}] generate:reject prompt validation failed: ${promptCheck.error}`);
      return res.status(400).json({ error: promptCheck.error });
    }

    let remaining;
    try {
      remaining = await credits.reserve(sessionCode);
    } catch (err) {
      console.error(`[${req.requestId}] credits:reserve-failed`, err.message);
      return res.status(503).json({ error: 'Could not reserve a generation. Please ask the operator.' });
    }
    if (remaining === null) return res.status(403).json({ error: 'No generations remaining. Please ask the operator.' });

    // Variants run in parallel and the request answers as soon as the first
    // one is ready, so the attendee waits for the fastest generation, not the
    // slowest. The other variant and the identity check (each variant scored
    // for "same person"; a checker error is never flagged) continue in the
    // background and the kiosk long-polls /api/generate/status for them. One
    // failed variant (e.g. a safety block on just that sample) shouldn't cost
    // the attendee the other, so only fail if all of them do.
    const minScore = IDENTITY_LEVELS[identityLevel];
    const original = { imageBase64, mimeType: mimeType.toLowerCase() };
    const job = variantJobs.create({ sessionCode, count: VARIANT_COUNT, minScore });
    const runVariant = async (i) => {
      const variantId = `${req.requestId}#${i + 1}`;
      let image;
      try {
        image = await generateImage({
          ...original,
          prompt: promptCheck.prompt,
          requestId: variantId,
          faceReference,
          imageSize,
        });
      } catch (err) {
        console.warn(`[${variantId}] variant:failed`, err.message);
        job.setFailed(i, err);
        return;
      }
      console.log(`[${variantId}] variant:ready ms=${Date.now() - opStart}`);
      job.setImage(i, image);
      if (minScore === null) return;
      let score = null;
      try {
        score = await verifyIdentity({ original, result: image, faceReference, requestId: variantId });
        console.log(`[${variantId}] identity:score=${score} min=${minScore} ms=${Date.now() - opStart}`);
      } catch (err) {
        console.warn(`[${variantId}] identity:check-failed`, err.message);
      }
      job.setScore(i, score);
    };
    const tasks = Array.from({ length: VARIANT_COUNT }, (_, i) => runVariant(i));
    await job.firstResult();
    if (!job.readyCount) throw job.variants[0].error;
    Promise.all(tasks).then(() => {
      const flagged = job.variants.filter((v) => v.identity === 'warn').length;
      console.log(`[${req.requestId}] generate:complete variants=${job.readyCount}/${VARIANT_COUNT} identityFlagged=${flagged} totalMs=${Date.now() - opStart}`);
    });

    // The receipt allows one save per delivered variant; later variants add
    // to it as they arrive (re-registering it, since a used-up receipt is
    // removed from the map). When the kiosk films a dance boomerang while the
    // attendee waits, it also allows saving that one GIF.
    const { receipt, receiptEntry } = createSaveReceipt(sessionCode, job.readyCount, danceGif === true ? 1 : 0);
    job.onReady = () => {
      receiptEntry.remaining += 1;
      saveReceipts.set(receipt, receiptEntry);
    };

    const snapshot = job.snapshot();
    console.log(
      `[${req.requestId}] generate:first-result variants=${job.readyCount}/${VARIANT_COUNT} imageSize=${imageSize || 'default'} totalMs=${Date.now() - opStart}`
    );
    res.json({ ...snapshot, jobToken: job.token, remaining, saveReceipt: receipt });
  } catch (err) {
    // Never log err.request/response bodies here — they may contain image data.
    console.error(`[${req.requestId}] generate:failed`, err.message);
    const status = err.statusCode || 502;
    res.status(status).json({ error: err.publicMessage || 'Image generation failed. Please try again.' });
  }
});

// Long-poll for the rest of a generation: variants that weren't ready when
// /api/generate answered and identity-check verdicts. Answers as soon as
// something changed since `version` (or after ~20s with no change).
const generateStatusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment and try again.' },
});

app.post('/api/generate/status', generateStatusLimiter, sessionCodeMiddleware, async (req, res) => {
  const { jobToken, version, have } = req.body || {};
  const job = variantJobs.get(jobToken, resolveSession(req).sessionCode);
  if (!job) return res.status(404).json({ error: 'That result is no longer available.' });
  await job.waitForChange(Number.isInteger(version) ? version : -1, 20 * 1000);
  const known = Array.isArray(have) ? have.filter(Number.isInteger) : [];
  res.json(job.snapshot(known));
});

// Locates the attendee's face in the capture so the kiosk can crop a close-up
// identity reference while they pick a style. Only called when the identity
// check is on; free for the attendee (no credit), but rate-limited because it
// is a model call.
const faceBoxLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment and try again.' },
});

app.post('/api/face-box', faceBoxLimiter, sessionCodeMiddleware, async (req, res) => {
  try {
    const { imageBase64, mimeType } = req.body || {};
    const imageCheck = validateImage(mimeType, imageBase64);
    if (!imageCheck.ok) return res.status(400).json({ error: imageCheck.error });
    const box = await detectFace({ imageBase64, mimeType: mimeType.toLowerCase(), requestId: req.requestId });
    res.json({ box });
  } catch (err) {
    console.warn(`[${req.requestId}] face-box:failed`, err.message);
    res.status(err.statusCode || 502).json({ error: 'Face detection failed.' });
  }
});

app.get('/api/health', async (req, res) => {
  res.json({ ok: true, configured: await isConfigured() });
});

// Saving a photo is opt-in (attendee taps "Save") and rate-limited like
// /api/generate. Storage is durable (see server/storage.js) and has no size
// cap, so this limiter is what bounds how fast scripted abuse could fill the
// data directory / bucket.
const saveLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment and try again.' },
});

app.post('/api/photos', saveLimiter, sessionCodeMiddleware, async (req, res) => {
  try {
    const { imageBase64, mimeType, saveReceipt } = req.body || {};
    const { sessionCode } = resolveSession(req);
    // GIFs (the dance boomerang) draw on their own allowance so a receipt can
    // never be stretched into extra photo saves, or vice versa.
    const allowance = typeof mimeType === 'string' && mimeType.toLowerCase() === 'image/gif' ? 'gifRemaining' : 'remaining';
    const receipt = typeof saveReceipt === 'string' && saveReceipts.get(saveReceipt);
    const hasAllowance = () => receipt.expires >= Date.now() && receipt[allowance] > 0;
    const eligibleReceipt = receipt && receipt.sessionCode === sessionCode && hasAllowance();
    if (!eligibleReceipt) {
      let remaining;
      try {
        remaining = await credits.get(sessionCode);
      } catch (err) {
        return res.status(503).json({ error: 'Could not check remaining generations. Please ask the operator.' });
      }
      if (remaining === 0) return res.status(403).json({ error: 'No generations remaining. Please ask the operator.' });
    }

    const imageCheck = validateSavedImage(mimeType, imageBase64);
    if (!imageCheck.ok) {
      console.warn(`[${req.requestId}] save:reject image validation failed: ${imageCheck.error}`);
      return res.status(400).json({ error: imageCheck.error });
    }

    const claimedReceipt = eligibleReceipt && hasAllowance();
    if (claimedReceipt) {
      receipt[allowance] -= 1;
      if (receipt.remaining === 0 && !receipt.gifRemaining) saveReceipts.delete(saveReceipt);
    } else if (receipt && receipt.sessionCode === sessionCode) {
      return res.status(403).json({ error: 'This save authorization has expired or was already used.' });
    }
    let saved;
    try {
      saved = await savePhoto({ imageBase64, mimeType: mimeType.toLowerCase(), sessionCode });
    } catch (err) {
      if (claimedReceipt) {
        receipt[allowance] += 1;
        saveReceipts.set(saveReceipt, receipt);
      }
      throw err;
    }
    const { id, createdAt } = saved;
    const host = req.get('host');
    const url = `${req.protocol}://${host}/${id}`;
    console.log(`[${req.requestId}] save:success id=${id}`);

    // Push to any operator portals watching this session so their gallery
    // updates without a manual refresh.
    broadcastPhoto(sessionCode, { id, createdAt });
    // The wall holds the new photo until the kiosk moves on.
    wallSpotlight.setSpotlight(sessionCode, id);
    broadcastSpotlight(sessionCode, id);

    res.json({ id, url });
  } catch (err) {
    console.error(`[${req.requestId}] save:failed`, err.message);
    res.status(500).json({ error: 'Could not save photo. Please try again.' });
  }
});

// Operator portal: lists saved photos for the caller's session code.
app.get('/api/photos', sessionCodeMiddleware, async (req, res) => {
  try {
    const { sessionCode } = resolveSession(req);
    const photos = await listPhotosForSession(sessionCode);
    // Polling walls (no WebSocket) learn the spotlight from here.
    res.json({ photos, spotlight: wallSpotlight.getSpotlight(sessionCode) });
  } catch (err) {
    console.error(`[${req.requestId}] list-photos:failed`, err.message);
    res.status(500).json({ error: 'Could not load saved photos.' });
  }
});

// Moderation (portal). Gated by the session code only, by design: anyone who
// can run the portal for a session can moderate it. Hide is reversible and
// keeps the photo's QR link working; delete is permanent.
const moderationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment and try again.' },
});

app.patch('/api/photos/:id', moderationLimiter, sessionCodeMiddleware, async (req, res) => {
  try {
    const { sessionCode } = resolveSession(req);
    const hidden = req.body && req.body.hidden;
    if (typeof hidden !== 'boolean') {
      return res.status(400).json({ error: '"hidden" must be true or false.' });
    }
    const updated = await setHidden(sessionCode, req.params.id, hidden);
    if (!updated) return res.status(404).json({ error: 'Photo not found.' });
    console.log(`[${req.requestId}] moderate:${hidden ? 'hide' : 'unhide'} id=${updated.id}`);
    broadcastPhotoUpdated(sessionCode, updated);
    if (hidden && wallSpotlight.releaseSpotlight(sessionCode, [updated.id])) broadcastSpotlight(sessionCode, null);
    res.json(updated);
  } catch (err) {
    console.error(`[${req.requestId}] moderate:update-failed`, err.message);
    res.status(500).json({ error: 'Could not update photo.' });
  }
});

app.delete('/api/photos/:id', moderationLimiter, sessionCodeMiddleware, async (req, res) => {
  try {
    const { sessionCode } = resolveSession(req);
    const deleted = await deletePhoto(sessionCode, req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Photo not found.' });
    console.log(`[${req.requestId}] moderate:delete id=${req.params.id}`);
    broadcastPhotoDeleted(sessionCode, req.params.id);
    if (wallSpotlight.releaseSpotlight(sessionCode, [req.params.id])) broadcastSpotlight(sessionCode, null);
    res.json({ ok: true });
  } catch (err) {
    console.error(`[${req.requestId}] moderate:delete-failed`, err.message);
    res.status(500).json({ error: 'Could not delete photo.' });
  }
});

// Kiosk moved on (start over, retake, new shot, idle reset): the wall can go
// back to rotating. Only releases if the spotlight is one of this kiosk's
// saved photos, so it never cuts short another kiosk's newer save.
const MAX_RELEASE_IDS = 20;
app.post('/api/wall/release', moderationLimiter, sessionCodeMiddleware, (req, res) => {
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids) || ids.length > MAX_RELEASE_IDS || !ids.every((id) => typeof id === 'string' && UUID_PATTERN.test(id))) {
    return res.status(400).json({ error: 'Invalid photo ids.' });
  }
  const { sessionCode } = resolveSession(req);
  const released = wallSpotlight.releaseSpotlight(sessionCode, ids);
  if (released) broadcastSpotlight(sessionCode, null);
  res.json({ released });
});

// QR/link target. `/<uuid>` serves a small viewer page with a Download
// button (public/photo.html); `/<uuid>/image` serves the raw image bytes, and
// `?download=1` makes the browser save it as a file. Constrained to a strict
// UUID pattern and placed after the static/API routes above so it can never
// shadow them. Express wraps this pattern inside its own capture group, so
// the anchors (^...$) from UUID_PATTERN must be stripped here or the route
// never matches.
const UUID_ROUTE_PATTERN = UUID_PATTERN.source.replace(/^\^/, '').replace(/\$$/, '');
const PHOTO_VIEWER_PATH = path.join(__dirname, '..', 'public', 'photo.html');

app.get(`/:uuid(${UUID_ROUTE_PATTERN})`, async (req, res) => {
  try {
    const photo = await openPhoto(req.params.uuid);
    if (!photo) {
      return res.status(404).send('Photo not found.');
    }
    await photo.handle.close();
    res.set('Cache-Control', 'private, no-cache');
    res.sendFile(PHOTO_VIEWER_PATH);
  } catch (err) {
    console.error(`[${req.requestId}] photo-page:failed`, err.message);
    res.status(500).send('Could not load photo.');
  }
});

app.get(`/:uuid(${UUID_ROUTE_PATTERN})/image`, async (req, res) => {
  let photo;
  let stream;
  try {
    photo = await openPhoto(req.params.uuid);
    if (!photo) {
      return res.status(404).send('Photo not found.');
    }
    if (res.destroyed) {
      await photo.handle.close();
      return;
    }
    const { stat } = photo;
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('ETag', `W/"${req.params.uuid}-${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`);
    res.set('Content-Length', String(stat.size));
    if (req.query.download === '1') {
      const ext = MIME_EXTENSIONS.get(photo.mimeType) || 'jpg';
      res.attachment(`create-me-${req.params.uuid.slice(0, 8)}.${ext}`);
    }
    res.type(photo.mimeType);
    if (req.fresh) {
      await photo.handle.close();
      return res.status(304).end();
    }
    if (req.method === 'HEAD') {
      await photo.handle.close();
      return res.end();
    }
    stream = photo.handle.createReadStream();
    res.on('close', () => stream.destroy());
    stream.on('error', (err) => {
      photo.invalidate(err);
      console.error(`[${req.requestId}] photo-fetch:failed`, err.message);
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy(err);
      res.removeHeader('Cache-Control');
      res.removeHeader('Content-Disposition');
      res.removeHeader('Content-Length');
      res.removeHeader('ETag');
      res.status(404).type('html').send('Photo not found.');
    });
    stream.pipe(res);
  } catch (err) {
    if (stream) stream.destroy();
    else if (photo) await photo.handle.close().catch(() => {});
    console.error(`[${req.requestId}] photo-fetch:failed`, err.message);
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy(err);
    res.removeHeader('Cache-Control');
    res.removeHeader('Content-Disposition');
    res.removeHeader('Content-Length');
    res.removeHeader('ETag');
    res.status(500).type('html').send('Could not load photo.');
  }
});

const certPath = path.join(__dirname, 'cert.pem');
const keyPath = path.join(__dirname, 'key.pem');
const hasTlsCerts = fs.existsSync(certPath) && fs.existsSync(keyPath);
const isDocker = fs.existsSync('/.dockerenv') || process.env.container === 'docker';
const protocol = hasTlsCerts ? 'https' : 'http';

const server = hasTlsCerts
  ? https.createServer(
      {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      },
      app
    )
  : http.createServer(app);

attachRealtime(server, { isValidSessionCode });

// Hydrate the photo index from disk before accepting traffic, so the operator
// portal never sees an empty gallery just because the process restarted.
storage
  .init()
  .then(({ dataDir, photoCount }) => {
    console.log(`storage ready: ${dataDir} (${photoCount} saved photo(s))`);
    server.listen(PORT, () => {
      const hostIp = (process.env.HOST_IP || '').trim();
      const localUrl = `${protocol}://localhost:${PORT}`;
      console.log(`create-me listening on ${localUrl}`);

      if (isDocker) {
        if (hostIp) {
          console.log(`Network: ${protocol}://${hostIp}:${PORT}`);
        } else {
          console.log('Set HOST_IP in .env to see your LAN URL here');
        }
      }
    });
  })
  .catch((err) => {
    console.error(`storage init failed: ${err.message}`);
    process.exit(1);
  });
