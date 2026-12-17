const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../config/db');
const { sha256, isValidVerificationCodeFormat } = require('../utils/documentIntegrity');
const { recordAudit } = require('../utils/auditLog');
const { verifyPdfSignature, verifyPdfFileOrBuffer } = require('../utils/pdfCryptoSigner');
const { getPublicRootCaInfo, generateSignedDasCrl } = require('../utils/approverCertificateService');
const {
  timingSafeHexEqual,
  resolveExistingPdfPath,
  formatRoleLabel,
  isLegacySignedRecord,
  checkRecordFinalizationHmac,
  evaluateIndependentVerification,
} = require('../utils/verificationStatus');

const ISSUING_ORG = process.env.ORG_NAME || 'Document Automation System (DAS)';

/**
 * GET /api/public/verify/:verificationCode   PUBLIC, no auth (rate-limited).
 * Third-party cryptographic & authenticity verification via unique Verification Code (DAS-YYYY-XXXXXXXX).
 * Strictly protects internal IDs/secrets and honestly distinguishes Private Org CA from public trust stores.
 */
async function publicVerifyByCode(req, res) {
  const rawCode = String(req.params.verificationCode || '').trim().toUpperCase();

  if (!isValidVerificationCodeFormat(rawCode)) {
    return res.status(400).json({
      success: false,
      verified: false,
      outcome: 'DOCUMENT_NOT_FOUND',
      outcomeLabel: 'DOCUMENT NOT FOUND',
      message: 'Invalid Document ID / Verification Code format.',
    });
  }

  try {
    const [rows] = await pool.query(
      `SELECT gd.id, gd.doc_uuid, gd.record_identifier, gd.file_hash, gd.file_path, gd.status,
              gd.verification_code, gd.finalized_at, gd.finalized_version_id, gd.finalization_hmac,
              gd.is_locked, gd.generated_at,
              gd.deleted_at, gd.revoked_at, gd.revocation_reason,
              gd.recipient_name, gd.metadata,
              t.name AS template_name, t.category AS template_category,
              dv.id AS final_version_id, dv.version_number AS final_version_number,
              dv.version_type AS final_version_type,
              dv.file_path AS final_file_path, dv.file_hash AS final_file_hash,
              dv.is_final AS final_is_final, dv.hmac_signature AS final_hmac,
              dv.created_at AS final_created_at,
              ds.signer_id, ds.signature_timestamp, ds.signature_algorithm, ds.digest_algorithm,
              ds.certificate_serial, ds.certificate_issuer, ds.certificate_subject,
              ds.cert_valid_from, ds.cert_valid_to, ds.verification_status, ds.byte_range,
              u.full_name AS signer_name, u.role AS signer_role, u.email AS signer_email
       FROM generated_docs gd
       LEFT JOIN templates t ON t.id = gd.template_id
       LEFT JOIN LATERAL (
         SELECT dv2.*
         FROM document_versions dv2
         WHERE dv2.doc_id = gd.id AND dv2.is_final = TRUE
         ORDER BY dv2.version_number DESC, dv2.id DESC
         LIMIT 1
       ) dv ON true
       LEFT JOIN LATERAL (
         SELECT ds2.*
         FROM digital_signatures ds2
         WHERE ds2.doc_id = gd.id
         ORDER BY ds2.id DESC
         LIMIT 1
       ) ds ON true
       LEFT JOIN users u ON u.id = ds.signer_id
       WHERE (gd.verification_code = $1 OR gd.doc_uuid = $1)
       LIMIT 1`,
      [rawCode]
    );

    const row = rows[0] || null;

    if (!row) {
      await recordAudit({
        action: 'PUBLIC_VERIFY',
        details: { verificationCode: rawCode, outcome: 'DOCUMENT_NOT_FOUND' },
        req,
      }).catch(() => {});

      return res.status(404).json({
        success: false,
        verified: false,
        outcome: 'DOCUMENT_NOT_FOUND',
        outcomeLabel: 'DOCUMENT NOT FOUND',
        message: 'No document record matches this verification code.',
        documentInfo: null,
        verificationResults: {
          documentRecord: 'Not Found',
          approvalStatus: 'UNKNOWN',
          signatureIntegrity: 'UNKNOWN',
          certificateTrust: 'UNKNOWN',
          documentAuthenticity: 'NOT_VERIFIED',
          verificationTimestamp: new Date().toISOString(),
        },
      });
    }

    const rootCaInfo = await getPublicRootCaInfo().catch(() => null);
    let meta = {};
    try {
      meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
    } catch { /* ignore */ }

    const basePublicDoc = {
      verificationCode: row.verification_code,
      documentId: row.doc_uuid,
      documentTitle: row.template_name || 'Certified Document',
      documentCategory: row.template_category || 'Official Document',
      recipientName: row.recipient_name || meta.recipientName || null,
      issueDate: row.finalized_at || row.signature_timestamp || row.generated_at,
      lifecycleStatus: ['final', 'delivered', 'signed'].includes(row.status) ? 'FINAL' : String(row.status || '').toUpperCase(),
      isFinalized: Boolean(['final', 'delivered', 'signed'].includes(row.status) && (row.final_version_id || row.finalized_at)),
      isRevoked: Boolean(row.revoked_at),
      isDeleted: Boolean(row.deleted_at),
      signer: {
        fullName: row.signer_name || 'Authorized Approver',
        role: formatRoleLabel(row.signer_role),
        signingTime: row.signature_timestamp || row.finalized_at || null,
        algorithm: row.signature_algorithm || 'RSA-SHA256',
        digestAlgorithm: row.digest_algorithm || 'SHA-256',
      },
      certificate: {
        issuer: row.certificate_issuer || rootCaInfo?.subjectDn || 'DAS Document Certification Authority',
        subject: row.certificate_subject || null,
        serialNumber: row.certificate_serial || null,
        validFrom: row.cert_valid_from || null,
        validTo: row.cert_valid_to || null,
        isPubliclyTrusted: false,
        caFingerprintSha256: rootCaInfo?.fingerprintSha256 || null,
        caDownloadUrl: '/api/public/ca-certificate?download=1',
      },
    };

    // 1. Revoked document check
    if (row.revoked_at) {
      await recordAudit({
        docId: row.id,
        action: 'PUBLIC_VERIFY',
        details: { verificationCode: rawCode, outcome: 'REVOKED_CERTIFICATE', reason: row.revocation_reason },
        req,
      }).catch(() => {});

      return res.status(200).json({
        success: true,
        verified: false,
        outcome: 'REVOKED_CERTIFICATE',
        outcomeLabel: 'REVOKED CERTIFICATE',
        message: `This document was officially revoked${row.revocation_reason ? `: ${row.revocation_reason}` : '.'}`,
        documentInfo: {
          documentType: row.template_category || row.template_name || 'Official Document',
          documentReference: row.doc_uuid,
          recipientName: null,
          issuingOrganization: ISSUING_ORG,
          approvalDate: basePublicDoc.issueDate,
          authorizedApprover: basePublicDoc.signer.fullName,
          verificationCode: row.verification_code,
        },
        verificationResults: {
          documentRecord: 'Found',
          approvalStatus: 'REVOKED',
          signatureIntegrity: 'INVALID',
          certificateTrust: 'REVOKED',
          documentAuthenticity: 'INVALID',
          verificationTimestamp: new Date().toISOString(),
        },
        data: {
          ...basePublicDoc,
          integrity: {
            documentHashSha256: row.final_file_hash || row.file_hash || null,
            sha256Match: false,
            hmacAuthenticated: false,
            cmsSignatureValid: false,
            byteRangeValid: false,
          },
        },
      });
    }

    // 2. Finalization status enforcement (DRAFT / PENDING / REJECTED never verify as valid)
    const isFinalState = ['final', 'delivered', 'signed'].includes(row.status) && Boolean(row.final_version_id || row.finalized_at);
    if (!isFinalState) {
      await recordAudit({
        docId: row.id,
        action: 'PUBLIC_VERIFY',
        details: { verificationCode: rawCode, outcome: 'DOCUMENT_NOT_FINALIZED', dbStatus: row.status },
        req,
      }).catch(() => {});

      const wf = row.status === 'pending' ? 'PENDING' : row.status === 'rejected' ? 'REJECTED' : 'DRAFT';
      return res.status(200).json({
        success: true,
        verified: false,
        outcome: 'DOCUMENT_NOT_FINALIZED',
        outcomeLabel: 'DOCUMENT NOT FINALIZED',
        message: `This document is currently in "${String(row.status || 'DRAFT').toUpperCase()}" state and has not completed cryptographic finalization.`,
        documentInfo: {
          documentType: row.template_category || row.template_name || 'Official Document',
          documentReference: row.doc_uuid,
          recipientName: null,
          issuingOrganization: ISSUING_ORG,
          approvalDate: null,
          authorizedApprover: null,
          verificationCode: row.verification_code,
        },
        verificationResults: {
          documentRecord: 'Found',
          approvalStatus: wf,
          signatureIntegrity: 'UNKNOWN',
          certificateTrust: 'UNKNOWN',
          documentAuthenticity: wf === 'REJECTED' ? 'INVALID' : 'NOT_VERIFIED',
          verificationTimestamp: new Date().toISOString(),
        },
        data: {
          ...basePublicDoc,
          isFinalized: false,
          integrity: {
            documentHashSha256: null,
            sha256Match: false,
            hmacAuthenticated: false,
            cmsSignatureValid: false,
            byteRangeValid: false,
          },
        },
      });
    }

    // 3-5. Authoritative independent cryptographic verification on disk (single pass, fail-closed)
    const evalSummary = await evaluateIndependentVerification(row);
    const cryptoResult = evalSummary.cryptoResult;
    const computedSha256 = evalSummary.computedSha256;
    const expectedSha256 = evalSummary.expectedSha256;
    const sha256Match = evalSummary.sha256Match;
    const hmacCheck = evalSummary.hmacCheck;

    if (evalSummary.errorCode === 'PDF_ARTIFACT_MISSING' || evalSummary.errorCode === 'PDF_PATH_UNTRUSTED') {
      await recordAudit({
        docId: row.id,
        action: 'PUBLIC_VERIFY',
        details: { verificationCode: rawCode, outcome: 'DOCUMENT_INTEGRITY_FAILED', reason: evalSummary.errorCode },
        req,
      }).catch(() => {});

      return res.status(200).json({
        success: true,
        verified: false,
        outcome: 'DOCUMENT_INTEGRITY_FAILED',
        outcomeLabel: 'DOCUMENT INTEGRITY FAILED',
        errorCode: evalSummary.errorCode,
        errorCodes: evalSummary.errorCodes,
        message: 'Finalized PDF file is missing or inaccessible from verified storage.',
        verificationResults: {
          documentRecord: 'Found',
          approvalStatus: evalSummary.documentWorkflow,
          signatureIntegrity: evalSummary.signatureIntegrity,
          certificateTrust: evalSummary.certificateTrust,
          documentAuthenticity: evalSummary.documentAuthenticity,
          verificationTimestamp: evalSummary.verificationTimestamp,
        },
        data: {
          ...basePublicDoc,
          integrity: {
            documentHashSha256: null,
            expectedHashSha256: expectedSha256,
            sha256Match: false,
            hmacAuthenticated: false,
            cmsSignatureValid: false,
            byteRangeValid: false,
          },
        },
      });
    }

    // 6. Map exact security outcome from authoritative evaluation (never fake green if ANY layer fails)
    let outcome = 'DOCUMENT_AUTHENTICATED';
    let outcomeLabel = 'DOCUMENT AUTHENTICATED';
    let verified = false;
    let message = 'Document is final, unmodified, cryptographically signed, and verified against DAS Organizational Root CA.';

    if (evalSummary.certificateTrust === 'REVOKED') {
      outcome = 'REVOKED_CERTIFICATE';
      outcomeLabel = 'REVOKED CERTIFICATE';
      message = evalSummary.reason || 'The signer X.509 certificate has been revoked.';
    } else if (evalSummary.certificateTrust === 'EXPIRED') {
      outcome = 'EXPIRED_CERTIFICATE';
      outcomeLabel = 'EXPIRED CERTIFICATE';
      message = evalSummary.reason || 'The signer X.509 certificate has expired.';
    } else if (evalSummary.certificateTrust === 'UNTRUSTED') {
      outcome = 'UNTRUSTED_SIGNER_CERTIFICATE';
      outcomeLabel = 'UNTRUSTED SIGNER CERTIFICATE';
      message = evalSummary.reason || 'The signer X.509 certificate is not chained to the trusted DAS Organizational Root CA.';
    } else if (
      evalSummary.errorCodes.includes('SHA256_HASH_MISMATCH') ||
      evalSummary.errorCodes.includes('WRONG_DOCUMENT_VERSION') ||
      evalSummary.errorCodes.includes('HMAC_MISSING') ||
      evalSummary.errorCodes.includes('HMAC_INVALID') ||
      evalSummary.errorCodes.includes('FINALIZATION_METADATA_INVALID') ||
      evalSummary.errorCodes.includes('PDF_CONTENT_MODIFIED')
    ) {
      outcome = 'DOCUMENT_INTEGRITY_FAILED';
      outcomeLabel = 'DOCUMENT INTEGRITY FAILED';
      message = evalSummary.reason || 'Document integrity check failed.';
    } else if (evalSummary.signatureIntegrity !== 'VALID' || !cryptoResult?.verified) {
      outcome = 'INVALID_DIGITAL_SIGNATURE';
      outcomeLabel = 'INVALID DIGITAL SIGNATURE';
      message = evalSummary.reason || 'The embedded cryptographic digital signature is invalid.';
    } else if (evalSummary.documentAuthenticity === 'AUTHENTIC') {
      verified = true;
    } else {
      outcome = 'DOCUMENT_NOT_FINALIZED';
      outcomeLabel = 'DOCUMENT NOT FINALIZED';
      message = evalSummary.reason || 'Document has not completed verified finalization.';
    }

    await recordAudit({
      docId: row.id,
      action: 'PUBLIC_VERIFY',
      details: {
        verificationCode: rawCode,
        outcome,
        verified,
        sha256Match,
        hmacValid: hmacCheck.valid,
        cryptoStatus: cryptoResult?.status || null,
        errorCode: evalSummary.errorCode,
      },
      req,
    }).catch(() => {});

    const signatureIntegrityStatus = evalSummary.signatureIntegrity;
    const certificateTrustStatus = evalSummary.certificateTrust;
    const documentWorkflowStatus = evalSummary.documentWorkflow;
    const documentAuthenticityStatus = evalSummary.documentAuthenticity;
    const verificationTimestamp = evalSummary.verificationTimestamp;

    await pool.query(
      `INSERT INTO document_verifications
         (doc_id, verification_code, verification_source,
          signature_integrity, certificate_trust, document_workflow, document_authenticity,
          details_json, ip_address)
       VALUES ($1, $2, 'PUBLIC', $3, $4, $5, $6, $7, $8)`,
      [
        row.id,
        rawCode,
        signatureIntegrityStatus,
        certificateTrustStatus,
        documentWorkflowStatus,
        documentAuthenticityStatus,
        JSON.stringify({ outcome, sha256Match, hmacValid: hmacCheck.valid, errorCode: evalSummary.errorCode }),
        req.ip || null,
      ]
    ).catch(() => {});

    const recipientDisclosed = meta.discloseRecipient !== false && Boolean(basePublicDoc.recipientName);

    return res.status(200).json({
      success: true,
      verified,
      outcome,
      outcomeLabel,
      errorCode: evalSummary.errorCode,
      errorCodes: evalSummary.errorCodes,
      message,
      documentInfo: {
        documentType: row.template_category || row.template_name || 'Official Document',
        documentReference: row.doc_uuid,
        recipientName: recipientDisclosed ? basePublicDoc.recipientName : null,
        issuingOrganization: ISSUING_ORG,
        approvalDate: basePublicDoc.issueDate,
        authorizedApprover: cryptoResult?.signer?.name || basePublicDoc.signer.fullName,
        verificationCode: row.verification_code,
      },
      verificationResults: {
        documentRecord: 'Found',
        approvalStatus: documentWorkflowStatus,
        signatureIntegrity: signatureIntegrityStatus,
        certificateTrust: certificateTrustStatus,
        certificateValidity: cryptoResult?.signer?.isCertExpired ? 'EXPIRED' : (cryptoResult ? 'VALID' : 'UNKNOWN'),
        validAtSigningTime: cryptoResult?.signer?.validAtSigningTime ?? null,
        hasTrustedTimestamp: Boolean(cryptoResult?.hasTrustedTimestamp),
        timestampSource: cryptoResult?.timestampSource || 'SYSTEM_CLOCK',
        documentAuthenticity: documentAuthenticityStatus,
        verificationTimestamp,
      },
      data: {
        ...basePublicDoc,
        signer: {
          fullName: cryptoResult?.signer?.name || basePublicDoc.signer.fullName,
          role: basePublicDoc.signer.role,
          signingTime: cryptoResult?.signer?.signingTime || basePublicDoc.signer.signingTime,
          algorithm: cryptoResult?.signer?.algorithm || 'RSA-SHA256',
          digestAlgorithm: cryptoResult?.signer?.digestAlgorithm || 'SHA-256',
          hasTrustedTimestamp: Boolean(cryptoResult?.hasTrustedTimestamp),
          timestampSource: cryptoResult?.timestampSource || 'SYSTEM_CLOCK',
        },
        certificate: {
          ...basePublicDoc.certificate,
          issuer: cryptoResult?.signer?.issuerDn || basePublicDoc.certificate.issuer,
          subject: cryptoResult?.signer?.subjectDn || basePublicDoc.certificate.subject,
          serialNumber: cryptoResult?.signer?.serialNumber || basePublicDoc.certificate.serialNumber,
          validFrom: cryptoResult?.signer?.validFrom || basePublicDoc.certificate.validFrom,
          validTo: cryptoResult?.signer?.validTo || basePublicDoc.certificate.validTo,
          issuedByDasRootCa: Boolean(cryptoResult?.signer?.issuedByDasRootCa),
          trustStatus: cryptoResult?.signer?.trustStatus || 'UNTRUSTED_OR_UNKNOWN_CA',
          trustSummary:
            cryptoResult?.signer?.trustSummary ||
            'Signed under DAS Organizational Root CA (Private CA — import DAS Root CA certificate to verify locally in Adobe Acrobat Reader).',
          isPubliclyTrusted: Boolean(cryptoResult?.signer?.isPubliclyTrusted),
          caSubjectDn: cryptoResult?.signer?.caSubjectDn || rootCaInfo?.subjectDn || null,
          caFingerprintSha256: cryptoResult?.signer?.caFingerprintSha256 || rootCaInfo?.fingerprintSha256 || null,
        },
        integrity: {
          documentHashSha256: computedSha256,
          expectedHashSha256: expectedSha256,
          sha256Match,
          hmacAuthenticated: hmacCheck.checked ? hmacCheck.valid : null,
          isLegacy: evalSummary.isLegacy,
          cmsSignatureValid: Boolean(cryptoResult?.signatureMathValid),
          byteRangeValid: Boolean(cryptoResult?.integrityValid),
          certificateChainValid: Boolean(cryptoResult?.certificateValid),
          signaturesCount: cryptoResult?.signaturesCount || 0,
        },
      },
    });
  } catch (err) {
    console.error('[verify] publicVerifyByCode error:', err);
    return res.status(500).json({
      success: false,
      verified: false,
      outcome: 'VERIFICATION_ERROR',
      outcomeLabel: 'VERIFICATION ERROR',
      message: 'Verification failed due to an unexpected internal error.',
    });
  }
}

