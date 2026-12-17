import { useEffect, useRef, useState } from 'react';
import { useSearchParams, useNavigate, Link } from 'react-router-dom';
import { deliveryService } from '../services/workflowService';
import { documentService } from '../services/templateService';
import { useAuth } from '../hooks/useAuth';
import { formatEthiopianDateTime } from '../utils/ethiopianTime';
import './WorkflowResult.css';

/**
 * WorkflowResultPage
 *
 * Dedicated full-page view opened when the Generator arrives via the
 * "View Submitted Document" email link. Renders inside the authenticated
 * Layout shell (sidebar + navbar + full system theme) — no public page,
 * no slide-in drawer, no hidden panel.
 *
 * The Generator sees the submitted document and every detail the User
 * submitted in one focused, readable page:
 *   • Recipient full name, email, delivery timestamp
 *   • Acknowledgement status + timestamp
 *   • User response / message
 *   • Submitted signature (typed name + drawn/uploaded image)
 *   • Full-size PDF of the submitted document
 *
 * Route: /workflow-result?doc=<internalDocId>
 *   (navigated to by WorkflowTrackingPage after auto-login)
 */
export default function WorkflowResultPage() {
  const [searchParams] = useSearchParams();
  const navigate       = useNavigate();
  const { user }       = useAuth();

  const docId = searchParams.get('doc'); // internal numeric doc id

  const [delivery,   setDelivery]   = useState(null);
  const [docMeta,    setDocMeta]    = useState(null); // doc_uuid, template_name etc.
  const [loading,    setLoading]    = useState(true);
  const [error,      setError]      = useState(null);

  const [pdfUrl,     setPdfUrl]     = useState(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError,   setPdfError]   = useState(null);
  const pdfBlobRef = useRef(null);

  // ── Load delivery + document metadata ───────────────────────────────────
  useEffect(() => {
    if (!docId) {
      setError('No document specified.');
      setLoading(false);
      return;
    }
    let cancelled = false;

    Promise.all([
      deliveryService.listDeliveries(docId),
      documentService.viewUrl(docId)
        .then(url => ({ ok: true, url }))
        .catch(err => ({ ok: false, message: err?.message || 'Could not load the document PDF.' })),
    ])
      .then(([deliveryRes, pdfRes]) => {
        if (cancelled) {
          if (pdfRes?.ok && pdfRes.url) URL.revokeObjectURL(pdfRes.url);
          return;
        }

        const rows = deliveryRes.data || [];
        // Find the most recent delivery with workflow activity
        const best =
          rows.find(r =>
            r.workflow_completed_at ||
            r.workflow_user_signed_at ||
            r.workflow_acknowledged_at ||
            r.workflow_response ||
            r.ownership_status === 'CONFIRMED'
          ) ||
          rows[0] ||
          null;
        setDelivery(best);

        if (pdfRes?.ok && pdfRes.url) {
          if (pdfBlobRef.current) URL.revokeObjectURL(pdfBlobRef.current);
          setPdfUrl(pdfRes.url);
          pdfBlobRef.current = pdfRes.url;
          setPdfError(null);
        } else {
          setPdfError(pdfRes?.message || 'Could not load the document PDF.');
        }
      })
      .catch(err => {
        if (!cancelled) setError(err.message || 'Failed to load the submission.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (pdfBlobRef.current) { URL.revokeObjectURL(pdfBlobRef.current); pdfBlobRef.current = null; }
    };
  }, [docId]);

  const handleRetryPdf = async () => {
    if (!docId || pdfLoading) return;
    setPdfLoading(true);
    setPdfError(null);
    try {
      const url = await documentService.viewUrl(docId);
      if (pdfBlobRef.current) URL.revokeObjectURL(pdfBlobRef.current);
      pdfBlobRef.current = url;
      setPdfUrl(url);
    } catch (err) {
      setPdfError(err?.message || 'Could not load the document PDF.');
    } finally {
      setPdfLoading(false);
    }
  };

  const fmt = (iso) => iso ? formatEthiopianDateTime(iso) : '—';

  const wf = delivery || {};
  const sig = (() => {
    if (!wf.workflow_signature_data) return null;
    if (typeof wf.workflow_signature_data === 'object') return wf.workflow_signature_data;
    try { return JSON.parse(wf.workflow_signature_data); }
    catch { return null; }
  })();
  const sigName = sig?.recipientName || sig?.signatureText || wf.recipient_name || '';
  const sigPhoto = sig?.signaturePhoto || null;
  const sigAt = sig?.signedAt || wf.workflow_user_signed_at || null;
  const ownBadgeClass =
    wf.ownership_status === 'CONFIRMED' ? 'wfr-status-pill--green'
    : wf.ownership_status === 'REJECTED' ? 'wfr-status-pill--red'
    : 'wfr-status-pill--amber';

  // ── Error / loading states ───────────────────────────────────────────────
  if (loading) {
    return (
      <div className="wfr-loading">
        <div className="wfr-spinner" aria-label="Loading…" />
        <p>Loading submitted document…</p>
      </div>
    );
  }

  if (error || !delivery) {
    return (
      <div className="wfr-error-page">
        <div className="wfr-error-card">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none"
            stroke="var(--error-text)" strokeWidth="1.5" strokeLinecap="round"
            strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10"/>
            <line x1="12" y1="8" x2="12" y2="12"/>
            <line x1="12" y1="16" x2="12.01" y2="16"/>
          </svg>
          <h2>Could not load submission</h2>
          <p>{error || 'No workflow submission found for this document.'}</p>
          <button type="button" className="wfr-btn-primary" onClick={() => navigate('/document-tracking')}>
            Back
          </button>
        </div>
      </div>
    );
  }

  // ── Main render ──────────────────────────────────────────────────────────
  return (
    <div className="wfr-page">
      <style>{`@keyframes wfr-spin{to{transform:rotate(360deg)}}`}</style>

      {/* Page header */}
      <div className="wfr-page-header">
        <div className="wfr-page-header-left">
          {/* Back */}
          <button
            type="button"
            className="wfr-back-btn"
            onClick={() => navigate(`/document-tracking?doc=${encodeURIComponent(docId)}`)}
            aria-label="Back"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
              strokeLinejoin="round" aria-hidden="true">
              <polyline points="15 18 9 12 15 6"/>
            </svg>
            Back
          </button>

          <div className="wfr-page-title-block">
            <span className="wfr-page-badge">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
                stroke="var(--success-text)" strokeWidth="2.5" strokeLinecap="round"
                strokeLinejoin="round" aria-hidden="true">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
                <polyline points="22 4 12 14.01 9 11.01"/>
              </svg>
              Workflow Completed
            </span>
            <h1 className="wfr-page-title">Recipient Submission &amp; Final Document</h1>
          </div>
        </div>
      </div>

      {/* Content: two-column layout showing all entered submission data + full PDF */}
      <div className="wfr-content">
        {/* Left column: Entered workflow data & timeline */}
        <div className="wfr-info-col">
          {/* Recipient & Delivery Details */}
          <section className="wfr-card">
            <h2 className="wfr-card-title">Recipient &amp; Delivery</h2>
            <div className="wfr-field-grid">
              <div className="wfr-field">
                <span className="wfr-field-label">Recipient</span>
                <span className="wfr-field-value wfr-field-value--large">
                  {wf.recipient_name || wf.recipient_email || '—'}
                </span>
                {wf.recipient_name && wf.recipient_email && (
                  <span className="wfr-field-value">{wf.recipient_email}</span>
                )}
              </div>
              <div className="wfr-field">
                <span className="wfr-field-label">Ownership Status</span>
                <span className={`wfr-status-pill ${ownBadgeClass}`}>
                  {wf.ownership_status || 'PENDING'}
                </span>
              </div>
              <div className="wfr-field">
                <span className="wfr-field-label">Download Status</span>
                <span className={`wfr-status-pill ${wf.downloaded_at ? 'wfr-status-pill--green' : 'wfr-status-pill--amber'}`}>
                  {wf.downloaded_at ? `Downloaded (${fmt(wf.downloaded_at)})` : 'Not Yet Downloaded'}
                </span>
              </div>
            </div>
          </section>

          {/* Written Response */}
          {wf.workflow_response && (
            <section className="wfr-card wfr-card--accent">
              <h2 className="wfr-card-title">Recipient Response</h2>
              <blockquote className="wfr-response-text">
                “{wf.workflow_response}”
              </blockquote>
            </section>
          )}

          {/* Submitted Signature */}
          {(wf.workflow_user_signed_at || sig) && (
            <section className="wfr-card wfr-card--green">
              <h2 className="wfr-card-title">Recipient Signature</h2>
              <div className="wfr-sig-box">
                <div className="wfr-sig-inner">
                  <div>
                    <p className="wfr-sig-sublabel">Signed Name</p>
                    <p className="wfr-sig-signer">{sigName || '—'}</p>
                    {sig?.signatureText && (
                      <p className="wfr-sig-cursive">{sig.signatureText}</p>
                    )}
                    <p className="wfr-sig-meta">Signed at {fmt(sigAt)}</p>
                  </div>
                  {sigPhoto && (
                    <img
                      src={sigPhoto}
                      alt="Recipient signature"
                      className="wfr-sig-img"
                    />
                  )}
                </div>
              </div>
            </section>
          )}

          {/* Acknowledgement */}
          {wf.workflow_acknowledged_at && (
            <section className="wfr-card wfr-card--green">
              <h2 className="wfr-card-title">Acknowledgement</h2>
              <div className="wfr-ack-banner">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none"
                  stroke="var(--success-text)" strokeWidth="2.2" strokeLinecap="round"
                  strokeLinejoin="round" aria-hidden="true">
                  <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
                  <polyline points="22 4 12 14.01 9 11.01"/>
                </svg>
                <div>
                  <p className="wfr-ack-title">Document Acknowledged</p>
                  <p className="wfr-ack-time">{fmt(wf.workflow_acknowledged_at)}</p>
                </div>
              </div>
            </section>
          )}

          {/* Workflow Timeline */}
          <section className="wfr-card">
            <h2 className="wfr-card-title">Activity Timeline</h2>
            <div className="wfr-timeline">
              {[
                { label: 'Delivery Sent', time: wf.sent_at },
                { label: 'Link Opened', time: wf.opened_at },
                { label: 'OTP Verified', time: wf.otp_verified_at },
                { label: 'Ownership Confirmed', time: wf.ownership_confirmed_at },
                { label: 'Acknowledged', time: wf.workflow_acknowledged_at },
                { label: 'Signed by Recipient', time: wf.workflow_user_signed_at },
                { label: 'Downloaded Final PDF', time: wf.downloaded_at },
                { label: 'Workflow Completed', time: wf.workflow_completed_at },
              ].map((step) => (
                <div key={step.label} className="wfr-timeline-item">
                  <span className={`wfr-timeline-dot ${step.time ? 'wfr-timeline-dot--done' : ''}`} />
                  <div>
                    <span className="wfr-timeline-label">{step.label}</span>
                    <span className="wfr-timeline-time">{fmt(step.time)}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>

        {/* Right column: Document PDF */}
        <div className="wfr-pdf-col">
          <section className="wfr-card wfr-pdf-card">
            <div className="wfr-pdf-header">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                stroke="var(--brand)" strokeWidth="2" strokeLinecap="round"
                strokeLinejoin="round" aria-hidden="true">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                <polyline points="14 2 14 8 20 8"/>
              </svg>
              <span className="wfr-pdf-title">Submitted Document</span>
              {pdfUrl && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button
                    type="button"
                    onClick={async () => {
                      const newTab = window.open('', '_blank');
                      try {
                        const url = await documentService.getDirectViewUrl(docId);
                        if (newTab && !newTab.closed) newTab.location.href = url;
                        else window.open(url, '_blank');
                      } catch (err) {
                        if (newTab && !newTab.closed) newTab.close();
                        console.error('Open document error:', err);
                      }
                    }}
                    className="wfr-pdf-download-btn"
                  >
                    Open document
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await documentService.download(docId);
                      } catch (err) {
                        console.error('Download error:', err);
                      }
                    }}
                    className="wfr-pdf-download-btn"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                      stroke="currentColor" strokeWidth="2" strokeLinecap="round"
                      strokeLinejoin="round" aria-hidden="true">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                      <polyline points="7 10 12 15 17 10"/>
                      <line x1="12" y1="15" x2="12" y2="3"/>
                    </svg>
                    Download PDF
                  </button>
                </div>
              )}
            </div>
            <div className="wfr-pdf-body">
              {(pdfLoading || loading) && (
                <div className="wfr-pdf-placeholder">
                  <div className="wfr-spinner" aria-label="Loading PDF…"/>
                  <p>Loading document…</p>
                </div>
              )}
              {pdfError && !pdfLoading && (
                <div className="wfr-pdf-placeholder">
                  <p style={{ color: 'var(--error-text)' }}>{pdfError}</p>
                  <button type="button" className="wfr-btn-primary" onClick={handleRetryPdf}>
                    Retry Loading PDF
                  </button>
                </div>
              )}
              {pdfUrl && !pdfLoading && (
                <iframe
                  src={pdfUrl}
                  title="Submitted document PDF"
                  className="wfr-pdf-embed"
                />
              )}
            </div>
          </section>
        </div>

      </div>
    </div>
  );
}
