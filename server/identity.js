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
 * Picks which variants to show. `results` are { image, score } where score is
 * a number, or null when verification failed (fail open: never hide a photo
 * just because the checker itself errored).
 *  - Variants at/above minScore are kept, best first.
 *  - If none pass, every variant is returned best first with warning=true, so
 *    the attendee (already charged) still gets their photos.
 */
function selectVariants(results, minScore) {
  const rank = (r) => (typeof r.score === 'number' ? r.score : -1);
  const sorted = [...results].sort((a, b) => rank(b) - rank(a));
  if (results.some((r) => typeof r.score !== 'number')) {
    const passing = sorted.filter((r) => typeof r.score !== 'number' || r.score >= minScore);
    return { selected: passing, warning: false };
  }
  const passing = sorted.filter((r) => r.score >= minScore);
  if (passing.length) return { selected: passing, warning: false };
  return { selected: sorted, warning: true };
}

module.exports = { IDENTITY_LEVELS, DEFAULT_IDENTITY_LEVEL, resolveIdentityLevel, selectVariants };
