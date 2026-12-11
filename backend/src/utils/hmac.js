const crypto = require('crypto');
require('dotenv').config();

function getHmacSecret() {
  const secret = process.env.HMAC_SECRET;
  const trimmed = secret ? String(secret).trim() : '';
  const minLen = process.env.NODE_ENV === 'production' ? 32 : 16;
  if (!trimmed || trimmed.length < minLen || /^change_this/i.test(trimmed)) {
    throw new Error(
      `HMAC_SECRET environment variable must be configured with a strong secret (at least ${minLen} characters).`
    );
  }
  return String(secret);
}

/**
 * FR-024: cryptographic signature = HMAC-SHA256(fileHash + timestampIso), appended as metadata.
 * Preserved for full backward compatibility with existing signature records.
 */
function computeSignatureHmac(fileHash, timestampIso) {
  if (!fileHash || !/^[0-9a-f]{64}$/i.test(String(fileHash).trim())) {
    throw new Error('computeSignatureHmac requires a valid 64-character SHA-256 hex digest.');
  }
  if (!timestampIso || Number.isNaN(Date.parse(String(timestampIso)))) {
    throw new Error('computeSignatureHmac requires a valid ISO timestamp.');
  }
  return crypto
    .createHmac('sha256', getHmacSecret())
    .update(`${String(fileHash).trim().toLowerCase()}|${String(timestampIso).trim()}`)
    .digest('hex');
}

/**
 * Validates and normalizes canonical finalization metadata fields.
 * Fails closed if any required field is missing, empty, or malformed.
 */
function validateFinalizationMetadata({
  docId,
  docUuid,
  versionNumber,
  verificationCode,
  fileHash,
  approverId,
  approverName,
  certSerial,
  status,
  finalizedAtIso,
}) {
  const numericDocId = Number(docId);
  if (!Number.isInteger(numericDocId) || numericDocId <= 0) {
    throw new Error('Invalid finalization metadata: docId must be a positive integer.');
  }

  const numericVersion = Number(versionNumber);
  if (!Number.isInteger(numericVersion) || numericVersion < 1) {
    throw new Error('Invalid finalization metadata: versionNumber must be a positive integer.');
  }

  const numericApproverId = Number(approverId);
  if (!Number.isInteger(numericApproverId) || numericApproverId <= 0) {
    throw new Error('Invalid finalization metadata: approverId must be a positive integer.');
  }

  const normalizedDocUuid = String(docUuid ?? '').trim().toUpperCase();
  if (!normalizedDocUuid) {
    throw new Error('Invalid finalization metadata: docUuid is required.');
  }

  const normalizedCode = String(verificationCode ?? '').trim().toUpperCase();
  if (!normalizedCode) {
    throw new Error('Invalid finalization metadata: verificationCode is required.');
  }

  const normalizedHash = String(fileHash ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedHash)) {
    throw new Error('Invalid finalization metadata: fileHash must be a 64-char SHA-256 hex digest.');
  }

  const normalizedApproverName = String(approverName ?? '').trim();
  if (!normalizedApproverName) {
    throw new Error('Invalid finalization metadata: approverName is required.');
  }

  const normalizedCertSerial = String(certSerial ?? '').trim().replace(/^0+(?=.)/, '').toLowerCase();
  if (!normalizedCertSerial) {
    throw new Error('Invalid finalization metadata: certSerial is required.');
  }

  const normalizedStatus = String(status ?? '').trim().toLowerCase();
  if (!normalizedStatus) {
    throw new Error('Invalid finalization metadata: status is required.');
  }

  const rawDateStr = finalizedAtIso instanceof Date
    ? finalizedAtIso.toISOString()
    : String(finalizedAtIso ?? '').trim();
  const parsedMs = Date.parse(rawDateStr);
  if (!rawDateStr || Number.isNaN(parsedMs)) {
    throw new Error('Invalid finalization metadata: finalizedAtIso must be a valid timestamp.');
  }

  return {
    approverId: numericApproverId,
    approverName: normalizedApproverName,
    certSerial: normalizedCertSerial,
    docId: numericDocId,
    docUuid: normalizedDocUuid,
    fileHash: normalizedHash,
    finalizedAtIso: new Date(parsedMs).toISOString(),
    status: normalizedStatus,
    verificationCode: normalizedCode,
    versionNumber: numericVersion,
  };
}

/**
 * Builds canonical string payload for document finalization HMAC-SHA256 authentication.
 * Keys are sorted deterministically so verification is invariant across JSON serialization orders.
 */
function canonicalizeFinalizationMetadata(metadata) {
  const canonicalObj = validateFinalizationMetadata(metadata || {});
  return Object.keys(canonicalObj)
    .sort()
    .map((k) => `${k}=${canonicalObj[k]}`)
    .join('&');
}

/**
 * Computes backend-authenticated HMAC-SHA256 over canonical finalization metadata.
 * Never exposed to frontend or embedded inside the PDF.
 */
function computeFinalizationHmac(metadata) {
  const canonicalPayload = canonicalizeFinalizationMetadata(metadata);
  return crypto
    .createHmac('sha256', getHmacSecret())
    .update(canonicalPayload)
    .digest('hex');
}

/**
 * Constant-time HMAC-SHA256 verification using crypto.timingSafeEqual over 32-byte binary digests.
 */
function verifyFinalizationHmac(metadata, storedHex) {
  if (!storedHex || typeof storedHex !== 'string') return false;
  const trimmedHex = storedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(trimmedHex)) return false;

  try {
    const expectedHex = computeFinalizationHmac(metadata);
    const a = Buffer.from(expectedHex, 'hex');
    const b = Buffer.from(trimmedHex, 'hex');
    if (a.length !== 32 || b.length !== 32) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

module.exports = {
  computeSignatureHmac,
  validateFinalizationMetadata,
  canonicalizeFinalizationMetadata,
  computeFinalizationHmac,
  verifyFinalizationHmac,
};
