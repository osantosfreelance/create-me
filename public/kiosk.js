'use strict';

/**
 * Kiosk shell hardening for the attendee page (index.html only — the
 * operator portal deliberately keeps normal browser behaviour).
 *
 * Blocks the browser affordances an attendee can stumble into on an
 * unattended touch screen or laptop (context menu, text selection, image
 * drag, iOS long-press callouts), hides an idle mouse cursor, keeps the
 * screen awake, and exposes fullscreen helpers for app.js. Zoom is handled
 * separately by no-zoom.js.
 *
 * None of this is a security boundary — Chrome's `--kiosk` flag or iPadOS
 * Guided Access is what actually stops an attendee leaving the app.
 */
(function () {
  const root = document.documentElement;

  // Form fields stay selectable so the operator can still type and correct
  // the session code / prompt text.
  function isEditable(target) {
    return Boolean(target && target.closest && target.closest('input, textarea, [contenteditable="true"]'));
  }

  document.addEventListener('contextmenu', (e) => {
    if (!isEditable(e.target)) e.preventDefault();
  });
  document.addEventListener('selectstart', (e) => {
    if (!isEditable(e.target)) e.preventDefault();
  });
  document.addEventListener('dragstart', (e) => e.preventDefault());

  // Hide the cursor once the mouse has been still for a while, and only for
  // real mouse input: touch screens never show one, and laptops with a mouse
  // get it back the moment it moves.
  const CURSOR_IDLE_MS = 3000;
  let cursorTimer = null;
  function hideCursorSoon() {
    clearTimeout(cursorTimer);
    root.classList.remove('cursor-hidden');
    cursorTimer = setTimeout(() => root.classList.add('cursor-hidden'), CURSOR_IDLE_MS);
  }
  document.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse') hideCursorSoon();
  });

  // Screen Wake Lock: browsers release it whenever the tab is hidden, so it
  // is re-requested on every return to visibility and on the next tap if the
  // first request was refused (some browsers require a user gesture).
  let wakeLock = null;
  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    } catch {
      wakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', requestWakeLock);
  document.addEventListener('pointerdown', requestWakeLock, { passive: true });
  requestWakeLock();

  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function canFullscreen() {
    return Boolean(root.requestFullscreen || root.webkitRequestFullscreen);
  }

  // Must be called from a user gesture. iOS Safari on iPhone has no element
  // fullscreen at all, so this is a silent no-op there (use Guided Access).
  function enterFullscreen() {
    if (fullscreenElement() || !canFullscreen()) return Promise.resolve();
    try {
      const result = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : root.webkitRequestFullscreen();
      return Promise.resolve(result).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }

  function exitFullscreen() {
    if (!fullscreenElement()) return Promise.resolve();
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    return Promise.resolve(exit.call(document)).catch(() => {});
  }

  window.kioskShell = {
    enterFullscreen,
    exitFullscreen,
    isFullscreen: () => Boolean(fullscreenElement()),
    canFullscreen,
  };
})();
