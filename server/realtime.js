'use strict';

/**
 * WebSocket fan-out for the operator portal.
 *
 * The portal opens a socket to /ws and sends `{"type":"subscribe",
 * "sessionCode":"..."}` as its first message. The session code is deliberately
 * carried in the message body rather than a query string so it never lands in
 * access logs or proxy logs. Sockets that fail to authenticate (or that stay
 * silent past AUTH_TIMEOUT_MS) are closed.
 *
 * Once subscribed, a socket receives `{"type":"photo", id, createdAt, hidden}`
 * every time a photo is saved for that session code, plus
 * `{"type":"photo-updated", id, hidden}` and `{"type":"photo-deleted", id}`
 * when an operator moderates one, letting the portal and wall update without
 * polling, and `{"type":"spotlight", id}` (id or null) when the photo the wall
 * should hold changes (see wall-spotlight.js). Kiosks subscribe the same way and receive
 * `{"type":"settings", settings}` when an operator changes shared settings.
 *
 * Subscriber state is per-process, so the service must run as a single
 * instance (see scripts/gcp.ps1 / deploy/gcp/cloudbuild.yaml). Scaling out would
 * require an external fan-out such as Pub/Sub or Redis.
 */

const { WebSocketServer } = require('ws');

const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
// Generous for a tiny JSON control message; anything larger is not ours.
const MAX_CLIENT_MESSAGE_BYTES = 4 * 1024;

// Close codes: 1008 is "policy violation" in RFC 6455.
const CLOSE_POLICY_VIOLATION = 1008;

// sessionCode -> Set<WebSocket>
const subscribers = new Map();

function subscribe(sessionCode, socket) {
  if (!subscribers.has(sessionCode)) subscribers.set(sessionCode, new Set());
  subscribers.get(sessionCode).add(socket);
}

function unsubscribe(sessionCode, socket) {
  const sockets = subscribers.get(sessionCode);
  if (!sockets) return;
  sockets.delete(socket);
  if (sockets.size === 0) subscribers.delete(sessionCode);
}

function broadcast(sessionCode, message) {
  const sockets = subscribers.get(sessionCode);
  if (!sockets || sockets.size === 0) return;

  const payload = JSON.stringify(message);
  for (const socket of sockets) {
    if (socket.readyState !== socket.OPEN) continue;
    try {
      socket.send(payload);
    } catch (err) {
      console.warn(`ws: failed to push ${message.type} to a subscriber: ${err.message}`);
    }
  }
}

/**
 * Notifies every portal subscribed to `sessionCode` about a newly saved photo.
 * @param {string} sessionCode
 * @param {{id: string, createdAt: string}} photo
 */
function broadcastPhoto(sessionCode, photo) {
  broadcast(sessionCode, { type: 'photo', id: photo.id, createdAt: photo.createdAt, hidden: false });
}

function broadcastPhotoUpdated(sessionCode, { id, hidden }) {
  broadcast(sessionCode, { type: 'photo-updated', id, hidden: Boolean(hidden) });
}

function broadcastPhotoDeleted(sessionCode, id) {
  broadcast(sessionCode, { type: 'photo-deleted', id });
}

function broadcastSpotlight(sessionCode, id) {
  broadcast(sessionCode, { type: 'spotlight', id: id || null });
}

// Kiosks subscribe too, so operator settings changed on one kiosk apply to
// every kiosk of the session straight away.
function broadcastSettings(sessionCode, settings) {
  broadcast(sessionCode, { type: 'settings', settings });
}

/**
 * Attaches the portal WebSocket endpoint to an existing HTTP/HTTPS server.
 * @param {import('http').Server} server
 * @param {{isValidSessionCode: (code: string) => boolean}} options
 */
function attachRealtime(server, { isValidSessionCode }) {
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
  });

  wss.on('connection', (socket) => {
    socket.isAlive = true;
    socket.sessionCode = null;

    const authTimer = setTimeout(() => {
      if (!socket.sessionCode) {
        socket.close(CLOSE_POLICY_VIOLATION, 'Subscribe timeout');
      }
    }, AUTH_TIMEOUT_MS);

    socket.on('pong', () => {
      socket.isAlive = true;
    });

    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        socket.close(CLOSE_POLICY_VIOLATION, 'Malformed message');
        return;
      }

      if (!message || message.type !== 'subscribe') {
        // Nothing else is part of the protocol; ignore stray frames from an
        // already-subscribed client rather than dropping a healthy socket.
        if (!socket.sessionCode) socket.close(CLOSE_POLICY_VIOLATION, 'Expected subscribe');
        return;
      }

      const sessionCode = typeof message.sessionCode === 'string' ? message.sessionCode.trim() : '';
      if (!sessionCode || !isValidSessionCode(sessionCode)) {
        console.warn('ws: subscribe rejected — invalid session code');
        socket.close(CLOSE_POLICY_VIOLATION, 'Invalid session code');
        return;
      }

      if (socket.sessionCode && socket.sessionCode !== sessionCode) {
        unsubscribe(socket.sessionCode, socket);
      }
      socket.sessionCode = sessionCode;
      clearTimeout(authTimer);
      subscribe(sessionCode, socket);
      socket.send(JSON.stringify({ type: 'subscribed' }));
    });

    socket.on('close', () => {
      clearTimeout(authTimer);
      if (socket.sessionCode) unsubscribe(socket.sessionCode, socket);
    });

    socket.on('error', (err) => {
      console.warn(`ws: socket error: ${err.message}`);
    });
  });

  // Drop sockets that stopped responding (laptop lid closed, proxy dropped the
  // connection without a close frame, ...) so subscriber sets don't grow stale.
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (socket.isAlive === false) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  wss.on('close', () => clearInterval(heartbeat));

  return wss;
}

module.exports = { attachRealtime, broadcastPhoto, broadcastPhotoUpdated, broadcastPhotoDeleted, broadcastSettings, broadcastSpotlight };
