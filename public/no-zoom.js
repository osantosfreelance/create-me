'use strict';

/**
 * Locks the page at 100% zoom.
 *
 * This is a kiosk app: an attendee pinching the camera screen (or an operator
 * fat-fingering a double-tap in the gallery) leaves the layout scrolled and
 * cropped with no obvious way back, so zooming is disabled outright.
 *
 * The viewport meta tag and `touch-action` in style.css cover most of it, but
 * each of the following is a separate escape hatch that the meta tag does not
 * close, so they are all blocked explicitly:
 *   - iOS Safari ignores user-scalable=no and fires `gesture*` events instead.
 *   - Trackpad/mouse pinch arrives as a `wheel` event with ctrlKey set.
 *   - Ctrl/Cmd with +, -, or 0 is browser-level keyboard zoom.
 *   - Double-tap zoom on browsers that don't honour `touch-action`.
 *
 * Listeners must be registered as non-passive, otherwise preventDefault() is
 * ignored for wheel/touch events.
 */
(function () {
  const blockEvent = (e) => e.preventDefault();

  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(type, blockEvent, { passive: false });
  }

  document.addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey) e.preventDefault();
    },
    { passive: false }
  );

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && ['+', '=', '-', '_', '0'].includes(e.key)) {
      e.preventDefault();
    }
  });

  // Multi-touch is only ever a zoom gesture here; the UI has no pinch or
  // rotate interactions of its own.
  document.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches.length > 1) e.preventDefault();
    },
    { passive: false }
  );

  let lastTouchEnd = 0;
  document.addEventListener(
    'touchend',
    (e) => {
      const now = Date.now();
      if (now - lastTouchEnd <= 300) e.preventDefault();
      lastTouchEnd = now;
    },
    { passive: false }
  );
})();
