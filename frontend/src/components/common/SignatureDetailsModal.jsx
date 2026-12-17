import { useEffect, useState } from 'react';
import { signatureService } from '../../services/workflowService';
import { getPublicRootCaDownloadUrl } from '../../services/publicService';
import { formatEthiopianDateTime } from '../../utils/ethiopianTime';

function toneStyle(val) {
  switch (val) {
    case 'VALID':
    case 'TRUSTED':
    case 'AUTHENTIC':
    case 'APPROVED':
      return { bg: '#ECFDF5', color: '#047857', border: '#A7F3D0' };
    case 'PENDING':
    case 'NOT_VERIFIED':
    case 'UNKNOWN':
    case 'DRAFT':
      return { bg: '#FFFBEB', color: '#B45309', border: '#FDE68A' };
    case 'INVALID':
    case 'UNTRUSTED':
    case 'EXPIRED':
    case 'REVOKED':
    case 'REJECTED':
      return { bg: '#FEF2F2', color: '#B91C1C', border: '#FECACA' };
    default:
      return { bg: '#F1F5F9', color: '#475569', border: '#CBD5E1' };
  }
}

function StatusPill({ value }) {
  const s = toneStyle(value);
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 9px',
        borderRadius: '9999px',
        fontSize: '0.7rem',
        fontWeight: 700,
        background: s.bg,
        color: s.color,
        border: `1px solid ${s.border}`,
        letterSpacing: '0.02em',
      }}
    >
      {value || 'UNKNOWN'}
    </span>
  );
}

function fmtDate(d) {
  if (!d) return 'N/A';
  return formatEthiopianDateTime(d);
}

function SectionCard({ title, children }) {
  return (
    <div style={{ padding: 14, borderRadius: 10, border: '1px solid #E2E8F0', background: '#FFFFFF' }}>
      <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#0F2747', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 10 }}>
        {title}
      </div>
      {children}
    </div>
  );
}

