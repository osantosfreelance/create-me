'use strict';

/**
 * Durable file-backed storage for opt-in "Save" photos.
 *
 * Saving a photo is an explicit, attendee-initiated action: a photo is only
 * ever stored here when the user taps "Save" on the result screen. Nothing
 * else about a session is persisted.
 *
 * Layout under DATA_DIR (default ./data locally, /data in Cloud Run where a
 * GCS bucket is mounted as a volume):
 *
 *   <DATA_DIR>/photos/<sha256(sessionCode)>/<uuid>.<ext>    image bytes
 *   <DATA_DIR>/photos/<sha256(sessionCode)>/<uuid>.json     metadata sidecar
 *
 * Session codes are shared secrets, so directories are keyed by a hash of the
 * code rather than the code itself; the raw code lives only inside the sidecar.
 *
 * Metadata is kept in plain JSON sidecars rather than SQLite because gcsfuse
 * does not provide the file locking SQLite requires. Writes go to a temporary
 * file and are then renamed into place, so a partially written photo is never
 * visible to readers or picked up by the boot-time scan.
 *
 * There is no size cap and no expiry: saved photos persist across restarts and
 * redeploys until an operator clears the data directory / bucket, or deletes
 * them one by one from the portal. The portal can also mark a photo `hidden`
 * (stored in its sidecar), which keeps it off the wall and attract screens.
 */

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PHOTOS_DIR = path.join(DATA_DIR, 'photos');

// Only ever match a bare, well-formed v4-style UUID — used both to validate
// generated ids and to gate the public `/:uuid` lookup route so it can never
// be used for arbitrary path traversal.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
]);

// id -> { id, mimeType, sessionCode, createdAt, imagePath }
// Hydrated once at boot by scanning PHOTOS_DIR, then kept up to date on every
// save, so listing and lookups never have to re-walk the (network-backed)
// filesystem on a request.
const index = new Map();
const RECORD_IDENTITY = Symbol('recordIdentity');

let initialized = false;

function hashSessionCode(sessionCode) {
  return crypto.createHash('sha256').update(String(sessionCode)).digest('hex');
}

function sessionDir(sessionCode) {
  return path.join(PHOTOS_DIR, hashSessionCode(sessionCode));
}

function isValidRecord(record) {
  return (
    record &&
    typeof record.id === 'string' &&
    UUID_PATTERN.test(record.id) &&
    typeof record.mimeType === 'string' &&
    MIME_EXTENSIONS.has(record.mimeType) &&
    typeof record.sessionCode === 'string' &&
    record.sessionCode.length > 0 &&
    typeof record.createdAt === 'string'
  );
}

async function readSidecar(dir, fileName) {
  const sidecarPath = path.join(dir, fileName);
  let raw;
  try {
    raw = await fs.readFile(sidecarPath, 'utf8');
  } catch (err) {
    console.warn(`storage: could not read ${fileName}: ${err.message}`);
    return null;
  }

  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    console.warn(`storage: ignoring malformed metadata file ${fileName}`);
    return null;
  }

  if (!isValidRecord(record)) {
    console.warn(`storage: ignoring metadata file with unexpected shape ${fileName}`);
    return null;
  }

  const imagePath = path.join(dir, `${record.id}.${MIME_EXTENSIONS.get(record.mimeType)}`);
  try {
    await fs.access(imagePath);
  } catch {
    console.warn(`storage: metadata ${fileName} has no matching image file; ignoring`);
    return null;
  }

  return {
    id: record.id,
    mimeType: record.mimeType,
    sessionCode: record.sessionCode,
    createdAt: record.createdAt,
    hidden: record.hidden === true,
    imagePath,
    [RECORD_IDENTITY]: Symbol(),
  };
}

function sidecarPathFor(record) {
  return path.join(path.dirname(record.imagePath), `${record.id}.json`);
}

