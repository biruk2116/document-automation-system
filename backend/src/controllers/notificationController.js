const fs = require('fs');
const jwt = require('jsonwebtoken');
const { pool } = require('../config/db');
const { subscribeUserStream } = require('../utils/realtimeEvents');

const JWT_SECRET = process.env.JWT_SECRET || 'insecure_dev_fallback_secret';

/**
 * GET /api/notifications
 * FR-022 required "in-app notification" alongside email — this derives a feed
 * from the existing audit_logs table rather than adding a new notifications
 * table, since the audit trail already captures every event we need to surface.
 *
 * Returns:
 *  - as an approver: documents awaiting your signature
 *  - as a generator: your documents that were approved/rejected
 */
async function getNotifications(req, res) {
  try {
    // PostgreSQL JSON extraction: use ->> for text, ::jsonb for casting
    // Approver notifications: documents awaiting signature
    const [approverEvents] = await pool.query(
      `SELECT COALESCE(al.id, sr.id) AS id,
              COALESCE(al.timestamp, sr.created_at) AS timestamp,
              COALESCE(al.action::text, 'SIGN') AS action,
              al.action_details,
              gd.doc_uuid,
              gd.id AS doc_id,
              gd.file_path,
              sr.id AS signature_request_id,
              'awaiting_your_signature' AS notification_type
       FROM signature_requests sr
       JOIN generated_docs gd ON gd.id = sr.doc_id
       LEFT JOIN audit_logs al
         ON al.action::text = 'SIGN'
        AND al.action_details->>'event' = 'initiated'
        AND (al.action_details->>'signatureRequestId' = sr.id::text OR al.doc_id = sr.doc_id)
       WHERE sr.approver_id = $1
         AND sr.status = 'pending'
         AND gd.deleted_at IS NULL
       ORDER BY sr.created_at DESC
       LIMIT 20`,
      [req.user.id]
    );

    // Document notifications: approvals to generator, rejections strictly to chosen recipient(s)
    const [generatorEvents] = await pool.query(
      `SELECT al.id, al.timestamp, al.action, al.action_details, gd.doc_uuid, gd.id AS doc_id,
              gd.file_path, gd.generated_by, NULL AS signature_request_id,
              CASE WHEN al.action::text = 'REJECT' THEN 'your_document_rejected' ELSE 'your_document_approved' END AS notification_type
       FROM audit_logs al
       JOIN generated_docs gd ON gd.id = al.doc_id
       JOIN users gen ON gen.id = gd.generated_by
       WHERE (al.action::text = 'REJECT' OR (al.action::text = 'SIGN' AND al.action_details->>'event' = 'approved'))
         AND gd.deleted_at IS NULL
         AND (
           (al.action::text = 'SIGN' AND gd.generated_by = $1)
           OR (
             al.action::text = 'REJECT'
             AND (
               (al.action_details->'recipientIds' IS NOT NULL AND (al.action_details->'recipientIds')::jsonb @> jsonb_build_array($1::int))
               OR (gd.metadata->'rejection'->'recipientIds' IS NOT NULL AND (gd.metadata->'rejection'->'recipientIds')::jsonb @> jsonb_build_array($1::int))
               OR (al.action_details->'recipientRoles' IS NOT NULL AND (al.action_details->'recipientRoles')::jsonb @> jsonb_build_array($2::text))
               OR (gd.metadata->'rejection'->'recipientRoles' IS NOT NULL AND (gd.metadata->'rejection'->'recipientRoles')::jsonb @> jsonb_build_array($2::text))
               OR (
                 (al.action_details->'recipientIds' IS NULL OR jsonb_array_length((al.action_details->'recipientIds')::jsonb) = 0)
                 AND (gd.metadata->'rejection' IS NULL OR gd.metadata->'rejection'->'recipientIds' IS NULL)
                 AND gd.generated_by = $1
               )
             )
           )
         )
       ORDER BY al.timestamp DESC
       LIMIT 20`,
      [req.user.id, req.user.role]
    );

    // Ownership-rejection notifications for the Generator
    const [ownershipRejectedEvents] = await pool.query(
      `SELECT al.id, al.timestamp, al.action, al.action_details,
              gd.doc_uuid, gd.id AS doc_id, gd.file_path, gd.generated_by,
              NULL AS signature_request_id,
              'ownership_rejected_notify' AS notification_type
       FROM audit_logs al
       JOIN generated_docs gd ON gd.id = al.doc_id
       WHERE al.action::text = 'OWNERSHIP_REJECT'
         AND gd.generated_by = $1
         AND gd.deleted_at IS NULL
       ORDER BY al.timestamp DESC
       LIMIT 20`,
      [req.user.id]
    );

    // Ownership-confirmed (OWN button) notifications for the Generator
    const [ownedEvents] = await pool.query(
      `SELECT al.id, al.timestamp, al.action, al.action_details,
              gd.doc_uuid, gd.id AS doc_id, gd.file_path, gd.generated_by,
              NULL AS signature_request_id,
              'delivery_confirmed_notify' AS notification_type
       FROM audit_logs al
       JOIN generated_docs gd ON gd.id = al.doc_id
       WHERE al.action::text = 'OWNERSHIP_CONFIRM'
         AND gd.generated_by = $1
         AND gd.deleted_at IS NULL
       ORDER BY al.timestamp DESC
       LIMIT 20`,
      [req.user.id]
    );

    // Recipient response notifications for the Generator
    const [responseEvents] = await pool.query(
      `SELECT al.id, al.timestamp, al.action, al.action_details,
              gd.doc_uuid, gd.id AS doc_id, gd.file_path, gd.generated_by,
              NULL AS signature_request_id,
              'recipient_response_notify' AS notification_type
       FROM audit_logs al
       JOIN generated_docs gd ON gd.id = al.doc_id
       WHERE al.action::text = 'WORKFLOW_RESPONSE'
         AND gd.generated_by = $1
         AND gd.deleted_at IS NULL
       ORDER BY al.timestamp DESC
       LIMIT 20`,
      [req.user.id]
    );

    // Recipient signed notifications for the Generator
    const [recipientSignedEvents] = await pool.query(
      `SELECT al.id, al.timestamp, al.action, al.action_details,
              gd.doc_uuid, gd.id AS doc_id, gd.file_path, gd.generated_by,
              NULL AS signature_request_id,
              'recipient_signed_notify' AS notification_type
       FROM audit_logs al
       JOIN generated_docs gd ON gd.id = al.doc_id
       WHERE (al.action::text = 'RECIPIENT_SIGN' OR (al.action::text = 'SIGN' AND al.action_details->>'event' = 'workflow_signature_embedded'))
         AND gd.generated_by = $1
         AND gd.deleted_at IS NULL
       ORDER BY al.timestamp DESC
       LIMIT 20`,
      [req.user.id]
    );

    // Delivered document notifications for the Recipient
    let recipientDeliveryEvents = [];
    if (req.user.email) {
      const [delEvents] = await pool.query(
        `SELECT al.id, al.timestamp, al.action, al.action_details,
                gd.doc_uuid, gd.id AS doc_id, gd.file_path, gd.generated_by,
                NULL AS signature_request_id,
                'document_delivered_notify' AS notification_type
         FROM audit_logs al
         JOIN generated_docs gd ON gd.id = al.doc_id
         WHERE al.action::text = 'SECURE_DELIVER'
           AND (
             LOWER(gd.recipient_email) = LOWER($1)
             OR LOWER(CAST(al.action_details->>'recipientEmail' AS TEXT)) = LOWER($1)
           )
           AND gd.deleted_at IS NULL
         ORDER BY al.timestamp DESC
         LIMIT 20`,
        [req.user.email]
      );
      recipientDeliveryEvents = delEvents || [];
    }

    // Delivery initiated notifications for the Generator
    const [deliveryInitiatedEvents] = await pool.query(
      `SELECT al.id, al.timestamp, al.action, al.action_details,
              gd.doc_uuid, gd.id AS doc_id, gd.file_path, gd.generated_by,
              NULL AS signature_request_id,
              'delivery_initiated_notify' AS notification_type
       FROM audit_logs al
       JOIN generated_docs gd ON gd.id = al.doc_id
       WHERE al.action::text = 'SECURE_DELIVER'
         AND gd.generated_by = $1
         AND al.action_details->>'event' = 'delivery_initiated_notify'
         AND gd.deleted_at IS NULL
       ORDER BY al.timestamp DESC
       LIMIT 20`,
      [req.user.id]
    );

    // Password reset request / completion system notifications for the user
    const [passwordEvents] = await pool.query(
      `SELECT al.id, al.timestamp, al.action, al.action_details,
              NULL AS doc_uuid, NULL AS doc_id, NULL AS file_path, NULL AS generated_by,
              NULL AS signature_request_id,
              CASE WHEN al.action::text = 'PASSWORD_RESET_REQUEST' THEN 'password_reset_requested_notify' ELSE 'password_reset_completed_notify' END AS notification_type
       FROM audit_logs al
       WHERE al.action::text IN ('PASSWORD_RESET_REQUEST', 'PASSWORD_RESET_COMPLETE')
         AND al.user_id = $1
       ORDER BY al.timestamp DESC
       LIMIT 10`,
      [req.user.id]
    );

    const combined = [
      ...approverEvents,
      ...generatorEvents,
      ...ownershipRejectedEvents,
      ...ownedEvents,
      ...responseEvents,
      ...recipientSignedEvents,
      ...recipientDeliveryEvents,
      ...deliveryInitiatedEvents,
      ...passwordEvents,
    ]
      .map(({ file_path, ...rest }) => rest) // never leak the on-disk path to the client
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, 30);

    // Attach "seen" state: notification_reads is keyed by `${notification_type}-${id}`,
    // the same key the bell dropdown already uses as its React list key — a document
    // is only marked read once the user actually opens it in the in-app viewer
    // (see markNotificationRead), so the badge count only drops for things really seen.
    // Defensive: ensureSchema() (server.js, on boot) creates this table automatically,
    // Defensive: ensureSchema() (server.js, on boot) creates this table automatically,
    // but if it's still missing for any reason (e.g. a DB user without CREATE rights),
    // fall back to "nothing read yet" instead of 500ing the whole notifications feed.
    let readKeys = new Set();
    let dismissedKeys = new Set();
    try {
      const [readRows] = await pool.query(
        'SELECT notification_key FROM notification_reads WHERE user_id = $1',
        [req.user.id]
      );
      readKeys = new Set(readRows.map((r) => r.notification_key));
    } catch (readErr) {
      if (readErr.code !== '42P01') throw readErr; // PostgreSQL: undefined_table
      console.warn('[notifications] notification_reads table missing — restart the server to auto-create it, or run migrations.');
    }

    try {
      const [dismissRows] = await pool.query(
        'SELECT notification_key FROM notification_dismissals WHERE user_id = $1',
        [req.user.id]
      );
      dismissedKeys = new Set((dismissRows || []).map((r) => r.notification_key));
    } catch (dismissErr) {
      // Non-fatal if table not yet migrated
    }

    const withReadState = combined
      .filter((n) => !dismissedKeys.has(`${n.notification_type}-${n.id}`) && !dismissedKeys.has(String(n.id)))
      .map((n) => {
      let notifyToken = null;
      let targetUrl = null;

      const isAdminOrGen = ['super_admin', 'system_admin', 'generator'].includes(req.user.role);
      const isRecip = ['recipient', 'user'].includes(req.user.role);

      if (n.notification_type === 'your_document_rejected') {
        if (req.user.role === 'super_admin' || req.user.role === 'system_admin') {
          targetUrl = `/templates/correct/${encodeURIComponent(n.doc_id)}`;
        } else if (n.doc_id && isAdminOrGen) {
          targetUrl = `/document-tracking?doc=${encodeURIComponent(n.doc_id)}&action=view_rejection`;
        }
      } else if (n.notification_type === 'your_document_approved') {
        if (n.doc_id && (isAdminOrGen || req.user.role === 'approver')) {
          notifyToken = jwt.sign(
            { docId: n.doc_id, purpose: 'doc_notify_view', inApp: true },
            JWT_SECRET,
            { expiresIn: '72h' }
          );
          targetUrl = `/document-view/${encodeURIComponent(notifyToken)}`;
        } else if (isRecip) {
          targetUrl = '/my-requests';
        }
      } else if (n.notification_type === 'awaiting_your_signature') {
        const reqId = n.signature_request_id || n.id;
        targetUrl = `/approvals?open=${encodeURIComponent(reqId)}`;
      } else if (n.notification_type === 'recipient_response_notify' || n.notification_type === 'recipient_signed_notify' || n.notification_type === 'delivery_confirmed_notify') {
        if (n.doc_id) {
          targetUrl = `/workflow-result?doc=${encodeURIComponent(n.doc_id)}`;
        }
      } else if (n.notification_type === 'ownership_rejected_notify') {
        let reviewToken = null;
        try {
          const details = typeof n.action_details === 'string' ? JSON.parse(n.action_details) : n.action_details;
          reviewToken = details?.reviewToken || null;
        } catch {}
        if (req.user.role === 'super_admin' || req.user.role === 'system_admin') {
          targetUrl = `/templates/correct/${encodeURIComponent(n.doc_id)}`;
        } else if (reviewToken) {
          targetUrl = `/rejection-review/${encodeURIComponent(reviewToken)}`;
        } else if (n.doc_id) {
          targetUrl = `/document-tracking?doc=${encodeURIComponent(n.doc_id)}&action=view_rejection`;
        }
      } else if (n.notification_type === 'document_delivered_notify') {
        let delToken = null;
        try {
          const details = typeof n.action_details === 'string' ? JSON.parse(n.action_details) : n.action_details;
          delToken = details?.deliveryToken || null;
        } catch {}
        if (delToken) {
          targetUrl = `/deliver/${encodeURIComponent(delToken)}`;
        } else if (isRecip) {
          targetUrl = '/my-requests';
        } else if (n.doc_id) {
          targetUrl = `/document-tracking?doc=${encodeURIComponent(n.doc_id)}`;
        }
      } else if (n.doc_id && (isAdminOrGen || req.user.role === 'approver')) {
        targetUrl = `/document-tracking?doc=${encodeURIComponent(n.doc_id)}`;
      }

      return {
        ...n,
        notification_key: `${n.notification_type}-${n.id}`,
        notify_token: notifyToken,
        target_url: targetUrl,
        is_read: readKeys.has(`${n.notification_type}-${n.id}`),
      };
    });

    // Direct in-app alerts from notifications table (Super Admin <-> Generator <-> User)
    let directNotifications = [];
    try {
      const [notifRows] = await pool.query(
        `SELECT 
           n.id,
           n.user_id,
           n.message,
           n.request_id,
           n.sender_id,
           n.link AS target_url,
           n.is_read,
           n.created_at AS timestamp,
           'request_alert' AS notification_type,
           COALESCE(dr.requester_name, u_sender.full_name) AS requester_name,
           u_sender.full_name AS sender_name,
           u_sender.email AS sender_email,
           dr.request_number,
           dr.employee_id,
           dr.document_type,
           dr.purpose AS description,
           dr.purpose AS request_title
         FROM notifications n
         LEFT JOIN users u_sender ON u_sender.id = n.sender_id
         LEFT JOIN document_requests dr ON dr.id = n.request_id
         WHERE n.user_id = $1
           AND (n.is_dismissed IS FALSE OR n.is_dismissed IS NULL)
           AND (dr.deleted_at IS NULL OR n.request_id IS NULL)
         ORDER BY n.created_at DESC
         LIMIT 30`,
        [req.user.id]
      );
      directNotifications = (notifRows || [])
        .filter((row) => (
          !dismissedKeys.has(`request_alert-${row.id}`) &&
          !dismissedKeys.has(`notification-${row.id}`) &&
          !dismissedKeys.has(String(row.id))
        ))
        .map((row) => {
          const isAdminOrGen = ['super_admin', 'system_admin', 'generator'].includes(req.user.role);
          const isRecip = ['recipient', 'user'].includes(req.user.role);
          let resolvedLink = row.target_url || null;
          if (row.request_id) {
            if (isAdminOrGen) resolvedLink = `/admin/document-requests/${row.request_id}`;
            else if (isRecip) resolvedLink = `/my-requests/${row.request_id}`;
          } else if (resolvedLink && resolvedLink.includes('/admin/document-requests?request=')) {
            const reqIdPart = resolvedLink.split('?request=')[1]?.split('&')[0];
            if (reqIdPart) {
              resolvedLink = isRecip ? `/my-requests/${reqIdPart}` : `/admin/document-requests/${reqIdPart}`;
            }
          }
          return {
            ...row,
            notification_key: `request_alert-${row.id}`,
            target_url: resolvedLink,
            is_read: Boolean(row.is_read) || readKeys.has(`request_alert-${row.id}`) || readKeys.has(`notification-${row.id}`),
          };
        });
    } catch (notifErr) {
      console.warn('[notifications] direct notifications table fetch fallback:', notifErr.message);
    }

    const allMerged = [
      ...directNotifications,
      ...withReadState,
    ]
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, 30);

    return res.status(200).json({ success: true, message: 'Notifications fetched.', data: allMerged });
  } catch (err) {
    console.error('[notifications] fetch error:', err);
    console.error('[notifications] error stack:', err.stack);
    return res.status(500).json({ success: false, message: 'Failed to fetch notifications.' });
  }
}

