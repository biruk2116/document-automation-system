import { useEffect, useState, useMemo, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { Chart } from 'chart.js/auto';
import { useAuth } from '../hooks/useAuth';
import { useToast } from '../hooks/useToast';
import { documentRequestService } from '../services/documentRequestService';
import { ROLES } from '../utils/roles';
import { IconGenerate, IconArrowRight } from '../components/common/ActionIcons';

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
};

function getStatusBadge(st) {
  const conf = STATUS_CONFIG[st] || STATUS_CONFIG['Pending'];
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '3px 9px',
        borderRadius: 14,
        fontSize: '0.74rem',
        fontWeight: 700,
        color: conf.color,
        background: conf.bg,
        border: `1px solid ${conf.border}`,
        whiteSpace: 'nowrap',
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: conf.color, marginRight: 6 }} />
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

export default function SuperAdminRequestsPage() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const isGenerator = user?.role === ROLES.GENERATOR;
  const isSuperAdmin = user?.role === ROLES.SUPER_ADMIN || user?.role === ROLES.SYSTEM_ADMIN;

  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);

  // Overview stats
  const [overviewStats, setOverviewStats] = useState({
    statusCounts: { Submitted: 0, Pending: 0, 'In Progress': 0, Approved: 0, Delivered: 0, Rejected: 0, total: 0 },
  });

  // Modern Clean Filter Controls (No 7-tab bar)
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');

  // Chart Canvas Ref
  const statusChartRef = useRef(null);
  const statusChartInstance = useRef(null);

  const loadAll = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [reqRes, statsRes] = await Promise.all([
        documentRequestService.getAll(),
        isSuperAdmin ? documentRequestService.getAdminOverviewStats().catch(() => ({ data: null })) : Promise.resolve({ data: null }),
      ]);

      setRequests(reqRes.data || []);
      if (statsRes && statsRes.data) {
        setOverviewStats(statsRes.data);
      }
    } catch (err) {
      if (!silent) showToast(err.message || 'Failed to load requests.', 'error');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    const deepReqId = searchParams.get('request');
    if (deepReqId) {
      navigate(`/admin/document-requests/${encodeURIComponent(deepReqId)}`, { replace: true });
      return;
    }

    loadAll();

    // Real-time automatic polling every 4 seconds without manual refresh
    const interval = setInterval(() => loadAll(true), 4000);

    // Refresh immediately on window focus
    const handleFocus = () => loadAll(true);
    window.addEventListener('focus', handleFocus);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', handleFocus);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Deep-link ?request=ID navigates directly to the dedicated full-screen page
  useEffect(() => {
    const reqId = searchParams.get('request');
    if (reqId) {
      navigate(`/admin/document-requests/${reqId}`, { replace: true });
    }
  }, [searchParams, navigate]);

  // Render Charts
  useEffect(() => {
    if (!statusChartRef.current || !isSuperAdmin) return;
    if (statusChartInstance.current) {
      statusChartInstance.current.destroy();
      statusChartInstance.current = null;
    }

    const counts = overviewStats.statusCounts || {};
    const ctx = statusChartRef.current.getContext('2d');

    statusChartInstance.current = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: ['New / Submitted', 'In Progress', 'Completed', 'Rejected'],
        datasets: [
          {
            data: [
              (counts.Submitted || 0) + (counts.Pending || 0) + (counts['Under Review'] || 0),
              (counts['In Progress'] || 0) + (counts.Assigned || 0),
              (counts.Approved || 0) + (counts.Delivered || 0),
              counts.Rejected || 0,
            ],
            backgroundColor: ['#F59E0B', '#3B82F6', '#10B981', '#EF4444'],
            borderColor: ['#D97706', '#2563EB', '#059669', '#DC2626'],
            borderWidth: 1.5,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 12, font: { size: 11, weight: '600' } } },
        },
      },
    });

    return () => {
      if (statusChartInstance.current) {
        statusChartInstance.current.destroy();
        statusChartInstance.current = null;
      }
    };
  }, [overviewStats.statusCounts, isSuperAdmin]);

  // Filter requests based on statusFilter & search
  const filteredRequests = useMemo(() => {
    return requests.filter((r) => {
      const st = (r.status || '').toLowerCase();
      let matchStatus = true;
      if (statusFilter !== 'all') {
        matchStatus = st === statusFilter.toLowerCase();
      }

      const q = search.trim().toLowerCase();
      const matchSearch =
        !q ||
        (r.request_number && r.request_number.toLowerCase().includes(q)) ||
        (r.requester_name && r.requester_name.toLowerCase().includes(q)) ||
        (r.requester_email && r.requester_email.toLowerCase().includes(q)) ||
        (r.employee_id && r.employee_id.toLowerCase().includes(q)) ||
        (r.purpose && r.purpose.toLowerCase().includes(q)) ||
        (r.description && r.description.toLowerCase().includes(q)) ||
        (r.document_type && r.document_type.toLowerCase().includes(q)) ||
        (r.assigned_to_name && r.assigned_to_name.toLowerCase().includes(q));

      return matchStatus && matchSearch;
    });
  }, [requests, statusFilter, search]);

  return (
    <div style={{ padding: '20px 24px', width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}>
      {/* Page Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 16 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: '1.65rem', fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '-0.02em' }}>
            {isGenerator ? 'Assigned Documents' : 'Document Requests Management'}
          </h1>
          <p style={{ margin: '4px 0 0', color: 'var(--text-secondary)', fontSize: '0.86rem' }}>
            {isGenerator
              ? 'Documents assigned to you by the Super Admin.'
              : 'Review recipient requests, verify authoritative identities, and manage workflows with full-screen inspection.'}
          </p>
        </div>
      </div>

      {/* KPI & Status Overview Cards */}
      {isSuperAdmin && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14, marginBottom: 18 }}>
          <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: 10, padding: '14px 18px', minHeight: 180, display: 'flex', flexDirection: 'column' }}>
            <h3 style={{ margin: '0 0 8px', fontSize: '0.88rem', fontWeight: 700, color: 'var(--text-primary)' }}>Overall Requests by Status</h3>
            <div style={{ position: 'relative', flex: 1, minHeight: 140 }}>
              <canvas ref={statusChartRef} />
            </div>
          </div>

          <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: 10, padding: '14px 18px', display: 'flex', flexDirection: 'column' }}>
            <h3 style={{ margin: '0 0 8px', fontSize: '0.88rem', fontWeight: 700, color: 'var(--text-primary)' }}>Requests KPI Summary</h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8, marginTop: 4 }}>
              <div style={{ background: 'var(--bg-tertiary)', padding: '10px 12px', borderRadius: 6, border: '1px solid var(--border-color)' }}>
                <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', fontWeight: 700, textTransform: 'uppercase' }}>New / Pending</span>
                <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#F59E0B', marginTop: 2 }}>
                  {(overviewStats.statusCounts?.Submitted || 0) + (overviewStats.statusCounts?.Pending || 0)}
                </div>
              </div>
              <div style={{ background: 'var(--bg-tertiary)', padding: '10px 12px', borderRadius: 6, border: '1px solid var(--border-color)' }}>
                <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', fontWeight: 700, textTransform: 'uppercase' }}>Assigned</span>
                <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#8B5CF6', marginTop: 2 }}>
                  {overviewStats.statusCounts?.Assigned || 0}
                </div>
              </div>
              <div style={{ background: 'var(--bg-tertiary)', padding: '10px 12px', borderRadius: 6, border: '1px solid var(--border-color)' }}>
                <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', fontWeight: 700, textTransform: 'uppercase' }}>In Progress</span>
                <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#3B82F6', marginTop: 2 }}>
                  {overviewStats.statusCounts?.['In Progress'] || 0}
                </div>
              </div>
              <div style={{ background: 'var(--bg-tertiary)', padding: '10px 12px', borderRadius: 6, border: '1px solid var(--border-color)' }}>
                <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', fontWeight: 700, textTransform: 'uppercase' }}>Completed</span>
                <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#10B981', marginTop: 2 }}>
                  {(overviewStats.statusCounts?.Approved || 0) + (overviewStats.statusCounts?.Delivered || 0)}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Clean, Modern Controls Bar (Removed 7-Tab Bar) */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
          marginBottom: 16,
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)',
          borderRadius: 8,
          padding: '12px 16px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', flex: 1 }}>
          <input
            type="text"
            placeholder="Search by request number, recipient name, ID, document type…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{
              minWidth: 260,
              maxWidth: 420,
              flex: 1,
              padding: '8px 14px',
              borderRadius: 6,
              border: '1px solid var(--border-color)',
              background: 'var(--bg-primary)',
              color: 'var(--text-primary)',
              fontSize: '0.86rem',
              boxSizing: 'border-box',
            }}
          />

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{
              padding: '8px 12px',
              borderRadius: 6,
              border: '1px solid var(--border-color)',
              background: 'var(--bg-primary)',
              color: 'var(--text-primary)',
              fontSize: '0.86rem',
              cursor: 'pointer',
            }}
          >
            <option value="all">All Statuses ({requests.length})</option>
            <option value="Submitted">Submitted</option>
            <option value="Under Review">Under Review</option>
            <option value="Info Requested">Clarification Needed</option>
            <option value="Assigned">Assigned</option>
            <option value="In Progress">In Progress</option>
            <option value="Approved">Approved</option>
            <option value="Delivered">Delivered</option>
            <option value="Rejected">Rejected</option>
          </select>
        </div>

        <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', fontWeight: 600 }}>
          Showing <strong>{filteredRequests.length}</strong> of {requests.length} requests
        </div>
      </div>

      {/* ======================================================== */}
      {/* REDESIGNED MODERN COMPACT REQUEST LIST                   */}
      {/* (Replaces crowded 8-column table with clear cards)      */}
      {/* One prominent action: "Review Request →"                 */}
      {/* ======================================================== */}
      {loading ? (
        <div style={{ padding: 48, textAlign: 'center', color: 'var(--text-secondary)', background: 'var(--bg-secondary)', borderRadius: 10, border: '1px solid var(--border-color)' }}>
          Loading document requests…
        </div>
      ) : filteredRequests.length === 0 ? (
        <div style={{ padding: 48, textAlign: 'center', background: 'var(--bg-secondary)', borderRadius: 10, border: '1px dashed var(--border-color)' }}>
          <h4 style={{ margin: 0, fontWeight: 700, color: 'var(--text-primary)', fontSize: '1rem' }}>No document requests found</h4>
          <p style={{ margin: '6px 0 0', color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
            Try clearing your search term or selecting a different status filter.
          </p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {filteredRequests.map((r) => {
            const isRejected = r.status === 'Rejected';
            const isDelivered = r.status === 'Delivered';
            const isActionReq = r.status === 'Info Requested';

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
                    : isActionReq
                    ? '4px solid #EC4899'
                    : '4px solid var(--primary)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 16,
                  transition: 'transform 0.15s ease, box-shadow 0.15s ease',
                }}
              >
                {/* Left Block: Request Details */}
                <div style={{ flex: 1, minWidth: 280 }}>
                  {/* Top Line: Request Number, Status, Resubmit tag & Timestamp */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
                    <span
                      style={{
                        fontFamily: 'monospace',
                        fontWeight: 800,
                        fontSize: '0.96rem',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {r.request_number}
                    </span>
                    {getStatusBadge(r.status)}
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
                    <span style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', marginLeft: 'auto' }}>
                      {formatDateTime(r.created_at)}
                    </span>
                  </div>

                  {/* Document Type Heading */}
                  <div
                    style={{
                      fontSize: '1.02rem',
                      fontWeight: 800,
                      color: 'var(--text-primary)',
                      marginBottom: 6,
                    }}
                  >
                    {r.document_type || r.template_name || 'Official Document'}
                  </div>

                  {/* Authoritative Recipient Identity Info Row */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 16,
                      fontSize: '0.82rem',
                      color: 'var(--text-secondary)',
                      flexWrap: 'wrap',
                      marginBottom: 8,
                    }}
                  >
                    <div>
                      <span>Recipient: </span>
                      <strong style={{ color: 'var(--text-primary)' }}>
                        {r.requester_name || 'Authorized Recipient'}
                      </strong>
                    </div>

                    <div>
                      <span>ID: </span>
                      <strong style={{ fontFamily: 'monospace', color: 'var(--primary)' }}>
                        {r.employee_id || '—'}
                      </strong>
                    </div>

                    <div>
                      <span>Email: </span>
                      <span style={{ color: 'var(--text-primary)' }}>
                        {r.requester_email || '—'}
                      </span>
                    </div>

                    {r.assigned_to_name && (
                      <div
                        style={{
                          background: 'var(--bg-tertiary)',
                          padding: '2px 8px',
                          borderRadius: 4,
                          fontSize: '0.74rem',
                          color: 'var(--text-primary)',
                          border: '1px solid var(--border-color)',
                        }}
                      >
                        Generator: <strong>{r.assigned_to_name}</strong>
                      </div>
                    )}
                  </div>

                  {/* Purpose / Description Clamped Snippet */}
                  <div
                    style={{
                      fontSize: '0.84rem',
                      color: 'var(--text-secondary)',
                      lineHeight: 1.4,
                      maxWidth: 780,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <strong style={{ color: 'var(--text-primary)' }}>Description: </strong>
                    {r.purpose || r.description || 'No description provided.'}
                  </div>
                </div>

                {/* Right Block: Super Admin uses Review; Generator navigates directly to My Documents */}
                <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end' }}>
                  {isGenerator ? (
                    Boolean(r.assigned_to) &&
                    Number(r.assigned_to) === Number(user?.id) &&
                    ['Assigned', 'In Progress'].includes(r.status) &&
                    !r.generated_doc_id && (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => navigate(`/documents?requestId=${encodeURIComponent(r.id)}`)}
                        style={{
                          padding: '6px 14px',
                          fontSize: '0.8rem',
                          fontWeight: 600,
                          borderRadius: 6,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          lineHeight: 1.2,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <IconGenerate size={13} strokeWidth={2.2} />
                        <span>Generate</span>
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => navigate(`/admin/document-requests/${r.id}`)}
                      style={{
                        padding: '5px 12px',
                        fontSize: '0.78rem',
                        fontWeight: 600,
                        borderRadius: 6,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        lineHeight: 1.2,
                        whiteSpace: 'nowrap',
                      }}
                      title="Review request details and workflow actions"
                    >
                      <span>Review</span>
                      <IconArrowRight size={12} strokeWidth={2.2} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
