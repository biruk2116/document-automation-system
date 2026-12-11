import { useEffect, useState, useMemo, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { useToast } from '../hooks/useToast';
import { documentRequestService } from '../services/documentRequestService';
import WorkflowProgressTracker from '../components/common/WorkflowProgressTracker';
import { resolveRecipientDeliveryStatus } from '../utils/recipientDeliveryStatus';
import { connectAuthenticatedSse } from '../utils/sseClient';
import {
  IconPlus,
  IconTimeline,
  IconDocument,
  IconClose,
  IconEdit,
  IconTrash,
  IconArrowLeft,
  IconCheck,
} from '../components/common/ActionIcons';

function getStatusBadge(stOrReq) {
  const info = typeof stOrReq === 'object' && stOrReq !== null
    ? resolveRecipientDeliveryStatus(stOrReq)
    : resolveRecipientDeliveryStatus({ status: stOrReq });
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '3px 9px',
        borderRadius: 14,
        fontSize: '0.74rem',
        fontWeight: 700,
        color: info.color,
        background: info.bg,
        border: `1px solid ${info.border}`,
        whiteSpace: 'nowrap',
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: info.color, marginRight: 6 }} />
      {info.label}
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

export default function RecipientRequestsPage() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const { id: routeRequestId } = useParams();
  const navigate = useNavigate();

  const [requests, setRequests] = useState([]);
  const [requestTypes, setRequestTypes] = useState([]);
  const [loading, setLoading] = useState(true);

  // Form toggle & state (strictly: Document Type, Student/Employee ID, Description)
  const [showNewRequestForm, setShowNewRequestForm] = useState(false);
  const [requestDocType, setRequestDocType] = useState('');
  const [requestEmployeeId, setRequestEmployeeId] = useState('');
  const [requestDescription, setRequestDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Search & Filter
  const [search, setSearch] = useState('');
  const [filterTab, setFilterTab] = useState('all'); // 'all' | 'active' | 'completed' | 'rejected'

  // Timeline / Track Progress Full-Page View
  const [trackRequestId, setTrackRequestId] = useState(
    routeRequestId ? parseInt(routeRequestId, 10) || routeRequestId : null
  );
  const [timelineData, setTimelineData] = useState(null);
  const [loadingTimeline, setLoadingTimeline] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const lastProgressSeqRef = useRef({});

  // Edit Modal State (Recipient managing submitted request)
  const [editItem, setEditItem] = useState(null);
  const [editDocType, setEditDocType] = useState('');
  const [editEmployeeId, setEditEmployeeId] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Delete Confirmation State
  const [deleteItem, setDeleteItem] = useState(null);
  const [deleting, setDeleting] = useState(false);

  // Clarification Response Modal
  const [clarifyItem, setClarifyItem] = useState(null);
  const [clarifyText, setClarifyText] = useState('');
  const [clarifying, setClarifying] = useState(false);

  // Resubmit Modal
  const [resubmitItem, setResubmitItem] = useState(null);
  const [resubmitPurpose, setResubmitPurpose] = useState('');
  const [resubmitting, setResubmitting] = useState(false);

  // Synchronize route param with trackRequestId
  useEffect(() => {
    if (routeRequestId) {
      const parsed = parseInt(routeRequestId, 10);
      setTrackRequestId(isNaN(parsed) ? routeRequestId : parsed);
    } else {
      setTrackRequestId(null);
    }
  }, [routeRequestId]);

  // Load recipient requests and available document types
  const loadData = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [reqRes, typesRes] = await Promise.all([
        documentRequestService.getMyRequests().catch(() => ({ data: [] })),
        documentRequestService.getRequestTypes().catch(() => ({ data: [] })),
      ]);
      setRequests(reqRes.data || []);
      setRequestTypes(typesRes.data || []);
    } catch (err) {
      if (!silent) showToast(err.message || 'Failed to load requests.', 'error');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    if (!user) return undefined;
    loadData();

    // Real-time SSE connection scoped strictly to this authenticated recipient
    const disconnectSse = connectAuthenticatedSse('/document-requests/my/stream', {
      onEvent: (eventName, payload) => {
        if (eventName === 'connected') {
          setSseConnected(true);
          return;
        }
        if (eventName === 'request_progress' && payload?.request) {
          setSseConnected(true);
          const updatedReq = payload.request;
          const reqIdKey = String(updatedReq.id);
          const incomingSeq = Number(payload.sequence || 0);
          const prevSeq = Number(lastProgressSeqRef.current[reqIdKey] || 0);
          if (incomingSeq > 0 && incomingSeq <= prevSeq) {
            return; // Ignore duplicate or out-of-order SSE updates
          }
          if (incomingSeq > 0) {
            lastProgressSeqRef.current[reqIdKey] = incomingSeq;
          }

          setRequests((prev) => {
            const exists = prev.some((item) => Number(item.id) === Number(updatedReq.id));
            if (!exists) return [updatedReq, ...prev];
            return prev.map((item) => (Number(item.id) === Number(updatedReq.id) ? { ...item, ...updatedReq } : item));
          });
          setTimelineData((prev) => {
            if (!prev?.request || Number(prev.request.id) !== Number(updatedReq.id)) return prev;
            return {
              ...prev,
              request: { ...prev.request, ...updatedReq },
              workflow: payload.workflow_progress || updatedReq.workflow_progress || prev.workflow,
              stages: payload.workflow_progress?.stages || updatedReq.workflow_progress?.stages || prev.stages,
            };
          });
        }
      },
      onStatusChange: (connected) => setSseConnected(connected),
      onReconnect: () => {
        loadData(true);
        if (trackRequestId) {
          documentRequestService
            .getTimeline(trackRequestId)
            .then((res) => setTimelineData(res.data))
            .catch(() => {});
        }
      },
    });

    // Lightweight safety net sync + instant focus re-sync
    const timer = setInterval(() => loadData(true), 20000);
    const handleFocus = () => loadData(true);
    window.addEventListener('focus', handleFocus);

    return () => {
      disconnectSse();
      clearInterval(timer);
      window.removeEventListener('focus', handleFocus);
    };
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps

  // When trackRequestId is set, fetch full history timeline
  useEffect(() => {
    if (!trackRequestId) {
      setTimelineData(null);
      return;
    }
    setLoadingTimeline(true);
    documentRequestService
      .getTimeline(trackRequestId)
      .then((res) => setTimelineData(res.data))
      .catch((err) => showToast(err.message || 'Failed to load timeline.', 'error'))
      .finally(() => setLoadingTimeline(false));
  }, [trackRequestId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Start Edit (Enforces strict status stage protection)
  const handleStartEdit = (reqItem) => {
    if (!reqItem || !['Submitted', 'Pending'].includes(reqItem.status)) {
      showToast('This request has already progressed and can no longer be edited.', 'error');
      return;
    }
    setEditItem(reqItem);
    setEditDocType(reqItem.document_type || '');
    setEditEmployeeId(reqItem.employee_id || '');
    setEditDescription(reqItem.purpose || reqItem.description || '');
  };

  // Submit Edit
  const handleConfirmEdit = async (e) => {
    e.preventDefault();
    if (!editItem) return;
    if (!['Submitted', 'Pending'].includes(editItem.status)) {
      showToast('This request has already progressed and can no longer be edited.', 'error');
      setEditItem(null);
      return;
    }
    if (!editDocType.trim()) {
      showToast('Please enter the document type.', 'error');
      return;
    }
    if (!editEmployeeId.trim()) {
      showToast('Please enter your Student/Employee ID.', 'error');
      return;
    }
    if (!editDescription.trim()) {
      showToast('Please enter the description.', 'error');
      return;
    }

    setSavingEdit(true);
    try {
      await documentRequestService.update(editItem.id, {
        document_type: editDocType.trim(),
        employee_id: editEmployeeId.trim(),
        description: editDescription.trim(),
        purpose: editDescription.trim(),
      });
      showToast('Document request updated successfully.', 'success');
      setEditItem(null);
      await loadData(true);
      if (trackRequestId === editItem.id) {
        documentRequestService.getTimeline(editItem.id).then((res) => setTimelineData(res.data)).catch(() => {});
      }
    } catch (err) {
      showToast(err.message || 'Failed to update request.', 'error');
    } finally {
      setSavingEdit(false);
    }
  };

  // Open Delete confirmation dialog for an individual request
  const handleStartDelete = (reqItem) => {
    if (!reqItem || !reqItem.id) return;
    setDeleteItem(reqItem);
  };

  // Confirm Delete (strictly deletes only the selected request ID)
  const handleConfirmDelete = async () => {
    if (!deleteItem || !deleteItem.id) return;
    const targetId = deleteItem.id;
    setDeleting(true);
    try {
      await documentRequestService.deleteRequest(targetId);
      showToast('Request deleted successfully.', 'success');
      setDeleteItem(null);
      setRequests((prev) => prev.filter((item) => Number(item.id) !== Number(targetId)));
      if (Number(trackRequestId) === Number(targetId)) {
        setTrackRequestId(null);
        navigate('/my-requests');
      }
      await loadData(true);
    } catch (err) {
      showToast(err.message || 'Failed to delete request.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  // Submit New Request: Validates ID in the backend, manual document type text input, no verification card
  const handleSubmitNewRequest = async (e) => {
    e.preventDefault();
    if (!requestDocType.trim()) {
      showToast('Please enter the requested document type.', 'error');
      return;
    }
    if (!requestEmployeeId.trim()) {
      showToast('Please enter your Student/Employee ID.', 'error');
      return;
    }
    if (!requestDescription.trim()) {
      showToast('Please explain why you need the document in Description.', 'error');
      return;
    }

    setSubmitting(true);
    try {
      const res = await documentRequestService.create({
        document_type: requestDocType.trim(),
        employee_id: requestEmployeeId.trim(),
        description: requestDescription.trim(),
        purpose: requestDescription.trim(),
      });

      showToast(res.message || 'Document request submitted successfully! It is now visible to Super Admin.', 'success');
      setRequestDocType('');
      setRequestDescription('');
      setShowNewRequestForm(false);
      await loadData(true);
    } catch (err) {
      showToast(err.message || 'Failed to submit document request. Please try again.', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  // Submit Clarification Response
  const handleConfirmClarify = async (e) => {
    e.preventDefault();
    if (!clarifyText.trim()) {
      showToast('Please enter your response.', 'error');
      return;
    }
    setClarifying(true);
    try {
      await documentRequestService.respondClarification(clarifyItem.id, clarifyText.trim());
      showToast('Clarification sent to administration.', 'success');
      setClarifyItem(null);
      setClarifyText('');
      await loadData(true);
    } catch (err) {
      showToast(err.message || 'Failed to send clarification.', 'error');
    } finally {
      setClarifying(false);
    }
  };

  // Submit Resubmission
  const handleConfirmResubmit = async (e) => {
    e.preventDefault();
    if (!resubmitItem) return;
    if (!resubmitPurpose.trim()) {
      showToast('Please enter updated details or purpose.', 'error');
      return;
    }

    setResubmitting(true);
    try {
      const res = await documentRequestService.resubmit(resubmitItem.id, {
        purpose: resubmitPurpose.trim(),
        description: resubmitPurpose.trim(),
        additional_info: resubmitPurpose.trim(),
      });

      showToast(res.message || 'Request resubmitted successfully!', 'success');
      setResubmitItem(null);
      await loadData(true);
    } catch (err) {
      showToast(err.message || 'Failed to resubmit request.', 'error');
    } finally {
      setResubmitting(false);
    }
  };

  // Filter requests
  const filteredRequests = useMemo(() => {
    return requests.filter((r) => {
      const q = search.trim().toLowerCase();
      const matchSearch =
        !q ||
        (r.request_number && r.request_number.toLowerCase().includes(q)) ||
        (r.document_type && r.document_type.toLowerCase().includes(q)) ||
        (r.employee_id && r.employee_id.toLowerCase().includes(q)) ||
        (r.purpose && r.purpose.toLowerCase().includes(q)) ||
        (r.description && r.description.toLowerCase().includes(q));

      if (!matchSearch) return false;

      if (filterTab === 'active') {
        return !['Delivered', 'Approved', 'Rejected'].includes(r.status);
      }
      if (filterTab === 'completed') {
        return ['Delivered', 'Approved'].includes(r.status);
      }
      if (filterTab === 'rejected') {
        return r.status === 'Rejected';
      }
      return true;
    });
  }, [requests, search, filterTab]);

  // Shared Modals for Edit, Delete, Clarification, and Resubmit
  const renderSharedModals = () => (
    <>
      {/* 1. EDIT REQUEST MODAL */}
      {editItem && (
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
              maxWidth: 520,
              width: '100%',
              padding: '24px 28px',
              border: '1px solid var(--border-color)',
              boxShadow: 'var(--shadow-overlay)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                Edit Request: {editItem.request_number}
              </h3>
              <button
                type="button"
                onClick={() => setEditItem(null)}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                  fontSize: '1.3rem',
                  padding: 2,
                  lineHeight: 1,
                }}
              >
                ✕
              </button>
            </div>
            <p style={{ margin: '0 0 16px', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
              Update your submitted document requirements below. Only submitted requests awaiting review can be modified.
            </p>

            <form onSubmit={handleConfirmEdit}>
              <div style={{ marginBottom: 14 }}>
                <label
                  style={{
                    display: 'block',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    marginBottom: 6,
                  }}
                >
                  Requested Document Type <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <input
                  type="text"
                  value={editDocType}
                  onChange={(e) => setEditDocType(e.target.value)}
                  placeholder="e.g. Official Transcript, Employment Verification…"
                  required
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.88rem',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ marginBottom: 14 }}>
                <label
                  style={{
                    display: 'block',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    marginBottom: 6,
                  }}
                >
                  Student / Employee ID <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <input
                  type="text"
                  value={editEmployeeId}
                  onChange={(e) => setEditEmployeeId(e.target.value)}
                  placeholder="Enter your student or employee ID"
                  required
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.88rem',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ marginBottom: 18 }}>
                <label
                  style={{
                    display: 'block',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    marginBottom: 6,
                  }}
                >
                  Description &amp; Requirements <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <textarea
                  rows={3}
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  placeholder="Explain why you need the document and any specific details…"
                  required
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.88rem',
                    resize: 'vertical',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setEditItem(null)}
                  style={{
                    padding: '7px 16px',
                    fontSize: '0.85rem',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-secondary)',
                    borderColor: 'var(--border-color)',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="btn-primary"
                  style={{ padding: '7px 20px', fontSize: '0.88rem', fontWeight: 700 }}
                >
                  {savingEdit ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 2. DELETE CONFIRMATION MODAL */}
      {deleteItem && (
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
              maxWidth: 460,
              width: '100%',
              padding: '24px 28px',
              border: '1px solid var(--border-color)',
              boxShadow: 'var(--shadow-overlay)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: '50%',
                  background: 'rgba(239, 68, 68, 0.12)',
                  color: '#EF4444',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <IconTrash size={18} strokeWidth={2} />
              </div>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                  Delete Document Request?
                </h3>
                <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                  This action removes only the selected request
                </span>
              </div>
            </div>

            <p style={{ margin: '0 0 12px', fontSize: '0.84rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
              Are you sure you want to delete request{' '}
              <strong style={{ color: 'var(--text-primary)', fontFamily: 'monospace' }}>
                {deleteItem.request_number}
              </strong>{' '}
              for <strong>{deleteItem.document_type || deleteItem.template_name || 'Official Document'}</strong>?
            </p>
            <div
              style={{
                background: 'rgba(239, 68, 68, 0.08)',
                border: '1px solid rgba(239, 68, 68, 0.25)',
                borderRadius: 6,
                padding: '8px 12px',
                fontSize: '0.78rem',
                color: '#B91C1C',
                marginBottom: 18,
              }}
            >
              Only this selected request will be removed from your requests list. Other requests and historical audit records remain intact.
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button
                type="button"
                className="btn-secondary"
                disabled={deleting}
                onClick={() => setDeleteItem(null)}
                style={{
                  padding: '7px 16px',
                  fontSize: '0.85rem',
                  background: 'var(--bg-primary)',
                  color: 'var(--text-secondary)',
                  borderColor: 'var(--border-color)',
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleConfirmDelete}
                style={{
                  padding: '7px 20px',
                  fontSize: '0.88rem',
                  fontWeight: 700,
                  background: '#EF4444',
                  borderColor: '#DC2626',
                  color: '#ffffff',
                  borderRadius: 6,
                  cursor: 'pointer',
                  border: '1px solid #DC2626',
                }}
              >
                {deleting ? 'Deleting…' : 'Yes, Delete Request'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. CLARIFICATION MODAL */}
      {clarifyItem && (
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
              maxWidth: 520,
              width: '100%',
              padding: '24px 28px',
              border: '1px solid var(--border-color)',
              boxShadow: 'var(--shadow-overlay)',
            }}
          >
            <h3 style={{ margin: '0 0 8px', fontSize: '1.15rem', fontWeight: 800, color: 'var(--text-primary)' }}>
              Respond to Administrator
            </h3>
            <p style={{ margin: '0 0 14px', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
              Request: <strong>{clarifyItem.request_number}</strong> — {clarifyItem.document_type}
            </p>

            {clarifyItem.clarification_message && (
              <div
                style={{
                  background: 'rgba(236, 72, 153, 0.08)',
                  border: '1px solid rgba(236, 72, 153, 0.3)',
                  borderRadius: 6,
                  padding: '10px 14px',
                  fontSize: '0.84rem',
                  marginBottom: 14,
                  color: '#BE185D',
                }}
              >
                <strong>Admin requested: </strong>
                {clarifyItem.clarification_message}
              </div>
            )}

            <form onSubmit={handleConfirmClarify}>
              <div style={{ marginBottom: 16 }}>
                <label
                  style={{
                    display: 'block',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    marginBottom: 6,
                  }}
                >
                  Your Response <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <textarea
                  rows={4}
                  value={clarifyText}
                  onChange={(e) => setClarifyText(e.target.value)}
                  placeholder="Provide the requested details or explanation…"
                  required
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.88rem',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setClarifyItem(null)}
                  style={{
                    padding: '7px 16px',
                    fontSize: '0.85rem',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    borderColor: 'var(--border-color)',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={clarifying}
                  className="btn-primary"
                  style={{ padding: '7px 20px', fontSize: '0.88rem', fontWeight: 700, background: '#EC4899' }}
                >
                  {clarifying ? 'Sending…' : 'Send Clarification'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 4. RESUBMIT MODAL */}
      {resubmitItem && (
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
              maxWidth: 520,
              width: '100%',
              padding: '24px 28px',
              border: '1px solid var(--border-color)',
              boxShadow: 'var(--shadow-overlay)',
            }}
          >
            <h3 style={{ margin: '0 0 8px', fontSize: '1.15rem', fontWeight: 800, color: 'var(--text-primary)' }}>
              Resubmit Request: {resubmitItem.request_number}
            </h3>
            <p style={{ margin: '0 0 14px', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
              Document: {resubmitItem.document_type} (ID: {resubmitItem.employee_id})
            </p>

            <form onSubmit={handleConfirmResubmit}>
              <div style={{ marginBottom: 16 }}>
                <label
                  style={{
                    display: 'block',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    marginBottom: 6,
                  }}
                >
                  Updated Description &amp; Details <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <textarea
                  rows={4}
                  value={resubmitPurpose}
                  onChange={(e) => setResubmitPurpose(e.target.value)}
                  placeholder="Provide corrected details or additional justification…"
                  required
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.88rem',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setResubmitItem(null)}
                  style={{
                    padding: '7px 16px',
                    fontSize: '0.85rem',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    borderColor: 'var(--border-color)',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={resubmitting}
                  className="btn-primary"
                  style={{ padding: '7px 20px', fontSize: '0.88rem', fontWeight: 700 }}
                >
                  {resubmitting ? 'Submitting…' : 'Confirm Resubmission'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );

  // Full-Page View for Track Progress
  const activeTrackingRequest = trackRequestId
    ? requests.find((r) => r.id === trackRequestId || String(r.id) === String(trackRequestId)) ||
      timelineData?.request ||
      null
    : null;

  if (trackRequestId) {
    const modalStages = timelineData?.stages || timelineData?.workflow?.stages || activeTrackingRequest?.workflow_progress?.stages || [];
    const isActionRequired = activeTrackingRequest?.status === 'Info Requested';
    const isRejected = activeTrackingRequest?.status === 'Rejected';
    const isUnderRevision = activeTrackingRequest?.status === 'Under Revision';

    return (
      <div style={{ width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}>
        {/* Top Navigation & Breadcrumb */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 12,
            marginBottom: 20,
          }}
        >
          <button
            type="button"
            onClick={() => {
              setTrackRequestId(null);
              navigate('/my-requests');
            }}
            className="btn-secondary"
            style={{
              padding: '7px 14px',
              fontSize: '0.84rem',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              borderRadius: 6,
              background: 'var(--bg-secondary)',
              color: 'var(--text-primary)',
              borderColor: 'var(--border-color)',
              cursor: 'pointer',
            }}
          >
            <IconArrowLeft size={14} strokeWidth={2.5} />
            <span>Back to My Requests</span>
          </button>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Live Delivery Status:</span>
            {activeTrackingRequest && getStatusBadge(activeTrackingRequest)}
          </div>
        </div>

        {loadingTimeline && !activeTrackingRequest ? (
          <div
            style={{
              padding: 60,
              textAlign: 'center',
              background: 'var(--bg-secondary)',
              borderRadius: 10,
              border: '1px solid var(--border-color)',
              color: 'var(--text-secondary)',
            }}
          >
            Loading request workflow progress…
          </div>
        ) : !activeTrackingRequest ? (
          <div
            style={{
              padding: 48,
              textAlign: 'center',
              background: 'var(--bg-secondary)',
              borderRadius: 10,
              border: '1px solid var(--border-color)',
            }}
          >
            <h3 style={{ margin: 0, color: 'var(--text-primary)' }}>Request Not Found</h3>
            <p style={{ margin: '8px 0 16px', color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
              The requested document tracking record could not be found or has been archived.
            </p>
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setTrackRequestId(null);
                navigate('/my-requests');
              }}
            >
              Return to My Requests
            </button>
          </div>
        ) : (
          <>
            {/* Main Full-Width Header Card */}
            <div
              style={{
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border-color)',
                borderRadius: 10,
                padding: '22px 26px',
                marginBottom: 20,
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  flexWrap: 'wrap',
                  gap: 16,
                }}
              >
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
                    <span
                      style={{
                        fontFamily: 'monospace',
                        fontWeight: 800,
                        fontSize: '1.15rem',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {activeTrackingRequest.request_number || `REQ-${activeTrackingRequest.id}`}
                    </span>
                    {getStatusBadge(activeTrackingRequest)}
                    {activeTrackingRequest.is_resubmitted && (
                      <span
                        style={{
                          fontSize: '0.68rem',
                          padding: '1px 6px',
                          borderRadius: 4,
                          background: '#FEF3C7',
                          color: '#B45309',
                          fontWeight: 700,
                        }}
                      >
                        Resubmitted
                      </span>
                    )}
                  </div>
                  <h1
                    style={{
                      margin: '4px 0 0',
                      fontSize: '1.45rem',
                      fontWeight: 800,
                      color: 'var(--text-primary)',
                      letterSpacing: '-0.02em',
                    }}
                  >
                    {activeTrackingRequest.document_type || activeTrackingRequest.template_name || 'Official Document Request'}
                  </h1>
                  <p style={{ margin: '4px 0 0', fontSize: '0.84rem', color: 'var(--text-secondary)' }}>
                    Submitted on {formatDateTime(activeTrackingRequest.created_at)}
                  </p>
                </div>

                {/* Tracking Action Buttons */}
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  {/* Edit Submitted Request (Protected: only Submitted/Pending) */}
                  {['Submitted', 'Pending'].includes(activeTrackingRequest.status) && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => handleStartEdit(activeTrackingRequest)}
                      style={{
                        padding: '6px 13px',
                        fontSize: '0.82rem',
                        fontWeight: 600,
                        background: 'var(--bg-primary)',
                        color: 'var(--text-primary)',
                        borderColor: 'var(--border-color)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                      title="Edit request details"
                    >
                      <IconEdit size={14} strokeWidth={2} />
                      <span>Edit Request</span>
                    </button>
                  )}

                  {/* Delete Individual Request */}
                  <button
                    type="button"
                    onClick={() => handleStartDelete(activeTrackingRequest)}
                    style={{
                      padding: '6px 13px',
                      fontSize: '0.82rem',
                      fontWeight: 600,
                      borderRadius: 6,
                      color: '#EF4444',
                      background: 'transparent',
                      border: '1px solid rgba(239, 68, 68, 0.35)',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      transition: 'background 0.15s ease',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(239, 68, 68, 0.08)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                    }}
                    title="Delete this request"
                  >
                    <IconTrash size={14} strokeWidth={2} />
                    <span>Delete</span>
                  </button>

                  {/* Clarification Response Action */}
                  {isActionRequired && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => {
                        setClarifyItem(activeTrackingRequest);
                        setClarifyText('');
                      }}
                      style={{
                        padding: '6px 14px',
                        fontSize: '0.82rem',
                        fontWeight: 600,
                        background: '#EC4899',
                        borderColor: '#DB2777',
                      }}
                    >
                      Respond to Admin
                    </button>
                  )}

                  {/* Resubmit Action */}
                  {isRejected && activeTrackingRequest.allow_resubmission && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => {
                        setResubmitItem(activeTrackingRequest);
                        setResubmitPurpose(activeTrackingRequest.purpose || activeTrackingRequest.description || '');
                      }}
                      style={{
                        padding: '6px 14px',
                        fontSize: '0.82rem',
                        fontWeight: 600,
                        background: '#2563EB',
                      }}
                    >
                      Resubmit Request
                    </button>
                  )}
                </div>
              </div>

              {(() => {
                const trackStatusInfo = resolveRecipientDeliveryStatus(activeTrackingRequest);
                return (
                  <>
                    {trackStatusInfo.isDelivered && (
                      <div
                        style={{
                          background: 'rgba(5, 150, 105, 0.08)',
                          border: '1px solid rgba(5, 150, 105, 0.35)',
                          borderRadius: 8,
                          padding: '10px 14px',
                          marginTop: 14,
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          fontSize: '0.84rem',
                          color: '#065F46',
                        }}
                      >
                        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <IconCheck size={15} strokeWidth={2.5} />
                          Successfully delivered document
                        </strong>
                        <span>
                          Status: <strong>Delivered</strong> · Delivery date:{' '}
                          <strong>{formatDateTime(trackStatusInfo.deliveredAt)}</strong>
                        </span>
                      </div>
                    )}

                    {/* Metadata Grid */}
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                        gap: 12,
                        fontSize: '0.82rem',
                        background: 'var(--bg-tertiary)',
                        padding: '14px 18px',
                        borderRadius: 8,
                        marginTop: 18,
                        border: '1px solid var(--border-color)',
                      }}
                    >
                      <div>
                        <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                          Document Title
                        </span>
                        <span style={{ fontWeight: 700, color: 'var(--text-primary)', fontSize: '0.88rem' }}>
                          {activeTrackingRequest.template_name || activeTrackingRequest.document_type || 'Official Document'}
                        </span>
                      </div>
                      <div>
                        <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                          Document Type
                        </span>
                        <span style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: '0.86rem' }}>
                          {activeTrackingRequest.template_category || activeTrackingRequest.document_type || 'Official Document'}
                        </span>
                      </div>
                      <div>
                        <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                          Document ID
                        </span>
                        <span style={{ fontFamily: 'monospace', fontWeight: 700, color: '#2563EB', fontSize: '0.86rem' }}>
                          {activeTrackingRequest.doc_uuid || '—'}
                        </span>
                      </div>
                      {activeTrackingRequest.verification_code && (
                        <div>
                          <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                            Verification Code
                          </span>
                          <span style={{ fontFamily: 'monospace', fontWeight: 700, color: 'var(--text-primary)', fontSize: '0.86rem' }}>
                            {activeTrackingRequest.verification_code}
                          </span>
                        </div>
                      )}
                      <div>
                        <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                          Authoritative Recipient
                        </span>
                        <span style={{ fontWeight: 700, color: 'var(--text-primary)', fontSize: '0.88rem' }}>
                          {activeTrackingRequest.requester_name || user?.full_name || 'Authorized Recipient'}
                        </span>
                      </div>
                      <div>
                        <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                          Student / Employee ID
                        </span>
                        <span style={{ fontFamily: 'monospace', fontWeight: 700, color: '#2563EB', fontSize: '0.88rem' }}>
                          {activeTrackingRequest.employee_id || '—'}
                        </span>
                      </div>
                      <div>
                        <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                          Delivery Status
                        </span>
                        <span style={{ color: trackStatusInfo.color, fontWeight: 700, fontSize: '0.86rem' }}>
                          {trackStatusInfo.label}
                        </span>
                      </div>
                      {trackStatusInfo.isDelivered && (
                        <div>
                          <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                            Delivery Date
                          </span>
                          <span style={{ color: 'var(--text-primary)', fontWeight: 700, fontSize: '0.86rem' }}>
                            {formatDateTime(trackStatusInfo.deliveredAt)}
                          </span>
                        </div>
                      )}
                    </div>
                  </>
                );
              })()}

              {/* Description */}
              <div style={{ marginTop: 14, fontSize: '0.86rem', color: 'var(--text-secondary)' }}>
                <strong style={{ color: 'var(--text-primary)' }}>Description: </strong>
                {activeTrackingRequest.description || activeTrackingRequest.purpose || 'No description provided.'}
              </div>

              {/* Notice Banners */}
              {isActionRequired && activeTrackingRequest.clarification_message && (
                <div
                  style={{
                    background: 'rgba(236, 72, 153, 0.08)',
                    border: '1px solid rgba(236, 72, 153, 0.3)',
                    borderRadius: 6,
                    padding: '10px 14px',
                    fontSize: '0.84rem',
                    marginTop: 14,
                    color: '#BE185D',
                  }}
                >
                  <strong>Administrator Notice: </strong>
                  {activeTrackingRequest.clarification_message}
                </div>
              )}

              {isUnderRevision && (
                <div
                  style={{
                    background: 'rgba(245, 158, 11, 0.08)',
                    border: '1px solid rgba(245, 158, 11, 0.3)',
                    borderRadius: 6,
                    padding: '10px 14px',
                    fontSize: '0.84rem',
                    marginTop: 14,
                    color: '#B45309',
                  }}
                >
                  <strong>Approver Revision Notice: </strong>
                  The document is undergoing revisions requested by the approver.
                </div>
              )}

              {isRejected && (
                <div
                  style={{
                    background: 'rgba(239, 68, 68, 0.08)',
                    border: '1px solid rgba(239, 68, 68, 0.3)',
                    borderRadius: 6,
                    padding: '10px 14px',
                    fontSize: '0.84rem',
                    marginTop: 14,
                    color: '#B91C1C',
                  }}
                >
                  <strong>Request Rejected: </strong>
                  {activeTrackingRequest.rejection_reason || 'Administrative Decision'}
                  {activeTrackingRequest.rejection_explanation && (
                    <span style={{ display: 'block', marginTop: 3 }}>
                      {activeTrackingRequest.rejection_explanation}
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Workflow Progress Tracker Section (Full-Width) */}
            <div
              style={{
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border-color)',
                borderRadius: 10,
                padding: '20px 24px',
                marginBottom: 20,
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: 16,
                  paddingBottom: 10,
                  borderBottom: '1px solid var(--border-color)',
                }}
              >
                <div>
                  <h3 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                    Live Document Progress
                  </h3>
                  <span style={{ fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
                    Step-by-step live status synced directly from the backend workflow
                  </span>
                </div>
                <span
                  style={{
                    fontSize: '0.74rem',
                    fontWeight: 700,
                    color: sseConnected ? '#10B981' : '#2563EB',
                    background: sseConnected ? 'rgba(16, 185, 129, 0.1)' : 'rgba(37, 99, 235, 0.08)',
                    padding: '3px 8px',
                    borderRadius: 12,
                    border: sseConnected ? '1px solid rgba(16, 185, 129, 0.3)' : '1px solid rgba(37, 99, 235, 0.25)',
                  }}
                >
                  {sseConnected ? '● Live Real-Time Sync' : '● Auto-Sync Active'}
                </span>
              </div>

              {loadingTimeline ? (
                <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)' }}>
                  Loading live workflow progress…
                </div>
              ) : (
                <WorkflowProgressTracker
                  stages={modalStages}
                  request={activeTrackingRequest}
                  sseConnected={sseConnected}
                />
              )}
            </div>
          </>
        )}

        {renderSharedModals()}
      </div>
    );
  }

  return (
    <div style={{ width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}>
      {/* Top Banner & Header */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 16,
          marginBottom: 20,
        }}
      >
        <div>
          <h1
            style={{
              margin: 0,
              fontSize: '1.65rem',
              fontWeight: 800,
              color: 'var(--text-primary)',
              letterSpacing: '-0.02em',
            }}
          >
            My Requests
          </h1>
          <p
            style={{
              margin: '4px 0 0',
              color: 'var(--text-secondary)',
              fontSize: '0.88rem',
            }}
          >
            Track your requested official documents and live workflow stages in real time.
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            type="button"
            className="btn-primary"
            onClick={() => setShowNewRequestForm((prev) => !prev)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '7px 16px',
              fontSize: '0.84rem',
              fontWeight: 600,
              borderRadius: 6,
            }}
          >
            {showNewRequestForm ? (
              <>
                <IconClose size={13} strokeWidth={2.5} />
                <span>Close Form</span>
              </>
            ) : (
              <>
                <IconPlus size={13} strokeWidth={2.5} />
                <span>New Request</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* ======================================================== */}
      {/* COLLAPSIBLE SIMPLE REQUEST FORM                          */}
      {/* Strict: Document Type, Student/Employee ID, Description  */}
      {/* NO Verification Card displayed!                          */}
      {/* ======================================================== */}
      {showNewRequestForm && (
        <div
          style={{
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-color)',
            borderRadius: 10,
            padding: '20px 24px',
            marginBottom: 24,
            boxShadow: 'var(--shadow-overlay)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                Submit Document Request
              </h3>
              <p style={{ margin: '2px 0 0', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                Enter your document requirements. Your organization profile is linked automatically in the backend.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowNewRequestForm(false)}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--text-secondary)',
                fontSize: '1.2rem',
                cursor: 'pointer',
                padding: '2px 8px',
              }}
            >
              ×
            </button>
          </div>

          <form onSubmit={handleSubmitNewRequest}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                gap: 16,
                marginBottom: 16,
              }}
            >
              {/* Field 1: Document Type (Manual Text Input) */}
              <div>
                <label
                  style={{
                    display: 'block',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    marginBottom: 6,
                  }}
                >
                  Document Type <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <input
                  type="text"
                  value={requestDocType}
                  onChange={(e) => setRequestDocType(e.target.value)}
                  placeholder="e.g. Official Transcript, Degree Certificate, Employment Letter..."
                  required
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.88rem',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              {/* Field 2: Student / Employee ID */}
              <div>
                <label
                  style={{
                    display: 'block',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    marginBottom: 6,
                  }}
                >
                  Student / Employee ID <span style={{ color: '#EF4444' }}>*</span>
                </label>
                <input
                  type="text"
                  placeholder="e.g. EMP-1001 or STU-2024-001"
                  value={requestEmployeeId}
                  onChange={(e) => setRequestEmployeeId(e.target.value)}
                  required
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.88rem',
                    fontFamily: 'monospace',
                    boxSizing: 'border-box',
                  }}
                />
              </div>
            </div>

            {/* Field 3: Description */}
            <div style={{ marginBottom: 18 }}>
              <label
                style={{
                  display: 'block',
                  fontSize: '0.82rem',
                  fontWeight: 700,
                  color: 'var(--text-primary)',
                  marginBottom: 6,
                }}
              >
                Description &amp; Requirements <span style={{ color: '#EF4444' }}>*</span>
              </label>
              <textarea
                rows={3}
                placeholder="Explain why you need the document and any additional details (e.g. purpose of submission, special remarks)…"
                value={requestDescription}
                onChange={(e) => setRequestDescription(e.target.value)}
                required
                style={{
                  width: '100%',
                  padding: '8px 12px',
                  borderRadius: 6,
                  border: '1px solid var(--border-color)',
                  background: 'var(--bg-primary)',
                  color: 'var(--text-primary)',
                  fontSize: '0.88rem',
                  resize: 'vertical',
                  boxSizing: 'border-box',
                }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowNewRequestForm(false)}
                style={{
                  padding: '7px 16px',
                  fontSize: '0.85rem',
                  background: 'var(--bg-secondary)',
                  color: 'var(--text-secondary)',
                  borderColor: 'var(--border-color)',
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="btn-primary"
                style={{
                  padding: '7px 20px',
                  fontSize: '0.88rem',
                  fontWeight: 700,
                  borderRadius: 6,
                  minWidth: 140,
                }}
              >
                {submitting ? 'Submitting…' : 'Submit Request'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Filter Tabs & Search Controls */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
          marginBottom: 16,
        }}
      >
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {[
            { id: 'all', label: `All (${requests.length})` },
            { id: 'active', label: `Active (${requests.filter((r) => !['Delivered', 'Approved', 'Rejected'].includes(r.status)).length})` },
            { id: 'completed', label: `Completed (${requests.filter((r) => ['Delivered', 'Approved'].includes(r.status)).length})` },
            { id: 'rejected', label: `Rejected (${requests.filter((r) => r.status === 'Rejected').length})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilterTab(tab.id)}
              style={{
                padding: '6px 14px',
                borderRadius: 20,
                fontSize: '0.82rem',
                fontWeight: 700,
                border: '1px solid',
                cursor: 'pointer',
                background: filterTab === tab.id ? 'var(--primary)' : 'var(--bg-secondary)',
                color: filterTab === tab.id ? '#ffffff' : 'var(--text-secondary)',
                borderColor: filterTab === tab.id ? 'var(--primary)' : 'var(--border-color)',
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <input
          type="text"
          placeholder="Search by ID, type, description…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{
            width: 260,
            maxWidth: '100%',
            padding: '7px 12px',
            borderRadius: 6,
            border: '1px solid var(--border-color)',
            background: 'var(--bg-secondary)',
            color: 'var(--text-primary)',
            fontSize: '0.85rem',
            boxSizing: 'border-box',
          }}
        />
      </div>

      {/* Requests List */}
      {loading ? (
        <div
          style={{
            padding: 48,
            textAlign: 'center',
            color: 'var(--text-secondary)',
            background: 'var(--bg-secondary)',
            borderRadius: 10,
            border: '1px solid var(--border-color)',
          }}
        >
          Loading your document requests…
        </div>
      ) : filteredRequests.length === 0 ? (
        <div
          style={{
            padding: 48,
            textAlign: 'center',
            background: 'var(--bg-secondary)',
            borderRadius: 10,
            border: '1px dashed var(--border-color)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12, color: 'var(--text-muted)' }}>
            <IconDocument size={34} strokeWidth={1.5} />
          </div>
          <h4 style={{ margin: 0, fontWeight: 700, color: 'var(--text-primary)' }}>
            {requests.length === 0 ? 'No document requests submitted yet' : 'No requests match your search/filter'}
          </h4>
          <p style={{ margin: '6px 0 16px', color: 'var(--text-secondary)', fontSize: '0.86rem' }}>
            {requests.length === 0
              ? 'Click "New Request" above to request an official certificate or transcript.'
              : 'Clear your search term or switch filters to view other requests.'}
          </p>
          {requests.length === 0 && (
            <button
              type="button"
              className="btn-primary"
              onClick={() => setShowNewRequestForm(true)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '7px 16px',
                fontSize: '0.84rem',
                fontWeight: 600,
              }}
            >
              <IconPlus size={13} strokeWidth={2.5} />
              <span>Create First Request</span>
            </button>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {filteredRequests.map((r) => {
            const statusInfo = resolveRecipientDeliveryStatus(r);
            const isDelivered = statusInfo.isDelivered;
            const prog = r.workflow_progress || {};
            const stages = prog.stages || [
              { id: 'request_received', title: 'Request Received', percent: 20, label: 'Request submitted and received by the system', completed: Boolean(r.assigned_to || r.generated_doc_id), active: !r.assigned_to && !r.generated_doc_id, timestamp: r.created_at },
              { id: 'document_processing', title: 'Document Processing', percent: 40, label: 'Document generation & processing', completed: Boolean(r.generated_doc_id), active: Boolean(r.assigned_to && !r.generated_doc_id), timestamp: r.generated_at },
              { id: 'approval', title: 'Approval', percent: 60, label: 'Approver review & approval', completed: ['Approved', 'Delivered'].includes(r.status), active: Boolean(r.generated_doc_id && !['Approved', 'Delivered'].includes(r.status)) },
              { id: 'digital_signature', title: 'Digital Signature', percent: 80, label: 'Cryptographic signature verification', completed: ['Approved', 'Delivered'].includes(r.status), active: false },
              { id: 'delivery', title: 'Delivery', percent: 100, label: isDelivered ? 'Successfully delivered to recipient' : 'Pending Delivery', completed: isDelivered, active: r.status === 'Approved' && !isDelivered },
            ];
            const isUnderRevision = prog.is_under_revision;
            const isRejected = r.status === 'Rejected';
            const isActionRequired = r.status === 'Info Requested';

            return (
              <div
                key={r.id}
                style={{
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border-color)',
                  borderRadius: 10,
                  padding: '16px 20px',
                  boxShadow: 'var(--shadow-sm)',
                  borderLeft: isRejected
                    ? '4px solid #EF4444'
                    : isDelivered
                    ? '4px solid #059669'
                    : isActionRequired
                    ? '4px solid #EC4899'
                    : '4px solid var(--primary)',
                }}
              >
                {/* Request Header Row */}
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    flexWrap: 'wrap',
                    gap: 12,
                    marginBottom: 12,
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span
                        style={{
                          fontSize: '0.98rem',
                          fontWeight: 800,
                          color: 'var(--text-primary)',
                          fontFamily: 'monospace',
                        }}
                      >
                        {r.request_number}
                      </span>
                      {getStatusBadge(r)}
                      {r.is_resubmitted && (
                        <span
                          style={{
                            fontSize: '0.68rem',
                            padding: '1px 6px',
                            borderRadius: 4,
                            background: '#FEF3C7',
                            color: '#B45309',
                            fontWeight: 700,
                          }}
                        >
                          Resubmitted
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: '0.92rem',
                        fontWeight: 700,
                        color: 'var(--text-primary)',
                        marginTop: 4,
                      }}
                    >
                      {r.document_type || r.template_name || 'Official Document'}
                    </div>
                  </div>

                  {/* Top Right Actions */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    {/* Track Request Full-Page trigger */}
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => {
                        setTrackRequestId(r.id);
                        navigate(`/my-requests/${r.id}`);
                      }}
                      style={{
                        padding: '5px 12px',
                        fontSize: '0.8rem',
                        fontWeight: 600,
                        background: 'var(--bg-primary)',
                        color: 'var(--text-primary)',
                        borderColor: 'var(--border-color)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <IconTimeline size={13} strokeWidth={2} />
                      <span>Track Progress</span>
                    </button>

                    {/* Edit Submitted Request (Protected: only Submitted/Pending) */}
                    {['Submitted', 'Pending'].includes(r.status) && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => handleStartEdit(r)}
                        style={{
                          padding: '5px 11px',
                          fontSize: '0.8rem',
                          fontWeight: 600,
                          background: 'var(--bg-primary)',
                          color: 'var(--text-primary)',
                          borderColor: 'var(--border-color)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                        title="Edit request details"
                      >
                        <IconEdit size={13} strokeWidth={2} />
                        <span>Edit</span>
                      </button>
                    )}

                    {/* Delete Individual Request */}
                    <button
                      type="button"
                      onClick={() => handleStartDelete(r)}
                      style={{
                        padding: '5px 11px',
                        fontSize: '0.8rem',
                        fontWeight: 600,
                        borderRadius: 6,
                        color: '#EF4444',
                        background: 'transparent',
                        border: '1px solid rgba(239, 68, 68, 0.35)',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        transition: 'color 0.15s ease, background 0.15s ease, border-color 0.15s ease',
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = 'rgba(239, 68, 68, 0.08)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'transparent';
                      }}
                      title="Delete this request"
                    >
                      <IconTrash size={13} strokeWidth={2} />
                      <span>Delete</span>
                    </button>

                    {/* Respond to Clarification */}
                    {isActionRequired && (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => {
                          setClarifyItem(r);
                          setClarifyText('');
                        }}
                        style={{
                          padding: '5px 12px',
                          fontSize: '0.78rem',
                          fontWeight: 600,
                          background: '#EC4899',
                          borderColor: '#DB2777',
                        }}
                      >
                        Respond to Admin
                      </button>
                    )}

                    {/* Resubmit if rejected and resubmission permitted */}
                    {isRejected && r.allow_resubmission && (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => {
                          setResubmitItem(r);
                          setResubmitPurpose(r.purpose || r.description || '');
                        }}
                        style={{
                          padding: '5px 12px',
                          fontSize: '0.78rem',
                          fontWeight: 600,
                          background: '#2563EB',
                        }}
                      >
                        Resubmit Request
                      </button>
                    )}
                  </div>
                </div>

                {isDelivered && (
                  <div
                    style={{
                      background: 'rgba(5, 150, 105, 0.08)',
                      border: '1px solid rgba(5, 150, 105, 0.3)',
                      borderRadius: 6,
                      padding: '8px 12px',
                      marginBottom: 12,
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      fontSize: '0.82rem',
                      color: '#065F46',
                    }}
                  >
                    <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <IconCheck size={14} strokeWidth={2.5} />
                      Successfully delivered document
                    </strong>
                    <span>
                      Status: <strong>Delivered</strong> · Delivery date:{' '}
                      <strong>{formatDateTime(statusInfo.deliveredAt)}</strong>
                    </span>
                  </div>
                )}

                {/* Request Metadata Grid */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                    gap: 12,
                    fontSize: '0.82rem',
                    background: 'var(--bg-tertiary)',
                    padding: '10px 14px',
                    borderRadius: 6,
                    marginBottom: 14,
                  }}
                >
                  <div>
                    <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.74rem' }}>
                      Document Title
                    </span>
                    <span style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
                      {r.template_name || r.document_type || 'Official Document'}
                    </span>
                  </div>

                  <div>
                    <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.74rem' }}>
                      Document Type
                    </span>
                    <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                      {r.template_category || r.document_type || 'Official Document'}
                    </span>
                  </div>

                  <div>
                    <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.74rem' }}>
                      Document ID
                    </span>
                    <span style={{ fontWeight: 700, fontFamily: 'monospace', color: '#2563EB' }}>
                      {r.doc_uuid || '—'}
                    </span>
                  </div>

                  {r.verification_code && (
                    <div>
                      <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.74rem' }}>
                        Verification Code
                      </span>
                      <span style={{ fontWeight: 700, fontFamily: 'monospace', color: 'var(--text-primary)' }}>
                        {r.verification_code}
                      </span>
                    </div>
                  )}

                  <div>
                    <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.74rem' }}>
                      Delivery Status
                    </span>
                    <span style={{ color: statusInfo.color, fontWeight: 700 }}>
                      {statusInfo.label}
                    </span>
                  </div>

                  {isDelivered && (
                    <div>
                      <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.74rem' }}>
                        Delivery Date
                      </span>
                      <span style={{ color: 'var(--text-primary)', fontWeight: 700 }}>
                        {formatDateTime(statusInfo.deliveredAt)}
                      </span>
                    </div>
                  )}

                  <div>
                    <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.74rem' }}>
                      Student/Employee ID
                    </span>
                    <span style={{ fontWeight: 700, fontFamily: 'monospace', color: 'var(--text-primary)' }}>
                      {r.employee_id || '-'}
                    </span>
                  </div>

                  <div>
                    <span style={{ color: 'var(--text-secondary)', display: 'block', fontSize: '0.74rem' }}>
                      Submission Date
                    </span>
                    <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                      {formatDateTime(r.created_at)}
                    </span>
                  </div>
                </div>

                {/* Description Text */}
                <div style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', marginBottom: 14 }}>
                  <strong style={{ color: 'var(--text-primary)' }}>Description: </strong>
                  {r.description || r.purpose || 'No description provided.'}
                </div>

                {/* Clarification Alert if Action Needed */}
                {isActionRequired && r.clarification_message && (
                  <div
                    style={{
                      background: 'rgba(236, 72, 153, 0.08)',
                      border: '1px solid rgba(236, 72, 153, 0.3)',
                      borderRadius: 6,
                      padding: '8px 12px',
                      fontSize: '0.82rem',
                      marginBottom: 14,
                      color: '#BE185D',
                    }}
                  >
                    <strong>Administrator Notice: </strong>
                    {r.clarification_message}
                  </div>
                )}

                {/* Revision Alert if Under Revision */}
                {isUnderRevision && (
                  <div
                    style={{
                      background: 'rgba(245, 158, 11, 0.08)',
                      border: '1px solid rgba(245, 158, 11, 0.3)',
                      borderRadius: 6,
                      padding: '8px 12px',
                      fontSize: '0.82rem',
                      marginBottom: 14,
                      color: '#B45309',
                    }}
                  >
                    <strong>Approver Revision Notice: </strong>
                    The document is undergoing revisions requested by the approver.
                    {(r.revision_reason || prog.stages?.find((s) => s.id === 'approval_in_progress' || s.id === 'approval')?.revision_reason) && (
                      <span style={{ display: 'block', marginTop: 2 }}>
                        Reason: {r.revision_reason || prog.stages?.find((s) => s.id === 'approval_in_progress' || s.id === 'approval')?.revision_reason}
                      </span>
                    )}
                  </div>
                )}

                {/* Rejection Alert */}
                {isRejected && (
                  <div
                    style={{
                      background: 'rgba(239, 68, 68, 0.08)',
                      border: '1px solid rgba(239, 68, 68, 0.3)',
                      borderRadius: 6,
                      padding: '8px 12px',
                      fontSize: '0.82rem',
                      marginBottom: 14,
                      color: '#B91C1C',
                    }}
                  >
                    <strong>Request Rejected: </strong>
                    {r.rejection_reason || 'Administrative Decision'}
                    {r.rejection_explanation && <span style={{ display: 'block', marginTop: 2 }}>{r.rejection_explanation}</span>}
                  </div>
                )}

                {/* ======================================================== */}
                {/* DYNAMIC REAL-TIME STEP-BY-STEP PROGRESS INDICATOR        */}
                {/* ======================================================== */}
                {!isRejected && (
                  <div
                    style={{
                      borderTop: '1px solid var(--border-color)',
                      paddingTop: 12,
                    }}
                  >
                    <WorkflowProgressTracker
                      stages={stages}
                      request={r}
                      compact
                      sseConnected={sseConnected}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Shared Modals: Edit, Delete Confirmation, Clarification, Resubmit */}
      {renderSharedModals()}
    </div>
  );
}