/**
 * GET /api/public/ca-certificate   PUBLIC, no auth.
 * Serves DAS Organizational Root CA certificate metadata or downloadable X.509 PEM/CRT file
 * so third parties and Adobe Acrobat Reader users can establish local trust explicitly.
 */
async function getPublicCaCertificate(req, res) {
  try {
    const caInfo = await getPublicRootCaInfo();
    if (req.query.download === '1' || req.query.format === 'pem' || req.query.format === 'crt') {
      res.setHeader('Content-Type', 'application/x-x509-ca-cert');
      res.setHeader('Content-Disposition', 'attachment; filename="das-root-ca.crt"');
      return res.send(caInfo.certificatePem);
    }

    return res.status(200).json({
      success: true,
      data: {
        ...caInfo,
        isPubliclyTrusted: false,
        trustNotice:
          'DAS operates a private two-tier X.509 Organizational Root CA. To show green trusted status in Adobe Acrobat Reader on an independent computer, download and import this Root CA certificate into Adobe Trusted Certificates or your OS Trust Store.',
        downloadUrl: '/api/public/ca-certificate?download=1',
      },
    });
  } catch (err) {
    console.error('[verify] getPublicCaCertificate error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve DAS Organizational Root CA certificate.',
    });
  }
}

/**
 * POST /api/verify   PUBLIC, no auth (rate-limited).
 * Supports:
 *  - body: { doc_id } or { verification_code } -> verifies via Document ID OR DAS Verification Code
 *  - multipart file "pdf"    -> runs real-time ISO 32000-1 / PKCS#7 byte-range verification, X.509
 *                               certificate chain validation, canonical HMAC check, and tamper detection
 */
