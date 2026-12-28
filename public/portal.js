'use strict';

/**
 * Operator portal: gates on the same session code used by the main kiosk
 * (POST /api/validate-session), then lists photos attendees have opted to
 * Save for that session code (GET /api/photos) and links each thumbnail to
 * its viewer/download page at /<uuid> (raw image at /<uuid>/image).
 *
 * The gallery updates live: after login the portal opens a WebSocket to /ws
 * and subscribes to its session code, and the server pushes a message for
 * every newly saved photo. The connection auto-reconnects with backoff, and
 * each successful (re)connect triggers a full reload so nothing saved while
 * the socket was down is missed. The Refresh button remains as a manual
 * fallback.
 *
 * Some networks (corporate proxies, captive portals, TLS-inspecting
 * middleboxes) strip the HTTP Upgrade header, so the socket can never open no
 * matter how often it is retried. Rather than sitting at "Reconnecting…"
 * forever, the portal falls back to polling /api/photos on an interval after
 * a couple of failed attempts, and keeps retrying the socket in the
 * background so it upgrades back to push updates if the network allows it.
 * Either way the operator never has to refresh by hand.
 *
 * Each thumbnail carries a QR code pointing at the photo's public URL, and
 * tapping a thumbnail enlarges it in the same modal the kiosk shows after an
 * attendee taps Save — so an operator can hand the code to an attendee
 * without digging the photo out of the grid.
 *
 * The session code is kept in memory only for this tab's lifetime — never
 * written to localStorage/sessionStorage/cookies — matching the main app's
 * privacy posture. It is also sent as a WebSocket message rather than a query
 * string so it never appears in server or proxy access logs.
 *
 * Moderation: the Manage toggle (off by default, so attendees browsing a
 * public portal screen don't see it) reveals Hide/Unhide and Delete on each
 * photo. Hidden photos stay reachable through their QR/URL but disappear from
 * the wall and the kiosk's attract loop; Delete is permanent. Changes are
 * broadcast over the socket so every open portal and wall updates at once.
 *
 * Wall mode (button, or ?wall=1 after login) is a full-screen slideshow of the
 * session's visible photos with a big QR code; a newly saved photo interrupts
 * the rotation with a "Just in!" badge and stays up (the server's
 * "spotlight") until the kiosk moves on, then the rotation resumes.
 */
