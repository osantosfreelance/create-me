'use strict';

/**
 * Operator settings shared by every kiosk using the same session code
 * (identity check, photo quality, mirror, photo countdown, dance GIF and its
 * countdown, camera, sound). Stored
 * per session under <DATA_DIR>/settings/<sha256(sessionCode)>.json — the same
 * durable volume as saved photos — so a second iPad, or a reloaded one, picks
 * up what the operator set on another kiosk.
 *
 * The camera is matched by its label on each kiosk ("USB Capture",
 * "Front Camera"), because device ids differ per device.
 *
 * Every save bumps `version` (0 = nothing stored yet), so kiosks can drop
 * responses or pushes that arrive out of order, and keep their own local
 * settings until an operator has saved something for the session.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const settingsDir = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'settings');

const IDENTITY_CHECKS = ['off', 'lenient', 'balanced', 'strict'];
const IMAGE_SIZES = ['2K', '1K'];
const COUNTDOWNS = [3, 5, 10];
const MAX_CAMERA_LABEL = 120;

const DEFAULTS = Object.freeze({
  identityCheck: 'balanced',
  imageSize: '2K',
  mirror: true,
  danceGif: true,
  danceCountdown: 3,
  photoCountdown: 3,
  muted: false,
  camera: null,
});

function sanitizeCamera(value) {
  if (value === null) return { ok: true, value: null };
  const label = value && typeof value.label === 'string' ? value.label.trim() : '';
  if (!label || label.length > MAX_CAMERA_LABEL || /[\u0000-\u001f]/.test(label)) return { ok: false };
  return { ok: true, value: { label } };
}

/**
 * Validates a partial update. Unknown keys are rejected so a typo never
 * silently does nothing.
 * @returns {{ok: true, value: object} | {ok: false, error: string}}
 */
function validateUpdate(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return { ok: false, error: 'Invalid settings.' };
  const value = {};
  for (const [key, raw] of Object.entries(update)) {
    switch (key) {
      case 'identityCheck':
        if (!IDENTITY_CHECKS.includes(raw)) return { ok: false, error: 'Invalid identity check setting.' };
        value[key] = raw;
        break;
      case 'imageSize':
        if (!IMAGE_SIZES.includes(raw)) return { ok: false, error: 'Invalid image size setting.' };
        value[key] = raw;
        break;
      case 'danceCountdown':
      case 'photoCountdown':
        if (!COUNTDOWNS.includes(raw)) return { ok: false, error: `Invalid ${key === 'photoCountdown' ? 'photo' : 'dance'} countdown setting.` };
        value[key] = raw;
        break;
      case 'mirror':
      case 'danceGif':
      case 'muted':
        if (typeof raw !== 'boolean') return { ok: false, error: `Invalid ${key} setting.` };
        value[key] = raw;
        break;
      case 'camera': {
        const camera = sanitizeCamera(raw);
        if (!camera.ok) return { ok: false, error: 'Invalid camera setting.' };
        value[key] = camera.value;
        break;
      }
      default:
        return { ok: false, error: 'Unknown setting.' };
    }
  }
  return { ok: true, value };
}

// Stored files are re-validated so a hand-edited or stale file can't inject
// unexpected values; anything invalid falls back to its default.
function normalize(stored) {
  const out = { ...DEFAULTS, version: 0 };
  if (!stored || typeof stored !== 'object') return out;
  // A valid file written before versions existed counts as version 1.
  out.version = Number.isSafeInteger(stored.version) && stored.version > 0 ? stored.version : 1;
  for (const key of Object.keys(DEFAULTS)) {
    if (!(key in stored)) continue;
    const check = validateUpdate({ [key]: stored[key] });
    if (check.ok) out[key] = check.value[key];
  }
  return out;
}

function settingsPath(sessionCode) {
  const key = crypto.createHash('sha256').update(sessionCode).digest('hex');
  return path.join(settingsDir, `${key}.json`);
}

async function readSettings(sessionCode) {
  try {
    return normalize(JSON.parse(await fs.promises.readFile(settingsPath(sessionCode), 'utf8')));
  } catch (err) {
    if (err.code === 'ENOENT') return { ...DEFAULTS, version: 0 };
    if (err instanceof SyntaxError) {
      console.warn('kiosk-settings: ignoring unreadable settings file');
      return { ...DEFAULTS, version: 0 };
    }
    throw err;
  }
}

// Updates are serialised per session so two kiosks saving at once can't
// overwrite each other's change (single instance, see realtime.js).
const queues = new Map();

function updateSettings(sessionCode, update) {
  const previous = queues.get(sessionCode) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const current = await readSettings(sessionCode);
    const merged = { ...current, ...update, version: current.version + 1 };
    const target = settingsPath(sessionCode);
    await fs.promises.mkdir(settingsDir, { recursive: true });
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(temporary, JSON.stringify(merged));
      await fs.promises.rename(temporary, target);
    } finally {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
    }
    return merged;
  });
  queues.set(sessionCode, next);
  next.finally(() => {
    if (queues.get(sessionCode) === next) queues.delete(sessionCode);
  }).catch(() => {});
  return next;
}

module.exports = { DEFAULTS, validateUpdate, readSettings, updateSettings };
