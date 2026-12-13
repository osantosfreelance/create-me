'use strict';

/**
 * Per-session kiosk configuration (style presets and attract-screen samples),
 * read once at boot from config/kiosk.json (override with KIOSK_CONFIG_PATH).
 *
 * Sessions are keyed by their asset index (the same number that selects
 * `public/<index>-photo-frame.png`), and each key in a session entry replaces
 * the matching key in "default" wholesale — so a session can swap the preset
 * list without having to repeat the samples, and vice versa.
 *
 * Preset prompt text is resolved server-side by id in /api/generate, so the
 * browser can't substitute its own "preset" text to skip the guardrails.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { defaults: defaultPhotoZoom, validate: validatePhotoZoom } = require('../public/framing');

const framingDir = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'framing');

const CONFIG_PATH = process.env.KIOSK_CONFIG_PATH || path.join(__dirname, '..', 'config', 'kiosk.json');

const PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_PRESETS = 16;
const MAX_PRESET_PROMPT_LENGTH = 300;
// Samples are served by express.static, so they must live under /samples/ and
// can't contain path tricks; anything else is a config mistake.
const SAMPLE_PATH_PATTERN = /^\/samples\/[A-Za-z0-9._/-]+\.(?:png|jpe?g|webp)$/;
const MAX_SAMPLES = 24;

const BUILT_IN_DEFAULTS = {
  attractShowsRecentPhotos: true,
  samples: [],
  presets: [],
  photoZoom: defaultPhotoZoom,
};

function sanitizePresets(raw, source) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const presets = [];
  for (const entry of raw.slice(0, MAX_PRESETS)) {
    const id = entry && typeof entry.id === 'string' ? entry.id.trim() : '';
    const label = entry && typeof entry.label === 'string' ? entry.label.trim().slice(0, 40) : '';
    const prompt = entry && typeof entry.prompt === 'string' ? entry.prompt.trim() : '';
    const emoji = entry && typeof entry.emoji === 'string' ? entry.emoji.trim().slice(0, 8) : '';
    if (!PRESET_ID_PATTERN.test(id) || !label || !prompt || prompt.length > MAX_PRESET_PROMPT_LENGTH || seen.has(id)) {
      console.warn(`kiosk-config: ignoring invalid preset in ${source}: ${JSON.stringify(id || entry).slice(0, 80)}`);
      continue;
    }
    seen.add(id);
    presets.push({ id, label, emoji, prompt });
  }
  return presets;
}

function isSafeSamplePath(value) {
  return typeof value === 'string' && SAMPLE_PATH_PATTERN.test(value) && !value.includes('..');
}

function sanitizeSamples(raw, source) {
  if (!Array.isArray(raw)) return [];
  const samples = [];
  for (const entry of raw.slice(0, MAX_SAMPLES)) {
    if (!entry || !isSafeSamplePath(entry.after) || (entry.before !== undefined && !isSafeSamplePath(entry.before))) {
      console.warn(`kiosk-config: ignoring invalid sample in ${source}`);
      continue;
    }
    samples.push(entry.before ? { before: entry.before, after: entry.after } : { after: entry.after });
  }
  return samples;
}

function sanitizeEntry(raw, source) {
  const entry = {};
  if (!raw || typeof raw !== 'object') return entry;
  if (typeof raw.attractShowsRecentPhotos === 'boolean') entry.attractShowsRecentPhotos = raw.attractShowsRecentPhotos;
  if (raw.samples !== undefined) entry.samples = sanitizeSamples(raw.samples, source);
  if (raw.presets !== undefined) entry.presets = sanitizePresets(raw.presets, source);
  if (raw.photoZoom !== undefined) entry.photoZoom = sanitizePhotoZoom(raw.photoZoom, source);
  return entry;
}

// How large the photo is drawn inside the session's frame artwork (fraction
// of the square) and how far it's shifted down (fraction of the square's
// size, negative = up). Tune per frame so the photo fills its transparent
// window.
function sanitizePhotoZoom(raw, source) {
  const zoom = validatePhotoZoom(raw);
  if (!zoom) console.warn(`kiosk-config: ignoring invalid photoZoom in ${source}`);
  return zoom || BUILT_IN_DEFAULTS.photoZoom;
}

function loadConfig() {
  let parsed = {};
  try {
    parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.warn(`kiosk-config: could not load ${CONFIG_PATH} (${err.message}); using built-in defaults`);
  }

  const defaults = { ...BUILT_IN_DEFAULTS, ...sanitizeEntry(parsed.default, 'default') };
  const sessions = new Map();
  if (parsed.sessions && typeof parsed.sessions === 'object') {
    for (const [key, value] of Object.entries(parsed.sessions)) {
      const index = Number.parseInt(key, 10);
      if (!Number.isInteger(index) || index <= 0) continue;
      sessions.set(index, { ...defaults, ...sanitizeEntry(value, `sessions.${key}`) });
    }
  }
  return { defaults, sessions };
}

const config = loadConfig();
console.log(`kiosk-config: ${config.defaults.presets.length} default preset(s), ${config.sessions.size} session override(s)`);

function configForSession(assetIndex) {
  return config.sessions.get(assetIndex) || config.defaults;
}

function findPreset(assetIndex, presetId) {
  if (typeof presetId !== 'string') return null;
  return configForSession(assetIndex).presets.find((p) => p.id === presetId) || null;
}

function framingPath(sessionCode) {
  const key = crypto.createHash('sha256').update(sessionCode).digest('hex');
  return path.join(framingDir, `${key}.json`);
}

async function readFraming(sessionCode) {
  try {
    return validatePhotoZoom(JSON.parse(await fs.promises.readFile(framingPath(sessionCode), 'utf8')));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

async function writeFraming(sessionCode, value) {
  const target = framingPath(sessionCode);
  if (value === null) {
    await fs.promises.rm(target, { force: true });
    return;
  }
  await fs.promises.mkdir(framingDir, { recursive: true });
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(value));
    await fs.promises.rename(temporary, target);
  } finally {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
}

module.exports = { configForSession, findPreset, readFraming, writeFraming, validatePhotoZoom };
