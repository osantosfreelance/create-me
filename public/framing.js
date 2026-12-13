'use strict';

const photoFraming = (() => {
  const defaults = { scale: 0.75, marginTop: 0.06 };
  const fullStage = { left: 0, top: 0, right: 1, bottom: 1 };

  function validate(value) {
    if (!value || !Number.isFinite(value.scale) || value.scale < 0.3 || value.scale > 1.2 ||
        !Number.isFinite(value.marginTop) || Math.abs(value.marginTop) > 0.5) return null;
    return { scale: value.scale, marginTop: value.marginTop };
  }

  function alphaBounds(rgba, width, height) {
    let left = width;
    let top = height;
    let right = -1;
    let bottom = -1;
    for (let x = 0, y = 0, i = 3; i < rgba.length; i += 4) {
      if (rgba[i] < 255) {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = y;
      }
      if (++x === width) {
        x = 0;
        y += 1;
      }
    }
    return right < 0 ? fullStage : {
      left: Math.max(0, left - 1) / width,
      top: Math.max(0, top - 1) / height,
      right: Math.min(width, right + 2) / width,
      bottom: Math.min(height, bottom + 2) / height,
    };
  }

  function placement(zoom, opening = fullStage) {
    const scale = Math.max(zoom.scale, 1 - 2 * opening.left, 2 * opening.right - 1, opening.bottom - opening.top);
    const left = (1 - scale) / 2;
    const top = Math.min(opening.top, Math.max(opening.bottom - scale, left + zoom.marginTop));
    return { scale, left, top };
  }

  return { defaults, validate, alphaBounds, placement };
})();

if (typeof module !== 'undefined') module.exports = photoFraming;