export default function SignatureDetailsModal({ doc, onClose }) {
  const [details, setDetails] = useState(null);
  const [loading, setLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState(null);

  const loadDetails = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await signatureService.getDocumentSignatureDetails(doc.id);
      setDetails(res.data);
    } catch (err) {
      setError(err.message || 'Failed to inspect digital signature.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (doc?.id) loadDetails();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.id]);

  const handleReverify = async () => {
    setVerifying(true);
    setError(null);
    try {
      const res = await signatureService.verifyDocumentSignature(doc.id);
      setDetails(res.data);
    } catch (err) {
      setError(err.message || 'Independent signature verification failed.');
    } finally {
      setVerifying(false);
    }
  };

  const vr = details?.verificationResultsDetail || {};

  return (
    <div
      className="modal-overlay"
      onClick={onClose}
      style={{ zIndex: 1300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
    >
      <div
        className="modal-panel"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%',
          maxWidth: 740,
          maxHeight: '90vh',
          overflowY: 'auto',
          background: 'var(--bg-surface, #F8FAFC)',
          borderRadius: 12,
          border: '1px solid var(--border, #E2E8F0)',
          padding: '22px 24px',
          boxShadow: '0 18px 40px rgba(15, 23, 42, 0.25)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 14 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 700, color: '#0F172A' }}>
              Signature Information &amp; Independent Verification
            </h2>
            <p style={{ margin: '3px 0 0', fontSize: '0.8rem', color: '#64748B' }}>
              {doc.template_name || 'Document'} · {doc.doc_uuid}
              {details?.verificationCode ? ` · Verification Code: ${details.verificationCode}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close signature details"
            style={{
              border: '1px solid #CBD5E1',
              background: '#FFFFFF',
              borderRadius: 6,
              padding: '4px 10px',
              cursor: 'pointer',
              fontSize: '0.85rem',
            }}
          >
            ✕
          </button>
        </div>

        {loading ? (
          <div style={{ padding: '32px 0', textAlign: 'center', fontSize: '0.88rem', color: '#64748B' }}>
            Inspecting actual signed PDF bytes &amp; X.509 certificate chain…
          </div>
        ) : error ? (
          <div style={{ padding: 14, borderRadius: 8, background: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C', fontSize: '0.84rem' }}>
            {error}
          </div>
        ) : details ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {/* Overall Status Model Summary */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, padding: 12, borderRadius: 10, background: '#FFFFFF', border: '1px solid #E2E8F0' }}>
              <div>
                <div style={{ fontSize: '0.67rem', fontWeight: 700, color: '#64748B', textTransform: 'uppercase', marginBottom: 4 }}>Document Workflow</div>
                <StatusPill value={details.documentWorkflow} />
              </div>
              <div>
                <div style={{ fontSize: '0.67rem', fontWeight: 700, color: '#64748B', textTransform: 'uppercase', marginBottom: 4 }}>Signature Integrity</div>
                <StatusPill value={details.documentIntegrity} />
              </div>
              <div>
                <div style={{ fontSize: '0.67rem', fontWeight: 700, color: '#64748B', textTransform: 'uppercase', marginBottom: 4 }}>Certificate Trust</div>
                <StatusPill value={details.certificateTrust} />
              </div>
              <div>
                <div style={{ fontSize: '0.67rem', fontWeight: 700, color: '#64748B', textTransform: 'uppercase', marginBottom: 4 }}>Document Authenticity</div>
                <StatusPill value={details.documentAuthenticity} />
              </div>
            </div>

            {/* A. Signer Information */}
            <SectionCard title="A. Signer Information">
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10, fontSize: '0.8rem' }}>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Approver Name</div>
                  <strong>{details.authorizedSigner}</strong>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Approver Role</div>
                  <strong>{details.signerRole}</strong>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Signing Date and Time</div>
                  <strong>{fmtDate(details.signingDateTime)}</strong>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Signing Location</div>
                  <span>{details.signingLocation}</span>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Signing Reason</div>
                  <span>{details.signingReason}</span>
                </div>
              </div>
            </SectionCard>

            {/* B. Certificate Information */}
            <SectionCard title="B. Certificate Information">
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10, fontSize: '0.8rem' }}>
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Certificate Subject</div>
                  <code style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>{details.certificateSubject || 'N/A'}</code>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Certificate Issuer</div>
                  <code style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>{details.certificateIssuer}</code>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Certificate Serial Number</div>
                  <code style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>{details.certificateSerialNumber}</code>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Public Key Algorithm &amp; Size</div>
                  <strong>{details.publicKeyAlgorithm || 'RSA'} ({details.publicKeySize || 2048} bits)</strong>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Certificate Valid From</div>
                  <span>{fmtDate(details.certificateValidity?.validFrom)}</span>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Certificate Expiration Date</div>
                  <span>{fmtDate(details.certificateValidity?.validTo)}</span>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Certificate Key Usage</div>
                  <span>{Array.isArray(details.certificateKeyUsage) ? details.certificateKeyUsage.join(', ') : 'digitalSignature, nonRepudiation'}</span>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>SHA-256 Certificate Fingerprint</div>
                  <code style={{ fontSize: '0.72rem', wordBreak: 'break-all' }}>{details.certificateFingerprintSha256 || 'N/A'}</code>
                </div>
              </div>
            </SectionCard>

            {/* C. Cryptographic Information */}
            <SectionCard title="C. Cryptographic Information">
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10, fontSize: '0.8rem' }}>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Signature Algorithm</div>
                  <code>{details.signatureAlgorithm}</code>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Hash Algorithm</div>
                  <code>{details.hashAlgorithm}</code>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>Signature Format</div>
                  <code>{details.signatureFormat}</code>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>PDF Signature Field</div>
                  <code>{details.pdfSignatureField || 'Signature1'}</code>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>PDF ByteRange</div>
                  <code>{Array.isArray(details.pdfByteRange) ? `[${details.pdfByteRange.join(', ')}]` : 'N/A'}</code>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', color: '#64748B' }}>CMS / PKCS#7 Information</div>
                  <span>{details.cmsInformation}</span>
                </div>
              </div>
            </SectionCard>

            {/* D. Verification Results */}
            <SectionCard title="D. Verification Results (Independent PDF Byte Verification)">
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 8, fontSize: '0.78rem' }}>
                {[
                  ['Cryptographic Integrity', vr.cryptographicIntegrity || details.documentIntegrity],
                  ['PDF ByteRange Integrity', vr.pdfByteRangeIntegrity],
                  ['CMS Signature Validation', vr.cmsSignatureValidation],
                  ['Certificate Chain', vr.certificateChain],
                  ['Certificate Trust', vr.certificateTrust || details.certificateTrust],
                  ['Certificate Expiration', vr.certificateExpiration],
                  ['Certificate Revocation', vr.certificateRevocation],
                  ['Timestamp Validation', vr.timestampValidation],
                ].map(([label, val]) => (
                  <div
                    key={label}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: '#F8FAFC',
                      border: '1px solid #E2E8F0',
                    }}
                  >
                    <span style={{ color: '#334155', fontWeight: 500 }}>{label}</span>
                    <StatusPill value={val} />
                  </div>
                ))}
              </div>
              <div style={{ marginTop: 8, fontSize: '0.72rem', color: '#64748B' }}>
                Verified At: <span style={{ fontFamily: 'monospace' }}>{fmtDate(details.verificationTimestamp)}</span>
                {details.certificateValidity?.validAtSigningTime !== null && details.certificateValidity?.validAtSigningTime !== undefined && (
                  <span style={{ marginLeft: 12 }}>
                    Valid at Signing Time: <strong>{details.certificateValidity.validAtSigningTime ? 'Yes' : 'No'}</strong>
                  </span>
                )}
              </div>
            </SectionCard>

            {/* Honest Certificate Trust Note */}
            <div style={{ padding: 11, borderRadius: 8, background: '#EFF6FF', border: '1px solid #BFDBFE', fontSize: '0.75rem', color: '#1E3A8A', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 220 }}>{details.trustNotice}</span>
              <a
                href={getPublicRootCaDownloadUrl()}
                style={{
                  padding: '5px 10px',
                  borderRadius: 6,
                  background: '#FFFFFF',
                  border: '1px solid #93C5FD',
                  color: '#0856C3',
                  fontWeight: 600,
                  textDecoration: 'none',
                  whiteSpace: 'nowrap',
                }}
              >
                Download Root CA (.crt)
              </a>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, paddingTop: 4 }}>
              <button
                type="button"
                onClick={handleReverify}
                disabled={verifying}
                className="btn-doc-action"
                style={{ padding: '7px 14px' }}
              >
                {verifying ? 'Verifying…' : 'Re-Verify Signature'}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="btn-doc-gray"
                style={{ padding: '7px 14px' }}
              >
                Close
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
