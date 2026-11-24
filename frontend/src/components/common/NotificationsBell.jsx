import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { notificationService } from '../../services/notificationService';
import { useToast } from '../../hooks/useToast';
import { useAuth } from '../../hooks/useAuth';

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
    // Real-time polling every 8-10 seconds
    const interval = setInterval(load, 8000);
    const onFocus = () => load();
    const onRefresh = () => load();
    window.addEventListener('focus', onFocus);
    window.addEventListener('notification:refresh', onRefresh);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('notification:refresh', onRefresh);
    };
  }, []);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleDismissNotification = async (e, n) => {
    e.stopPropagation();
    // Optimistic removal from state
    setNotifications((prev) =>
      prev.filter((item) => !(item.id === n.id && item.notification_type === n.notification_type))
    );
    try {
      if (n.notification_type === 'request_alert' || typeof n.id === 'number') {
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
      // Optimistic update
      setNotifications((prev) =>
        prev.map((item) =>
          item.id === n.id && item.notification_type === n.notification_type
            ? { ...item, is_read: true }
            : item
        )
      );

      if (n.notification_type === 'request_alert' || typeof n.id === 'number') {
        await notificationService.markReadById(n.id);
      } else {
        await notificationService.markRead(n.notification_type, n.id);
      }
    } catch {
      // Non-fatal
    }
  };

  const handleMarkAllAsRead = async () => {
    setMarkingAll(true);
    try {
      setNotifications((prev) => prev.map((item) => ({ ...item, is_read: true })));
      await notificationService.markAllRead();
      showToast('All notifications marked as read.', 'success');
    } catch (err) {
      showToast('Could not mark all as read.', 'error');
    } finally {
      setMarkingAll(false);
    }
  };

  const handleOpenNotification = async (n) => {
    try {
      setOpen(false);
      const isAdmin = user?.role === 'super_admin' || user?.role === 'system_admin';

      // Direct document request navigation — navigate directly to full review page
      if (n.request_id) {
        navigate(isAdmin ? `/admin/document-requests/${n.request_id}` : `/my-requests/${n.request_id}`);
      } else if (n.target_url) {
        if (n.target_url.includes('/admin/document-requests?request=')) {
          const reqId = n.target_url.split('?request=')[1];
          navigate(isAdmin ? `/admin/document-requests/${reqId}` : `/my-requests/${reqId}`);
        } else if (n.target_url.startsWith('/admin/document-requests/')) {
          const reqId = n.target_url.replace('/admin/document-requests/', '');
          navigate(isAdmin ? `/admin/document-requests/${reqId}` : `/my-requests/${reqId}`);
        } else {
          navigate(n.target_url);
        }
      } else if (n.notification_type === 'password_reset_requested_notify' || n.notification_type === 'password_reset_completed_notify') {
        // System notifications
      } else if (n.notification_type === 'your_document_rejected' || n.notification_type === 'your_document_approved') {
        if (n.notify_token) {
          navigate(`/document-view/${encodeURIComponent(n.notify_token)}`);
        } else if (n.doc_id) {
          navigate(`/document-tracking?doc=${encodeURIComponent(n.doc_id)}&action=view_rejection`);
        }
      } else if (n.notification_type === 'recipient_response_notify' || n.notification_type === 'recipient_signed_notify' || n.notification_type === 'delivery_confirmed_notify') {
        if (n.doc_id) navigate(`/workflow-result?doc=${encodeURIComponent(n.doc_id)}`);
      } else if (n.notification_type === 'awaiting_your_signature') {
        const requestId = n.signature_request_id || n.id;
        navigate(`/approvals?open=${encodeURIComponent(requestId)}`);
      } else if (n.notification_type === 'ownership_rejected_notify') {
        if (n.doc_id) navigate(`/document-tracking?doc=${encodeURIComponent(n.doc_id)}&action=view_rejection`);
      } else if (n.doc_id) {
        navigate(`/document-tracking?doc=${encodeURIComponent(n.doc_id)}`);
      }

      // Mark as read
      if (!n.is_read) {
        setNotifications((prev) =>
          prev.map((item) =>
            item.id === n.id && item.notification_type === n.notification_type
              ? { ...item, is_read: true }
              : item
          )
        );
        if (n.notification_type === 'request_alert' || typeof n.id === 'number') {
          notificationService.markReadById(n.id).catch(() => {});
        } else {
          notificationService.markRead(n.notification_type, n.id).catch(() => {});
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
            top: 'calc(100% + 8px)',
            width: 360,
            maxHeight: 480,
            overflowY: 'auto',
            background: 'var(--bg-primary, #ffffff)',
            borderRadius: 12,
            boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.2), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
            border: '1px solid var(--border-color, #e2e8f0)',
            zIndex: 1200,
            padding: 0,
          }}
        >
          {/* Header */}
          <div style={{
            padding: '12px 16px',
            borderBottom: '1px solid var(--border-color, #e2e8f0)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            background: 'var(--bg-secondary, #f8fafc)',
            borderTopLeftRadius: 12,
            borderTopRightRadius: 12,
          }}>
            <div style={{ fontWeight: 700, fontSize: '0.9rem', color: 'var(--text-primary, #0f172a)' }}>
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
                  fontSize: '0.78rem',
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
            <div style={{ padding: '32px 16px', textAlign: 'center', color: 'var(--text-secondary, #64748b)', fontSize: '0.88rem' }}>
              No new notifications.
            </div>
          ) : (
            unreadNotifications.map((n) => (
              <div
                key={`${n.notification_type}-${n.id}`}
                onClick={() => handleOpenNotification(n)}
                style={{
                  padding: '12px 16px',
                  borderBottom: '1px solid var(--border-color, #f1f5f9)',
                  cursor: 'pointer',
                  transition: 'background 0.15s ease',
                  background: 'var(--bg-primary, #ffffff)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  textAlign: 'left',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--bg-secondary, #f8fafc)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--bg-primary, #ffffff)'; }}
              >
                {/* Top line: Sender and Status dot + Dismiss X Button */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-primary, #0f172a)' }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#2563eb', display: 'inline-block' }} />
                    {n.sender_name ? `From: ${n.sender_name}` : labelFor(n, user?.id)}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: '0.72rem', color: 'var(--text-secondary, #94a3b8)' }}>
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
                        padding: '2px 4px',
                        fontSize: '0.85rem',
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
                    <div style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--text-primary, #0f172a)' }}>
                      New Document Request: <span style={{ color: 'var(--primary, #2563eb)' }}>{n.document_type || 'Official Document'}</span>
                      {n.request_number && <span style={{ fontFamily: 'monospace', marginLeft: 4, fontWeight: 700 }}>({n.request_number})</span>}
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary, #64748b)', marginTop: 2 }}>
                      Submitted by {n.requester_name || n.sender_name || 'Recipient'}
                    </div>
                  </div>
                ) : (
                  <>
                    {(n.request_title || n.request_number || n.doc_uuid) && (
                      <div style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--primary, #2563eb)' }}>
                        {n.request_title ? `${n.request_title} ` : ''}
                        {n.request_number ? `(${n.request_number})` : (n.doc_uuid || '')}
                      </div>
                    )}
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary, #475569)', lineHeight: 1.35 }}>
                      {n.message || (n.notification_type === 'your_document_rejected' ? 'Your generated document was rejected.' : 'You have a document awaiting your action.')}
                    </div>
                  </>
                )}

                {/* Bottom navigation link and Mark as read (NO decision buttons) */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
                  <span style={{ fontSize: '0.74rem', color: 'var(--primary, #2563eb)', fontWeight: 600 }}>
                    → {n.notification_type === 'request_alert' ? (isAdmin ? 'Review Request in Full Page' : 'Track Request in Full Page') : 'Open'}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => handleMarkAsRead(e, n)}
                    style={{
                      padding: '2px 8px',
                      fontSize: '0.72rem',
                      borderRadius: 4,
                      border: '1px solid var(--border-color, #cbd5e1)',
                      background: 'var(--bg-secondary, #f1f5f9)',
                      color: 'var(--text-secondary, #475569)',
                      cursor: 'pointer',
                      fontWeight: 600,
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
