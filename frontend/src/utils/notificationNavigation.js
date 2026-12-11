import { ROLES, CAN_GENERATE_PDF, CAN_MANAGE_TEMPLATES, CAN_SIGN } from './roles.js';

function parseActionDetails(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function normalizeRole(role) {
  if (!role) return '';
  return String(role).trim().toLowerCase();
}

export function isRouteAuthorizedForRole(url, userRole) {
  if (!url || typeof url !== 'string') return false;
  const role = normalizeRole(userRole);
  const path = url.split('?')[0];

  if (path.startsWith('/admin/document-requests')) {
    return [ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN, ROLES.GENERATOR].includes(role);
  }
  if (path.startsWith('/templates')) {
    return CAN_MANAGE_TEMPLATES.includes(role);
  }
  if (path.startsWith('/approvals')) {
    return CAN_SIGN.includes(role);
  }
  if (path.startsWith('/documents') || path.startsWith('/document-tracking') || path.startsWith('/workflow-result')) {
    return CAN_GENERATE_PDF.includes(role);
  }
  if (path.startsWith('/settings') || path.startsWith('/users')) {
    return role === ROLES.SUPER_ADMIN;
  }
  if (path.startsWith('/audit-logs')) {
    return [ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN].includes(role);
  }
  if (path.startsWith('/my-requests')) {
    return Boolean(role);
  }
  if (
    path.startsWith('/document-view/') ||
    path.startsWith('/deliver/') ||
    path.startsWith('/rejection-review/') ||
    path.startsWith('/approved-document/') ||
    path.startsWith('/verify')
  ) {
    return true;
  }
  return false;
}

export function defaultFallbackRouteForRole(userRole) {
  const role = normalizeRole(userRole);
  if (role === ROLES.SUPER_ADMIN || role === ROLES.SYSTEM_ADMIN) return '/admin/document-requests';
  if (role === ROLES.GENERATOR) return '/document-tracking';
  if (role === ROLES.APPROVER) return '/approvals';
  if (role === 'viewer') return '/verify';
  if (role === ROLES.RECIPIENT || role === 'user') return '/my-requests';
  return '/';
}

/**
 * Centralized, role-aware notification navigation resolver for ALL supported roles:
 *   super_admin, system_admin, generator, approver, viewer, recipient (and legacy 'user').
 *
 * Returns:
 *   {
 *     url: string | null,        // Target route inside the app (null = in-place system notice)
 *     authorized: boolean,       // Whether current user role is allowed at the destination
 *     unavailable: boolean,      // True if referenced resource was deleted/missing
 *     reason: string | null,     // Friendly explanation if blocked or unavailable
 *   }
 */
export function resolveNotificationDestination(notification, user) {
  if (!notification || !user) {
    return { url: null, authorized: false, unavailable: true, reason: 'Notification context is unavailable.' };
  }

  const role = normalizeRole(user.role);
  const isAdmin = role === ROLES.SUPER_ADMIN || role === ROLES.SYSTEM_ADMIN;
  const isGenerator = role === ROLES.GENERATOR;
  const isApprover = role === ROLES.APPROVER;
  const isRecipient = role === ROLES.RECIPIENT || role === 'user';
  const isViewer = role === 'viewer';

  const type = notification.notification_type || '';
  const details = parseActionDetails(notification.action_details);
  const reqId = notification.request_id || details.requestId || null;

  // Handle deleted / unavailable resource explicitly
  if (notification.request_deleted || notification.doc_deleted) {
    return {
      url: null,
      authorized: true,
      unavailable: true,
      reason: 'This document or request is no longer available.',
    };
  }

  // Normalize legacy '/admin/document-requests?request=123' target_url
  let normalizedTargetUrl = notification.target_url || null;
  if (normalizedTargetUrl && normalizedTargetUrl.includes('/admin/document-requests?request=')) {
    const legacyReqId = normalizedTargetUrl.split('?request=')[1]?.split('&')[0];
    if (legacyReqId) {
      normalizedTargetUrl = isRecipient
        ? `/my-requests/${encodeURIComponent(legacyReqId)}`
        : `/admin/document-requests/${encodeURIComponent(legacyReqId)}`;
    }
  }

  let candidateUrl = null;

  // 1. Document request alerts & notifications carrying a request_id
  if (type === 'request_alert' || reqId) {
    if (isAdmin || isGenerator) {
      candidateUrl = reqId
        ? `/admin/document-requests/${encodeURIComponent(reqId)}`
        : '/admin/document-requests';
    } else if (isRecipient) {
      candidateUrl = reqId
        ? `/my-requests/${encodeURIComponent(reqId)}`
        : '/my-requests';
    } else if (isApprover && notification.doc_id) {
      candidateUrl = `/document-tracking?doc=${encodeURIComponent(notification.doc_id)}`;
    } else if (isViewer) {
      candidateUrl = null;
    } else {
      return {
        url: null,
        authorized: false,
        unavailable: false,
        reason: 'Your role does not have access to this document request.',
      };
    }
  } else if (type === 'awaiting_your_signature') {
    if (CAN_SIGN.includes(role)) {
      const sigReqId = notification.signature_request_id || notification.id;
      candidateUrl = `/approvals?open=${encodeURIComponent(sigReqId)}`;
    } else {
      return {
        url: null,
        authorized: false,
        unavailable: false,
        reason: 'Only authorized approvers can open signature review tasks.',
      };
    }
  } else if (type === 'your_document_approved') {
    if (CAN_GENERATE_PDF.includes(role)) {
      if (notification.notify_token) {
        candidateUrl = `/document-view/${encodeURIComponent(notification.notify_token)}`;
      } else if (notification.doc_id) {
        candidateUrl = `/document-tracking?doc=${encodeURIComponent(notification.doc_id)}`;
      } else {
        candidateUrl = '/document-tracking';
      }
    } else if (isRecipient) {
      candidateUrl = '/my-requests';
    }
  } else if (type === 'your_document_rejected') {
    if (isAdmin && notification.doc_id) {
      candidateUrl = `/templates/correct/${encodeURIComponent(notification.doc_id)}`;
    } else if (CAN_GENERATE_PDF.includes(role) && notification.doc_id) {
      candidateUrl = `/document-tracking?doc=${encodeURIComponent(notification.doc_id)}&action=view_rejection`;
    } else if (isRecipient) {
      candidateUrl = '/my-requests';
    }
  } else if (type === 'ownership_rejected_notify') {
    if (isAdmin && notification.doc_id) {
      candidateUrl = `/templates/correct/${encodeURIComponent(notification.doc_id)}`;
    } else if (details.reviewToken && (isGenerator || isAdmin)) {
      candidateUrl = `/rejection-review/${encodeURIComponent(details.reviewToken)}`;
    } else if (CAN_GENERATE_PDF.includes(role) && notification.doc_id) {
      candidateUrl = `/document-tracking?doc=${encodeURIComponent(notification.doc_id)}&action=view_rejection`;
    }
  } else if (
    type === 'recipient_response_notify' ||
    type === 'recipient_signed_notify' ||
    type === 'delivery_confirmed_notify'
  ) {
    if (CAN_GENERATE_PDF.includes(role) && notification.doc_id) {
      candidateUrl = `/workflow-result?doc=${encodeURIComponent(notification.doc_id)}`;
    }
  } else if (type === 'delivery_initiated_notify') {
    if (CAN_GENERATE_PDF.includes(role) && notification.doc_id) {
      candidateUrl = `/document-tracking?doc=${encodeURIComponent(notification.doc_id)}`;
    }
  } else if (type === 'document_delivered_notify') {
    if (isRecipient) {
      if (details.deliveryToken) {
        candidateUrl = `/deliver/${encodeURIComponent(details.deliveryToken)}`;
      } else {
        candidateUrl = '/my-requests';
      }
    } else if (CAN_GENERATE_PDF.includes(role) && notification.doc_id) {
      candidateUrl = `/document-tracking?doc=${encodeURIComponent(notification.doc_id)}`;
    }
  } else if (type === 'password_reset_requested_notify' || type === 'password_reset_completed_notify') {
    // Valid account-level system notification with no separate page needed
    return {
      url: null,
      authorized: true,
      unavailable: false,
      inPlaceAck: true,
      reason: null,
    };
  } else if (normalizedTargetUrl) {
    candidateUrl = normalizedTargetUrl;
  } else if (notification.doc_id && CAN_GENERATE_PDF.includes(role)) {
    candidateUrl = `/document-tracking?doc=${encodeURIComponent(notification.doc_id)}`;
  }

  if (!candidateUrl) {
    return {
      url: null,
      authorized: false,
      unavailable: false,
      reason: 'No destination is available for your role on this notification.',
    };
  }

  if (!isRouteAuthorizedForRole(candidateUrl, role)) {
    return {
      url: null,
      authorized: false,
      unavailable: false,
      reason: 'You are not authorized to open this notification destination.',
    };
  }

  return {
    url: candidateUrl,
    authorized: true,
    unavailable: false,
    reason: null,
  };
}
