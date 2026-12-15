'use strict';

// Identity-check strictness, chosen per kiosk in the operator menu. Each level
// is the minimum same-person score (0-10, from gemini.verifyIdentity) a
// variant needs to be shown without a warning. "off" skips face detection and
// verification entirely (no extra model calls, no extra latency).
const IDENTITY_LEVELS = { off: null, lenient: 5, balanced: 6, strict: 7 };
const DEFAULT_IDENTITY_LEVEL = 'balanced';

function resolveIdentityLevel(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_IDENTITY_LEVEL;
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(IDENTITY_LEVELS, value) ? value : null;
}

/**
 * Turns a same-person score into the kiosk's verdict for one variant. Every
 * variant is always shown; "warn" ones get a notice. A null score means the
 * checker itself errored and is never flagged (fail open).
 */
function identityVerdict(score, minScore) {
  if (minScore === null) return 'off';
  if (typeof score !== 'number') return 'unknown';
  return score < minScore ? 'warn' : 'ok';
}

module.exports = { IDENTITY_LEVELS, DEFAULT_IDENTITY_LEVEL, resolveIdentityLevel, identityVerdict };
