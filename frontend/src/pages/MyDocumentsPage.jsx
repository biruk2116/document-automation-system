import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { ROLES } from '../utils/roles';
import { templateService, documentService } from '../services/templateService';
import { signatureService, deliveryService } from '../services/workflowService';
import { documentRequestService } from '../services/documentRequestService';
import { useToast } from '../hooks/useToast';
import TemplateViewer from '../components/templates/TemplateViewer';
import ApproverSelectModal from '../components/common/ApproverSelectModal';
import BulkGenerationPanel from './BulkGenerationPanel';
import { IconGenerate, IconClose } from '../components/common/ActionIcons';

const MODES = [
  {
    id: 'single',
    title: 'Single Record ID',
    desc: 'Generate one document from a single Record ID.',
  },
  {
    id: 'multiple',
    title: 'Multiple Record IDs',
    desc: 'Paste several Record IDs — comma or newline separated.',
  },
  {
    id: 'bulk',
    title: 'Bulk (.csv) File',
    desc: 'Upload a .csv file of Record IDs to generate in one batch.',
  },
];

/** Small document-style icon, matches the look every template card gets elsewhere (Template Management). */
function DocumentIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 3h7l4 4v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M14 3v4h4" />
      <path d="M9 12h6M9 15.5h6M9 8.5h2" />
    </svg>
  );
}

/**
 * "Edit & Resubmit" landing spot — reached from Document Tracking's Edit & Resubmit
 * button or from the public RejectionReviewPage (email link). Handles both:
 *   A) Approver-rejected document (status='draft'): regenerate, skip approver, send
 *      directly to the on-record recipient.
 *   B) Recipient-rejected delivery (status='delivered'): same — regenerate, send
 *      directly to the same recipient. No second approval round in either case.
 */