async function verifyDocument(req, res) {
  const rawInput = req.body?.verification_code || req.body?.doc_id;
  const uploadedFile = req.file; // set by multer when a PDF is uploaded

  if (!rawInput && !uploadedFile) {
    return res.status(400).json({ success: false, message: 'Provide a Verification Code, Doc ID, or upload a PDF file.' });
  }

  try {
    let targetIdentifier = rawInput ? String(rawInput).trim().toUpperCase() : null;
    let extractedVerificationCode = null;
    let uploadedHash = null;
    let cryptoVerification = null;

    // 1. If a physical PDF file was uploaded, perform real-time cryptographic signature verification
    if (uploadedFile && uploadedFile.buffer) {
      uploadedHash = sha256(uploadedFile.buffer);

      try {
        cryptoVerification = await verifyPdfSignature(uploadedFile.buffer);
      } catch (cryptoErr) {
        console.warn('[verify] verifyPdfSignature error:', cryptoErr.message);
        cryptoVerification = {
          verified: false,
          status: 'INVALID',
          isAuthentic: false,
          hasDigitalSignature: false,
          tampered: false,
          message: `Digital signature parsing error: ${cryptoErr.message}`,
        };
      }

      // Extract Doc ID and/or Verification Code from PDF text if not supplied directly
      try {
        // eslint-disable-next-line global-require
        const pdfParse = require('pdf-parse');
        let parsedText = '';
        if (typeof pdfParse === 'function') {
          const parsed = await pdfParse(uploadedFile.buffer);
          parsedText = parsed?.text || '';
        } else if (pdfParse?.PDFParse) {
          const parser = new pdfParse.PDFParse({ data: uploadedFile.buffer });
          const result = await parser.getText();
          parsedText = result?.text || '';
        }
        const vcMatch = parsedText.match(/(?:Document ID \/ Verification Code|Verification Code|Verify Code)\s*:\s*((?:DAS-\d{4}|DOC-\d{8})-[A-Z0-9]{4,12})/i);
        if (vcMatch) extractedVerificationCode = vcMatch[1].toUpperCase();

        if (!targetIdentifier) {
          if (extractedVerificationCode) {
            targetIdentifier = extractedVerificationCode;
          } else {
            const docMatch = parsedText.match(/(?:ID|Document ID)\s*:\s*(DOC-\d{8}-[A-Z0-9]{4,12})/i);
            if (docMatch) targetIdentifier = docMatch[1].toUpperCase();
          }
        }
      } catch (parseErr) {
        console.warn('[verify] pdf-parse fallback:', parseErr.message);
      }
    }

    // 2. Query database by Doc ID OR Verification Code OR uploaded file SHA-256
    let dbRow = null;
    const selectQuery = `
      SELECT gd.id, gd.doc_uuid, gd.file_hash, gd.file_path, gd.status, gd.generated_at, gd.metadata,
             gd.verification_code, gd.finalized_at, gd.finalized_version_id, gd.finalization_hmac,
             gd.is_locked, gd.revoked_at, gd.revocation_reason,
             gd.recipient_name, t.name AS template_name, t.category AS template_category,
             dv.id AS final_version_id, dv.version_number AS final_version_number, dv.version_type AS final_version_type,
             dv.is_final AS final_is_final, dv.file_path AS final_file_path,
             dv.file_hash AS final_file_hash, dv.hmac_signature AS final_hmac, dv.created_at AS final_created_at,
             ds.signer_id, ds.signature_timestamp, ds.signature_algorithm, ds.digest_algorithm,
             ds.certificate_serial, ds.certificate_issuer, ds.certificate_subject,
             ds.cert_valid_from, ds.cert_valid_to, ds.verification_status, ds.byte_range,
             u.full_name AS signer_name, u.email AS signer_email, u.role AS signer_role,
             (SELECT COUNT(*) FROM signature_requests sr WHERE sr.doc_id = gd.id AND sr.status = 'approved') AS approved_sr_count,
             (SELECT COUNT(*) FROM digital_signatures ds2 WHERE ds2.doc_id = gd.id) AS digital_sig_count
      FROM generated_docs gd
      LEFT JOIN templates t ON t.id = gd.template_id
      LEFT JOIN LATERAL (
        SELECT dv2.*
        FROM document_versions dv2
        WHERE dv2.doc_id = gd.id AND dv2.is_final = TRUE
        ORDER BY dv2.version_number DESC, dv2.id DESC
        LIMIT 1
      ) dv ON true
      LEFT JOIN digital_signatures ds ON ds.doc_id = gd.id
      LEFT JOIN users u ON u.id = ds.signer_id
      WHERE `;

    if (targetIdentifier) {
      const [rows] = await pool.query(
        selectQuery + '(gd.doc_uuid = $1 OR gd.verification_code = $1) ORDER BY ds.id DESC LIMIT 1',
        [targetIdentifier]
      );
      dbRow = rows[0] || null;
    } else if (uploadedHash) {
      const [rows] = await pool.query(
        selectQuery + '(gd.file_hash = $1 OR dv.file_hash = $1) ORDER BY ds.id DESC LIMIT 1',
        [uploadedHash]
      );
      dbRow = rows[0] || null;
    }

    // 3. If no physical file was uploaded but DB row exists, verify the stored signed PDF on disk
    const storedPdfPath = dbRow ? resolveExistingPdfPath(dbRow.final_file_path || dbRow.file_path) : null;
    if (!uploadedFile && dbRow && storedPdfPath) {
      try {
        const storedPdfBuffer = fs.readFileSync(storedPdfPath);
        cryptoVerification = await verifyPdfSignature(storedPdfBuffer);
      } catch (readErr) {
        console.warn('[verify] Could not read stored file for crypto verification:', readErr.message);
      }
    }

    const rootCaInfo = await getPublicRootCaInfo().catch(() => null);

    // 4. Handle case when no DB record matches
    if (!dbRow) {
      if (cryptoVerification && cryptoVerification.hasDigitalSignature && cryptoVerification.verified) {
        return res.status(200).json({
          success: true,
          message: 'Document contains a cryptographically valid signature chained to DAS Root CA, though not matched to a ledger query.',
          data: {
            verified: true,
            isAuthentic: true,
            isApproved: true,
            isDraft: false,
            outcome: 'DOCUMENT_AUTHENTICATED',
            docId: targetIdentifier || 'EXTERNAL-CERTIFIED-DOC',
            verificationCode: extractedVerificationCode || null,
            status: 'final',
            signatureStatus: cryptoVerification.status,
            tampered: cryptoVerification.tampered,
            hasDigitalSignature: true,
            signerDetails: {
              signerName: cryptoVerification.signer?.name || 'Authorized Approver',
              signerRole: 'Document Approver',
              signerEmail: cryptoVerification.signer?.email || '',
              signingTime: cryptoVerification.signer?.signingTime,
              algorithm: cryptoVerification.signer?.algorithm || 'RSA-SHA256',
              digestAlgorithm: 'SHA-256',
              certificateSerial: cryptoVerification.signer?.serialNumber || 'N/A',
              certificateIssuer: cryptoVerification.signer?.issuerDn || 'DAS Document Certification Authority',
              certificateSubject: cryptoVerification.signer?.subjectDn || '',
              validFrom: cryptoVerification.signer?.validFrom || null,
              validTo: cryptoVerification.signer?.validTo || null,
              issuedByDasRootCa: Boolean(cryptoVerification.signer?.issuedByDasRootCa),
              isPubliclyTrusted: Boolean(cryptoVerification.signer?.isPubliclyTrusted),
              trustSummary: cryptoVerification.signer?.trustSummary || null,
              caFingerprintSha256: rootCaInfo?.fingerprintSha256 || null,
              verificationStatus: cryptoVerification.status,
            },
            integrity: cryptoVerification.integrity,
          },
        });
      }

      if (cryptoVerification && cryptoVerification.tampered) {
        return res.status(200).json({
          success: true,
          message: 'Document verification failed: unauthorized modifications detected post-signing.',
          data: {
            verified: false,
            isAuthentic: false,
            isApproved: false,
            isDraft: false,
            outcome: 'DOCUMENT_INTEGRITY_FAILED',
            docId: targetIdentifier || 'UNKNOWN',
            status: 'tampered',
            signatureStatus: 'MODIFIED',
            tampered: true,
            hasDigitalSignature: true,
            signerDetails: {
              signerName: cryptoVerification.signer?.name || 'Authorized Approver',
              signerRole: 'Document Approver',
              signerEmail: cryptoVerification.signer?.email || '',
              signingTime: cryptoVerification.signer?.signingTime,
              algorithm: cryptoVerification.signer?.algorithm || 'RSA-SHA256',
              digestAlgorithm: 'SHA-256',
              certificateSerial: cryptoVerification.signer?.serialNumber || 'N/A',
              certificateIssuer: cryptoVerification.signer?.issuerDn || 'Unknown',
              certificateSubject: cryptoVerification.signer?.subjectDn || '',
              validFrom: cryptoVerification.signer?.validFrom || null,
              validTo: cryptoVerification.signer?.validTo || null,
              verificationStatus: 'MODIFIED',
            },
            integrity: cryptoVerification.integrity,
            reason: 'tampered',
          },
        });
      }

      return res.status(404).json({
        success: false,
        message: 'No matching document found in our records.',
        data: { verified: false, outcome: 'DOCUMENT_NOT_FOUND', reason: 'not_found' },
      });
    }

    // 5. Evaluate document status, hash, HMAC, and cryptographic verification conditions (fail-closed)
    const expectedHash = dbRow.final_file_hash || dbRow.file_hash;
    let rowMeta = {};
    try {
      rowMeta = typeof dbRow.metadata === 'string' ? JSON.parse(dbRow.metadata) : (dbRow.metadata || {});
    } catch { /* ignore */ }
    const recipientSignedHash = rowMeta?.userSigned?.recipientSignedFileHash || null;
    const isLegacy = isLegacySignedRecord(dbRow);
    const hasUploadedBytes = Boolean(uploadedFile && uploadedFile.buffer);
    const hasDiskArtifact = Boolean(storedPdfPath);

    let hashToCompare = null;
    let hashMatches = false;
    if (hasUploadedBytes) {
      hashToCompare = uploadedHash;
      const matchesApproverSeal = timingSafeHexEqual(hashToCompare, expectedHash);
      const matchesRecipientSignedSeal = Boolean(
        recipientSignedHash &&
        timingSafeHexEqual(hashToCompare, recipientSignedHash) &&
        cryptoVerification?.verified &&
        cryptoVerification?.signer?.issuedByDasRootCa
      );
      hashMatches = matchesApproverSeal || matchesRecipientSignedSeal;
    } else if (hasDiskArtifact) {
      hashToCompare = sha256(fs.readFileSync(storedPdfPath));
      hashMatches = timingSafeHexEqual(hashToCompare, expectedHash);
    }

    const hmacCheck = checkRecordFinalizationHmac(dbRow);
    const versionMismatch = Boolean(
      dbRow.final_is_final === false ||
      (dbRow.final_version_type && dbRow.final_version_type !== 'final' && !isLegacy) ||
      (dbRow.file_hash && dbRow.final_file_hash && !timingSafeHexEqual(dbRow.file_hash, dbRow.final_file_hash))
    );
    const codeMismatch = Boolean(
      extractedVerificationCode &&
      dbRow.verification_code &&
      extractedVerificationCode !== String(dbRow.verification_code).trim().toUpperCase()
    );

    const isDraft = dbRow.status === 'draft';
    const isApproved = Boolean(
      (Number(dbRow.approved_sr_count) > 0 || Number(dbRow.digital_sig_count) > 0 ||
        ['final', 'signed', 'delivered'].includes(dbRow.status)) &&
      !isDraft &&
      dbRow.status !== 'pending' &&
      dbRow.status !== 'rejected'
    );

    const isTampered = Boolean(
      !isDraft &&
      (
        (!hasUploadedBytes && !hasDiskArtifact && isApproved) ||
        !hashMatches ||
        versionMismatch ||
        codeMismatch ||
        (hmacCheck.checked && !hmacCheck.valid) ||
        (cryptoVerification && cryptoVerification.tampered) ||
        (cryptoVerification && cryptoVerification.hasDigitalSignature && !cryptoVerification.integrityValid)
      )
    );
    const hasDigitalSignature = Boolean(cryptoVerification?.hasDigitalSignature);
    const signatureStatus = cryptoVerification?.status || 'NO_SIGNATURE';

    let isVerified = false;
    let outcome = 'DOCUMENT_NOT_FINALIZED';
    let message = '';

    if (dbRow.revoked_at) {
      outcome = 'REVOKED_CERTIFICATE';
      message = `Document was revoked${dbRow.revocation_reason ? `: ${dbRow.revocation_reason}` : '.'}`;
      isVerified = false;
    } else if (isDraft) {
      outcome = 'DOCUMENT_NOT_FINALIZED';
      message = 'Document is in Draft status — not finalized or authentic.';
      isVerified = false;
    } else if (!hasUploadedBytes && !hasDiskArtifact) {
      outcome = 'DOCUMENT_INTEGRITY_FAILED';
      message = 'Finalized PDF file is missing or inaccessible from verified storage.';
      isVerified = false;
    } else if (isTampered) {
      outcome = 'DOCUMENT_INTEGRITY_FAILED';
      message = codeMismatch
        ? 'Verification code mismatch between PDF content and finalized database record.'
        : versionMismatch
          ? 'Document version mismatch detected between database record and finalized version.'
          : !hashMatches
            ? 'Document has been Modified / Tampered! SHA-256 fingerprint does not match finalized record.'
            : (hmacCheck.checked && !hmacCheck.valid)
              ? (hmacCheck.errorCode === 'HMAC_MISSING'
                  ? 'Finalization authentication HMAC is missing for this finalized document.'
                  : 'Document metadata authentication failed (HMAC mismatch).')
              : 'Document has been Modified / Tampered! Cryptographic signature integrity check failed.';
      isVerified = false;
    } else if (signatureStatus === 'EXPIRED_CERTIFICATE') {
      outcome = 'EXPIRED_CERTIFICATE';
      message = 'Signer digital certificate has expired.';
      isVerified = false;
    } else if (signatureStatus === 'REVOKED') {
      outcome = 'REVOKED_CERTIFICATE';
      message = 'Signer digital certificate has been REVOKED.';
      isVerified = false;
    } else if (signatureStatus === 'UNTRUSTED_CERTIFICATE') {
      outcome = 'UNTRUSTED_SIGNER_CERTIFICATE';
      message = 'Signer certificate is not issued by the trusted DAS Organizational Root CA.';
      isVerified = false;
    } else if (signatureStatus === 'INVALID' || signatureStatus === 'NO_SIGNATURE' || !cryptoVerification?.verified || !cryptoVerification?.signatureMathValid) {
      outcome = 'INVALID_DIGITAL_SIGNATURE';
      message = cryptoVerification?.message || 'Cryptographic signature is missing, mathematically invalid, or corrupt.';
      isVerified = false;
    } else if (isLegacy) {
      outcome = 'LEGACY_DOCUMENT_UNAUTHENTICATED';
      message = 'Legacy signed document predates finalization HMAC authentication; cryptographic signature verified, but full finalization authenticity cannot be confirmed.';
      isVerified = false;
    } else if (!isApproved || !hmacCheck.checked || !hmacCheck.valid) {
      outcome = 'DOCUMENT_NOT_FINALIZED';
      if (dbRow.status === 'rejected') {
        message = 'Document was rejected by the approver.';
      } else if (dbRow.status === 'pending') {
        message = 'Document is pending approver review.';
      } else {
        message = 'Document has not completed verified finalization.';
      }
      isVerified = false;
    } else {
      isVerified = true;
      outcome = 'DOCUMENT_AUTHENTICATED';
      message = 'Document is Final, Cryptographically Authentic & Untampered.';
    }

    await recordAudit({
      docId: dbRow.id,
      action: 'VERIFY',
      details: {
        result: isDraft ? 'draft' : isVerified ? 'authentic' : isTampered ? 'tampered' : outcome,
        signatureStatus,
        hasDigitalSignature,
        verificationCode: dbRow.verification_code || null,
      },
      req,
    }).catch(() => {});

    // 6. Build comprehensive cryptographic digital signature details payload (strip internal DB ids/paths)
    const signerName = cryptoVerification?.signer?.name || dbRow.signer_name || 'Authorized Approver';
    const signerRole = formatRoleLabel(dbRow.signer_role);
    const signerEmail = cryptoVerification?.signer?.email || dbRow.signer_email || '';
    const signingTime = cryptoVerification?.signer?.signingTime || dbRow.signature_timestamp || dbRow.finalized_at || dbRow.generated_at;
    const algorithm = cryptoVerification?.signer?.algorithm || dbRow.signature_algorithm || 'RSA-SHA256';
    const certificateSerial = cryptoVerification?.signer?.serialNumber || dbRow.certificate_serial || 'N/A';
    const certificateIssuer = cryptoVerification?.signer?.issuerDn || dbRow.certificate_issuer || rootCaInfo?.subjectDn || 'DAS Document Certification Authority';
    const certificateSubject = cryptoVerification?.signer?.subjectDn || dbRow.certificate_subject || (signerName ? `CN=${signerName}` : 'N/A');
    const validFrom = cryptoVerification?.signer?.validFrom || dbRow.cert_valid_from || null;
    const validTo = cryptoVerification?.signer?.validTo || dbRow.cert_valid_to || null;

    return res.status(200).json({
      success: true,
      message,
      data: {
        verified: isVerified,
        isAuthentic: isVerified,
        isApproved,
        isDraft,
        outcome,
        docId: dbRow.doc_uuid,
        verificationCode: dbRow.verification_code || null,
        documentTitle: dbRow.template_name || 'Certified Document',
        documentCategory: dbRow.template_category || null,
        recipientName: dbRow.recipient_name || null,
        status: dbRow.status,
        finalizedAt: dbRow.finalized_at || null,
        originalSignedAt: signingTime,
        signatureStatus: isTampered ? 'MODIFIED' : signatureStatus,
        tampered: isTampered,
        hasDigitalSignature,
        signerDetails: {
          signerName,
          signerRole,
          signerEmail,
          signingTime,
          algorithm,
          digestAlgorithm: dbRow.digest_algorithm || 'SHA-256',
          certificateSerial,
          certificateIssuer,
          certificateSubject,
          validFrom,
          validTo,
          issuedByDasRootCa: Boolean(cryptoVerification?.signer?.issuedByDasRootCa),
          isPubliclyTrusted: Boolean(cryptoVerification?.signer?.isPubliclyTrusted),
          trustSummary: cryptoVerification?.signer?.trustSummary || null,
          caFingerprintSha256: rootCaInfo?.fingerprintSha256 || null,
          verificationStatus: isTampered ? 'MODIFIED' : signatureStatus,
        },
        integrity: {
          ...(cryptoVerification?.integrity || {}),
          fileHash: hashToCompare,
          expectedHash,
          matches: hashMatches,
          hmacAuthenticated: hmacCheck.checked ? hmacCheck.valid : null,
          cmsSignatureValid: Boolean(cryptoVerification?.signatureMathValid),
          byteRangeValid: Boolean(cryptoVerification?.integrityValid),
        },
      },
    });
  } catch (err) {
    console.error('[verify] error:', err);
    return res.status(500).json({ success: false, message: 'Verification failed due to a server error.' });
  }
}

