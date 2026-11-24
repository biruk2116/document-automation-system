import { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { useToast } from '../hooks/useToast';
import { documentRequestService } from '../services/documentRequestService';
import { ROLES } from '../utils/roles';
import WorkflowProgressTracker from '../components/common/WorkflowProgressTracker';
import {
  IconCheck,
  IconClose,
  IconGenerate,
  IconAssign,
  IconMessage,
  IconTrash,
  IconArrowLeft,
  IconClipboard,
  IconSettingsSliders,
  IconAlert,
} from '../components/common/ActionIcons';

const STATUS_CONFIG = {
  Submitted: { label: 'Submitted', color: '#6366F1', bg: 'rgba(99, 102, 241, 0.12)', border: 'rgba(99, 102, 241, 0.35)' },
  Pending: { label: 'Pending Review', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.12)', border: 'rgba(245, 158, 11, 0.35)' },
  'Under Review': { label: 'Under Review', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.12)', border: 'rgba(245, 158, 11, 0.35)' },
  'Info Requested': { label: 'Clarification Needed', color: '#EC4899', bg: 'rgba(236, 72, 153, 0.12)', border: 'rgba(236, 72, 153, 0.35)' },
  Assigned: { label: 'Assigned', color: '#8B5CF6', bg: 'rgba(139, 92, 246, 0.12)', border: 'rgba(139, 92, 246, 0.35)' },
  'In Progress': { label: 'In Progress', color: '#3B82F6', bg: 'rgba(59, 130, 246, 0.12)', border: 'rgba(59, 130, 246, 0.35)' },
  Approved: { label: 'Approved', color: '#10B981', bg: 'rgba(16, 185, 129, 0.12)', border: 'rgba(16, 185, 129, 0.35)' },
  Delivered: { label: 'Delivered', color: '#059669', bg: 'rgba(5, 150, 105, 0.12)', border: 'rgba(5, 150, 105, 0.35)' },
  Rejected: { label: 'Rejected', color: '#EF4444', bg: 'rgba(239, 68, 68, 0.12)', border: 'rgba(239, 68, 68, 0.35)' },
  Archived: { label: 'Archived', color: '#64748b', bg: 'rgba(100, 116, 139, 0.12)', border: 'rgba(100, 116, 139, 0.35)' },
};

const PREDEFINED_REJECTION_REASONS = [
  { key: 'invalid_info', label: 'Invalid or incorrect information' },
  { key: 'missing_info', label: 'Required information is missing' },
  { key: 'doc_unavailable', label: 'Requested document type unavailable' },
  { key: 'requirements_not_met', label: 'Request does not meet requirements' },
  { key: 'duplicate_request', label: 'Duplicate request' },
  { key: 'other', label: 'Other reason' },
];

function getStatusBadge(st) {
  const conf = STATUS_CONFIG[st] || STATUS_CONFIG['Pending'];
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '2px 9px',
        borderRadius: 12,
        fontSize: '0.74rem',
        fontWeight: 700,
        color: conf.color,
        background: conf.bg,
        border: `1px solid ${conf.border}`,
        whiteSpace: 'nowrap',
      }}
    >
      <span style={{ width: 5, height: 5, borderRadius: '50%', background: conf.color, marginRight: 6 }} />
      {conf.label}
    </span>
  );
}

function formatDateTime(dtStr) {
  if (!dtStr) return '—';
  try {
    const d = new Date(dtStr);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return dtStr;
  }
}