function ResubmitPanel({ resubmitDoc, onDone, onCancel }) {
  const { showToast } = useToast();
  const [recordId, setRecordId] = useState(resubmitDoc.record_identifier || '');
  const [note, setNote] = useState('');
  const [previewData, setPreviewData] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [phase, setPhase] = useState('form'); // 'form' | 'redelivering' | 'done'
  const [deliveryResult, setDeliveryResult] = useState(null);

  const handlePreview = async () => {
    if (!recordId.trim()) {
      showToast('Enter a record ID first.', 'error');
      return;
    }
    setLoadingPreview(true);
    try {
      const res = await documentService.preview({ template_id: resubmitDoc.template_id, record_id: recordId.trim() });
      setPreviewData(res.data);
    } catch (err) {
      showToast(err.message || 'Preview failed.', 'error');
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleSubmit = async () => {
    if (!recordId.trim()) {
      showToast('Enter a record ID.', 'error');
      return;
    }
    if (!note.trim()) {
      showToast('Write a short note on what was fixed before resubmitting.', 'error');
      return;
    }
    setSubmitting(true);
    try {
      // Step 1: regenerate PDF and send directly to the approver.
      const res = await documentService.resubmit(resubmitDoc.id, {
        record_identifier: recordId.trim(),
        note: note.trim(),
      });
      showToast(res.message || 'Corrected document generated and sent for the approver.', 'success');

      setDeliveryResult(res.data || null);
      setPhase('done');
    } catch (err) {
      showToast(err.message || 'Failed to resubmit document.', 'error');
      setPhase('form');
    } finally {
      setSubmitting(false);
    }
  };

  // Done screen
  if (phase === 'done') {
    return (
      <div className="my-documents-page">
        <h1>Resubmitted Successfully</h1>
        <div className="send-doc-verify send-doc-verify-ok" style={{ flexDirection: 'column', gap: 10, maxWidth: 560, marginTop: 16 }}>
          <div>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#16A34A" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
            Corrected document regenerated {deliveryResult?.docUuid ? <b>({deliveryResult.docUuid})</b> : ''}
          </div>
          <div>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#16A34A" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
            Sent for the approver <b>{deliveryResult?.approverName ? `(${deliveryResult.approverName})` : ''}</b>
          </div>
          <div style={{ fontSize: '0.82rem', color: '#475569', marginTop: 4 }}>
            The approver has been sent a new secure review link and OTP to review and approve the fixed document.
          </div>
        </div>
        <div className="template-form-actions" style={{ marginTop: 20 }}>
          <button type="button" onClick={onDone} className="btn-primary">Go to Document Tracking</button>
        </div>
      </div>
    );
  }

  return (
    <div className="my-documents-page">
      <h1>Edit &amp; Resubmit</h1>
      <p style={{ color: '#64748B', marginTop: -8 }}>
        Fixing <b>{resubmitDoc.doc_uuid}</b> ({resubmitDoc.template_name}) — the corrected document
        will be sent <b>for the approver</b> to review once you submit.
      </p>

      {resubmitDoc.rejection_reason && (
        <p className="approver-required-banner" style={{ display: 'block' }}>
          <b>Rejection reason:</b> {resubmitDoc.rejection_reason}
        </p>
      )}

      <div className="template-form" style={{ maxWidth: 560 }}>
        <div className="form-field">
          <label>Template</label>
          <p style={{ margin: '4px 0', fontWeight: 600 }}>{resubmitDoc.template_name}</p>
          <p style={{ margin: 0, fontSize: '0.8rem', color: '#64748B' }}>
            The current (possibly just-fixed) version of the template is used automatically.
            If the template itself was the problem, fix it in Templates first, then resubmit here.
          </p>
        </div>

        <div className="form-field">
          <label htmlFor="resubmit-record-id">Record ID</label>
          <input
            id="resubmit-record-id"
            value={recordId}
            onChange={(e) => { setRecordId(e.target.value); setPreviewData(null); }}
            placeholder="e.g. EMP001"
            autoFocus
            disabled={submitting}
          />
          <p style={{ margin: '4px 0 0', fontSize: '0.8rem', color: '#64748B' }}>
            Pre-filled with the original entry — change it if the wrong record was the problem.
          </p>
        </div>

        <div className="form-field">
          <label htmlFor="resubmit-note">What was fixed? (required)</label>
          <textarea
            id="resubmit-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            placeholder="e.g. Corrected the employee's salary figure in the source record."
            disabled={submitting}
          />
        </div>

        <p style={{ fontSize: '0.82rem', color: '#475569', margin: '0 0 12px' }}>
          Submitting regenerates the document and sends a new secure review link + OTP
          for the approver to review and approve.
        </p>

        <div className="template-form-actions">
          <button type="button" onClick={handlePreview} disabled={loadingPreview || submitting} className="btn-secondary">
            {loadingPreview ? 'Loading…' : 'Preview'}
          </button>
          <button type="button" onClick={handleSubmit} disabled={submitting || !recordId.trim()} className="btn-primary">
            {submitting ? 'Regenerating & Sending for the Approver…' : 'Regenerate & Send for the Approver'}
          </button>
          <button type="button" onClick={onCancel} disabled={submitting} className="btn-secondary">
            Cancel
          </button>
        </div>
      </div>

      {previewData && (
        <div style={{ marginTop: 24 }}>
          <h2>Preview</h2>
          <TemplateViewer data={previewData} />
        </div>
      )}
    </div>
  );
}

/**
 * Generation-only page: pick a template, then pick exactly ONE way to supply
 * Record ID(s) — Single / Multiple / Bulk .csv — laid out as a horizontal card
 * grid (same look as Template Management). Only the selected mode's input is
 * shown and can hold data; switching modes always starts that mode empty, so
 * a Record ID can never be entered into more than one of the three at once.
 * Every mode follows the same Preview -> Generate flow, then the (mandatory)
 * approver assignment.
 *
 * Also doubles as the "Edit & Resubmit" landing page (see ResubmitPanel above)
 * when arriving from Document Tracking with a rejected document's context in
 * navigation state — that mode replaces this generation UI entirely.
 */
export default function MyDocumentsPage() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const [resubmitDoc, setResubmitDoc] = useState(location.state?.resubmitDoc || null);

  const [templates, setTemplates] = useState([]);
  const [templatesLoaded, setTemplatesLoaded] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [mode, setMode] = useState('single');

  // Active Request context (when initiated from Super Admin Review or navigation)
  const [activeRequest, setActiveRequest] = useState(location.state?.activeRequest || null);

  // Single-record mode state.
  const [recordId, setRecordId] = useState('');
  const [previewData, setPreviewData] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [generating, setGenerating] = useState(false);

  // Approver-assignment modal, opened immediately after a successful Generate —
  // a freshly generated document is unusable until an approver is assigned.
  const [approverModalDoc, setApproverModalDoc] = useState(null); // { id, doc_uuid }

  useEffect(() => {
    templateService.getAll({ status: 'active' })
      .then((res) => setTemplates(res.data))
      .catch((err) => showToast(err.message || 'Failed to load templates.', 'error'))
      .finally(() => setTemplatesLoaded(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSelectRequestToGenerate = (r) => {
    setActiveRequest(r);
    // Step 1: Select matching document type if exists
    if (r.template_id) {
      setSelectedTemplateId(String(r.template_id));
    } else if (r.document_type && templates.length > 0) {
      const match = templates.find((t) =>
        t.name.toLowerCase().includes(r.document_type.toLowerCase()) ||
        r.document_type.toLowerCase().includes(t.name.toLowerCase())
      );
      if (match) setSelectedTemplateId(String(match.id));
    }
    // Pre-fill record ID from employee_id or verified_profile
    const empId = r.employee_id || r.verified_profile?.employee_id || '';
    if (empId) setRecordId(empId);
    setPreviewData(null);
  };

  useEffect(() => {
    if (location.state?.activeRequest && templates.length > 0) {
      handleSelectRequestToGenerate(location.state.activeRequest);
    }
  }, [location.state, templates]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleTemplateChange = (id) => {
    setSelectedTemplateId(id);
    setMode('single');
    const empId = activeRequest?.employee_id || activeRequest?.verified_profile?.employee_id || '';
    setRecordId(empId);
    setPreviewData(null);
  };

  /** Switching modes always starts the newly-chosen mode empty — see file header. */
  const handleModeChange = (nextMode) => {
    if (nextMode === mode) return;
    setMode(nextMode);
    setRecordId('');
    setPreviewData(null);
  };

  const handlePreview = async () => {
    if (!selectedTemplateId || !recordId) {
      showToast('Select a template and enter a record ID.', 'error');
      return;
    }
    setLoadingPreview(true);
    try {
      const res = await documentService.preview({ template_id: selectedTemplateId, record_id: recordId });
      setPreviewData(res.data);
    } catch (err) {
      showToast(err.message || 'Preview failed.', 'error');
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleGenerate = async () => {
    if (!selectedTemplateId || !recordId) return;
    setGenerating(true);
    try {
      const payload = { template_id: selectedTemplateId, record_id: recordId };
      if (activeRequest) {
        payload.request_id = activeRequest.id;
      }
      const res = await documentService.generate(payload);
      showToast(res.message || 'Document generated.', 'success');
      // Mandatory next step: pick who approves it. Opens immediately — the document
      // is unusable (can't be approved, rejected, or e-signed) until this happens.
      setApproverModalDoc({ id: res.data.id, doc_uuid: res.data.docUuid });
    } catch (err) {
      showToast(err.message || 'Generation failed.', 'error');
    } finally {
      setGenerating(false);
    }
  };

  const handleAssignApprover = async (approverId) => {
    try {
      const res = await signatureService.initiate(approverModalDoc.id, approverId);
      showToast(res.message || 'Signature request sent — track it from Document Tracking.', 'success');
      setApproverModalDoc(null);
    } catch (err) {
      showToast(err.message || 'Failed to send signature request.', 'error');
    }
  };

  if (resubmitDoc) {
    const clearResubmit = () => {
      setResubmitDoc(null);
      navigate(location.pathname, { replace: true, state: {} });
    };
    return (
      <ResubmitPanel
        resubmitDoc={resubmitDoc}
        onDone={() => navigate('/document-tracking', { replace: true })}
        onCancel={clearResubmit}
      />
    );
  }

  return (
    <div className="my-documents-page">
      <h1>Generate a Document</h1>

      {/* Active Request Selection Banner */}
      {activeRequest && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 12,
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-color)',
            borderLeft: '3px solid var(--primary)',
            borderRadius: 8,
            padding: '12px 18px',
            marginBottom: 20,
            boxShadow: 'var(--shadow-sm)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <span style={{ color: 'var(--primary)', marginTop: 2, display: 'flex', alignItems: 'center' }}>
              <IconGenerate size={16} strokeWidth={2} />
            </span>
            <div>
              <div style={{ fontWeight: 700, fontSize: '0.92rem', color: 'var(--text-primary)' }}>
                Fulfilling Request <strong style={{ fontFamily: 'monospace' }}>{activeRequest.request_number}</strong> for {activeRequest.requester_name}
                {activeRequest.requester_email && (
                  <span style={{ color: 'var(--text-secondary)', fontWeight: 400, marginLeft: 6 }}>
                    ({activeRequest.requester_email})
                  </span>
                )}
              </div>
              <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginTop: 2 }}>
                Requested Type: <strong style={{ color: 'var(--text-primary)' }}>{activeRequest.document_type || activeRequest.purpose}</strong>
                {activeRequest.employee_id && (
                  <span> · Student/Employee ID: <strong style={{ fontFamily: 'monospace', color: 'var(--primary)' }}>{activeRequest.employee_id}</strong></span>
                )}
                <span> — Select any active template below to generate and link document.</span>
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setActiveRequest(null);
              setRecordId('');
              setPreviewData(null);
            }}
            style={{
              fontSize: '0.78rem',
              padding: '5px 11px',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <IconClose size={12} strokeWidth={2.5} />
            <span>Clear Context</span>
          </button>
        </div>
      )}

      {templatesLoaded && templates.length === 0 && (
        <p className="approver-required-banner" style={{ display: 'block' }}>
          No <strong>Active</strong> templates yet — single and bulk/CSV generation (below) only work
          against a template whose status is Active. Ask an admin to create or activate one in Templates.
        </p>
      )}

      {templates.length > 0 && (
        <div className="template-card-grid doc-template-picker" role="tablist" aria-label="Choose a template">
          {templates.map((t) => {
            const selected = String(selectedTemplateId) === String(t.id);
            return (
              <button
                type="button"
                key={t.id}
                role="tab"
                aria-selected={selected}
                className={`template-card doc-template-card${selected ? ' doc-template-card-selected' : ''}`}
                onClick={() => handleTemplateChange(t.id)}
              >
                <div className="template-card-top">
                  <div className="template-card-icon"><DocumentIcon /></div>
                  <div className="template-card-title-wrap">
                    <h3 className="template-card-name" title={t.name}>{t.name}</h3>
                    <span className="template-card-category">{t.category}</span>
                  </div>
                  {selected && <span className="gen-mode-card-check">✓</span>}
                </div>
                <div className="template-card-meta">
                  <span className="template-card-meta-item"><strong>Version</strong> v{t.version}</span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {selectedTemplateId && (
        <>
          <div className="gen-mode-grid" role="tablist" aria-label="Record ID input mode">
            {MODES.map((m) => {
              const selected = mode === m.id;
              return (
                <button
                  type="button"
                  key={m.id}
                  role="tab"
                  aria-selected={selected}
                  className={`gen-mode-card${selected ? ' gen-mode-selected' : ''}`}
                  onClick={() => handleModeChange(m.id)}
                >
                  <div className="gen-mode-card-top">
                    <h3 className="gen-mode-card-title">{m.title}</h3>
                    {selected && <span className="gen-mode-card-check">✓</span>}
                  </div>
                  <p className="gen-mode-card-desc">{m.desc}</p>
                </button>
              );
            })}
          </div>

          {mode === 'single' && (
            <div className="template-form" style={{ maxWidth: 560 }}>
              <div className="form-field">
                <label htmlFor="doc-record-id">Record ID</label>
                <input id="doc-record-id" value={recordId} onChange={(e) => setRecordId(e.target.value)} placeholder="e.g. EMP001" autoFocus />
              </div>

              <div className="template-form-actions">
                <button type="button" onClick={handlePreview} disabled={loadingPreview} className="btn-secondary">
                  {loadingPreview ? 'Loading…' : 'Preview'}
                </button>
                <button type="button" onClick={handleGenerate} disabled={generating || !recordId} className="btn-primary">
                  {generating ? 'Generating…' : 'Generate PDF'}
                </button>
              </div>
            </div>
          )}

          {previewData && mode === 'single' && (
            <div style={{ marginTop: 24 }}>
              <h2>Preview</h2>
              <TemplateViewer data={previewData} />
            </div>
          )}

          {(mode === 'multiple' || mode === 'bulk') && (
            <BulkGenerationPanel key={`${selectedTemplateId}-${mode}`} templateId={selectedTemplateId} mode={mode} />
          )}
        </>
      )}

      {approverModalDoc && (
        <ApproverSelectModal
          title="Select an Approver"
          description={`Document ${approverModalDoc.doc_uuid} needs an approver. Choose who should review, OTP-confirm, and e-sign it — only an Approver can approve, reject, or e-sign.`}
          submitLabel="Send Signature Request"
          onSubmit={handleAssignApprover}
          onSkip={() => setApproverModalDoc(null)}
        />
      )}
    </div>
  );
}