/**
 * GET /api/public/crl   PUBLIC, no auth.
 * Serves the DAS Organizational Root CA signed X.509 v2 Certificate Revocation List (DER or PEM).
 */
async function getPublicCrl(req, res) {
  try {
    const crl = await generateSignedDasCrl();
    if (String(req.query.format || '').toLowerCase() === 'pem') {
      res.setHeader('Content-Type', 'application/x-pem-file');
      res.setHeader('Content-Disposition', 'attachment; filename="das-root-ca.crl.pem"');
      return res.send(crl.crlPem);
    }
    res.setHeader('Content-Type', 'application/pkix-crl');
    res.setHeader('Content-Disposition', 'attachment; filename="das-root-ca.crl"');
    return res.send(crl.crlDer);
  } catch (err) {
    console.error('[verify] getPublicCrl error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate Certificate Revocation List.',
    });
  }
}

/**
 * POST /api/public/verify-pdf   PUBLIC (rate-limited, multipart field: "file").
 * Directly verifies any uploaded PDF file's embedded CMS/PKCS#7 digital signature,
 * ByteRange integrity, SHA-256 digest, certificate expiration, and chain against
 * DAS Root CA (backend/storage/das-root-ca.crt).
 */
async function verifyUploadedPdfEndpoint(req, res) {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({
      success: false,
      verified: false,
      message: 'A PDF file (multipart form field "file") is required.',
    });
  }
  try {
    const result = await verifyPdfFileOrBuffer(req.file.buffer);
    return res.status(200).json({
      success: true,
      verified: result.verified,
      status: result.status,
      message: result.message,
      data: {
        hasDigitalSignature: result.hasDigitalSignature,
        integrityOk: result.integrityOk,
        chainOk: result.chainOk,
        chainOkAgainstRootCaFile: result.chainOkAgainstRootCaFile,
        certificateNotExpired: result.certificateNotExpired,
        subject: result.subject,
        issuer: result.issuer,
        serialNumber: result.serialNumber,
        hashAlgorithm: result.hashAlgorithm,
        signatureAlgorithm: result.signatureAlgorithm,
        signaturesCount: result.signaturesCount,
        rootCaFilePath: result.rootCaFilePath,
      },
    });
  } catch (err) {
    console.error('[verify] verifyUploadedPdfEndpoint error:', err);
    return res.status(500).json({
      success: false,
      verified: false,
      message: err.message || 'PDF signature verification failed.',
    });
  }
}

module.exports = {
  verifyDocument,
  verifyUploadedPdfEndpoint,
  publicVerifyByCode,
  getPublicCaCertificate,
  getPublicCrl,
};