export default function SuperAdminReviewPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { showToast } = useToast();

  const isSuperAdmin = user?.role === ROLES.SUPER_ADMIN || user?.role === ROLES.SYSTEM_ADMIN;

  const [request, setRequest] = useState(null);
  const [generators, setGenerators] = useState([]);
  const [loading, setLoading] = useState(true);

  // Rejection Modal
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [rejectionCategory, setRejectionCategory] = useState('invalid_info');
  const [rejectionExplanation, setRejectionExplanation] = useState('');
  const [allowResubmission, setAllowResubmission] = useState(true);
  const [rejecting, setRejecting] = useState(false);

  // Generator Assignment Modal
  const [showAssignModal, setShowAssignModal] = useState(false);
  const [selectedGeneratorId, setSelectedGeneratorId] = useState('');
  const [assignmentPriority, setAssignmentPriority] = useState('Normal');
  const [assignmentDueDate, setAssignmentDueDate] = useState('');
  const [assignmentInstructions, setAssignmentInstructions] = useState('');
  const [assigning, setAssigning] = useState(false);

  // Clarification Modal
  const [showClarifyModal, setShowClarifyModal] = useState(false);
  const [clarifyMessage, setClarifyMessage] = useState('');
  const [clarifying, setClarifying] = useState(false);

  // Delete Request Confirmation Modal
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const loadDetails = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [res, genRes] = await Promise.all([
        documentRequestService.getById(id),
        isSuperAdmin ? documentRequestService.listGenerators().catch(() => ({ data: [] })) : Promise.resolve({ data: [] }),
      ]);

      if (res?.data?.request) {
        setRequest(res.data.request);
      }
      setGenerators(genRes.data || []);
    } catch (err) {
      if (!silent) showToast(err.message || 'Failed to load request details.', 'error');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    loadDetails();
    // Real-time automatic polling every 4 seconds without manual refresh button
    const timer = setInterval(() => loadDetails(true), 4000);
    const onFocus = () => loadDetails(true);
    window.addEventListener('focus', onFocus);

    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Actions
  const handleValidate = async () => {
    try {
      await documentRequestService.validateRequest(request.id);
      showToast('Request validated. Status marked as Under Review.', 'success');
      await loadDetails(true);
    } catch (err) {
      showToast(err.message || 'Failed to validate request.', 'error');
    }
  };

  const handleConfirmRejection = async (e) => {
    e.preventDefault();
    if (!rejectionExplanation.trim()) {
      showToast('Rejection explanation is required.', 'error');
      return;
    }
    setRejecting(true);
    try {
      await documentRequestService.rejectRequest(request.id, {
        rejection_category: rejectionCategory,
        rejection_explanation: rejectionExplanation.trim(),
        allow_resubmission: allowResubmission,
      });
      showToast('Request rejected and recipient notified.', 'success');
      setShowRejectModal(false);
      await loadDetails(true);
    } catch (err) {
      showToast(err.message || 'Failed to reject request.', 'error');
    } finally {
      setRejecting(false);
    }
  };

  const handleConfirmAssignment = async (e) => {
    e.preventDefault();
    if (!selectedGeneratorId) {
      showToast('Please select a Generator.', 'error');
      return;
    }
    setAssigning(true);
    try {
      await documentRequestService.assignGenerator(request.id, {
        generator_id: selectedGeneratorId,
        priority: assignmentPriority,
        due_date: assignmentDueDate || null,
        instructions: assignmentInstructions.trim() || '',
      });
      showToast('Request assigned successfully and generator notified.', 'success');
      setShowAssignModal(false);
      await loadDetails(true);
    } catch (err) {
      showToast(err.message || 'Failed to assign generator.', 'error');
    } finally {
      setAssigning(false);
    }
  };

  const handleConfirmClarify = async (e) => {
    e.preventDefault();
    if (!clarifyMessage.trim()) {
      showToast('Please specify what clarification is required.', 'error');
      return;
    }
    setClarifying(true);
    try {
      await documentRequestService.requestMoreInfo(request.id, clarifyMessage.trim());
      showToast('Clarification request sent to recipient.', 'success');
      setShowClarifyModal(false);
      await loadDetails(true);
    } catch (err) {
      showToast(err.message || 'Failed to request clarification.', 'error');
    } finally {
      setClarifying(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!request) return;
    setDeleting(true);
    try {
      const res = await documentRequestService.deleteRequest(request.id);
      showToast(res.message || `Request ${request.request_number} deleted and archived successfully.`, 'success');
      setShowDeleteModal(false);
      navigate('/admin/document-requests', { replace: true });
    } catch (err) {
      showToast(err.message || 'Failed to delete request.', 'error');
      setDeleting(false);
    }
  };

  const stages = request?.workflow_progress?.stages || [];

  if (loading && !request) {
    return (
      <div style={{ padding: '40px 24px', textAlign: 'center', color: 'var(--text-secondary)' }}>
        Loading request review interface…
      </div>
    );
  }

  if (!request) {
    return (
      <div style={{ padding: '40px 24px', textAlign: 'center' }}>
        <h3 style={{ color: 'var(--text-primary)', marginBottom: 12 }}>Request not found</h3>
        <button
          type="button"
          className="btn-primary"
          onClick={() => navigate('/admin/document-requests')}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          <IconArrowLeft size={14} strokeWidth={2} />
          <span>Return to Document Requests</span>
        </button>
      </div>
    );
  }

  return (
    <div style={{ width: '100%', maxWidth: '100%', boxSizing: 'border-box', padding: '20px 28px' }}>
      {/* Top Breadcrumb & Return Action */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18 }}>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => navigate('/admin/document-requests')}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 13px',
            fontSize: '0.8rem',
            fontWeight: 600,
            background: 'var(--bg-secondary)',
            color: 'var(--text-primary)',
            borderColor: 'var(--border-color)',
          }}
        >
          <IconArrowLeft size={13} strokeWidth={2} />
          <span>Back to Document Requests</span>
        </button>
      </div>

      {/* Request Header Banner */}
      <div
        style={{
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)',
          borderRadius: 10,
          padding: '18px 24px',
          marginBottom: 16,
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '1.18rem', fontWeight: 800, fontFamily: 'monospace', color: 'var(--text-primary)' }}>
            {request.request_number}
          </span>
          {getStatusBadge(request.status)}
          {request.is_resubmitted && (
            <span style={{ fontSize: '0.7rem', padding: '1px 7px', borderRadius: 4, background: '#FEF3C7', color: '#B45309', fontWeight: 700 }}>
              Resubmitted
            </span>
          )}
        </div>
        <h1 style={{ margin: 0, fontSize: '1.35rem', fontWeight: 800, color: 'var(--text-primary)' }}>
          {request.document_type || request.template_name || 'Official Document Request'}
        </h1>
        <p style={{ margin: '4px 0 0', color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
          Submitted on {formatDateTime(request.created_at)}
        </p>
      </div>

      {/* ======================================================== */}
      {/* CLEAN, CONCISE REQUEST SUMMARY CARD                     */}
      {/* ======================================================== */}
      <div
        style={{
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)',
          borderRadius: 10,
          padding: '18px 22px',
          marginBottom: 16,
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 14 }}>
          <span style={{ color: 'var(--text-secondary)', display: 'flex', alignItems: 'center' }}>
            <IconClipboard size={15} strokeWidth={2} />
          </span>
          <h3
            style={{
              margin: 0,
              fontSize: '0.86rem',
              fontWeight: 700,
              textTransform: 'uppercase',
              letterSpacing: '0.4px',
              color: 'var(--text-secondary)',
            }}
          >
            Request Summary
          </h3>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: 14,
            fontSize: '0.84rem',
            marginBottom: 14,
          }}
        >
          <div>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600 }}>
              Request Number
            </span>
            <strong style={{ color: 'var(--text-primary)', fontFamily: 'monospace', fontSize: '0.92rem' }}>
              {request.request_number}
            </strong>
          </div>

          <div>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600 }}>
              Current Status
            </span>
            <div style={{ marginTop: 2 }}>{getStatusBadge(request.status)}</div>
          </div>

          <div>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600 }}>
              Recipient Name
            </span>
            <strong style={{ color: 'var(--text-primary)', fontSize: '0.92rem' }}>
              {request.requester_name || 'Authorized Recipient'}
            </strong>
          </div>

          <div>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600 }}>
              Registered Email
            </span>
            <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
              {request.requester_email || '—'}
            </span>
          </div>

          <div>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600 }}>
              Student / Employee ID
            </span>
            <span style={{ color: 'var(--primary)', fontFamily: 'monospace', fontWeight: 700, fontSize: '0.92rem' }}>
              {request.employee_id || '—'}
            </span>
          </div>

          <div>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600 }}>
              Requested Document Type
            </span>
            <strong style={{ color: 'var(--text-primary)' }}>
              {request.document_type || request.template_name || 'Official Document'}
            </strong>
          </div>

          <div>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600 }}>
              Submission Date
            </span>
            <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
              {formatDateTime(request.created_at)}
            </span>
          </div>

          {request.assigned_to_name && (
            <div>
              <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600 }}>
                Assigned Generator
              </span>
              <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                {request.assigned_to_name}
              </span>
            </div>
          )}
        </div>

        {/* Description / Purpose */}
        <div style={{ marginTop: 10 }}>
          <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600, marginBottom: 4 }}>
            Description &amp; Purpose
          </span>
          <div
            style={{
              background: 'var(--bg-primary)',
              border: '1px solid var(--border-color)',
              borderRadius: 6,
              padding: '10px 14px',
              color: 'var(--text-primary)',
              fontSize: '0.85rem',
              lineHeight: 1.5,
            }}
          >
            {request.purpose || request.description || 'No description provided.'}
          </div>
        </div>

        {/* Additional requirements if any */}
        {request.additional_info && (
          <div style={{ marginTop: 10 }}>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', display: 'block', fontWeight: 600, marginBottom: 4 }}>
              Additional Information
            </span>
            <div style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
              {request.additional_info}
            </div>
          </div>
        )}
      </div>

      {/* ======================================================== */}
      {/* COMPACT REAL-TIME WORKFLOW PROGRESS TRACKER              */}
      {/* ======================================================== */}
      <div style={{ marginBottom: 16 }}>
        <WorkflowProgressTracker stages={stages} request={request} />
      </div>

      {/* Rejection Details Banner if Rejected */}
      {request.status === 'Rejected' && (
        <div
          style={{
            background: 'rgba(239, 68, 68, 0.08)',
            border: '1px solid rgba(239, 68, 68, 0.25)',
            borderRadius: 8,
            padding: '14px 18px',
            marginBottom: 16,
          }}
        >
          <div style={{ fontWeight: 700, color: '#DC2626', fontSize: '0.9rem' }}>
            Request Rejected: {request.rejection_reason}
          </div>
          {request.rejection_explanation && (
            <div style={{ color: '#B91C1C', marginTop: 4, fontSize: '0.82rem' }}>
              <strong>Explanation:</strong> {request.rejection_explanation}
            </div>
          )}
          <div style={{ fontSize: '0.75rem', color: '#B91C1C', marginTop: 4 }}>
            Resubmission Permitted: <strong>{request.allow_resubmission ? 'Yes' : 'No'}</strong>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* SUPER ADMIN DECISION ACTIONS (Compact, Aligned)         */}
      {/* ======================================================== */}
      {isSuperAdmin && (
        <div
          style={{
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-color)',
            borderRadius: 10,
            padding: '16px 20px',
            boxShadow: 'var(--shadow-sm)',
            marginBottom: 20,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 12 }}>
            <span style={{ color: 'var(--text-secondary)', display: 'flex', alignItems: 'center' }}>
              <IconSettingsSliders size={14} strokeWidth={2} />
            </span>
            <h3
              style={{
                margin: 0,
                fontSize: '0.82rem',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.4px',
                color: 'var(--text-secondary)',
              }}
            >
              Administrative Actions
            </h3>
          </div>

          <div
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              flexWrap: 'nowrap',
              overflowX: 'auto',
              paddingBottom: 2,
            }}
          >
            {/* 1. Validate Request (when Submitted or Pending) */}
            {['Submitted', 'Pending'].includes(request.status) && (
              <button
                type="button"
                className="btn-primary"
                onClick={handleValidate}
                style={{
                  background: '#10B981',
                  borderColor: '#059669',
                  fontSize: '0.78rem',
                  padding: '5px 11px',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                <IconCheck size={13} strokeWidth={2.5} />
                <span>Validate Request</span>
              </button>
            )}

            {/* 2. Generate Directly */}
            {!['Delivered', 'Archived'].includes(request.status) && (
              <button
                type="button"
                className="btn-primary"
                onClick={() => navigate('/documents', { state: { activeRequest: request } })}
                style={{
                  fontSize: '0.78rem',
                  padding: '5px 11px',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                <IconGenerate size={13} strokeWidth={2.2} />
                <span>Generate Directly</span>
              </button>
            )}

            {/* 3. Assign to Generator */}
            {!['Delivered', 'Archived'].includes(request.status) && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setSelectedGeneratorId(request.assigned_to ? String(request.assigned_to) : '');
                  setAssignmentPriority(request.priority || 'Normal');
                  setAssignmentDueDate(request.due_date ? request.due_date.split('T')[0] : '');
                  setAssignmentInstructions(request.assignment_instructions || '');
                  setShowAssignModal(true);
                }}
                style={{
                  fontSize: '0.78rem',
                  padding: '5px 11px',
                  fontWeight: 600,
                  background: 'var(--bg-primary)',
                  color: 'var(--text-primary)',
                  borderColor: 'var(--border-color)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                <IconAssign size={13} strokeWidth={2} />
                <span>Assign Generator</span>
              </button>
            )}

            {/* 4. Request More Info */}
            {!['Delivered', 'Archived'].includes(request.status) && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setClarifyMessage('');
                  setShowClarifyModal(true);
                }}
                style={{
                  fontSize: '0.78rem',
                  padding: '5px 11px',
                  fontWeight: 600,
                  background: 'var(--bg-primary)',
                  color: 'var(--text-primary)',
                  borderColor: 'var(--border-color)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                <IconMessage size={13} strokeWidth={2} />
                <span>Request Info</span>
              </button>
            )}

            {/* 5. Reject Request */}
            {!['Delivered', 'Rejected', 'Archived'].includes(request.status) && (
              <button
                type="button"
                onClick={() => {
                  setRejectionCategory('invalid_info');
                  setRejectionExplanation('');
                  setAllowResubmission(true);
                  setShowRejectModal(true);
                }}
                style={{
                  fontSize: '0.78rem',
                  padding: '5px 11px',
                  fontWeight: 600,
                  borderRadius: 6,
                  color: '#EF4444',
                  background: 'transparent',
                  border: '1px solid rgba(239, 68, 68, 0.35)',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                <IconClose size={13} strokeWidth={2.5} />
                <span>Reject Request</span>
              </button>
            )}

            {/* 6. Delete Request (Safe Soft Archival with Confirmation) */}
            <button
              type="button"
              onClick={() => setShowDeleteModal(true)}
              style={{
                fontSize: '0.78rem',
                padding: '5px 11px',
                fontWeight: 600,
                color: 'var(--text-secondary)',
                background: 'transparent',
                border: '1px solid var(--border-color)',
                borderRadius: 6,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                whiteSpace: 'nowrap',
                flexShrink: 0,
                transition: 'color 0.15s ease, border-color 0.15s ease, background 0.15s ease',
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.color = '#EF4444';
                e.currentTarget.style.borderColor = 'rgba(239, 68, 68, 0.4)';
                e.currentTarget.style.background = 'rgba(239, 68, 68, 0.06)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.color = 'var(--text-secondary)';
                e.currentTarget.style.borderColor = 'var(--border-color)';
                e.currentTarget.style.background = 'transparent';
              }}
            >
              <IconTrash size={13} strokeWidth={2} />
              <span>Delete Request</span>
            </button>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* MODAL 1: GENERATOR ASSIGNMENT                            */}
      {/* ======================================================== */}
      {showAssignModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.6)',
            zIndex: 1000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
        >
          <div
            style={{
              background: 'var(--bg-secondary)',
              borderRadius: 10,
              maxWidth: 480,
              width: '100%',
              padding: '20px 24px',
              border: '1px solid var(--border-color)',
              boxShadow: 'var(--shadow-overlay)',
            }}
          >
            <h3 style={{ margin: '0 0 14px', fontSize: '1.05rem', fontWeight: 800, color: 'var(--text-primary)' }}>
              Assign Request to Generator
            </h3>

            <form onSubmit={handleConfirmAssignment}>
              <div style={{ marginBottom: 12 }}>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, marginBottom: 4, color: 'var(--text-primary)' }}>
                  Select Generator <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <select
                  value={selectedGeneratorId}
                  onChange={(e) => setSelectedGeneratorId(e.target.value)}
                  required
                  style={{
                    width: '100%',
                    padding: '7px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.84rem',
                  }}
                >
                  <option value="">Choose generator…</option>
                  {generators.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.full_name} ({g.email})
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, marginBottom: 4, color: 'var(--text-primary)' }}>
                    Priority
                  </label>
                  <select
                    value={assignmentPriority}
                    onChange={(e) => setAssignmentPriority(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '7px 10px',
                      borderRadius: 6,
                      border: '1px solid var(--border-color)',
                      background: 'var(--bg-primary)',
                      color: 'var(--text-primary)',
                      fontSize: '0.84rem',
                    }}
                  >
                    <option value="Low">Low</option>
                    <option value="Normal">Normal</option>
                    <option value="High">High</option>
                    <option value="Urgent">Urgent</option>
                  </select>
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, marginBottom: 4, color: 'var(--text-primary)' }}>
                    Due Date
                  </label>
                  <input
                    type="date"
                    value={assignmentDueDate}
                    onChange={(e) => setAssignmentDueDate(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '7px 10px',
                      borderRadius: 6,
                      border: '1px solid var(--border-color)',
                      background: 'var(--bg-primary)',
                      color: 'var(--text-primary)',
                      fontSize: '0.84rem',
                    }}
                  />
                </div>
              </div>

              <div style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, marginBottom: 4, color: 'var(--text-primary)' }}>
                  Instructions / Notes
                </label>
                <textarea
                  rows={3}
                  value={assignmentInstructions}
                  onChange={(e) => setAssignmentInstructions(e.target.value)}
                  placeholder="Optional generation guidelines or notes for the generator…"
                  style={{
                    width: '100%',
                    padding: '7px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.84rem',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setShowAssignModal(false)}
                  style={{ padding: '6px 14px', fontSize: '0.82rem' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={assigning}
                  style={{ padding: '6px 16px', fontSize: '0.82rem', fontWeight: 700 }}
                >
                  {assigning ? 'Assigning…' : 'Confirm Assignment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* MODAL 2: REQUEST CLARIFICATION                           */}
      {/* ======================================================== */}
      {showClarifyModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.6)',
            zIndex: 1000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
        >
          <div
            style={{
              background: 'var(--bg-secondary)',
              borderRadius: 10,
              maxWidth: 480,
              width: '100%',
              padding: '20px 24px',
              border: '1px solid var(--border-color)',
              boxShadow: 'var(--shadow-overlay)',
            }}
          >
            <h3 style={{ margin: '0 0 8px', fontSize: '1.05rem', fontWeight: 800, color: 'var(--text-primary)' }}>
              Request Information from Recipient
            </h3>
            <p style={{ margin: '0 0 12px', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
              Recipient will be notified by email and in the dashboard to clarify or submit missing details.
            </p>

            <form onSubmit={handleConfirmClarify}>
              <div style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, marginBottom: 4, color: 'var(--text-primary)' }}>
                  Message to Recipient <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <textarea
                  rows={4}
                  value={clarifyMessage}
                  onChange={(e) => setClarifyMessage(e.target.value)}
                  placeholder="Specify what information or details are needed…"
                  required
                  style={{
                    width: '100%',
                    padding: '7px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.84rem',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setShowClarifyModal(false)}
                  style={{ padding: '6px 14px', fontSize: '0.82rem' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={clarifying}
                  style={{ padding: '6px 16px', fontSize: '0.82rem', fontWeight: 700 }}
                >
                  {clarifying ? 'Sending…' : 'Send Request'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* MODAL 3: REJECT REQUEST                                  */}
      {/* ======================================================== */}
      {showRejectModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.6)',
            zIndex: 1000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
        >
          <div
            style={{
              background: 'var(--bg-secondary)',
              borderRadius: 10,
              maxWidth: 500,
              width: '100%',
              padding: '20px 24px',
              border: '1px solid var(--border-color)',
              boxShadow: 'var(--shadow-overlay)',
            }}
          >
            <h3 style={{ margin: '0 0 8px', fontSize: '1.05rem', fontWeight: 800, color: '#DC2626' }}>
              Reject Document Request
            </h3>
            <p style={{ margin: '0 0 12px', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
              Explain why this request is being rejected. This explanation is recorded permanently.
            </p>

            <form onSubmit={handleConfirmRejection}>
              <div style={{ marginBottom: 12 }}>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, marginBottom: 4, color: 'var(--text-primary)' }}>
                  Rejection Category
                </label>
                <select
                  value={rejectionCategory}
                  onChange={(e) => setRejectionCategory(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '7px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.84rem',
                  }}
                >
                  {PREDEFINED_REJECTION_REASONS.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ marginBottom: 12 }}>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, marginBottom: 4, color: 'var(--text-primary)' }}>
                  Rejection Explanation <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <textarea
                  rows={3}
                  value={rejectionExplanation}
                  onChange={(e) => setRejectionExplanation(e.target.value)}
                  placeholder="Detail the specific reason for rejecting this request…"
                  required
                  style={{
                    width: '100%',
                    padding: '7px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.84rem',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="checkbox"
                  id="allowResub"
                  checked={allowResubmission}
                  onChange={(e) => setAllowResubmission(e.target.checked)}
                />
                <label htmlFor="allowResub" style={{ fontSize: '0.82rem', color: 'var(--text-primary)', cursor: 'pointer' }}>
                  Allow recipient to resubmit with corrected information
                </label>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setShowRejectModal(false)}
                  style={{ padding: '6px 14px', fontSize: '0.82rem' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={rejecting}
                  style={{ background: '#EF4444', borderColor: '#DC2626', padding: '6px 16px', fontSize: '0.82rem', fontWeight: 700 }}
                >
                  {rejecting ? 'Rejecting…' : 'Confirm Rejection'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* MODAL 4: DELETE REQUEST CONFIRMATION (Soft Archival)     */}
      {/* ======================================================== */}
      {showDeleteModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.65)',
            zIndex: 1100,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
        >
          <div
            style={{
              background: 'var(--bg-secondary)',
              borderRadius: 10,
              maxWidth: 460,
              width: '100%',
              padding: '22px 26px',
              border: '1px solid var(--border-color)',
              boxShadow: 'var(--shadow-overlay)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <span style={{ color: '#EF4444', display: 'flex', alignItems: 'center' }}>
                <IconAlert size={20} strokeWidth={2} />
              </span>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                Delete &amp; Archive Request?
              </h3>
            </div>

            <p style={{ margin: '0 0 12px', fontSize: '0.85rem', color: 'var(--text-primary)', lineHeight: 1.5 }}>
              Are you sure you want to delete request <strong>{request.request_number}</strong> for <strong>{request.requester_name}</strong>?
            </p>

            <div
              style={{
                background: 'rgba(239, 68, 68, 0.06)',
                border: '1px solid rgba(239, 68, 68, 0.2)',
                borderRadius: 6,
                padding: '8px 12px',
                fontSize: '0.78rem',
                color: '#B91C1C',
                lineHeight: 1.45,
                marginBottom: 18,
              }}
            >
              <strong>Safe Archival Policy:</strong> This action safely soft-deletes and archives the request record. Historical audit logs, timeline records, and related generated documents are fully preserved for compliance.
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn-secondary"
                disabled={deleting}
                onClick={() => setShowDeleteModal(false)}
                style={{ padding: '6px 14px', fontSize: '0.82rem' }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={deleting}
                onClick={handleConfirmDelete}
                style={{
                  background: '#DC2626',
                  borderColor: '#B91C1C',
                  padding: '6px 16px',
                  fontSize: '0.82rem',
                  fontWeight: 700,
                }}
              >
                {deleting ? 'Deleting…' : 'Yes, Delete Request'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