(function () {
  const screens = {
    sessionCode: document.getElementById('screen-session-code'),
    gallery: document.getElementById('screen-gallery'),
  };

  const sessionCodeInput = document.getElementById('session-code-input');
  const sessionCodeSubmit = document.getElementById('btn-session-code-submit');
  const sessionCodeError = document.getElementById('session-code-error');

  const refreshBtn = document.getElementById('btn-refresh');
  const galleryError = document.getElementById('gallery-error');
  const galleryEmpty = document.getElementById('gallery-empty');
  const galleryGrid = document.getElementById('gallery-grid');
  const connectionStatus = document.getElementById('connection-status');

  const qrModal = document.getElementById('qr-modal');
  const qrModalCode = document.getElementById('qr-modal-code');
  const qrModalLink = document.getElementById('qr-modal-link');
  const qrModalOpen = document.getElementById('qr-modal-open');
  const btnQrModalClose = document.getElementById('btn-qr-modal-close');

  const btnManage = document.getElementById('btn-manage');
  const btnWall = document.getElementById('btn-wall');
  const deleteModal = document.getElementById('delete-modal');
  const deleteModalPhoto = document.getElementById('delete-modal-photo');
  const deleteModalError = document.getElementById('delete-modal-error');
  const btnDeleteCancel = document.getElementById('btn-delete-cancel');
  const btnDeleteConfirm = document.getElementById('btn-delete-confirm');

  const wall = document.getElementById('wall');
  const wallPhoto = document.getElementById('wall-photo');
  const wallBadge = document.getElementById('wall-badge');
  const wallQr = document.getElementById('wall-qr');
  const wallEmpty = document.getElementById('wall-empty');
  const btnWallExit = document.getElementById('btn-wall-exit');

  const WALL_SLIDE_MS = 8000;
  const WALL_NEW_PHOTO_MS = 12000;
  // A spotlighted photo stays at least this long, even if the kiosk moves on
  // straight away, and at most this long if the release never arrives.
  const WALL_SPOTLIGHT_MIN_MS = 8000;
  const WALL_SPOTLIGHT_MAX_MS = 120000;

  const RECONNECT_BASE_DELAY_MS = 1000;
  const RECONNECT_MAX_DELAY_MS = 30000;
  const POLL_INTERVAL_MS = 5000;
  const POLL_TIMEOUT_MS = 15000;
  // Two consecutive failures is enough to distinguish "the network blocks
  // WebSockets" from "the server is briefly restarting".
  const WS_FAILURES_BEFORE_POLLING = 2;
  // Once polling covers updates there is no hurry, so socket retries slow
  // right down to keep the console (and the server) quiet.
  const POLLING_WS_RETRY_DELAY_MS = 300000;

  let currentSessionCode = null;
  let socket = null;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let wsFailures = 0;
  let pollTimer = null;
  let pollController = null;
  let pollPending = false;
  let pollForegroundPending = false;
  let pollGeneration = 0;
  // id -> { photo, el }. Ids already rendered, so a live push that races a
  // full reload can't produce a duplicate thumbnail.
  const photosById = new Map();
  let pendingDeleteId = null;
  let wallActive = false;
  let wallTimer = null;
  let wallCurrentId = null;
  // Photo the server says the wall should hold (see wall-spotlight.js).
  let spotlightId = null;
  let wallHolding = false;
  let wallShownAt = 0;

  function showScreen(name) {
    Object.values(screens).forEach((el) => el.classList.remove('active'));
    screens[name].classList.add('active');
  }

  function setConnectionState(state, label) {
    connectionStatus.dataset.state = state;
    connectionStatus.textContent = label;
  }

  async function submitSessionCode() {
    const code = sessionCodeInput.value.trim();
    if (!code) {
      sessionCodeError.textContent = 'Session code is required.';
      sessionCodeError.hidden = false;
      return;
    }
    sessionCodeError.hidden = true;

    try {
      const res = await fetch('/api/validate-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Code': code,
        },
        body: JSON.stringify({ sessionCode: code }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        sessionCodeError.textContent = data.error || 'Invalid or missing session code.';
        sessionCodeError.hidden = false;
        sessionCodeInput.value = '';
        return;
      }

      currentSessionCode = code;
      sessionCodeError.hidden = true;
      sessionCodeInput.value = '';
      showScreen('gallery');
      const loaded = loadGallery();
      connectRealtime();
      if (new URLSearchParams(window.location.search).get('wall') === '1') {
        await loaded;
        enterWall();
      }
    } catch {
      sessionCodeError.textContent = 'Could not verify session code. Please try again.';
      sessionCodeError.hidden = false;
      sessionCodeInput.value = '';
    }
  }

  function photoUrl(photo) {
    return `${window.location.origin}/${photo.id}`;
  }

  function renderQrInto(el, url, cellSize) {
    el.innerHTML = '';
    if (!window.qrcode) return;
    const qr = window.qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    el.innerHTML = qr.createSvgTag({ cellSize, margin: 2 });
  }

  function buildGalleryItem(photo) {
    const time = new Date(photo.createdAt).toLocaleTimeString();

    // A container rather than one big button, so the moderation actions are
    // not nested inside another interactive element.
    const item = document.createElement('div');
    item.className = 'gallery-item';
    item.dataset.createdAt = photo.createdAt;
    item.dataset.id = photo.id;

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'gallery-item-open';
    open.setAttribute('aria-label', `Show QR code for the photo saved at ${time}`);

    const img = document.createElement('img');
    img.src = `/${photo.id}/image`;
    img.alt = 'Saved photo';
    img.loading = 'lazy';

    const badge = document.createElement('span');
    badge.className = 'gallery-item-badge';
    badge.textContent = 'Hidden';

    const footer = document.createElement('span');
    footer.className = 'gallery-item-footer';

    const qrThumb = document.createElement('span');
    qrThumb.className = 'gallery-item-qr';
    renderQrInto(qrThumb, photoUrl(photo), 2);

    const label = document.createElement('span');
    label.className = 'gallery-item-label';
    label.textContent = time;

    footer.appendChild(qrThumb);
    footer.appendChild(label);
    open.appendChild(img);
    open.appendChild(badge);
    open.appendChild(footer);
    open.addEventListener('click', () => showQrModal(photo));

    const actions = document.createElement('div');
    actions.className = 'gallery-item-actions';

    const btnHide = document.createElement('button');
    btnHide.type = 'button';
    btnHide.className = 'btn btn-secondary btn-small gallery-item-hide';
    btnHide.addEventListener('click', () => setPhotoHidden(photo.id, !photosById.get(photo.id).photo.hidden, btnHide));

    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'btn btn-danger btn-small';
    btnDelete.textContent = 'Delete';
    btnDelete.addEventListener('click', () => showDeleteModal(photo.id));

    actions.appendChild(btnHide);
    actions.appendChild(btnDelete);
    item.appendChild(open);
    item.appendChild(actions);

    applyHiddenState(item, photo.hidden);
    return item;
  }

  function applyHiddenState(item, hidden) {
    item.classList.toggle('is-hidden', Boolean(hidden));
    const btnHide = item.querySelector('.gallery-item-hide');
    btnHide.textContent = hidden ? 'Unhide' : 'Hide';
  }

  function showQrModal(photo) {
    const url = photoUrl(photo);
    renderQrInto(qrModalCode, url, 6);
    qrModalLink.textContent = url;
    qrModalOpen.href = `/${photo.id}`;
    qrModal.hidden = false;
    btnQrModalClose.focus();
  }

  function hideQrModal() {
    qrModal.hidden = true;
  }

  function insertPhoto(photo, { live = true } = {}) {
    if (!photo || !photo.id || !photo.createdAt || photosById.has(photo.id)) return;
    const normalized = { id: photo.id, createdAt: photo.createdAt, hidden: Boolean(photo.hidden) };
    const item = buildGalleryItem(normalized);
    photosById.set(photo.id, { photo: normalized, el: item });
    if (live) item.classList.add('is-new');

    // Insert by timestamp rather than blindly at the top: a live push can
    // race a poll, and a reconnect can replay photos out of order, but the
    // grid must always read newest-first.
    let before = null;
    for (const existing of galleryGrid.children) {
      if (existing.dataset.createdAt < item.dataset.createdAt) {
        before = existing;
        break;
      }
    }
    galleryGrid.insertBefore(item, before);
    galleryEmpty.hidden = true;

    if (live && wallActive && !normalized.hidden) showWallPhoto(normalized, { isNew: true });
  }

  function updatePhoto(id, hidden) {
    const entry = photosById.get(id);
    if (!entry || entry.photo.hidden === hidden) return;
    entry.photo.hidden = hidden;
    applyHiddenState(entry.el, hidden);
    if (hidden && wallActive && wallCurrentId === id) nextWallPhoto();
  }

  function removePhoto(id) {
    const entry = photosById.get(id);
    if (!entry) return;
    photosById.delete(id);
    entry.el.remove();
    galleryEmpty.hidden = photosById.size > 0;
    if (pendingDeleteId === id) hideDeleteModal();
    if (wallActive && wallCurrentId === id) nextWallPhoto();
  }

  // Reconciles the grid with the server's list: drops photos deleted
  // elsewhere, syncs hidden flags, and adds anything new. Existing
  // thumbnails (and their QR codes) survive instead of being rebuilt.
  function renderPhotos(photos, rebuild) {
    if (rebuild) {
      photosById.clear();
      galleryGrid.innerHTML = '';
    }
    const seen = new Set(photos.map((p) => p.id));
    for (const id of [...photosById.keys()]) {
      if (!seen.has(id)) removePhoto(id);
    }
    for (const photo of photos) {
      if (photosById.has(photo.id)) updatePhoto(photo.id, Boolean(photo.hidden));
      else insertPhoto(photo, { live: !rebuild });
    }
    galleryEmpty.hidden = photosById.size > 0;
    if (wallActive && !wallCurrentId) nextWallPhoto();
  }

  // ---------------------------------------------------------------------------
  // Moderation
  // ---------------------------------------------------------------------------
  function showModerationError(message) {
    galleryError.textContent = message;
    galleryError.hidden = false;
  }

  async function setPhotoHidden(id, hidden, button) {
    button.disabled = true;
    try {
      const res = await fetch(`/api/photos/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Code': currentSessionCode || '',
        },
        body: JSON.stringify({ hidden }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 404) {
        removePhoto(id);
        return;
      }
      if (!res.ok) throw new Error(data.error || 'Could not update photo.');
      galleryError.hidden = true;
      updatePhoto(id, Boolean(data.hidden));
    } catch (err) {
      showModerationError(err.message || 'Could not update photo.');
    } finally {
      button.disabled = false;
    }
  }

  function showDeleteModal(id) {
    pendingDeleteId = id;
    deleteModalPhoto.src = `/${id}/image`;
    deleteModalError.hidden = true;
    btnDeleteConfirm.disabled = false;
    deleteModal.hidden = false;
    btnDeleteCancel.focus();
  }

  function hideDeleteModal() {
    pendingDeleteId = null;
    deleteModal.hidden = true;
    deleteModalPhoto.removeAttribute('src');
  }

  async function confirmDelete() {
    const id = pendingDeleteId;
    if (!id) return;
    btnDeleteConfirm.disabled = true;
    try {
      const res = await fetch(`/api/photos/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'X-Session-Code': currentSessionCode || '' },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 404) throw new Error(data.error || 'Could not delete photo.');
      hideDeleteModal();
      removePhoto(id);
    } catch (err) {
      deleteModalError.textContent = err.message || 'Could not delete photo.';
      deleteModalError.hidden = false;
      btnDeleteConfirm.disabled = false;
    }
  }

  function setManageMode(on) {
    document.body.classList.toggle('manage-mode', on);
    btnManage.setAttribute('aria-pressed', on ? 'true' : 'false');
    btnManage.textContent = on ? 'Done managing' : 'Manage';
  }

  // ---------------------------------------------------------------------------
  // Wall mode
  // ---------------------------------------------------------------------------
  function wallPhotos() {
    return [...photosById.values()]
      .map((entry) => entry.photo)
      .filter((photo) => !photo.hidden)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }

  function scheduleWall(ms) {
    clearTimeout(wallTimer);
    wallTimer = setTimeout(nextWallPhoto, ms);
  }

  function showWallPhoto(photo, { isNew = false, hold = false } = {}) {
    wallCurrentId = photo.id;
    wallHolding = hold;
    wallShownAt = Date.now();
    wall.classList.remove('is-empty');
    wallEmpty.hidden = true;
    wallPhoto.hidden = false;
    wallPhoto.classList.remove('is-entering');
    void wallPhoto.offsetWidth; // restart the CSS animation
    wallPhoto.classList.add('is-entering');
    wallPhoto.src = `/${photo.id}/image`;
    wallBadge.hidden = !isNew;
    renderQrInto(wallQr, photoUrl(photo), 8);
    scheduleWall(hold ? WALL_SPOTLIGHT_MAX_MS : isNew ? WALL_NEW_PHOTO_MS : WALL_SLIDE_MS);
  }

  // Holds the spotlighted photo on the wall; when it is released, the
  // rotation resumes once the photo has been up for WALL_SPOTLIGHT_MIN_MS.
  function applySpotlight(id) {
    const next = typeof id === 'string' && id ? id : null;
    const changed = next !== spotlightId;
    spotlightId = next;
    if (!wallActive) return;
    if (next) {
      if (!changed) return;
      const entry = photosById.get(next);
      if (!entry || entry.photo.hidden) {
        // Not in the list yet (or hidden): let the next update try again.
        spotlightId = null;
        return;
      }
      if (wallCurrentId === next) {
        // Already on screen as "Just in!": just stop it rotating away.
        wallHolding = true;
        wallBadge.hidden = false;
        scheduleWall(Math.max(0, WALL_SPOTLIGHT_MAX_MS - (Date.now() - wallShownAt)));
      } else {
        showWallPhoto(entry.photo, { isNew: true, hold: true });
      }
    } else if (wallHolding) {
      wallHolding = false;
      scheduleWall(Math.max(0, WALL_SPOTLIGHT_MIN_MS - (Date.now() - wallShownAt)));
    }
  }

  function nextWallPhoto() {
    if (!wallActive) return;
    const photos = wallPhotos();
    if (!photos.length) {
      wall.classList.add('is-empty');
      wallCurrentId = null;
      wallPhoto.hidden = true;
      wallPhoto.removeAttribute('src');
      wallBadge.hidden = true;
      wallQr.innerHTML = '';
      wallEmpty.hidden = false;
      clearTimeout(wallTimer);
      return;
    }
    // Newest first, wrapping around. A photo that vanished (hidden/deleted)
    // simply restarts from the newest.
    const current = photos.findIndex((p) => p.id === wallCurrentId);
    showWallPhoto(photos[(current + 1) % photos.length]);
  }

  function enterWall() {
    if (wallActive) return;
    wallActive = true;
    wallCurrentId = null;
    hideQrModal();
    wall.hidden = false;
    document.body.classList.add('wall-mode');
    const root = document.documentElement;
    if (!document.fullscreenElement && root.requestFullscreen) {
      root.requestFullscreen().catch(() => {});
    }
    nextWallPhoto();
    // Opened while an attendee is still looking at their saved photo.
    const held = spotlightId;
    spotlightId = null;
    applySpotlight(held);
  }

  function exitWall() {
    if (!wallActive) return;
    wallActive = false;
    wallHolding = false;
    clearTimeout(wallTimer);
    wall.hidden = true;
    document.body.classList.remove('wall-mode');
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  }

  async function loadGallery({ rebuild = true, poll = false, foreground = false, controller, isCurrent = () => true } = {}) {
    if (!poll || foreground) {
      galleryError.hidden = true;
      galleryEmpty.hidden = true;
    }

    let timeout;
    let onAbort;
    try {
      const request = async () => {
        const res = await fetch('/api/photos', {
          headers: { 'X-Session-Code': currentSessionCode || '' },
          signal: controller && controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        return { res, data };
      };
      const cancellation = controller && new Promise((_, reject) => {
        onAbort = () => reject(new Error('Photo refresh cancelled.'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        timeout = setTimeout(() => {
          reject(new Error('Photo refresh timed out.'));
          controller.abort();
        }, POLL_TIMEOUT_MS);
      });
      const { res, data } = await (cancellation ? Promise.race([request(), cancellation]) : request());
      if (!isCurrent()) return;
      if (!res.ok) throw new Error(data.error || 'Could not load saved photos.');

      galleryError.hidden = true;
      renderPhotos(data.photos || [], rebuild);
      if ('spotlight' in data) applySpotlight(data.spotlight);
      if (poll) setConnectionState('polling', 'Live (polling)');
    } catch (err) {
      if (!isCurrent()) return;
      if (poll && !foreground) {
        // A failed background poll is transient; flag it in the status
        // indicator rather than throwing an error over the whole gallery.
        setConnectionState('offline', 'Reconnecting…');
        return;
      }
      galleryError.textContent = err.message || 'Could not load saved photos.';
      galleryError.hidden = false;
    } finally {
      if (timeout) clearTimeout(timeout);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    }
  }

  function requestPoll({ foreground = false } = {}) {
    if (!pollTimer) return;
    if (foreground) {
      galleryError.hidden = true;
      galleryEmpty.hidden = true;
    }
    if (pollController) {
      pollPending = true;
      pollForegroundPending ||= foreground;
      return;
    }
    const generation = pollGeneration;
    const controller = new AbortController();
    pollController = controller;
    loadGallery({
      rebuild: false,
      poll: true,
      foreground,
      controller,
      isCurrent: () => generation === pollGeneration,
    }).finally(() => {
      if (generation !== pollGeneration) return;
      pollController = null;
      if (pollPending) {
        const foreground = pollForegroundPending;
        pollPending = false;
        pollForegroundPending = false;
        requestPoll({ foreground });
      }
    });
  }

  function startPolling() {
    if (pollTimer) return;
    setConnectionState('polling', 'Live (polling)');
    pollTimer = setInterval(requestPoll, POLL_INTERVAL_MS);
    requestPoll();
  }

  function stopPolling() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
    pollGeneration += 1;
    pollPending = false;
    pollForegroundPending = false;
    if (pollController) pollController.abort();
    pollController = null;
  }

  function scheduleReconnect() {
    if (reconnectTimer || !currentSessionCode) return;

    if (wsFailures >= WS_FAILURES_BEFORE_POLLING) startPolling();

    // Exponential backoff with a ceiling, plus jitter so several portals in
    // the room don't all retry in lockstep after a server restart.
    const delay = pollTimer
      ? POLLING_WS_RETRY_DELAY_MS
      : Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempts, RECONNECT_MAX_DELAY_MS);
    reconnectAttempts += 1;
    if (!pollTimer) setConnectionState('offline', 'Reconnecting…');

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectRealtime();
    }, delay + Math.random() * 500);
  }

  function connectRealtime() {
    if (!currentSessionCode) return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return;
    }

    setConnectionState(pollTimer ? 'polling' : 'connecting', pollTimer ? 'Live (polling)' : 'Connecting…');

    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(`${scheme}//${window.location.host}/ws`);
    } catch {
      wsFailures += 1;
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.addEventListener('open', () => {
      // The session code goes in the body, never the URL.
      ws.send(JSON.stringify({ type: 'subscribe', sessionCode: currentSessionCode }));
    });

    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }

      if (message.type === 'subscribed') {
        reconnectAttempts = 0;
        wsFailures = 0;
        // Push updates are live again, so the polling safety net can stop.
        stopPolling();
        setConnectionState('live', 'Live');
        // Catch up on anything saved while the socket was down.
        loadGallery();
        return;
      }

      if (message.type === 'photo') {
        insertPhoto({ id: message.id, createdAt: message.createdAt, hidden: message.hidden });
      } else if (message.type === 'photo-updated' && typeof message.hidden === 'boolean') {
        updatePhoto(message.id, message.hidden);
      } else if (message.type === 'photo-deleted') {
        removePhoto(message.id);
      } else if (message.type === 'spotlight') {
        applySpotlight(message.id);
      }
    });

    ws.addEventListener('close', () => {
      if (socket === ws) socket = null;
      wsFailures += 1;
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // 'close' always follows 'error', so reconnection is handled there.
      ws.close();
    });
  }

  sessionCodeSubmit.addEventListener('click', submitSessionCode);
  sessionCodeInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') submitSessionCode();
  });
  refreshBtn.addEventListener('click', () => {
    if (pollTimer) requestPoll({ foreground: true });
    else loadGallery();
    connectRealtime();
  });

  btnQrModalClose.addEventListener('click', hideQrModal);
  qrModal.addEventListener('click', (e) => {
    if (e.target === qrModal) hideQrModal();
  });

  btnManage.addEventListener('click', () => setManageMode(!document.body.classList.contains('manage-mode')));
  btnDeleteCancel.addEventListener('click', hideDeleteModal);
  btnDeleteConfirm.addEventListener('click', confirmDelete);
  deleteModal.addEventListener('click', (e) => {
    if (e.target === deleteModal) hideDeleteModal();
  });

  btnWall.addEventListener('click', enterWall);
  btnWallExit.addEventListener('click', exitWall);
  // Leaving fullscreen with the browser's own controls also leaves wall mode.
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && wallActive) exitWall();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!deleteModal.hidden) hideDeleteModal();
    else if (!qrModal.hidden) hideQrModal();
    else if (wallActive) exitWall();
  });

  // Browsers often freeze or drop sockets in background tabs; re-check as
  // soon as the operator comes back to the portal.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    connectRealtime();
    if (pollTimer) requestPoll();
  });
})();
