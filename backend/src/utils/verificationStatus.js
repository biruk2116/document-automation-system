const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { verifyFinalizationHmac, validateFinalizationMetadata } = require('./hmac');
const { sha256 } = require('./documentIntegrity');
const { verifyPdfSignature } = require('./pdfCryptoSigner');

const STORAGE_ROOT = path.resolve(path.join(__dirname, '..', '..', 'storage', 'generated-docs'));

function isPathInsideRoot(candidatePath, rootDir) {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRoot = path.resolve(rootDir);
  const cmpCandidate = process.platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const cmpRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  if (cmpCandidate === cmpRoot) return false;
  const rel = path.relative(cmpRoot, cmpCandidate);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function timingSafeHexEqual(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normA) || !/^[0-9a-f]{64}$/.test(normB)) return false;
  try {
    const bufA = Buffer.from(normA, 'hex');
    const bufB = Buffer.from(normB, 'hex');
    if (bufA.length !== 32 || bufB.length !== 32) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

/**
 * Safely resolves an existing regular PDF file strictly within trusted storage roots.
 * Prevents path traversal or resolution to unintended files outside STORAGE_ROOT.
 */
function resolveExistingPdfPath(storedPath, options = {}) {
  if (!storedPath || typeof storedPath !== 'string') return null;
  const trimmed = storedPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  // Reject non-PDF targets cleanly
  if (path.extname(trimmed).toLowerCase() !== '.pdf') return null;

  const allowedRoots = (options.allowedRoots && options.allowedRoots.length > 0
    ? options.allowedRoots
    : [STORAGE_ROOT]
  ).map((r) => path.resolve(r));

  const tryAccept = (candidate) => {
    try {
      const resolved = path.resolve(candidate);
      if (!allowedRoots.some((root) => isPathInsideRoot(resolved, root))) {
        return null;
      }
      if (!fs.existsSync(resolved)) return null;
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return null;
      return resolved;
    } catch {
      return null;
    }
  };

  // 1. Direct path if inside an allowed root
  const direct = tryAccept(trimmed);
  if (direct) return direct;

  // 2. Cross-host relocation fallback ONLY if path is a bare filename or references generated-docs
  const normalizedSlashes = trimmed.replace(/\\/g, '/');
  const isBareFilename = !normalizedSlashes.includes('/') && !trimmed.includes('..');
  const isGeneratedDocsSubpath = /(?:^|\/)generated-docs\/[^/]+\.pdf$/i.test(normalizedSlashes) && !normalizedSlashes.includes('/../');
  if (isBareFilename || isGeneratedDocsSubpath) {
    const fallback = path.join(STORAGE_ROOT, path.basename(trimmed));
    return tryAccept(fallback);
  }

  return null;
}

function formatRoleLabel(role) {
  if (!role) return 'Document Approver';
  return String(role)
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Canonical Document Workflow Status:
 *   DRAFT | PENDING | APPROVED | REJECTED | REVOKED
 */
function mapDocumentWorkflowStatus(row) {
  if (!row) return 'DRAFT';
  if (row.revoked_at || row.status === 'revoked') return 'REVOKED';
  if (row.status === 'rejected' || (row.status === 'draft' && row.signature_status === 'rejected')) {
    return 'REJECTED';
  }
  if (row.status === 'pending') return 'PENDING';
  if (['final', 'signed', 'delivered', 'approved'].includes(row.status)) return 'APPROVED';
  return 'DRAFT';
}

/**
 * Explicit compatibility policy for legacy signed records created before
 * finalization_hmac + document_versions sealing was introduced.
 * Legacy documents never verify as AUTHENTIC, and modern finalized documents
 * without HMAC always fail closed as HMAC_MISSING -> INVALID.
 */
function isLegacySignedRecord(row) {
  if (!row) return false;
  const hasAnyHmac = Boolean(row.final_hmac || row.finalization_hmac);
  const hasFinalizationMarkers = Boolean(
    row.finalized_version_id ||
    row.final_version_id ||
    row.finalized_at ||
    row.verification_code ||
    ['final', 'delivered'].includes(row.status)
  );
  return row.status === 'signed' && !hasAnyHmac && !hasFinalizationMarkers;
}

function isFinalizedRecord(row) {
  const workflowStatus = mapDocumentWorkflowStatus(row);
  if (isLegacySignedRecord(row)) return false;
  return (
    workflowStatus === 'APPROVED' ||
    Boolean(row?.final_version_id) ||
    Boolean(row?.finalized_version_id) ||
    Boolean(row?.finalized_at) ||
    ['final', 'signed', 'delivered', 'approved'].includes(row?.status)
  );
}

function checkRecordFinalizationHmac(row) {
  const hmacHex = row?.final_hmac || row?.finalization_hmac;
  const legacy = isLegacySignedRecord(row);
  const finalized = isFinalizedRecord(row);

  if (legacy) {
    return { checked: false, valid: false, isLegacy: true, errorCode: 'LEGACY_HMAC_UNAVAILABLE' };
  }

  if (!hmacHex) {
    if (finalized) {
      // Fail closed: finalized documents MUST carry a valid finalization HMAC.
      return { checked: true, valid: false, isLegacy: false, errorCode: 'HMAC_MISSING' };
    }
    return { checked: false, valid: false, isLegacy: false, errorCode: null };
  }

  if (typeof hmacHex !== 'string' || !/^[0-9a-f]{64}$/i.test(hmacHex.trim())) {
    return { checked: true, valid: false, isLegacy: false, errorCode: 'HMAC_INVALID' };
  }

  if (
    row.final_hmac &&
    row.finalization_hmac &&
    !timingSafeHexEqual(row.final_hmac, row.finalization_hmac)
  ) {
    return { checked: true, valid: false, isLegacy: false, errorCode: 'HMAC_INVALID' };
  }

  const finalizedTimestamp = row.finalized_at || row.final_created_at || row.signature_timestamp;
  const finalizedAtIso = finalizedTimestamp ? new Date(finalizedTimestamp).toISOString() : '';
  const metadata = {
    docId: row.id,
    docUuid: row.doc_uuid,
    versionNumber: row.final_version_number ?? row.version_number,
    verificationCode: row.verification_code,
    fileHash: row.final_file_hash || row.file_hash,
    approverId: row.signer_id,
    approverName: row.signer_name,
    certSerial: row.certificate_serial,
    status: 'final',
    finalizedAtIso,
  };

  try {
    validateFinalizationMetadata(metadata);
  } catch {
    return { checked: true, valid: false, isLegacy: false, errorCode: 'FINALIZATION_METADATA_INVALID' };
  }

  const valid = verifyFinalizationHmac(metadata, hmacHex);
  return { checked: true, valid, isLegacy: false, errorCode: valid ? null : 'HMAC_INVALID' };
}

/**
 * Performs live independent cryptographic verification against the actual PDF bytes on disk.
 * Never infers validity from DB status, certificate serial presence, or footer text alone.
 * Fails closed on any missing, mismatched, or invalid cryptographic evidence.
 */
async function evaluateIndependentVerification(row, options = {}) {
  const verificationTimestamp = new Date().toISOString();
  const workflowStatus = mapDocumentWorkflowStatus(row);
  const legacyRecord = isLegacySignedRecord(row);
  const rawStoredPath = row?.final_file_path || row?.file_path;
  const diskPath = resolveExistingPdfPath(rawStoredPath, options);

  if (!diskPath) {
    const pathRejected = Boolean(rawStoredPath && !resolveExistingPdfPath(rawStoredPath, options));
    const finalized = isFinalizedRecord(row);
    const missingCode = pathRejected && rawStoredPath.includes('..') ? 'PDF_PATH_UNTRUSTED' : 'PDF_ARTIFACT_MISSING';
    return {
      verificationTimestamp,
      documentWorkflow: workflowStatus,
      signatureIntegrity: finalized ? 'INVALID' : 'UNKNOWN',
      certificateTrust: row?.revoked_at ? 'REVOKED' : 'UNKNOWN',
      documentAuthenticity:
        finalized || workflowStatus === 'REVOKED' || workflowStatus === 'REJECTED'
          ? 'INVALID'
          : 'NOT_VERIFIED',
      sha256Match: false,
      hmacCheck: { checked: false, valid: false, isLegacy: legacyRecord, errorCode: null },
      isLegacy: legacyRecord,
      cryptoResult: null,
      computedSha256: null,
      expectedSha256: row?.final_file_hash || row?.file_hash || null,
      errorCode: missingCode,
      errorCodes: [missingCode],
      reason: 'Signed PDF artifact is missing or resolves outside verified document storage.',
    };
  }

  const pdfBytes = fs.readFileSync(diskPath);
  const computedSha256 = sha256(pdfBytes);
  const expectedSha256 = row.final_file_hash || row.file_hash;
  const sha256Match = timingSafeHexEqual(computedSha256, expectedSha256);
  const hmacCheck = checkRecordFinalizationHmac(row);

  // Version & record consistency validation
  const versionMismatch = Boolean(
    (row.final_is_final === false) ||
    (row.final_version_type && row.final_version_type !== 'final' && isFinalizedRecord(row)) ||
    (row.expectedVersionNumber != null && row.final_version_number != null &&
      Number(row.expectedVersionNumber) !== Number(row.final_version_number)) ||
    (isFinalizedRecord(row) && row.file_hash && row.final_file_hash &&
      !timingSafeHexEqual(row.file_hash, row.final_file_hash))
  );

  let cryptoResult = null;
  let cryptoError = null;
  try {
    cryptoResult = await verifyPdfSignature(pdfBytes);
  } catch (err) {
    cryptoError = err.message;
  }

  const errorCodes = [];
  if (versionMismatch) {
    errorCodes.push('WRONG_DOCUMENT_VERSION');
  }
  if (!sha256Match) {
    errorCodes.push('SHA256_HASH_MISMATCH');
  }
  if (hmacCheck.checked && !hmacCheck.valid && hmacCheck.errorCode) {
    errorCodes.push(hmacCheck.errorCode);
  } else if (legacyRecord) {
    errorCodes.push('LEGACY_HMAC_UNAVAILABLE');
  }

  // Separate Signature Integrity evaluation
  let signatureIntegrity = 'UNKNOWN';
  if (cryptoError) {
    signatureIntegrity = 'INVALID';
    errorCodes.push('PDF_SIGNATURE_INVALID');
  } else if (!cryptoResult || !cryptoResult.hasDigitalSignature || cryptoResult.status === 'NO_SIGNATURE') {
    signatureIntegrity = isFinalizedRecord(row) ? 'INVALID' : 'UNKNOWN';
    if (isFinalizedRecord(row)) {
      errorCodes.push('PDF_SIGNATURE_MISSING');
    }
  } else if (
    versionMismatch ||
    !sha256Match ||
    (hmacCheck.checked && !hmacCheck.valid) ||
    cryptoResult.tampered ||
    !cryptoResult.integrityValid ||
    !cryptoResult.signatureMathValid ||
    cryptoResult.status === 'MODIFIED' ||
    cryptoResult.status === 'INVALID'
  ) {
    signatureIntegrity = 'INVALID';
    if (cryptoResult.status === 'MODIFIED' || cryptoResult.tampered) {
      errorCodes.push('PDF_CONTENT_MODIFIED');
    } else if (!cryptoResult.signatureMathValid || cryptoResult.status === 'INVALID') {
      errorCodes.push('PDF_SIGNATURE_INVALID');
    }
  } else {
    signatureIntegrity = 'VALID';
  }

  // Separate Certificate Trust evaluation
  let certificateTrust = 'UNKNOWN';
  if (row.revoked_at || cryptoResult?.status === 'REVOKED') {
    certificateTrust = 'REVOKED';
    errorCodes.push('CERTIFICATE_REVOKED');
  } else if (cryptoResult?.status === 'EXPIRED_CERTIFICATE') {
    certificateTrust = 'EXPIRED';
    errorCodes.push('CERTIFICATE_EXPIRED');
  } else if (!cryptoResult || !cryptoResult.hasDigitalSignature) {
    certificateTrust = 'UNKNOWN';
  } else if (
    !cryptoResult.certificateValid ||
    cryptoResult.status === 'UNTRUSTED_CERTIFICATE' ||
    !cryptoResult.signer?.issuedByDasRootCa
  ) {
    certificateTrust = 'UNTRUSTED';
    if (cryptoResult.signer && !cryptoResult.signer.issuedByDasRootCa) {
      errorCodes.push('CERTIFICATE_CHAIN_INVALID');
    } else {
      errorCodes.push('CERTIFICATE_UNTRUSTED');
    }
  } else {
    certificateTrust = 'TRUSTED';
  }

  // Overall Document Authenticity (APPROVED != AUTHENTIC unless crypto + trust + SHA-256 + HMAC + version all pass)
  let documentAuthenticity = 'NOT_VERIFIED';
  if (
    workflowStatus === 'REJECTED' ||
    workflowStatus === 'REVOKED' ||
    signatureIntegrity === 'INVALID' ||
    certificateTrust === 'EXPIRED' ||
    certificateTrust === 'REVOKED' ||
    certificateTrust === 'UNTRUSTED' ||
    versionMismatch
  ) {
    documentAuthenticity = 'INVALID';
  } else if (legacyRecord) {
    // Legacy record without finalization HMAC: explicit NOT_VERIFIED policy, NEVER AUTHENTIC
    documentAuthenticity = 'NOT_VERIFIED';
  } else if (
    workflowStatus === 'APPROVED' &&
    signatureIntegrity === 'VALID' &&
    certificateTrust === 'TRUSTED' &&
    sha256Match &&
    hmacCheck.checked &&
    hmacCheck.valid &&
    !versionMismatch
  ) {
    documentAuthenticity = 'AUTHENTIC';
  }

  const primaryErrorCode = errorCodes.length > 0 ? errorCodes[0] : null;
  let reason = cryptoError || null;
  if (!reason && primaryErrorCode === 'WRONG_DOCUMENT_VERSION') {
    reason = 'Document version mismatch detected between document record and finalized version.';
  } else if (!reason && primaryErrorCode === 'HMAC_MISSING') {
    reason = 'Finalization authentication HMAC is missing.';
  } else if (!reason && primaryErrorCode === 'HMAC_INVALID') {
    reason = 'Finalization authentication HMAC verification failed.';
  } else if (!reason && primaryErrorCode === 'FINALIZATION_METADATA_INVALID') {
    reason = 'Finalization metadata is incomplete or invalid.';
  } else if (!reason && primaryErrorCode === 'SHA256_HASH_MISMATCH') {
    reason = 'Stored PDF SHA-256 digest does not match the recorded hash.';
  } else if (!reason && primaryErrorCode === 'LEGACY_HMAC_UNAVAILABLE') {
    reason = 'Legacy signed document predates finalization HMAC authentication; cryptographic signature checked, but full finalization authenticity is unverified (legacy mode).';
  } else if (!reason) {
    reason = cryptoResult?.message || null;
  }

  return {
    verificationTimestamp,
    documentWorkflow: workflowStatus,
    signatureIntegrity,
    certificateTrust,
    documentAuthenticity,
    sha256Match,
    hmacCheck,
    isLegacy: legacyRecord,
    cryptoResult,
    computedSha256,
    expectedSha256,
    errorCode: primaryErrorCode,
    errorCodes,
    reason,
  };
}

module.exports = {
  STORAGE_ROOT,
  isPathInsideRoot,
  timingSafeHexEqual,
  resolveExistingPdfPath,
  formatRoleLabel,
  mapDocumentWorkflowStatus,
  isLegacySignedRecord,
  isFinalizedRecord,
  checkRecordFinalizationHmac,
  evaluateIndependentVerification,
};
