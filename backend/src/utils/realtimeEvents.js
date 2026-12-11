/**
 * Per-User Server-Sent Events (SSE) Real-Time Event Bus
 *
 * Security & Isolation:
 *   - Subscribers are keyed strictly by authenticated req.user.id.
 *   - Events for a document request or notification are emitted ONLY to the
 *     authorized target userId(s), never broadcast globally.
 */
'use strict';

const clientsByUser = new Map(); // userId (string) -> Set<res>
const HEARTBEAT_MS = 25000;

function writeSseEvent(res, eventName, data) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function subscribeUserStream(userId, res) {
  const key = String(userId);
  if (!clientsByUser.has(key)) {
    clientsByUser.set(key, new Set());
  }
  const set = clientsByUser.get(key);
  set.add(res);

  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(heartbeat);
      set.delete(res);
      return;
    }
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(heartbeat);
      set.delete(res);
    }
  }, HEARTBEAT_MS);

  const cleanup = () => {
    clearInterval(heartbeat);
    set.delete(res);
    if (set.size === 0) {
      clientsByUser.delete(key);
    }
  };

  res.on('close', cleanup);
  res.on('error', cleanup);

  writeSseEvent(res, 'connected', {
    ok: true,
    userId: Number(userId) || userId,
    timestamp: new Date().toISOString(),
  });

  return cleanup;
}

function publishToUser(userId, eventName, payload) {
  if (!userId) return 0;
  const set = clientsByUser.get(String(userId));
  if (!set || set.size === 0) return 0;

  let deliveredCount = 0;
  for (const res of Array.from(set)) {
    const ok = writeSseEvent(res, eventName, payload);
    if (ok) {
      deliveredCount++;
    } else {
      set.delete(res);
    }
  }
  if (set.size === 0) {
    clientsByUser.delete(String(userId));
  }
  return deliveredCount;
}

function publishRecipientProgress(userId, payload) {
  return publishToUser(userId, 'request_progress', payload);
}

function publishNotificationEvent(userId, payload) {
  return publishToUser(userId, 'notification_created', payload);
}

function getActiveSubscriberCount(userId = null) {
  if (userId !== null && userId !== undefined) {
    return clientsByUser.get(String(userId))?.size || 0;
  }
  let total = 0;
  for (const set of clientsByUser.values()) {
    total += set.size;
  }
  return total;
}

module.exports = {
  subscribeUserStream,
  publishToUser,
  publishRecipientProgress,
  publishNotificationEvent,
  getActiveSubscriberCount,
};
