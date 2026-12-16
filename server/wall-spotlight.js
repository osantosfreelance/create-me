'use strict';

/**
 * Wall spotlight: the photo an attendee just saved stays on the wall until
 * that kiosk moves on (start over, retake, new shot, idle reset), instead of
 * rotating away after a few seconds.
 *
 * Saving a photo makes it the session's spotlight; the kiosk releases it by
 * id, so a release from one kiosk can't cut short another kiosk's newer
 * photo. The cap releases it anyway if a kiosk never reports back (closed
 * tab, lost network). In memory only, like the WebSocket subscribers
 * (single instance, see realtime.js): a restart simply resumes the rotation.
 */

const HOLD_MAX_MS = 2 * 60 * 1000;

// sessionCode -> { id, expires }
const spotlights = new Map();

function setSpotlight(sessionCode, id, now = Date.now()) {
  spotlights.set(sessionCode, { id, expires: now + HOLD_MAX_MS });
}

function getSpotlight(sessionCode, now = Date.now()) {
  const spotlight = spotlights.get(sessionCode);
  if (!spotlight) return null;
  if (spotlight.expires <= now) {
    spotlights.delete(sessionCode);
    return null;
  }
  return spotlight.id;
}

// Returns true when the spotlight was one of `ids` and is now cleared.
function releaseSpotlight(sessionCode, ids) {
  const spotlight = spotlights.get(sessionCode);
  if (!spotlight || !ids.includes(spotlight.id)) return false;
  spotlights.delete(sessionCode);
  return true;
}

module.exports = { HOLD_MAX_MS, setSpotlight, getSpotlight, releaseSpotlight };
