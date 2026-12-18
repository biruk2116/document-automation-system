const crypto = require('crypto');
const QRCode = require('qrcode');
const { formatEthiopianDateTime } = require('./ethiopianCalendar');

// Unambiguous uppercase alphanumeric alphabet (omits 0/O, 1/I/L for accurate visual copying)
const VERIFICATION_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/** SHA-256 hex digest of a file buffer — used for tamper-proofing (FR-016, NFR-003). */
function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** FR-015: DOC-YYYYMMDD-XXXXX */
function generateDocId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randomPart = crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 5);
  return `DOC-${datePart}-${randomPart}`;
}

/**
 * Generates a collision-resistant, non-sequential verification code for finalized documents.
 * Format: DAS-YYYY-XXXXXXXX (8 cryptographically random unambiguous characters = ~40 bits entropy)
 * Separate from DOC-YYYYMMDD-XXXXX and X.509 certificate serials to prevent enumeration.
 */
function generateVerificationCode(year = new Date().getUTCFullYear()) {
  let token = '';
  for (let i = 0; i < 8; i++) {
    const idx = crypto.randomInt(0, VERIFICATION_CODE_ALPHABET.length);
    token += VERIFICATION_CODE_ALPHABET[idx];
  }
  return `DAS-${year}-${token}`;
}

/**
 * Generates a globally unique verification code checked against both generated_docs and document_versions.
 */
async function generateUniqueVerificationCode(queryable) {
  const year = new Date().getUTCFullYear();
  for (let attempt = 0; attempt < 15; attempt++) {
    const candidate = generateVerificationCode(year);
    const res1 = await queryable.query(
      'SELECT 1 FROM generated_docs WHERE verification_code = $1 LIMIT 1',
      [candidate]
    );
    const rows1 = Array.isArray(res1) ? res1[0] : res1.rows;
    if (rows1 && rows1.length > 0) continue;

    const res2 = await queryable.query(
      'SELECT 1 FROM document_versions WHERE verification_code = $1 LIMIT 1',
      [candidate]
    );
    const rows2 = Array.isArray(res2) ? res2[0] : res2.rows;
    if (rows2 && rows2.length > 0) continue;

    return candidate;
  }
  throw new Error('Failed to generate a unique verification code after multiple attempts.');
}

/**
 * Validates public verification code syntax cleanly before querying database.
 */
function isValidVerificationCodeFormat(code) {
  if (!code || typeof code !== 'string') return false;
  return /^(DAS-\d{4}-[A-Z0-9]{6,12}|DOC-\d{8}-[A-Z0-9]{4,12})$/.test(code.trim().toUpperCase());
}

/**
 * FR-016: builds the tamper-proof footer HTML containing TWO QR codes side by side.
 */
async function buildTamperProofFooterHtml(docId, verifyBaseUrl) {
  const docVerifyUrl = `${verifyBaseUrl}/verify?id=${encodeURIComponent(docId)}`;
  const qrDocId = await QRCode.toDataURL(docVerifyUrl, { margin: 1, width: 160 });

  return `
    <div class="tamper-proof-footer" style="
      display:flex; align-items:center; justify-content:flex-start;
      gap:6px; font-size:7pt; color:#475569; line-height:1.2;">
      <!-- BOTTOM-LEFT: compact verify by Doc ID -->
      <img src="${qrDocId}" alt="Verify by Doc ID QR" style="width:32px;height:32px;flex-shrink:0;display:block;" />
      <div style="text-align:left;">
        <div><b>Verify Authenticity</b> · ${verifyBaseUrl}/verify</div>
        <div>Document ID: <b>${docId}</b></div>
      </div>
    </div>
  `;
}

/**
 * Secure Document Delivery module: the RIGHT-side QR code embedded in draft
 * PDFs. Encodes ONLY the opaque `verification_id`.
 */
async function buildDeliveryVerificationQrHtml(verificationId, verifyBaseUrl) {
  const verifyUrl = `${verifyBaseUrl}/verify-qr/${encodeURIComponent(verificationId)}`;
  const qrScan = await QRCode.toDataURL(verifyUrl, { margin: 1, width: 160 });

  return `
    <div class="delivery-verification-footer" style="
      display:flex; align-items:center; justify-content:flex-end;
      gap:6px; font-size:7pt; color:#475569; line-height:1.2;">
      <!-- RIGHT: scan to get VALID / REVOKED / INVALID instantly -->
      <div style="text-align:right;">
        <div><b>Delivery Status</b></div>
        <div>Scan: <b>VALID / REVOKED / INVALID</b></div>
      </div>
      <img src="${qrScan}" alt="Delivery Status QR" style="width:32px;height:32px;flex-shrink:0;display:block;" />
    </div>
  `;
}

/**
 * Builds the compact bottom-left corner PDF footer containing:
 *  - Existing DAS QR code encoding the public verification URL with the Verification Code
 *  - Selectable text: "Verification Code: [Code]"
 */
async function buildApprovalFooterWithQrHtml({ approverName, verificationCode, verifyBaseUrl, certificateSerial, signedAt }) {
  const esc = (s) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const cleanBase = String(verifyBaseUrl || 'http://localhost:5173').replace(/\/+$/, '');
  const verifyUrl = `${cleanBase}/verify/${encodeURIComponent(verificationCode)}`;
  const qrDataUrl = await QRCode.toDataURL(verifyUrl, { margin: 1, width: 200 });

  return `
    <div class="tamper-proof-footer" style="
      display:flex; align-items:center; justify-content:flex-start;
      gap:6px; font-size:7pt; color:#475569; line-height:1.25;">
      <img src="${qrDataUrl}" alt="Verify Document QR" style="width:32px;height:32px;flex-shrink:0;display:block;" />
      <div style="text-align:left; font-family:inherit;">
        <div>Verify: <a href="${esc(verifyUrl)}" style="color:#0856C3;text-decoration:none;font-weight:600;">${esc(cleanBase)}/verify</a></div>
        <div>Verification Code: <strong>${esc(verificationCode)}</strong></div>
      </div>
    </div>
  `;
}

module.exports = {
  sha256,
  generateDocId,
  generateVerificationCode,
  generateUniqueVerificationCode,
  isValidVerificationCodeFormat,
  buildTamperProofFooterHtml,
  buildDeliveryVerificationQrHtml,
  buildApprovalFooterWithQrHtml,
};