/**
 * POST /api/notifications/:id/dismiss or POST /api/notifications/:type/:id/dismiss
 * Permanently dismisses a notification for the authenticated user across page reloads.
 * Preserves the notification record in the database for auditing and history.
 */
async function dismissNotification(req, res) {
  const { type, id } = req.params;
  const targetId = id || type;
  const numId = parseInt(targetId, 10);
  const notificationKey = type && id ? `${type}-${id}` : `notification-${targetId}`;

  try {
    if (!isNaN(numId)) {
      await pool.query(
        'UPDATE notifications SET is_dismissed = TRUE, dismissed_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2',
        [numId, req.user.id]
      ).catch(() => {});
    }

    await pool.query(
      'INSERT INTO notification_dismissals (user_id, notification_key) VALUES ($1, $2) ON CONFLICT (user_id, notification_key) DO NOTHING',
      [req.user.id, notificationKey]
    ).catch(() => {});

    if (!isNaN(numId)) {
      await pool.query(
        'INSERT INTO notification_dismissals (user_id, notification_key) VALUES ($1, $2) ON CONFLICT (user_id, notification_key) DO NOTHING',
        [req.user.id, `request_alert-${numId}`]
      ).catch(() => {});
      await pool.query(
        'INSERT INTO notification_dismissals (user_id, notification_key) VALUES ($1, $2) ON CONFLICT (user_id, notification_key) DO NOTHING',
        [req.user.id, `notification-${numId}`]
      ).catch(() => {});
    }

    return res.status(200).json({ success: true, message: 'Notification dismissed permanently.' });
  } catch (err) {
    console.error('[notifications] dismiss error:', err);
    return res.status(500).json({ success: false, message: 'Failed to dismiss notification.' });
  }
}

