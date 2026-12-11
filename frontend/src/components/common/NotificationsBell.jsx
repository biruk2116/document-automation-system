import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { notificationService } from '../../services/notificationService';
import { useToast } from '../../hooks/useToast';
import { useAuth } from '../../hooks/useAuth';
import { resolveNotificationDestination } from '../../utils/notificationNavigation';
import { connectAuthenticatedSse } from '../../utils/sseClient';

const LABELS = {
  request_alert: 'Document Request Alert',
  awaiting_your_signature: 'Awaiting your signature',
  your_document_approved: 'Your document was approved',
  your_document_rejected: 'Your document was rejected',
  ownership_rejected_notify: 'Recipient rejected your document',
  delivery_confirmed_notify: 'Recipient confirmed ownership',
  recipient_response_notify: 'Recipient submitted a response',
  recipient_signed_notify: 'Recipient signed your document',
  document_delivered_notify: 'New document delivered for review',
  delivery_initiated_notify: 'Document delivered to recipient',
  password_reset_requested_notify: 'Password reset link sent to your email',
  password_reset_completed_notify: 'Your password was successfully updated',
};

function BellIcon({ ringing }) {
  return (
    <svg
      className={`notif-bell-icon${ringing ? ' notif-bell-icon-ring' : ''}`}
      width="21"
      height="21"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M12 2.75c-.55 0-1 .45-1 1v.78C7.86 5.16 5.75 7.9 5.75 11.1v3.44c0 .5-.18.98-.51 1.36l-1.13 1.28c-.92 1.04-.18 2.67 1.21 2.67h13.36c1.39 0 2.13-1.63 1.21-2.67l-1.13-1.28a2.05 2.05 0 0 1-.51-1.36V11.1c0-3.2-2.11-5.94-5.25-6.57v-.78c0-.55-.45-1-1-1Z"
        fill="currentColor"
        fillOpacity="0.1"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M9.15 20c.32 1.1 1.36 1.9 2.6 1.9s2.28-.8 2.6-1.9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function labelFor(n, currentUserId) {
  if (n.notification_type === 'your_document_rejected' && n.generated_by !== currentUserId) {
    return 'A document was rejected';
  }
  return LABELS[n.notification_type] || (n.request_number ? `Request ${n.request_number}` : 'Notification');
}

export default function NotificationsBell() {
  const { showToast } = useToast();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [notifications, setNotifications] = useState([]);
  const [open, setOpen] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const wrapRef = useRef(null);

  const unreadNotifications = notifications.filter((n) => !n.is_read);
  const unreadCount = unreadNotifications.length;
  const isAdminOrGen = ['super_admin', 'system_admin', 'generator'].includes(user?.role);

  const load = () => {
    notificationService.getAll()
      .then((res) => {
        if (Array.isArray(res.data)) {
          setNotifications(res.data);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    load();
    const interval = setInterval(load, 15000);
    const onFocus = () => load();
    const onRefresh = () => load();
    window.addEventListener('focus', onFocus);
    window.addEventListener('notification:refresh', onRefresh);

    const closeSse = user
      ? connectAuthenticatedSse('/notifications/stream', {
          onEvent: (eventName) => {
            if (eventName === 'notification_created' || eventName === 'request_progress') {
              load();
            }
          },
          onOpen: () => load(),
        })
      : null;

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('notification:refresh', onRefresh);
      if (closeSse) closeSse();
    };
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const persistNotificationRead = async (n) => {
    if (n.notification_type === 'request_alert') {
      await notificationService.markReadById(n.id);
    } else {
      await notificationService.markRead(n.notification_type, n.id);
    }
  };

  const handleDismissNotification = async (e, n) => {
    e.stopPropagation();
    // Optimistic removal from state
    setNotifications((prev) =>
      prev.filter((item) => !(item.id === n.id && item.notification_type === n.notification_type))
    );
    try {
      if (n.notification_type === 'request_alert') {
        await notificationService.dismissById(n.id);
      } else {
        await notificationService.dismiss(n.notification_type, n.id);
      }
    } catch {
      // Non-fatal
    }
  };

  const handleMarkAsRead = async (e, n) => {
    e.stopPropagation();
    try {
      await persistNotificationRead(n);
      setNotifications((prev) =>
        prev.map((item) =>
          item.id === n.id && item.notification_type === n.notification_type
            ? { ...item, is_read: true }
            : item
        )
      );
    } catch {
      showToast('Could not mark notification as read.', 'error');
    }
  };

  const handleMarkAllAsRead = async () => {
    setMarkingAll(true);
    try {
      const derivedKeys = unreadNotifications
        .filter((n) => n.notification_type !== 'request_alert')
        .map((n) => n.notification_key || `${n.notification_type}-${n.id}`);
      await notificationService.markAllRead(derivedKeys);
      setNotifications((prev) => prev.map((item) => ({ ...item, is_read: true })));
      showToast('All notifications marked as read.', 'success');
    } catch (err) {
      showToast('Could not mark all as read.', 'error');
    } finally {
      setMarkingAll(false);
    }
  };

  const handleOpenNotification = async (n) => {
    try {
      const dest = resolveNotificationDestination(n, user);

      if (dest.unavailable) {
        setOpen(false);
        showToast(dest.reason || 'This resource is no longer available.', 'warning');
        return;
      }

      if (!dest.authorized) {
        setOpen(false);
        showToast(dest.reason || 'You do not have permission to open this notification.', 'error');
        return;
      }

      setOpen(false);

      if (dest.url) {
        navigate(dest.url);
      }

      // Mark as READ persistently only AFTER navigation/handling succeeded
      if (!n.is_read) {
        try {
          await persistNotificationRead(n);
          setNotifications((prev) =>
            prev.map((item) =>
              item.id === n.id && item.notification_type === n.notification_type
                ? { ...item, is_read: true }
                : item
            )
          );
        } catch {
          // Retry silently without breaking navigation
        }
      }
    } catch (error) {
      console.error('Error handling notification click:', error);
      showToast('Unable to open notification. Please try again.', 'error');
    }
  };

  return (
    <div className="notif-bell-wrap" ref={wrapRef} style={{ position: 'relative' }}>
      <button
        type="button"
        className="notif-bell-btn"
        onClick={() => setOpen((o) => !o)}
        title="Notifications"
        aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
      >
        <BellIcon ringing={unreadCount > 0} />
        {unreadCount > 0 && <span className="notif-badge">{unreadCount}</span>}
      </button>

      {open && (
        <div
          className="notif-dropdown"
          style={{
            position: 'absolute',
            right: 0,
            top: 'calc(100% + 4px)',
            width: 300,
            maxWidth: 'calc(100vw - 24px)',
            maxHeight: 320,
            overflowY: 'auto',
            background: 'var(--bg-primary, #ffffff)',
            borderRadius: 10,
            boxShadow: '0 8px 20px -4px rgba(0, 0, 0, 0.16), 0 4px 8px -4px rgba(0, 0, 0, 0.08)',
            border: '1px solid var(--border-color, #e2e8f0)',
            zIndex: 1200,
            padding: 0,
          }}
        >
          {/* Header */}
          <div style={{
            padding: '8px 12px',
            borderBottom: '1px solid var(--border-color, #e2e8f0)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            background: 'var(--bg-secondary, #f8fafc)',
            borderTopLeftRadius: 10,
            borderTopRightRadius: 10,
          }}>
            <div style={{ fontWeight: 700, fontSize: '0.8rem', color: 'var(--text-primary, #0f172a)' }}>
              Notifications {unreadCount > 0 && `(${unreadCount} unread)`}
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAllAsRead}
                disabled={markingAll}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'var(--primary, #2563eb)',
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  padding: 0,
                }}
              >
                {markingAll ? 'Marking…' : 'Mark all as read'}
              </button>
            )}
          </div>

          {/* List items */}
          {unreadNotifications.length === 0 ? (
            <div style={{ padding: '18px 12px', textAlign: 'center', color: 'var(--text-secondary, #64748b)', fontSize: '0.8rem' }}>
              No new notifications.
            </div>
          ) : (
            unreadNotifications.map((n) => (
              <div
                key={`${n.notification_type}-${n.id}`}
                onClick={() => handleOpenNotification(n)}
                style={{
                  padding: '8px 12px',
                  borderBottom: '1px solid var(--border-color, #f1f5f9)',
                  cursor: 'pointer',
                  transition: 'background 0.15s ease',
                  background: 'var(--bg-primary, #ffffff)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                  textAlign: 'left',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--bg-secondary, #f8fafc)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--bg-primary, #ffffff)'; }}
              >
                {/* Top line: Sender and Status dot + Dismiss X Button */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-primary, #0f172a)', minWidth: 0 }}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#2563eb', display: 'inline-block', flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {n.sender_name ? `From: ${n.sender_name}` : labelFor(n, user?.id)}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    <span style={{ fontSize: '0.68rem', color: 'var(--text-secondary, #94a3b8)' }}>
                      {new Date(n.timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => handleDismissNotification(e, n)}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: 'var(--text-secondary, #94a3b8)',
                        cursor: 'pointer',
                        padding: '1px 3px',
                        fontSize: '0.76rem',
                        lineHeight: 1,
                        borderRadius: 4,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        transition: 'color 0.15s ease',
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.color = '#ef4444'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-secondary, #94a3b8)'; }}
                      title="Dismiss notification permanently"
                      aria-label="Dismiss notification"
                    >
                      ✕
                    </button>
                  </div>
                </div>

                {/* Clean, concise notification item (Do not display request details inside dropdown) */}
                {n.notification_type === 'request_alert' ? (
                  <div>
                    <div style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--text-primary, #0f172a)', lineHeight: 1.3 }}>
                      New Document Request: <span style={{ color: 'var(--primary, #2563eb)' }}>{n.document_type || 'Official Document'}</span>
                      {n.request_number && <span style={{ fontFamily: 'monospace', marginLeft: 4, fontWeight: 700 }}>({n.request_number})</span>}
                    </div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary, #64748b)', marginTop: 1 }}>
                      Submitted by {n.requester_name || n.sender_name || 'Recipient'}
                    </div>
                  </div>
                ) : (
                  <>
                    {(n.request_title || n.request_number || n.doc_uuid) && (
                      <div style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--primary, #2563eb)', lineHeight: 1.3 }}>
                        {n.request_title ? `${n.request_title} ` : ''}
                        {n.request_number ? `(${n.request_number})` : (n.doc_uuid || '')}
                      </div>
                    )}
                    <div style={{ fontSize: '0.73rem', color: 'var(--text-secondary, #475569)', lineHeight: 1.3 }}>
                      {n.message || (n.notification_type === 'your_document_rejected' ? 'Your generated document was rejected.' : 'You have a document awaiting your action.')}
                    </div>
                  </>
                )}

                {/* Bottom navigation link and Mark as read (NO decision buttons) */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 }}>
                  <span style={{ fontSize: '0.7rem', color: 'var(--primary, #2563eb)', fontWeight: 600 }}>
                    → {n.notification_type === 'request_alert' ? (isAdminOrGen ? 'Review Request in Full Page' : 'Track Request in Full Page') : 'Open'}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => handleMarkAsRead(e, n)}
                    style={{
                      padding: '1px 6px',
                      fontSize: '0.68rem',
                      borderRadius: 4,
                      border: '1px solid var(--border-color, #cbd5e1)',
                      background: 'var(--bg-secondary, #f1f5f9)',
                      color: 'var(--text-secondary, #475569)',
                      cursor: 'pointer',
                      fontWeight: 600,
                      lineHeight: 1.4,
                    }}
                    title="Mark this notification as read"
                  >
                    ✓ Mark read
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
