import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { verifyByVerificationCode } from '../services/publicService';
import brandLogo from '../assets/brand-logo.png';

const CODE_REGEX = /^DAS-\d{4}-[A-Z0-9]{6,12}$/;

function formatDate(isoStr) {
  if (!isoStr) return 'N/A';
  try {
    return new Date(isoStr).toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
  } catch {
    return String(isoStr);
  }
}

function statusPillClass(val) {
  switch (val) {
    case 'VALID':
    case 'TRUSTED':
    case 'AUTHENTIC':
    case 'APPROVED':
    case 'Found':
      return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700/60';
    case 'PENDING':
    case 'NOT_VERIFIED':
    case 'UNKNOWN':
    case 'DRAFT':
      return 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300 border-amber-300 dark:border-amber-700/60';
    case 'INVALID':
    case 'UNTRUSTED':
    case 'EXPIRED':
    case 'REVOKED':
    case 'REJECTED':
    case 'Not Found':
      return 'bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-300 border-red-300 dark:border-red-700/60';
    default:
      return 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border-slate-300 dark:border-slate-600';
  }
}

export default function VerifyDocumentPage() {
  const { verificationCode: routeCode } = useParams();
  const [searchParams] = useSearchParams();

  const [verificationCode, setVerificationCode] = useState('');
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [validationError, setValidationError] = useState(null);

  async function runVerify(rawInput) {
    const code = String(rawInput || '').trim().toUpperCase();
    if (!code) {
      setValidationError('Please enter a Verification Code (e.g. DAS-2026-K8M4R9P2).');
      return;
    }
    if (!CODE_REGEX.test(code)) {
      setValidationError('Invalid format. Verification Codes use the format DAS-YYYY-XXXXXXXX.');
      return;
    }

    setValidationError(null);
    setResult(null);
    setLoading(true);

    try {
      const res = await verifyByVerificationCode(code);
      setResult(res);
    } catch (err) {
      setResult({
        success: false,
        verified: false,
        outcome: 'VERIFICATION_ERROR',
        message: err.message || 'Unable to verify document at this time.',
        documentInfo: null,
        verificationResults: {
          documentRecord: 'Not Found',
          approvalStatus: 'UNKNOWN',
          signatureIntegrity: 'UNKNOWN',
          certificateTrust: 'UNKNOWN',
          certificateValidity: 'UNKNOWN',
          documentAuthenticity: 'NOT_VERIFIED',
          verificationTimestamp: new Date().toISOString(),
        },
      });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const initialCode = routeCode || searchParams.get('code');
    if (initialCode) {
      const normalized = initialCode.trim().toUpperCase();
      setVerificationCode(normalized);
      runVerify(normalized);
    }
  }, [routeCode, searchParams]);

  function handleSubmit(e) {
    e.preventDefault();
    runVerify(verificationCode);
  }

  function handleReset() {
    setResult(null);
    setValidationError(null);
  }

  const vr = result?.verificationResults || null;
  const docInfo = result?.documentInfo || null;
  const isAuthentic = vr?.documentAuthenticity === 'AUTHENTIC' && result?.verified === true;
  const isInvalid = vr?.documentAuthenticity === 'INVALID';

  return (
    <div className="min-h-screen w-screen flex flex-col bg-white dark:bg-[#0B1118] text-slate-900 dark:text-[#F1F5F9] transition-colors duration-200">
      {/* Subtle Top-Right Sign In Link */}
      <div className="w-full max-w-5xl mx-auto px-4 sm:px-6 pt-4 flex justify-end">
        <Link
          to="/login"
          className="inline-flex items-center justify-center h-8 px-3.5 rounded-lg border border-slate-200 dark:border-[#2B3B52] bg-white dark:bg-[#151E2B] hover:bg-slate-50 dark:hover:bg-[#1D2A3B] text-xs font-semibold text-[#0856C3] dark:text-[#60A5FA] transition-colors no-underline"
        >
          Sign In
        </Link>
      </div>

      {/* Centered Logo + Title + Single Verification Card (matching DAS auth layout) */}
      <main className="flex-1 flex flex-col justify-center items-center px-4 pb-12 pt-4">
        <div className="w-full max-w-md flex flex-col items-center text-center">
          <img
            src={brandLogo}
            alt="Document Automation System"
            className="w-16 h-16 sm:w-20 sm:h-20 object-contain mb-3 select-none"
          />

          <h1 className="text-2xl sm:text-[26px] font-bold tracking-tight text-[#0f2856] dark:text-[#F1F5F9] mb-1">
            Document Automation System
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mb-6">
            Verify the authenticity and digital signature of an official document issued through DAS.
          </p>

          <div className="w-full bg-white dark:bg-[#151E2B] border border-slate-200 dark:border-[#223044] rounded-xl p-6 sm:p-7 shadow-sm text-left">
            {!result ? (
              <form onSubmit={handleSubmit} className="space-y-3.5">
                <input
                  id="verification-code-input"
                  type="text"
                  aria-label="Verification Code"
                  value={verificationCode}
                  onChange={(e) => {
                    setVerificationCode(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                  placeholder="Verification Code (e.g. DAS-2026-K8M4R9P2)"
                  autoComplete="off"
                  className="w-full h-11 px-4 rounded-lg border-2 border-[#0856C3] dark:border-[#2563EB] bg-white dark:bg-[#0B1118] text-sm font-mono uppercase tracking-wider text-slate-900 dark:text-white placeholder:normal-case placeholder:font-sans placeholder:tracking-normal placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0856C3]/30"
                />

                {validationError && (
                  <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/50 text-xs text-red-700 dark:text-red-300">
                    {validationError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full h-10 rounded-lg bg-[#0856C3] hover:bg-[#06449E] dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8] text-white font-semibold text-sm transition-colors disabled:opacity-60"
                >
                  {loading ? 'Verifying…' : 'Verify Document'}
                </button>

                <div className="pt-1 text-center">
                  <Link
                    to="/login"
                    className="text-xs font-semibold text-[#0856C3] dark:text-[#60A5FA] hover:underline no-underline"
                  >
                    Sign In
                  </Link>
                </div>
              </form>
            ) : (
              <div className="space-y-4">
                <div
                  className={`p-3.5 rounded-lg border flex items-start gap-3 ${
                    isAuthentic
                      ? 'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-300 dark:border-emerald-700/60'
                      : isInvalid
                        ? 'bg-red-50 dark:bg-red-950/40 border-red-300 dark:border-red-700/60'
                        : 'bg-amber-50 dark:bg-amber-950/35 border-amber-300 dark:border-amber-700/60'
                  }`}
                >
                  <div
                    className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 text-white font-bold text-xs ${
                      isAuthentic ? 'bg-emerald-600' : isInvalid ? 'bg-red-600' : 'bg-amber-500'
                    }`}
                  >
                    {isAuthentic ? '✓' : isInvalid ? '✕' : '!'}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-extrabold tracking-wide uppercase">
                      {isAuthentic
                        ? 'Document Authentic & Verified'
                        : isInvalid
                          ? 'Verification Failed — Invalid Document'
                          : 'Document Not Verified'}
                    </div>
                    <p className="text-[11px] mt-1 text-slate-700 dark:text-slate-300 leading-relaxed">
                      {result.message}
                    </p>
                  </div>
                </div>

                {docInfo && (
                  <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-[#111924] border border-slate-200 dark:border-[#223044] space-y-2.5 text-xs">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      DOCUMENT INFORMATION
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 block">Document Reference</span>
                        <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">{docInfo.documentReference || 'N/A'}</span>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 block">Document Name / Type</span>
                        <strong className="text-slate-900 dark:text-white">{docInfo.documentType || 'Official Document'}</strong>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 block">Authorized Approver</span>
                        <strong className="text-slate-900 dark:text-white">{docInfo.authorizedApprover || 'N/A'}</strong>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 block">Approval Date</span>
                        <strong className="text-slate-900 dark:text-white">{formatDate(docInfo.approvalDate)}</strong>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 block">Document Status</span>
                        <strong className="text-slate-900 dark:text-white">{vr?.approvalStatus || 'N/A'}</strong>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 block">Verification Code</span>
                        <code className="font-mono font-bold text-[#0f2856] dark:text-[#60A5FA]">{docInfo.verificationCode}</code>
                      </div>
                    </div>
                  </div>
                )}

                {vr && (
                  <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-[#111924] border border-slate-200 dark:border-[#223044] space-y-2 text-xs">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      CRYPTOGRAPHIC VERIFICATION
                    </div>
                    <div className="space-y-1.5">
                      {[
                        ['Document Record', vr.documentRecord],
                        ['Signature Integrity', vr.signatureIntegrity],
                        ['Certificate Trust', vr.certificateTrust],
                        ['Certificate Validity', vr.certificateValidity || (vr.certificateTrust === 'EXPIRED' ? 'EXPIRED' : 'UNKNOWN')],
                        ['Document Authenticity', vr.documentAuthenticity],
                      ].map(([label, rawVal]) => (
                        <div key={label} className="flex items-center justify-between gap-2 py-1 border-b border-slate-200/70 dark:border-[#223044] last:border-b-0">
                          <span className="text-slate-600 dark:text-slate-300 font-medium">{label}</span>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${statusPillClass(rawVal)}`}>
                            {rawVal || 'UNKNOWN'}
                          </span>
                        </div>
                      ))}
                    </div>
                    {vr.verificationTimestamp && (
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 pt-1">
                        Verification Timestamp: <span className="font-mono">{formatDate(vr.verificationTimestamp)}</span>
                      </div>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleReset}
                  className="w-full h-10 rounded-lg bg-[#0856C3] hover:bg-[#06449E] dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8] text-white font-semibold text-sm transition-colors"
                >
                  Verify Another Document
                </button>
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