/**
 * POST /api/notifications/:id/read or POST /api/notifications/:type/:id/read
 * Marks one notification as seen in notifications table and notification_reads.
 */
async function markNotificationRead(req, res) {
  const { type, id } = req.params;
  const targetId = id || type;
  const numId = parseInt(targetId, 10);
  const hasExplicitType = Boolean(type && id);
  const notificationKey = hasExplicitType ? `${type}-${id}` : `notification-${targetId}`;

  try {
    // Only update direct `notifications` rows when targeting a direct request_alert or un-typed ID
    if (!isNaN(numId) && (!hasExplicitType || type === 'request_alert' || type === 'notification')) {
      await pool.query(
        'UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2',
        [numId, req.user.id]
      ).catch(() => {});
    }

    await pool.query(
      'INSERT INTO notification_reads (user_id, notification_key) VALUES ($1, $2) ON CONFLICT (user_id, notification_key) DO NOTHING',
      [req.user.id, notificationKey]
    ).catch(() => {});

    return res.status(200).json({ success: true, message: 'Notification marked as read.', notificationKey });
  } catch (err) {
    console.error('[notifications] markRead error:', err);
    return res.status(500).json({ success: false, message: 'Failed to mark notification as read.' });
  }
}

/**
 * POST /api/notifications/mark-all-read
 * Marks all direct and derived notifications for this user as read persistently.
 */
async function markAllNotificationsRead(req, res) {
  try {
    await pool.query('UPDATE notifications SET is_read = TRUE WHERE user_id = $1', [req.user.id]);
    const keys = Array.isArray(req.body?.keys) ? req.body.keys : [];
    for (const k of keys) {
      if (typeof k === 'string' && k.trim()) {
        await pool.query(
          'INSERT INTO notification_reads (user_id, notification_key) VALUES ($1, $2) ON CONFLICT (user_id, notification_key) DO NOTHING',
          [req.user.id, k.trim().slice(0, 80)]
        ).catch(() => {});
      }
    }
    return res.status(200).json({ success: true, message: 'All notifications marked as read.' });
  } catch (err) {
    console.error('[notifications] markAllRead error:', err);
    return res.status(500).json({ success: false, message: 'Failed to mark notifications as read.' });
  }
}

/**
 * GET /api/notifications/stream
 * Authenticated SSE stream pushing notification refresh events for req.user.id.
 */
function streamNotifications(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  subscribeUserStream(req.user.id, res);
}

module.exports = {
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  dismissNotification,
  streamNotifications,
};
