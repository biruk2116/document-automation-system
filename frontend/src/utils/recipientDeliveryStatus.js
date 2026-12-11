export const RECIPIENT_STATUS_CONFIG = {
  Submitted: { label: 'Submitted', color: '#6366F1', bg: 'rgba(99, 102, 241, 0.12)', border: 'rgba(99, 102, 241, 0.35)' },
  Pending: { label: 'Pending', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.12)', border: 'rgba(245, 158, 11, 0.35)' },
  'Under Review': { label: 'Under Review', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.12)', border: 'rgba(245, 158, 11, 0.35)' },
  'Info Requested': { label: 'Action Needed: Clarification', color: '#EC4899', bg: 'rgba(236, 72, 153, 0.12)', border: 'rgba(236, 72, 153, 0.35)' },
  Assigned: { label: 'Processing', color: '#3B82F6', bg: 'rgba(59, 130, 246, 0.12)', border: 'rgba(59, 130, 246, 0.35)' },
  'In Progress': { label: 'Processing', color: '#3B82F6', bg: 'rgba(59, 130, 246, 0.12)', border: 'rgba(59, 130, 246, 0.35)' },
  Processing: { label: 'Processing', color: '#3B82F6', bg: 'rgba(59, 130, 246, 0.12)', border: 'rgba(59, 130, 246, 0.35)' },
  'Pending Delivery': { label: 'Pending Delivery', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.12)', border: 'rgba(245, 158, 11, 0.35)' },
  Approved: { label: 'Pending Delivery', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.12)', border: 'rgba(245, 158, 11, 0.35)' },
  'Delivery Failed': { label: 'Delivery Failed', color: '#EF4444', bg: 'rgba(239, 68, 68, 0.12)', border: 'rgba(239, 68, 68, 0.35)' },
  Delivered: { label: 'Delivered', color: '#059669', bg: 'rgba(5, 150, 105, 0.12)', border: 'rgba(5, 150, 105, 0.35)' },
  Rejected: { label: 'Rejected', color: '#EF4444', bg: 'rgba(239, 68, 68, 0.12)', border: 'rgba(239, 68, 68, 0.35)' },
};

/**
 * Resolves the accurate, recipient-facing delivery/workflow status from backend data.
 * Never infers Delivered from Approved alone, never marks failed email attempts as Delivered,
 * and never returns "Ready to Delivery".
 */
export function resolveRecipientDeliveryStatus(request) {
  if (!request) {
    return { key: 'Pending', ...RECIPIENT_STATUS_CONFIG.Pending, isDelivered: false, deliveredAt: null, detailedStatus: 'Pending' };
  }

  const prog = request.workflow_progress || {};
  const failedEmail =
    request.delivery_email_status === 'failed' &&
    request.delivery_ownership_status !== 'CONFIRMED' &&
    !request.delivery_downloaded_at;

  if (request.status === 'Rejected') {
    return {
      key: 'Rejected',
      ...RECIPIENT_STATUS_CONFIG.Rejected,
      isDelivered: false,
      deliveredAt: null,
      detailedStatus: prog.detailed_status || 'Rejected',
    };
  }

  if (request.status === 'Delivered' && !failedEmail) {
    const deliveredAt = prog.delivered_at || request.delivery_sent_at || request.delivery_downloaded_at || request.updated_at || null;
    return {
      key: 'Delivered',
      ...RECIPIENT_STATUS_CONFIG.Delivered,
      isDelivered: true,
      deliveredAt,
      detailedStatus: 'Delivered',
    };
  }

  if (failedEmail) {
    return {
      key: 'Delivery Failed',
      ...RECIPIENT_STATUS_CONFIG['Delivery Failed'],
      isDelivered: false,
      deliveredAt: null,
      detailedStatus: 'Delivery Failed',
    };
  }

  if (request.status === 'Approved') {
    return {
      key: 'Pending Delivery',
      ...RECIPIENT_STATUS_CONFIG['Pending Delivery'],
      isDelivered: false,
      deliveredAt: null,
      detailedStatus: prog.detailed_status || 'Pending Delivery',
    };
  }

  if (['Assigned', 'In Progress', 'Processing'].includes(request.status)) {
    return {
      key: 'Processing',
      ...RECIPIENT_STATUS_CONFIG.Processing,
      isDelivered: false,
      deliveredAt: null,
      detailedStatus: prog.detailed_status || 'Processing',
    };
  }

  const conf = RECIPIENT_STATUS_CONFIG[request.status] || RECIPIENT_STATUS_CONFIG.Pending;
  return {
    key: request.status || 'Pending',
    ...conf,
    isDelivered: false,
    deliveredAt: null,
    detailedStatus: prog.detailed_status || conf.label,
  };
}
