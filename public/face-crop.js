'use strict';

// Identity-check helpers for the kiosk: the operator's strictness setting and
// the square close-up crop of the attendee's face that is sent to the model as
// an identity reference.
const faceCrop = (() => {
  const LEVELS = ['off', 'lenient', 'balanced', 'strict'];
  const DEFAULT_LEVEL = 'balanced';
  const PADDING = 0.35;
  const MAX_SIZE = 512;

  function parseLevel(value) {
    return LEVELS.includes(value) ? value : DEFAULT_LEVEL;
  }

  // box: { top, left, bottom, right } in 0..1. Returns a square pixel rect
  // around the face (padded so hairline, ears and chin are included), clamped
  // to the image, or null for a box that is unusable.
  function cropRect(box, width, height) {
    if (!box || !(width > 0) || !(height > 0)) return null;
    const { top, left, bottom, right } = box;
    if (![top, left, bottom, right].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
    if (bottom <= top || right <= left) return null;
    const faceW = (right - left) * width;
    const faceH = (bottom - top) * height;
    const side = Math.min(Math.round(Math.max(faceW, faceH) * (1 + 2 * PADDING)), width, height);
    if (side < 32) return null;
    const cx = ((left + right) / 2) * width;
    const cy = ((top + bottom) / 2) * height;
    const x = Math.round(Math.min(Math.max(cx - side / 2, 0), width - side));
    const y = Math.round(Math.min(Math.max(cy - side / 2, 0), height - side));
    return { x, y, size: side, outputSize: Math.min(side, MAX_SIZE) };
  }

  return { LEVELS, DEFAULT_LEVEL, parseLevel, cropRect };
})();

if (typeof module !== 'undefined') module.exports = faceCrop;