async function writeSidecar(record) {
  const sidecarPath = sidecarPathFor(record);
  const tmpPath = `${sidecarPath}.tmp`;
  const body = {
    id: record.id,
    mimeType: record.mimeType,
    sessionCode: record.sessionCode,
    createdAt: record.createdAt,
  };
  if (record.hidden) body.hidden = true;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(body));
    await fs.rename(tmpPath, sidecarPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

// Moderation is scoped to the caller's session: a photo from another session
// is reported as "not found" rather than "forbidden" so ids can't be probed.
function recordForSession(sessionCode, id) {
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return null;
  const record = index.get(id);
  return record && record.sessionCode === sessionCode ? record : null;
}

/**
 * Creates the data directory if needed and rebuilds the in-memory index from
 * whatever is already on disk. Safe to call more than once.
 * @returns {Promise<{dataDir: string, photoCount: number}>}
 */
async function init() {
  if (initialized) {
    return { dataDir: DATA_DIR, photoCount: index.size };
  }

  await fs.mkdir(PHOTOS_DIR, { recursive: true });

  let sessionDirs = [];
  try {
    sessionDirs = (await fs.readdir(PHOTOS_DIR, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (err) {
    console.warn(`storage: could not scan ${PHOTOS_DIR}: ${err.message}`);
  }

  index.clear();
  for (const name of sessionDirs) {
    const dir = path.join(PHOTOS_DIR, name);
    let fileNames = [];
    try {
      fileNames = await fs.readdir(dir);
    } catch (err) {
      console.warn(`storage: could not scan ${dir}: ${err.message}`);
      continue;
    }

    for (const fileName of fileNames.filter((f) => f.endsWith('.json'))) {
      const record = await readSidecar(dir, fileName);
      if (record) index.set(record.id, record);
    }
  }

  initialized = true;
  console.log(`storage: ready at ${DATA_DIR} with ${index.size} saved photo(s)`);
  return { dataDir: DATA_DIR, photoCount: index.size };
}

/**
 * Persists a saved photo to disk and indexes it.
 * @param {{imageBase64: string, mimeType: string, sessionCode: string}} params
 * @returns {Promise<{id: string, createdAt: string}>}
 */
async function savePhoto({ imageBase64, mimeType, sessionCode }) {
  const normalizedMimeType = String(mimeType).toLowerCase();
  const extension = MIME_EXTENSIONS.get(normalizedMimeType);
  if (!extension) {
    throw new Error(`Unsupported mime type for storage: ${mimeType}`);
  }
  if (!sessionCode) {
    throw new Error('A session code is required to save a photo.');
  }

  if (!initialized) await init();

  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const dir = sessionDir(sessionCode);
  await fs.mkdir(dir, { recursive: true });

  const imagePath = path.join(dir, `${id}.${extension}`);
  const sidecarPath = path.join(dir, `${id}.json`);
  const imageTmpPath = `${imagePath}.tmp`;
  const sidecarTmpPath = `${sidecarPath}.tmp`;

  // Write the image first, then the metadata: the boot-time scan keys off the
  // sidecar, so it must only appear once its image is fully in place.
  try {
    await fs.writeFile(imageTmpPath, Buffer.from(imageBase64, 'base64'));
    await fs.rename(imageTmpPath, imagePath);

    await fs.writeFile(
      sidecarTmpPath,
      JSON.stringify({ id, mimeType: normalizedMimeType, sessionCode, createdAt })
    );
    await fs.rename(sidecarTmpPath, sidecarPath);
  } catch (err) {
    await Promise.all(
      [imageTmpPath, sidecarTmpPath, imagePath].map((p) => fs.rm(p, { force: true }).catch(() => {}))
    );
    throw err;
  }

  index.set(id, { id, mimeType: normalizedMimeType, sessionCode, createdAt, hidden: false, imagePath, [RECORD_IDENTITY]: Symbol() });

  return { id, createdAt };
}

/**
 * Hides/unhides a photo from public displays (wall, attract loop). Its
 * `/<uuid>` link keeps working, so attendees who already scanned it don't lose it.
 * @returns {Promise<{id: string, hidden: boolean} | null>} null if not in this session
 */
async function setHidden(sessionCode, id, hidden) {
  if (!initialized) await init();
  const record = recordForSession(sessionCode, id);
  if (!record) return null;
  const updated = { ...record, hidden: Boolean(hidden) };
  await writeSidecar(updated);
  index.set(id, updated);
  return { id, hidden: updated.hidden };
}

/**
 * Permanently deletes a photo. The sidecar goes first so a failure part-way
 * can never leave an indexed record pointing at a missing image after reboot.
 * @returns {Promise<boolean>} false if not in this session
 */
async function deletePhoto(sessionCode, id) {
  if (!initialized) await init();
  const record = recordForSession(sessionCode, id);
  if (!record) return false;
  await fs.rm(sidecarPathFor(record), { force: true });
  index.delete(id);
  await fs.rm(record.imagePath, { force: true }).catch((err) => {
    console.warn(`storage: deleted photo ${id} but its image file could not be removed: ${err.message}`);
  });
  return true;
}

function invalidatePhoto(id, record, err) {
  console.warn(`storage: indexed photo ${id} could not be read: ${err.message}`);
  if (index.get(id)?.[RECORD_IDENTITY] === record[RECORD_IDENTITY]) index.delete(id);
}

async function openPhoto(id) {
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return null;
  if (!initialized) await init();

  const record = index.get(id);
  if (!record) return null;

  let handle;
  try {
    handle = await fs.open(record.imagePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('not a regular file');
    return { handle, stat, mimeType: record.mimeType, invalidate: (err) => invalidatePhoto(id, record, err) };
  } catch (err) {
    if (handle) await handle.close().catch((closeErr) => console.warn(`storage: could not close photo ${id}: ${closeErr.message}`));
    invalidatePhoto(id, record, err);
    return null;
  }
}

async function findPhoto(id) {
  const photo = await openPhoto(id);
  if (!photo) return null;
  try {
    const buffer = await photo.handle.readFile();
    await photo.handle.close();
    return { buffer, mimeType: photo.mimeType };
  } catch (err) {
    await photo.handle.close().catch((closeErr) => console.warn(`storage: could not close photo ${id}: ${closeErr.message}`));
    photo.invalidate(err);
    return null;
  }
}

/**
 * Lists stored photos for a given session code, most recent first.
 * @param {string} sessionCode
 * @returns {Promise<Array<{id: string, createdAt: string}>>}
 */
/**
 * Newest first. ISO-8601 timestamps sort correctly as plain strings, and id
 * breaks ties so two photos saved in the same millisecond keep a stable
 * order across requests instead of flipping between them.
 */
async function listPhotosForSession(sessionCode) {
  if (!initialized) await init();

  return Array.from(index.values())
    .filter((p) => p.sessionCode === sessionCode)
    .map((p) => ({ id: p.id, createdAt: p.createdAt, hidden: p.hidden === true }))
    .sort((a, b) => (b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)));
}

module.exports = {
  init,
  savePhoto,
  findPhoto,
  openPhoto,
  listPhotosForSession,
  setHidden,
  deletePhoto,
  UUID_PATTERN,
  MIME_EXTENSIONS,
  DATA_DIR,
};
