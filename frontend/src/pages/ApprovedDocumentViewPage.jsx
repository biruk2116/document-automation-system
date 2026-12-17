import { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { api, getAuthToken } from '../services/api';
import { resolveDirectDocUrl } from '../services/templateService';
import { formatEthiopianDateTime } from '../utils/ethiopianTime';

const API_BASE = import.meta.env?.VITE_API_URL || '/api';

export default function ApprovedDocumentViewPage() {
  const { token } = useParams();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState(null); // { status, message }
  const [docMeta, setDocMeta] = useState(null);
  const [pdfBlobUrl, setPdfBlobUrl] = useState(null);

  useEffect(() => {
    let active = true;
    let objectUrl = null;

    async function loadApprovedDocument() {
      setLoading(true);
      setErrorState(null);
      try {
        const metaRes = await api.get(`/documents/approved-view/${encodeURIComponent(token)}`);
        if (!active) return;
        setDocMeta(metaRes.data);

        const authToken = getAuthToken();
        const pdfRes = await fetch(`${API_BASE}/documents/approved-view/${encodeURIComponent(token)}/pdf`, {
          headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
        });
        if (!pdfRes.ok) {
          let msg = 'Unable to load the approved document.';
          try {
            const errBody = await pdfRes.json();
            if (errBody?.message) msg = errBody.message;
          } catch { /* ignore */ }
          throw Object.assign(new Error(msg), { status: pdfRes.status });
        }

        const blob = await pdfRes.blob();
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setPdfBlobUrl(objectUrl);
      } catch (err) {
        if (!active) return;
        setErrorState({
          status: err.status || 400,
          message: err.message || 'This document link is invalid, expired, or unauthorized.',
        });
      } finally {
        if (active) setLoading(false);
      }
    }

    if (token) {
      loadApprovedDocument();
    } else {
      setLoading(false);
      setErrorState({ status: 400, message: 'Missing document access token.' });
    }

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [token]);

  if (loading) {
    return (
      <div style={{ padding: '48px 24px', textAlign: 'center', color: 'var(--text-secondary)' }}>
        Verifying your authorization and loading your approved document…
      </div>
    );
  }

  if (errorState) {
    const isExpired = errorState.status === 410;
    const isForbidden = errorState.status === 403;
    return (
      <div
        style={{
          maxWidth: 540,
          margin: '48px auto',
          padding: '28px 32px',
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)',
          borderRadius: 12,
          textAlign: 'center',
        }}
      >
        <h2 style={{ margin: '0 0 10px', fontSize: '1.25rem', fontWeight: 800, color: '#EF4444' }}>
          {isForbidden ? 'Access Denied' : isExpired ? 'Link Expired or Unavailable' : 'Invalid Document Link'}
        </h2>
        <p style={{ margin: '0 0 20px', fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
          {errorState.message}
        </p>
        <button type="button" className="btn-primary" onClick={() => navigate('/my-requests')}>
          Go to My Requests
        </button>
      </div>
    );
  }

  return (
    <div style={{ width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}>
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
          borderRadius: 10,
          padding: '14px 20px',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              {docMeta?.template_name || 'Approved Document'}
            </h2>
            {(docMeta?.verification_code || docMeta?.signed_at || ['final', 'signed', 'delivered'].includes(docMeta?.status)) && (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '2px 10px',
                  borderRadius: 999,
                  fontSize: '0.75rem',
                  fontWeight: 600,
                  background: '#F0FDF4',
                  color: '#15803D',
                  border: '1px solid #BBF7D0',
                }}
              >
                Digitally Signed
              </span>
            )}
          </div>
          <p style={{ margin: '4px 0 0', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
            Document ID: <strong>{docMeta?.doc_uuid || '—'}</strong>
            {docMeta?.verification_code && docMeta.verification_code !== docMeta.doc_uuid ? ` · Verification Code: ${docMeta.verification_code}` : ''}
            {docMeta?.signed_at ? ` · Signed: ${formatEthiopianDateTime(docMeta.signed_at)}` : ''}
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {docMeta?.directPdfUrl && (
            <a
              href={resolveDirectDocUrl(docMeta.directPdfUrl)}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-doc-view"
              style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}
            >
              Open document
            </a>
          )}
          <button type="button" className="btn-secondary" onClick={() => navigate('/my-requests')}>
            Back
          </button>
        </div>
      </div>

      {pdfBlobUrl && (
        <div
          style={{
            border: '1px solid var(--border-color)',
            borderRadius: 10,
            overflow: 'hidden',
            background: '#525659',
            height: '78vh',
          }}
        >
          <iframe
            title="Approved Document Viewer"
            src={pdfBlobUrl}
            style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
          />
        </div>
      )}
    </div>
  );
}
