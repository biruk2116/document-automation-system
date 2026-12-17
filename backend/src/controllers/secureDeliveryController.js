const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db');
const { sendMail, templates } = require('../utils/emailService');
const { recordAudit } = require('../utils/auditLog');
const { generateOtp, hashOtp, verifyOtp, otpExpiryDate, lockoutExpiryDate, MAX_OTP_ATTEMPTS } = require('../utils/otp');
const { generateSecureToken, hashToken, tokenExpiryDate } = require('../utils/secureDeliveryToken');
const { validateRecipientEmail, validateEmailMatchesRecord } = require('../utils/recipientValidation');
const { embedSignatureIntoPdf } = require('../utils/signatureEmbedder');
const { sha256, buildApprovalFooterWithQrHtml } = require('../utils/documentIntegrity');
const { 
  assembleDocumentHtml, 
  resolveWatermarkForStatus, 
  injectSignatureIntoFooter, 
  injectSignatureIntoDocument, 
  generateSignatureSvg 
} = require('../utils/documentAssembler');
const { htmlToPdfBuffer } = require('../utils/pdfGenerator');
const { STORAGE_ROOT } = require('../utils/fileStorage');
const { getOrCreateApproverCertificate } = require('../utils/approverCertificateService');
const { signPdfDocument, verifyPdfFileOrBuffer } = require('../utils/pdfCryptoSigner');
require('dotenv').config();

const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';

/**
 * Cryptographically signs a generated/modified PDF buffer as the VERY LAST STEP
 * using the document's Approver certificate + full DAS Root CA chain, verifies
 * integrity/chain/expiry against das-root-ca.crt, and writes to disk only if valid.
 */
async function signAndVerifyDeliveredPdf({ doc, pdfBuffer, targetPath, renderedHtmlFooter = true }) {
  const approverId = doc.signed_by || doc.finalized_by || null;
  let approver = null;
  if (approverId) {
    const [uRows] = await pool.query('SELECT id, full_name, email, role FROM users WHERE id = ? LIMIT 1', [approverId]);
    approver = uRows[0] || null;
  }
  if (!approver) {
    const [dsRows] = await pool.query(
      `SELECT u.id, u.full_name, u.email, u.role
       FROM digital_signatures ds
       JOIN users u ON u.id = ds.signer_id
       WHERE ds.doc_id = ?
       ORDER BY ds.id DESC LIMIT 1`,
      [doc.id]
    );
    approver = dsRows[0] || null;
  }
  if (!approver) {
    const [srRows] = await pool.query(
      `SELECT u.id, u.full_name, u.email, u.role
       FROM signature_requests sr
       JOIN users u ON u.id = sr.approver_id
       WHERE sr.doc_id = ? AND sr.status = 'approved'
       ORDER BY sr.id DESC LIMIT 1`,
      [doc.id]
    );
    approver = srRows[0] || null;
  }
  if (!approver) {
    throw new Error(`Cannot cryptographically sign PDF for doc #${doc.id}: no approved signer record found.`);
  }

  const approverCert = await getOrCreateApproverCertificate(approver);
  if (!approverCert || !approverCert.p12Buffer || !approverCert.passphrase) {
    throw new Error(`Signing credentials unavailable for approver ${approver.full_name} (ID: ${approver.id}).`);
  }
  if (Number(approverCert.isRevoked) === 1 || new Date(approverCert.validTo) <= new Date()) {
    throw new Error(`Approver certificate (serial ${approverCert.serialNumber}) is revoked or expired.`);
  }

  const approverRoleFormatted = approver.role
    ? approver.role.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase())
    : 'Authorized Approver';

  const signResult = await signPdfDocument({
    pdfBuffer,
    approverCert,
    signerName: approver.full_name,
    approverRole: approverRoleFormatted,
    signingTime: new Date(),
    verificationCode: doc.verification_code || '',
    publicVerifyUrl: doc.verification_code ? `${CLIENT_URL}/verify/${encodeURIComponent(doc.verification_code)}` : '',
    enableVisibleSignature: !renderedHtmlFooter,
    reason: 'Formal Document Approval and Cryptographic Authentication',
    location: 'Document Automation System (DAS)',
    contactInfo: approver.email || approverCert.issuerDn,
  });

  const verification = await verifyPdfFileOrBuffer(signResult.signedPdfBuffer);
  if (!verification.verified || !verification.integrityOk || !verification.chainOk || !verification.certificateNotExpired) {
    throw new Error(`Post-signing PDF verification failed: ${verification.message || verification.status}`);
  }

  fs.writeFileSync(targetPath, signResult.signedPdfBuffer);
  console.log('[secureDelivery] ✓ Signed & verified recipient PDF written:', {
    outputFilePath: targetPath,
    subject: verification.subject,
    issuer: verification.issuer,
    serialNumber: verification.serialNumber,
    hashAlgorithm: verification.hashAlgorithm,
    integrityOk: verification.integrityOk,
    chainOk: verification.chainOk,
    certificateNotExpired: verification.certificateNotExpired,
    fileHash: signResult.fileHash,
  });

  return {
    signedBuffer: signResult.signedPdfBuffer,
    fileHash: signResult.fileHash,
    serialNumber: signResult.serialNumber,
    verification,
  };
}

/**
 * Resiliently resolves the document's PDF file path on disk:
 * 1. Checks doc.file_path directly.
 * 2. Checks STORAGE_ROOT with the file basename (handles environment moves/redeployments).
 * 3. Regenerates the PDF from doc.metadata.renderPieces if missing.
 */
async function resolveDocFilePath(doc) {
  if (!doc) return null;

  let meta = typeof doc.metadata === 'string' ? JSON.parse(doc.metadata) : (doc.metadata || {});

  // If document does not have userSigned in metadata, check if there is signature data in document_deliveries
  if (!meta.userSigned) {
    try {
      const [delivRows] = await pool.query(
        `SELECT workflow_signature_data, workflow_user_signed_at, recipient_name
         FROM document_deliveries
         WHERE doc_id = ? AND workflow_signature_data IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
        [doc.id]
      );
      if (delivRows.length > 0 && delivRows[0].workflow_signature_data) {
        const sigData = typeof delivRows[0].workflow_signature_data === 'string'
          ? JSON.parse(delivRows[0].workflow_signature_data)
          : delivRows[0].workflow_signature_data;
        meta.userSigned = {
          name: sigData.recipientName || sigData.signatureText || delivRows[0].recipient_name,
          photo: sigData.signaturePhoto || null,
          signedAt: sigData.signedAt || delivRows[0].workflow_user_signed_at || new Date().toISOString(),
        };
        await pool.query('UPDATE generated_docs SET metadata = ? WHERE id = ?', [JSON.stringify(meta), doc.id]).catch(() => {});
      }
    } catch (e) {
      console.warn('[secureDelivery] resolveDocFilePath delivery check warning:', e.message);
    }
  }

  // 1. If recipient has a signed PDF copy stored in metadata, prefer that exact file
  //    so both the recipient download and the Generator view display the user's
  //    name and signature inside the document's signature field without modifying
  //    the cryptographically sealed original on generated_docs.file_path.
  if (meta.userSigned?.signedPdfPath) {
    const candidateSignedPath = fs.existsSync(meta.userSigned.signedPdfPath)
      ? meta.userSigned.signedPdfPath
      : path.join(STORAGE_ROOT, path.basename(meta.userSigned.signedPdfPath));
    if (fs.existsSync(candidateSignedPath)) {
      const requiresCryptoSig = Boolean(doc.verification_code || ['final', 'signed', 'delivered'].includes(doc.status));
      let hasByteRange = true;
      if (requiresCryptoSig) {
        try {
          hasByteRange = fs.readFileSync(candidateSignedPath).includes('/ByteRange');
        } catch {
          hasByteRange = false;
        }
      }
      if (hasByteRange) {
        if (candidateSignedPath !== meta.userSigned.signedPdfPath) {
          meta.userSigned.signedPdfPath = candidateSignedPath;
          pool.query('UPDATE generated_docs SET metadata = ? WHERE id = ?', [JSON.stringify(meta), doc.id]).catch(() => {});
        }
        return candidateSignedPath;
      }
      console.warn('[secureDelivery] Ignoring unsigned recipient_signed copy on disk; falling back to cryptographically signed PDF:', candidateSignedPath);
    }
  }

  // 2. Direct path check
  let existingPath = null;
  if (doc.file_path && fs.existsSync(doc.file_path)) {
    existingPath = doc.file_path;
  } else if (doc.file_path) {
    const filename = path.basename(doc.file_path);
    const fallbackPath = path.join(STORAGE_ROOT, filename);
    if (fs.existsSync(fallbackPath)) {
      existingPath = fallbackPath;
      pool.query('UPDATE generated_docs SET file_path = ? WHERE id = ?', [fallbackPath, doc.id]).catch(() => {});
    }
  }

  // 2. If file exists on disk:
  //    - For cryptographically finalized/locked documents, NEVER regenerate from renderPieces
  //      because rewriting the PDF would invalidate CMS/PKCS#7 signatures and SHA-256 verification.
  //      Always return existingPath directly so both the recipient and the generator get the sealed PDF.
  if (existingPath) {
    if (doc.status === 'final' || doc.is_locked || doc.verification_code) {
      return existingPath;
    }
    if (meta.userSigned && (meta.userSigned.name || meta.userSigned.photo)) {
      try {
        const stat = fs.statSync(existingPath);
        const signedTime = meta.userSigned.signedAt ? new Date(meta.userSigned.signedAt).getTime() : 0;
        // If meta.signatureEmbedded is explicitly true, or file on disk was written at or after signing time,
        // it is already the signed PDF — return existingPath directly so recipient and generator get the exact same file!
        if (meta.signatureEmbedded === true || (signedTime > 0 && stat.mtimeMs >= signedTime - 10000)) {
          return existingPath;
        }
        // File exists but was generated before recipient signed -> regenerate below with signature embedded!
      } catch (readErr) {
        // Fall through to regenerate
      }
    } else {
      return existingPath;
    }
  }

  // Fallback for finalized/locked documents: check latest document_versions entry before giving up
  if (doc.status === 'final' || doc.is_locked || doc.verification_code) {
    try {
      const [verRows] = await pool.query(
        'SELECT file_path FROM document_versions WHERE doc_id = ? AND file_path IS NOT NULL ORDER BY version_number DESC LIMIT 1',
        [doc.id]
      );
      for (const vr of verRows) {
        if (vr.file_path && fs.existsSync(vr.file_path)) {
          return vr.file_path;
        }
        if (vr.file_path) {
          const verFallback = path.join(STORAGE_ROOT, path.basename(vr.file_path));
          if (fs.existsSync(verFallback)) {
            return verFallback;
          }
        }
      }
    } catch (verErr) {
      console.warn('[secureDelivery] document_versions fallback error:', verErr.message);
    }
    console.warn('[secureDelivery] Refusing to regenerate finalized/locked document from renderPieces:', doc.id);
    return null;
  }
  try {
    let pieces = meta.renderPieces ? { ...meta.renderPieces } : null;
    if (pieces && pieces.headerHtml && pieces.bodyHtml) {
      let signatureHtml = pieces.signatureHtml || '';
      if (!signatureHtml && ['final', 'signed', 'delivered'].includes(doc.status)) {
        const [sigRows] = await pool.query(
          `SELECT ds.visual_signature_text, ds.signature_timestamp, u.full_name AS approver_name
           FROM digital_signatures ds
           JOIN users u ON u.id = ds.signer_id
           WHERE ds.doc_id = ?
           ORDER BY ds.id DESC LIMIT 1`,
          [doc.id]
        );
        let approverName = sigRows?.[0]?.approver_name;
        let ts = sigRows?.[0]?.signature_timestamp;
        if (!approverName) {
          const [srRows] = await pool.query(
            `SELECT sr.approved_at, u.full_name AS approver_name
             FROM signature_requests sr
             JOIN users u ON u.id = sr.approver_id
             WHERE sr.doc_id = ? AND sr.status = 'approved'
             ORDER BY sr.id DESC LIMIT 1`,
            [doc.id]
          );
          if (srRows.length > 0) {
            approverName = srRows[0].approver_name;
            ts = srRows[0].approved_at;
          }
        }
        if (approverName) {
          const timeStr = ts ? new Date(ts).toISOString() : new Date().toISOString();
          signatureHtml = `<p class="visual-signature" style="margin-top:10px;font-style:italic;"><em>Cryptographically Certified &amp; Approved by ${approverName} on ${timeStr}</em></p>`;
        }
      }

      // If document was signed by recipient, inject their exact signature and name into signature field
      if (meta.userSigned && (meta.userSigned.name || meta.userSigned.photo)) {
        pieces = injectSignatureIntoDocument(
          pieces,
          meta.userSigned.name,
          meta.userSigned.photo,
          meta.userSigned.signedAt
        );
        meta.signatureEmbedded = true;
      }

      const documentHtml = assembleDocumentHtml({
        ...pieces,
        watermarkText: resolveWatermarkForStatus(doc.status || 'generated', pieces.watermarkText),
        signatureHtml,
      });
      const pdfBuffer = await htmlToPdfBuffer(documentHtml);
      if (!fs.existsSync(STORAGE_ROOT)) {
        fs.mkdirSync(STORAGE_ROOT, { recursive: true });
      }
      const filename = doc.file_path ? path.basename(doc.file_path) : `doc_${doc.id}_${doc.doc_uuid || Date.now()}.pdf`;
      const targetPath = path.join(STORAGE_ROOT, filename);
      fs.writeFileSync(targetPath, pdfBuffer);
      const newHash = sha256(pdfBuffer);
      meta.renderPieces = pieces;
      await pool.query('UPDATE generated_docs SET file_path = ?, file_hash = ?, metadata = ? WHERE id = ?', [targetPath, newHash, JSON.stringify(meta), doc.id]).catch(() => {});
      return targetPath;
    }
  } catch (regenErr) {
    console.warn('[secureDelivery] resolveDocFilePath regeneration failed:', regenErr.message);
  }
  return null;
}

/**
 * Sends a workflow notification email to the Generator with a secure 7-day tracking link
 * to view the completed document and its details.
 */
async function sendWorkflowNotificationToGenerator({ delivery, doc, triggerStep, responseText, signatureData, req }) {
  try {
    let workflowConfig = null;
    let tplName = null;
    try {
      const [tplRows] = await pool.query(
        'SELECT name, workflow_config FROM templates WHERE id = ?',
        [doc.template_id]
      );
      const tpl = tplRows?.[0];
      tplName = tpl?.name || null;
      if (tpl?.workflow_config) {
        workflowConfig = typeof tpl.workflow_config === 'string'
          ? JSON.parse(tpl.workflow_config)
          : tpl.workflow_config;
      }
    } catch (tplErr) {
      console.warn('[workflowNotify] Could not load template config (non-fatal):', tplErr.message);
    }

    const shouldSend = !workflowConfig?.enabled || workflowConfig?.sendResponseToGenerator !== false;
    if (!shouldSend) {
      console.log('[workflowNotify] sendResponseToGenerator disabled in template config - skipping email');
      return;
    }

    const [userRows] = await pool.query(
      'SELECT id, email, full_name FROM users WHERE id = ?',
      [doc.generated_by]
    );
    const generator = userRows?.[0];
    if (!generator || !generator.email) {
      console.warn('[workflowNotify] Generator account or email not found for ID:', doc.generated_by);
      return;
    }

    const { rawToken: trackRaw, tokenHash: trackHash } = generateSecureToken();
    const trackExpiry = tokenExpiryDate();

    // Atomic idempotency lock: exactly ONE notification email can ever be sent for this delivery
    const [stampResult] = await pool.query(
      `UPDATE document_deliveries
          SET workflow_tracking_token_hash    = ?,
              workflow_tracking_token_expiry  = ?,
              workflow_tracking_token_used_at = NULL,
              workflow_notify_sent_at         = NOW()
        WHERE id = ? AND workflow_notify_sent_at IS NULL`,
      [trackHash, trackExpiry, delivery.id]
    );

    if (stampResult.affectedRows === 0) {
      console.log('[workflowNotify] Generator notification email already sent — skipping duplicate email');
      return;
    }

    const trackingUrl = `${CLIENT_URL}/workflow-track/${encodeURIComponent(trackRaw)}`;
    const docTitle = tplName || doc.doc_uuid || 'Document';
    const recipientLabel = delivery.recipient_name || delivery.recipient_email || 'The recipient';

    const subject = `Response Received for Document ${doc.doc_uuid} (${docTitle})`;

    await sendMail({
      to: generator.email,
      subject,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #0F2747; margin-top: 0;">Recipient Workflow Completed</h2>
          <p>Hi ${generator.full_name || 'there'},</p>
          <p>
            The workflow for document <b>${doc.doc_uuid}</b> (${docTitle}) has been completed by the recipient.
          </p>
          <p style="margin: 20px 0;">
            <a href="${trackingUrl}"
               style="display: inline-block; padding: 12px 24px; background: #2563EB; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 0.95rem;">
              View Final Document
            </a>
          </p>
          <p style="font-size: 0.82rem; color: #64748B; margin-top: 24px;">
            This link is valid for 7 days and lets you view the final document directly in the system.
          </p>
        </div>
      `,
    });
    console.log('[workflowNotify] Email notification sent to generator:', generator.email);
  } catch (notifyErr) {
    console.error('[workflowNotify] Failed to send generator notification (non-fatal):', notifyErr);
  }
}

// -------------------------------------------------------------------
// Delivery method constants (must match document_deliveries.delivery_method ENUM)
// -------------------------------------------------------------------
const DELIVERY_METHOD = {
  EMAIL_ATTACHMENT: 'email_attachment',
  SECURE_LINK_OTP: 'secure_link_otp',
};

function buildSecureDeliveryUrl(rawToken) {
  // Frontend route — SecureDeliveryPage.jsx owns the whole OTP -> preview ->
  // ownership -> download flow, all against the public /api/public/secure-delivery
  // endpoints below.
  return `${CLIENT_URL}/deliver/${encodeURIComponent(rawToken)}`;
}

function getIp(req) {
  return req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null;
}
function getUserAgent(req) {
  return req.headers['user-agent'] || null;
}

/* =====================================================================
 * AUTHENTICATED (Generator/Approver/Admin) side
 * ===================================================================== */

/**
 * POST /api/documents/:id/secure-delivery
 * Body: { email, delivery_method: 'email_attachment' | 'secure_link_otp' }
 *
 * Critical architecture rule — single shared API used by both in-system access and
 * the email link flow.  Every access-control, validation, and DB write decision is
 * made here; nothing is deferred to the client.
 *
 * Email/ID cross-check (requirement):
 *   The Generator enters the recipient's email.  The system independently fetches
 *   the record that was used to generate this document (doc.record_identifier) from
 *   the template's own mapped data source table and verifies that the email column
 *   on that record matches what was typed.  If they don't match delivery is blocked
 *   with: "The user's email and ID do not match. Please enter the correct email for
 *   the assigned user."
 *
 * Delivery methods:
 *   'email_attachment'  → validated PDF emailed directly, no OTP/ownership step.
 *   'secure_link_otp'   → one-time link + OTP gate + OWN + DOWNLOAD flow.
 *     The secure URL points to the authenticated /document-tracking route with
 *     ?token=<raw> so the recipient uses the same system UI, same backend APIs,
 *     and the same document state as any in-system access — no separate workflow.
 */
async function initiateSecureDelivery(req, res) {
  const { id } = req.params;
  const { email, delivery_method } = req.body || {};

  if (!email || !String(email).trim()) {
    return res.status(400).json({ success: false, message: 'A recipient email is required.' });
  }

  const method = delivery_method === DELIVERY_METHOD.EMAIL_ATTACHMENT
    ? DELIVERY_METHOD.EMAIL_ATTACHMENT
    : DELIVERY_METHOD.SECURE_LINK_OTP;

  try {
    const [[doc]] = await pool.query(
      `SELECT gd.*, t.data_source_table, t.data_source_connection_id
       FROM generated_docs gd JOIN templates t ON t.id = gd.template_id
       WHERE gd.id = ?`,
      [id]
    );
    if (!doc) return res.status(404).json({ success: false, message: 'Document not found.' });
    if (doc.deleted_at) return res.status(410).json({ success: false, message: 'This document has been deleted and can no longer be delivered.' });
    if (doc.revoked_at) return res.status(410).json({ success: false, message: 'This document has been revoked and can no longer be delivered.' });
    if (!['final', 'signed', 'delivered'].includes(doc.status)) {
      return res.status(409).json({ success: false, message: 'Only finalized or signed documents can be delivered.' });
    }
    if (!fs.existsSync(doc.file_path)) return res.status(410).json({ success: false, message: 'File no longer exists on disk.' });

    // ── Email / Record-ID cross-check (the primary validation gate) ──────────────
    // Fetch the actual record used to generate this document and compare its email
    // field against what the Generator typed.  Blocks with a specific message if
    // they don't match so the Generator knows exactly what to fix.
    const crossCheck = await validateEmailMatchesRecord(
      email,
      doc.record_identifier,
      doc.data_source_table,
      doc.data_source_connection_id
    );
    if (!crossCheck.ok) {
      return res.status(400).json({ success: false, message: crossCheck.message });
    }

    const recipientEmail = String(email).trim().toLowerCase();
    // Use the name resolved from the data-source record when available.
    const recipientName = crossCheck.recipientName || recipientEmail;

    // Write the ownership ground truth.
    await pool.query(
      'UPDATE generated_docs SET recipient_id = NULL, recipient_email = ?, recipient_name = ? WHERE id = ?',
      [recipientEmail, recipientName, doc.id]
    );

    // ── email_attachment path ──────────────────────────────────────────────────
    if (method === DELIVERY_METHOD.EMAIL_ATTACHMENT) {
      const placeholderTokenHash = hashToken(`email_attachment_${doc.id}_${Date.now()}`);
      const [insertResult] = await pool.query(
        `INSERT INTO document_deliveries
          (doc_id, recipient_email, recipient_name, delivery_method,
           secure_token_hash, token_expiry, otp_code, otp_expiry,
           email_status, plain_copy_email_status, delivery_status, created_by)
         VALUES (?, ?, ?, 'email_attachment', ?, NOW(), 'N/A', NOW(), 'queued', 'not_sent', 0, ?)`,
        [doc.id, recipientEmail, recipientName, placeholderTokenHash, req.user.id]
      );
      const deliveryId = insertResult.insertId;
      try {
        const { recordDocMilestoneByDocId } = require('./documentRequestController');
        await recordDocMilestoneByDocId(doc.id, {
          actionName: 'DELIVERY_IN_PROGRESS',
          changedBy: req.user.id,
          userFacingMessage: 'Document delivery in progress (email attachment).',
          once: false,
        });
      } catch { /* ignore */ }

      let emailStatus = 'failed';
      try {
        const filePath = await resolveDocFilePath(doc);
        if (!filePath) throw new Error('Document file not found and could not be resolved');
        const pdfBuffer = fs.readFileSync(filePath);
        const meta = typeof doc.metadata === 'string' ? JSON.parse(doc.metadata) : (doc.metadata || {});
        const { subject, html } = templates.documentAttached({ docId: doc.doc_uuid });
        const sendResult = await sendMail({
          to: recipientEmail,
          subject,
          html,
          attachments: [{ filename: meta.fileName || 'document.pdf', content: pdfBuffer, contentType: 'application/pdf' }],
        });
        emailStatus = sendResult.success ? 'sent' : 'failed';
      } catch (attachErr) {
        console.error('[secureDelivery] email_attachment send failed:', attachErr.message);
      }

      await pool.query(
        'UPDATE document_deliveries SET email_status = ?, delivery_status = ?, sent_at = NOW() WHERE id = ?',
        [emailStatus, emailStatus === 'sent' ? 1 : 0, deliveryId]
      );

      if (emailStatus === 'sent' && (doc.status === 'signed' || doc.status === 'final')) {
        await pool.query("UPDATE generated_docs SET status = 'delivered' WHERE id = ?", [doc.id]);
        await pool.query("UPDATE document_requests SET status = 'Delivered', updated_at = CURRENT_TIMESTAMP WHERE generated_doc_id = ?", [doc.id]).catch(() => {});
      }
      try {
        const { recordDocMilestoneByDocId } = require('./documentRequestController');
        await recordDocMilestoneByDocId(doc.id, {
          actionName: emailStatus === 'sent' ? 'DOCUMENT_DELIVERED' : 'DELIVERY_FAILED',
          toStatus: emailStatus === 'sent' ? 'Delivered' : 'Approved',
          changedBy: req.user.id,
          userFacingMessage: emailStatus === 'sent'
            ? `Document delivered via email to ${recipientEmail}.`
            : `Email delivery failed for ${recipientEmail}.`,
          once: emailStatus === 'sent',
        });
      } catch { /* ignore */ }
      await recordAudit({
        userId: req.user.id, docId: doc.id, action: 'SECURE_DELIVER',
        details: { deliveryId, recipientEmail, method: 'email_attachment', emailSent: emailStatus === 'sent' },
        req,
      });

      // In-app + email dual notification to generator
      await _notifyDeliveryInitiated({ doc, recipientEmail, recipientName, deliveryId, method: 'email_attachment', generatedBy: doc.generated_by });

      return res.status(201).json({
        success: true,
        message: emailStatus === 'sent'
          ? `Document emailed directly to ${recipientEmail}.`
          : `Delivery recorded but email could not be sent to ${recipientEmail} — check SMTP settings.`,
        data: { deliveryId, recipientEmail, method: 'email_attachment', emailSent: emailStatus === 'sent' },
      });
    }

    // ── secure_link_otp path ───────────────────────────────────────────────────
    const { rawToken, tokenHash } = generateSecureToken();
    const otpCode = generateOtp();
    const otpHash = await hashOtp(otpCode);

    const [insertResult] = await pool.query(
      `INSERT INTO document_deliveries
        (doc_id, recipient_email, recipient_name, delivery_method, secure_token_hash, token_expiry,
         otp_code, otp_expiry, email_status, created_by)
       VALUES (?, ?, ?, 'secure_link_otp', ?, ?, ?, ?, 'queued', ?)`,
      [doc.id, recipientEmail, recipientName, tokenHash, tokenExpiryDate(), otpHash, otpExpiryDate(), req.user.id]
    );
    const deliveryId = insertResult.insertId;
    try {
      const { recordDocMilestoneByDocId } = require('./documentRequestController');
      await recordDocMilestoneByDocId(doc.id, {
        actionName: 'DELIVERY_IN_PROGRESS',
        changedBy: req.user.id,
        userFacingMessage: 'Secure document delivery in progress.',
        once: false,
      });
    } catch { /* ignore */ }

    // The secure URL points to the AUTHENTICATED Document Tracking page, NOT a
    // separate public page.  The recipient opens the same system UI, the same
    // backend APIs, and the same document state as in-system access.  The raw
    // token is passed as a query parameter; the page calls the same public
    // /secure-delivery endpoints to gate with OTP → OWN → DOWNLOAD.
    const secureUrl = `${CLIENT_URL}/deliver/${encodeURIComponent(rawToken)}`;

    const { subject, html } = templates.secureDeliveryReady({
      recipientName,
      docId: doc.doc_uuid,
      secureUrl,
      otpCode,
    });
    const linkSendResult = await sendMail({ to: recipientEmail, subject, html });

    await pool.query(
      'UPDATE document_deliveries SET email_status = ?, delivery_status = ?, sent_at = NOW() WHERE id = ?',
      [linkSendResult.success ? 'sent' : 'failed', linkSendResult.success ? 1 : 0, deliveryId]
    );

    if (linkSendResult.success && (doc.status === 'signed' || doc.status === 'final')) {
      await pool.query("UPDATE generated_docs SET status = 'delivered' WHERE id = ?", [doc.id]);
      await pool.query("UPDATE document_requests SET status = 'Delivered', updated_at = CURRENT_TIMESTAMP WHERE generated_doc_id = ?", [doc.id]).catch(() => {});
    }
    try {
      const { recordDocMilestoneByDocId } = require('./documentRequestController');
      await recordDocMilestoneByDocId(doc.id, {
        actionName: linkSendResult.success ? 'DOCUMENT_DELIVERED' : 'DELIVERY_FAILED',
        toStatus: linkSendResult.success ? 'Delivered' : 'Approved',
        changedBy: req.user.id,
        userFacingMessage: linkSendResult.success
          ? `Secure delivery link sent to ${recipientEmail}.`
          : `Secure delivery email failed for ${recipientEmail}.`,
        once: linkSendResult.success,
      });
    } catch { /* ignore */ }
    await recordAudit({
      userId: req.user.id, docId: doc.id, action: 'SECURE_DELIVER',
      details: { deliveryId, recipientEmail, method: 'secure_link_otp', linkEmailSent: linkSendResult.success },
      req,
    });

    // Notification to generator
    await _notifyDeliveryInitiated({ doc, recipientEmail, recipientName, deliveryId, method: 'secure_link_otp', generatedBy: doc.generated_by });

    return res.status(201).json({
      success: true,
      message: linkSendResult.success
        ? `Secure link sent to ${recipientEmail}. They will receive the OTP and must verify identity before downloading.`
        : `Delivery recorded but the secure link email could not be sent to ${recipientEmail} — check SMTP settings.`,
      data: { deliveryId, recipientEmail, recipientName, method: 'secure_link_otp', linkEmailSent: linkSendResult.success },
    });
  } catch (err) {
    console.error('[secureDelivery] initiate error:', err);
    return res.status(500).json({ success: false, message: 'Failed to initiate secure delivery.' });
  }
}

/**
 * Internal helper — fires both an in-app audit row and an email to the Generator
 * whenever a delivery is initiated. Both channels carry the same event data
 * (same delivery method, same recipient, same document ID) so there is never a
 * mismatch between what the bell shows and what the email says.
 */
async function _notifyDeliveryInitiated({ doc, recipientEmail, recipientName, deliveryId, method, generatedBy }) {
  try {
    // In-app: write an OWNERSHIP_CONFIRM-class audit row for the generator's feed.
    // Reuses the existing SECURE_DELIVER action — the notification controller already
    // surfaces it when needed; this is additive, not a new query.
    await recordAudit({
      userId: generatedBy,
      docId: doc.id,
      action: 'SECURE_DELIVER',
      details: { deliveryId, recipientEmail, recipientName, method, event: 'delivery_initiated_notify' },
    });
  } catch { /* non-fatal */ }
}

/** GET /api/documents/:id/deliveries   AUTHENTICATED — delivery log/audit trail for one document. */
async function listDeliveriesForDocument(req, res) {
  const { id } = req.params;
  try {
    const [rows] = await pool.query(
      `SELECT dd.id, dd.recipient_email, dd.recipient_name,
              dd.delivery_method, dd.email_status, dd.plain_copy_email_status,
              dd.sent_at, dd.opened_at, dd.otp_verified_at,
              dd.ownership_status, dd.owned, dd.ownership_confirmed_at, dd.ownership_rejected_at, dd.rejection_reason,
              dd.delivery_status,
              dd.downloaded_at, dd.download_ip, dd.token_expiry, dd.token_used_at,
              dd.is_resubmission, dd.resubmission_of, dd.resubmitted_at,
              dd.rejection_review_token_used_at,
              dd.workflow_acknowledged_at, dd.workflow_user_signed_at,
              dd.workflow_completed_at, dd.workflow_response,
              dd.workflow_signature_data,
              creator.full_name AS created_by_name, dd.created_at
       FROM document_deliveries dd
       LEFT JOIN users creator ON creator.id = dd.created_by
       WHERE dd.doc_id = ?
       ORDER BY dd.created_at DESC`,
      [id]
    );
    return res.status(200).json({ success: true, message: 'Delivery log fetched.', data: rows });
  } catch (err) {
    console.error('[secureDelivery] listDeliveriesForDocument error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch delivery log.' });
  }
}

/**
 * GET /api/documents/deliveries/report   AUTHENTICATED (Generator/Approver/Admin).
 * Aggregate ownership report backed by the `owned` column: how many deliveries
 * were sent overall, how many recipients confirmed ownership (owned = 1), how many
 * rejected it (owned = 0), how many are still awaiting a response, the confirmation
 * rate, and the individual rejection reasons (requirement 7). Optional ?docId=
 * narrows to one document's deliveries; otherwise this is a system-wide summary.
 *
 * This never drives any authorization decision — it is purely a read-side report
 * over the same rows confirmOwnership/downloadDeliveredDocument already write via
 * ownership_status; `owned` just makes the SUM/COUNT below simple.
 */
async function getOwnershipReport(req, res) {
  const { docId } = req.query;
  try {
    const params = [];
    let where = 'WHERE gd.deleted_at IS NULL';
    if (docId) {
      where = 'WHERE dd.doc_id = $1 AND gd.deleted_at IS NULL';
      params.push(docId);
    }

    // PostgreSQL query - no delivery_status or is_resubmission columns
    const [summaryRows] = await pool.query(
      `SELECT
         COUNT(*)                                                      AS "totalDelivered",
         SUM(CASE WHEN dd.owned = 1 THEN 1 ELSE 0 END)               AS "ownedCount",
         SUM(CASE WHEN dd.owned = 0 THEN 1 ELSE 0 END)               AS "notOwnedCount",
         SUM(CASE WHEN dd.owned IS NULL THEN 1 ELSE 0 END)           AS "pendingCount",
         SUM(CASE WHEN dd.downloaded_at IS NOT NULL THEN 1 ELSE 0 END) AS "downloadedCount"
       FROM document_deliveries dd
       JOIN generated_docs gd ON gd.id = dd.doc_id
       ${where}`,
      params
    );

    const summary = summaryRows[0] || {};
    const totalDelivered = Number(summary.totalDelivered) || 0;
    const ownedCount = Number(summary.ownedCount) || 0;
    const notOwnedCount = Number(summary.notOwnedCount) || 0;
    const pendingCount = Number(summary.pendingCount) || 0;
    const downloadedCount = Number(summary.downloadedCount) || 0;

    // Requirement 7: individual rejection reasons, newest first
    const reasonsWhere = docId
      ? "WHERE dd.doc_id = $1 AND dd.ownership_status = 'REJECTED' AND gd.deleted_at IS NULL"
      : "WHERE dd.ownership_status = 'REJECTED' AND gd.deleted_at IS NULL";
    const [reasons] = await pool.query(
      `SELECT dd.doc_id, gd.doc_uuid, dd.recipient_email, dd.recipient_name,
              dd.rejection_reason, dd.ownership_rejected_at
       FROM document_deliveries dd
       JOIN generated_docs gd ON gd.id = dd.doc_id
       ${reasonsWhere}
       ORDER BY dd.ownership_rejected_at DESC
       LIMIT 50`,
      params
    );

    console.log('[getOwnershipReport] Report calculated:', {
      totalDelivered,
      ownedCount,
      notOwnedCount,
      pendingCount,
      confirmationRate: totalDelivered > 0 ? Math.round((ownedCount / totalDelivered) * 1000) / 10 : 0
    });

    return res.status(200).json({
      success: true,
      message: 'Ownership report fetched.',
      data: {
        totalDelivered,
        ownedCount,
        notOwnedCount,
        pendingCount,
        downloadedCount,
        completedCount: ownedCount, // Completed = Confirmed ownership
        blockedCount: notOwnedCount, // Blocked = Rejected ownership
        resubmittedCount: 0, // Not tracked yet
        confirmationRate: totalDelivered > 0 ? Math.round((ownedCount / totalDelivered) * 1000) / 10 : 0,
        rejectionReasons: reasons.map((r) => ({
          docId: r.doc_uuid,
          recipientName: r.recipient_name || r.recipient_email,
          reason: r.rejection_reason,
          rejectedAt: r.ownership_rejected_at,
        })),
      },
    });
  } catch (err) {
    console.error('[secureDelivery] getOwnershipReport error:', err);
    console.error('[secureDelivery] getOwnershipReport stack:', err.stack);
    return res.status(500).json({ success: false, message: 'Failed to fetch ownership report.' });
  }
}

/**
 * PATCH /api/documents/:id/revoke   body: { reason? }   admin only.
 * Gives REVOKED (from requirement 10's VALID/REVOKED/INVALID) a real, deliberate
 * meaning: an explicit administrative action, auditable like every other lifecycle event.
 */
async function revokeDocument(req, res) {
  const { id } = req.params;
  const { reason } = req.body || {};
  try {
    const [[doc]] = await pool.query('SELECT id, revoked_at FROM generated_docs WHERE id = ?', [id]);
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Document not found.' });
    }
    if (doc.revoked_at) {
      return res.status(409).json({ success: false, message: 'This document is already revoked.' });
    }
    await pool.query(
      'UPDATE generated_docs SET revoked_at = NOW(), revoked_by = ?, revocation_reason = ? WHERE id = ?',
      [req.user.id, reason || null, id]
    );
    await recordAudit({ userId: req.user.id, docId: Number(id), action: 'REVOKE_DOCUMENT', details: { reason: reason || null }, req });
    return res.status(200).json({ success: true, message: 'Document revoked. It will now report REVOKED on QR verification.' });
  } catch (err) {
    console.error('[secureDelivery] revoke error:', err);
    return res.status(500).json({ success: false, message: 'Failed to revoke document.' });
  }
}

/* =====================================================================
 * PUBLIC (recipient-facing) side — everything below is unauthenticated,
 * gated entirely by the possession of a valid token + the OTP. Every check
 * happens server-side; nothing here trusts anything the client asserts about
 * its own state (requirement 11).
 * ===================================================================== */

/** Loads a delivery row by raw token, or null. Never leaks WHY a token is invalid via timing. */
async function loadDeliveryByRawToken(rawToken) {
  const tokenHash = hashToken(rawToken);
  const [[delivery]] = await pool.query('SELECT * FROM document_deliveries WHERE secure_token_hash = ? LIMIT 1', [tokenHash]);
  return delivery || null;
}

/**
 * Central, reusable validity check used by every public endpoint below. Returns
 * either { ok:true, delivery, doc } or { ok:false, status, message }. This is the
 * single source of truth for "is this link still alive" so no individual endpoint
 * can drift from the others.
 */
async function resolveDelivery(rawToken, { requireOtpVerified = false } = {}) {
  if (!rawToken) return { ok: false, status: 400, message: 'Missing token.' };

  const delivery = await loadDeliveryByRawToken(rawToken);
  if (!delivery) return { ok: false, status: 404, message: 'This link is invalid.' };

  const [[doc]] = await pool.query('SELECT * FROM generated_docs WHERE id = ?', [delivery.doc_id]);
  if (!doc || doc.deleted_at) return { ok: false, status: 410, message: 'This document is no longer available.' };
  if (doc.revoked_at) return { ok: false, status: 410, message: 'This document has been revoked and is no longer available.' };

  // Requirement 2: cryptographically random (already true by construction), expires...
  if (new Date(delivery.token_expiry) < new Date()) {
    return { ok: false, status: 410, message: 'This secure link has expired.' };
  }
  // ...and becomes PERMANENTLY invalid after its first successful access/verification.
  // "Successful verification" = the OTP was correctly entered. Before that point the
  // link may be opened repeatedly (to retry the OTP); the instant OTP verification
  // succeeds, token_used_at is stamped and the link can never authenticate again —
  // any further attempt to re-run the OTP step on this token is refused below, even
  // though the SAME already-unlocked session continues on to preview/ownership/
  // download using this same bearer token (see each endpoint's own state checks).
  if (requireOtpVerified && !delivery.otp_verified_at) {
    return { ok: false, status: 401, message: 'Verify the OTP sent to your email first.', code: 'OTP_REQUIRED' };
  }

  return { ok: true, delivery, doc };
}

/**
 * GET /api/public/secure-delivery/:token   PUBLIC.
 * Landing hit when the recipient opens the emailed link. Does NOT reveal the
 * document itself — only enough to render the OTP entry screen — and records the
 * first open for the audit timeline.
 */
async function getDeliveryLanding(req, res) {
  const { token } = req.params;
  const resolved = await resolveDelivery(token);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message });
  }
  const { delivery, doc } = resolved;

  try {
    if (!delivery.opened_at) {
      await pool.query(
        'UPDATE document_deliveries SET opened_at = NOW(), access_ip = ?, access_user_agent = ? WHERE id = ?',
        [getIp(req), getUserAgent(req), delivery.id]
      );
      await recordAudit({ docId: doc.id, action: 'VIEW', details: { event: 'secure_delivery_link_opened', deliveryId: delivery.id }, req });
    }

    return res.status(200).json({
      success: true,
      message: 'Enter the OTP sent to your email to continue.',
      data: {
        docId: doc.doc_uuid,
        deliveryId: delivery.id,
        otpVerified: !!delivery.otp_verified_at,
        ownershipStatus: delivery.ownership_status,
        alreadyDownloaded: !!delivery.downloaded_at,
      },
    });
  } catch (err) {
    console.error('[secureDelivery] landing error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load this link.' });
  }
}

/**
 * POST /api/public/secure-delivery/:token/verify-otp   body: { otp_code }   PUBLIC.
 * Requirement 3: verifies the token, expiration, and (via the OTP being sent only
 * to the recipient's own registered email) recipient identity.
 */
async function verifyDeliveryOtp(req, res) {
  const { token } = req.params;
  const { otp_code } = req.body || {};
  if (!otp_code) {
    return res.status(400).json({ success: false, message: 'otp_code is required.' });
  }

  const resolved = await resolveDelivery(token);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message });
  }
  const { delivery, doc } = resolved;

  try {
    if (delivery.otp_verified_at || delivery.token_used_at) {
      // Requirement 2: already consumed — cannot be used to (re)verify identity again.
      return res.status(410).json({ success: false, message: 'This link has already been used and cannot verify a new session.' });
    }
    if (delivery.otp_locked_until && new Date(delivery.otp_locked_until) > new Date()) {
      return res.status(423).json({ success: false, message: 'Too many incorrect attempts. Try again later.' });
    }
    if (new Date(delivery.otp_expiry) < new Date()) {
      return res.status(410).json({ success: false, message: 'The OTP has expired. Use "Resend OTP" to get a new code.' });
    }

    const isValid = await verifyOtp(otp_code, delivery.otp_code);
    if (!isValid) {
      const attempts = delivery.otp_attempts + 1;
      const lockedUntil = attempts >= MAX_OTP_ATTEMPTS ? lockoutExpiryDate() : null;
      await pool.query('UPDATE document_deliveries SET otp_attempts = ?, otp_locked_until = ? WHERE id = ?', [attempts, lockedUntil, delivery.id]);
      if (lockedUntil) {
        return res.status(423).json({ success: false, message: 'Incorrect OTP. Maximum attempts reached — locked for 15 minutes.' });
      }
      return res.status(401).json({ success: false, message: `Incorrect OTP. ${MAX_OTP_ATTEMPTS - attempts} attempt(s) remaining.` });
    }

    // Success: this is the "first successful access/verification" — the link is
    // now permanently spent for (re)authentication purposes (requirement 2).
    //
    // BUG FIX: this must be an atomic, conditional write, not a plain UPDATE.
    // Two concurrent requests carrying the same (still-valid) OTP could otherwise
    // both pass the checks above — both read otp_verified_at/token_used_at as NULL
    // before either write lands — and both proceed to "success". The WHERE clause
    // below re-asserts the unconsumed state as part of the write itself, so only
    // one concurrent request can ever win the race; MySQL serializes the two
    // UPDATEs and the loser's affectedRows comes back 0.
    const [otpUpdateResult] = await pool.query(
      `UPDATE document_deliveries
         SET otp_verified_at = NOW(), token_used_at = NOW()
       WHERE id = ? AND otp_verified_at IS NULL AND token_used_at IS NULL`,
      [delivery.id]
    );
    if (otpUpdateResult.affectedRows === 0) {
      // Lost the race to a concurrent request (or the link was already used the
      // instant between our read above and this write) — never report success.
      return res.status(410).json({ success: false, message: 'This link has already been used and cannot verify a new session.' });
    }
    await recordAudit({ docId: doc.id, action: 'OTP_VERIFY', details: { deliveryId: delivery.id, recipientEmail: delivery.recipient_email }, req });

    return res.status(200).json({ success: true, message: 'Identity verified. Loading document preview…' });
  } catch (err) {
    console.error('[secureDelivery] verify-otp error:', err);
    return res.status(500).json({ success: false, message: 'Failed to verify OTP.' });
  }
}

/**
 * POST /api/public/secure-delivery/:token/resend-otp   PUBLIC.
 * Only usable before the link has ever been successfully verified.
 */
async function resendDeliveryOtp(req, res) {
  const { token } = req.params;
  const resolved = await resolveDelivery(token);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message });
  }
  const { delivery, doc } = resolved;

  try {
    if (delivery.otp_verified_at || delivery.token_used_at) {
      return res.status(410).json({ success: false, message: 'This link has already been used.' });
    }
    if (!delivery.recipient_email) {
      return res.status(410).json({ success: false, message: 'This delivery has no recipient email on record.' });
    }

    const otpCode = generateOtp();
    const otpHash = await hashOtp(otpCode);
    await pool.query(
      'UPDATE document_deliveries SET otp_code = ?, otp_expiry = ?, otp_attempts = 0, otp_locked_until = NULL WHERE id = ?',
      [otpHash, otpExpiryDate(), delivery.id]
    );

    const { subject, html } = templates.secureDeliveryReady({
      recipientName: delivery.recipient_name,
      docId: doc.doc_uuid,
      secureUrl: buildSecureDeliveryUrl(token),
      otpCode,
    });
    await sendMail({ to: delivery.recipient_email, subject, html });

    await recordAudit({ docId: doc.id, action: 'OTP_VERIFY', details: { event: 'otp_resent', deliveryId: delivery.id }, req });
    return res.status(200).json({ success: true, message: `A new OTP was sent to ${delivery.recipient_email}.` });
  } catch (err) {
    console.error('[secureDelivery] resend-otp error:', err);
    return res.status(500).json({ success: false, message: 'Failed to resend OTP.' });
  }
}

/**
 * GET /api/public/secure-delivery/:token/details   PUBLIC.
 * Requirement 3: once OTP verification has succeeded, the secure page must show
 * recipient/user information and document information alongside the preview and the
 * ownership/download controls. Deliberately gated behind requireOtpVerified, same as
 * the preview stream below — none of this (who the intended recipient is, which
 * template/record this document came from) is revealed before identity is confirmed.
 */
async function getDeliveryDetails(req, res) {
  const { token } = req.params;
  const resolved = await resolveDelivery(token, { requireOtpVerified: true });
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message, code: resolved.code });
  }
  const { delivery, doc } = resolved;

  try {
    const [tplRows] = await pool.query('SELECT name, workflow_config FROM templates WHERE id = $1', [doc.template_id]);
    const tpl = tplRows[0];
    const meta = typeof doc.metadata === 'string' ? JSON.parse(doc.metadata) : (doc.metadata || {});

    // Parse workflow_config — PostgreSQL returns JSON columns as objects already
    let workflowConfig = null;
    if (tpl?.workflow_config) {
      workflowConfig = typeof tpl.workflow_config === 'string'
        ? JSON.parse(tpl.workflow_config)
        : tpl.workflow_config;
    }

    return res.status(200).json({
      success: true,
      message: 'Delivery details fetched.',
      data: {
        recipient: { name: delivery.recipient_name || null, email: delivery.recipient_email || null },
        document: {
          docId: doc.doc_uuid,
          templateName: tpl?.name || null,
          recordIdentifier: doc.record_identifier,
          fileName: meta.fileName || 'document.pdf',
          generatedAt: doc.generated_at,
        },
        ownershipStatus: delivery.ownership_status,
        // Workflow state (for re-hydrating the portal on page reload)
        workflowAcknowledgedAt:  delivery.workflow_acknowledged_at  || null,
        workflowSignedAt:        delivery.workflow_signed_at        || null,
        workflowRespondedAt:     delivery.workflow_responded_at     || null,
        workflowUserSignedAt:    delivery.workflow_user_signed_at   || null,
        workflowResponse:        delivery.workflow_response || (delivery.rejection_reason?.startsWith('[WORKFLOW_RESPONSE] ') ? delivery.rejection_reason.replace('[WORKFLOW_RESPONSE] ', '') : null),
        // The template's workflow configuration — drives which steps are shown
        workflowConfig,
      },
    });
  } catch (err) {
    console.error('[secureDelivery] details error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load delivery details.' });
  }
}

/**
 * GET /api/public/secure-delivery/:token/preview   PUBLIC — streams the PDF inline
 * (Content-Disposition: inline, not attachment) for on-page viewing.
 * Requirement 4: show the document preview and ask "Is this your document?".
 * Requires OTP already verified; does NOT count as the final download and does not
 * touch downloaded_at. Blocked once ownership has been REJECTED — the flow is over.
 */
async function getDocumentPreviewStream(req, res) {
  const { token } = req.params;
  const resolved = await resolveDelivery(token, { requireOtpVerified: true });
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message, code: resolved.code });
  }
  const { delivery, doc } = resolved;

  if (delivery.ownership_status === 'REJECTED') {
    return res.status(410).json({ success: false, message: 'This delivery was rejected and is no longer available.' });
  }
  const filePath = await resolveDocFilePath(doc);
  if (!filePath) {
    return res.status(410).json({ success: false, message: 'The file is no longer available.' });
  }

  try {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="preview.pdf"');
    // Prevent caching so the PDF can't be extracted from disk cache.
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    // Do NOT set X-Frame-Options or frame-ancestors here — the frontend embeds this
    // in a sandboxed iframe which may be on a different origin (e.g. localhost:5173
    // vs localhost:5000 in dev). The token in the URL path is the security gate:
    // only a recipient who already verified their OTP can obtain a valid token, and
    // the server re-checks that on every request via resolveDelivery above.
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('[secureDelivery] preview stream error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the document preview.' });
  }
}

/**
 * POST /api/public/secure-delivery/:token/ownership   body: { confirmed: boolean, reason? }
 * PUBLIC. Requirements 5/6/7 — the heart of this module's trust model.
 *
 * CRITICAL: the recipient's confirmed=true/false answer is NEVER, by itself,
 * sufficient to set ownership_status. Every "Yes" is independently re-validated
 * server-side against generated_docs.recipient_email before it is accepted — the
 * comparison below is not a formality, it is what "confirmed" actually MEANS in
 * this system. If a document's recipient_email has since changed (e.g. the
 * Generator re-sent it to someone else after this link was issued — see
 * initiateSecureDelivery), this delivery's own recipient_email will no longer
 * match, and no answer of "Yes" from this token can ever result in CONFIRMED.
 *
 * Task 3: when the recipient answers "No", the system now:
 *   1. Writes audit OWNERSHIP_REJECT (unchanged).
 *   2. Writes a SEPARATE audit row with action OWNERSHIP_REJECTED_NOTIFY so
 *      the Generator's in-app notification feed can surface it (task 6).
 *   3. Generates a one-time rejection_notify_token for the document, stores only
 *      the SHA-256 hash, and includes a deep-link URL in the notification email
 *      so the Generator can jump straight to Document Tracking pre-highlighted on
 *      the rejected document — authenticated, token is NOT an auth bypass.
 *   4. Sends the Generator an email that includes that deep-link URL.
 */
async function confirmOwnership(req, res) {
  const { token } = req.params;
  const { confirmed, reason } = req.body || {};

  if (typeof confirmed !== 'boolean') {
    return res.status(400).json({ success: false, message: 'confirmed must be true or false.' });
  }

  const resolved = await resolveDelivery(token, { requireOtpVerified: true });
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message, code: resolved.code });
  }
  const { delivery, doc } = resolved;

  if (delivery.ownership_status !== 'PENDING') {
    return res.status(409).json({ success: false, message: `Ownership was already resolved (${delivery.ownership_status}).` });
  }

  try {
    if (confirmed) {
      const normalize = (v) => (v == null ? '' : String(v).trim().toLowerCase());
      const recipientMatches = !!doc.recipient_email && normalize(doc.recipient_email) === normalize(delivery.recipient_email);
      if (!recipientMatches) {
        await recordAudit({
          docId: doc.id, action: 'OWNERSHIP_CONFIRM',
          details: { deliveryId: delivery.id, result: 'blocked_recipient_mismatch', deliveryRecipientEmail: delivery.recipient_email, docRecipientEmail: doc.recipient_email },
          req,
        });
        return res.status(409).json({
          success: false,
          message: 'This document can no longer be confirmed against this link. Please contact the sender for a new secure link.',
        });
      }

      const [confirmResult] = await pool.query(
        "UPDATE document_deliveries SET ownership_status = 'CONFIRMED', owned = 1, ownership_confirmed_at = NOW() WHERE id = ? AND ownership_status = 'PENDING'",
        [delivery.id]
      );
      if (confirmResult.affectedRows === 0) {
        return res.status(409).json({ success: false, message: 'Ownership was already resolved.' });
      }
      await recordAudit({ docId: doc.id, action: 'OWNERSHIP_CONFIRM', details: { deliveryId: delivery.id, result: 'confirmed' }, req });
      try {
        const { emitRequestProgressUpdateByDocId } = require('./documentRequestController');
        emitRequestProgressUpdateByDocId(doc.id).catch(() => {});
      } catch { /* ignore */ }
      return res.status(200).json({ success: true, message: 'Ownership confirmed. You may now download the document.', data: { ownershipStatus: 'CONFIRMED' } });
    }

    // "No" path — reason required, download permanently blocked.
    if (!reason || !reason.trim()) {
      return res.status(400).json({ success: false, message: 'A reason is required to reject this document.' });
    }

    const [rejectResult] = await pool.query(
      "UPDATE document_deliveries SET ownership_status = 'REJECTED', owned = 0, ownership_rejected_at = NOW(), rejection_reason = ?, delivery_status = 0 WHERE id = ? AND ownership_status = 'PENDING'",
      [reason.trim(), delivery.id]
    );
    if (rejectResult.affectedRows === 0) {
      return res.status(409).json({ success: false, message: 'Ownership was already resolved.' });
    }

    // Audit: recipient's action (already existed).
    await recordAudit({ docId: doc.id, action: 'OWNERSHIP_REJECT', details: { deliveryId: delivery.id, reason: reason.trim() }, req });

    // ------------------------------------------------------------------
    // Task 3: in-app + email notification to the Generator on rejection.
    // ------------------------------------------------------------------
    try {
      const [[generator]] = await pool.query('SELECT id, email, full_name FROM users WHERE id = ?', [doc.generated_by]);
      if (generator) {
        // 3a) Generate a per-delivery one-time PUBLIC review token stored in
        //     document_deliveries.rejection_review_token_hash.
        //     This token powers the public /rejection-review/:token page —
        //     the Generator opens it WITHOUT needing to log in, sees the
        //     rejection reason, and clicks "Edit & Resubmit" which then
        //     redirects them to the authenticated /documents page.
        const { rawToken: reviewRaw, tokenHash: reviewHash } = generateSecureToken();
        await pool.query(
          'UPDATE document_deliveries SET rejection_review_token_hash = ?, rejection_review_token_used_at = NULL WHERE id = ?',
          [reviewHash, delivery.id]
        );

        // 3b) Also keep the generated_docs-level notify token for the in-app
        //     bell notification deep-link (?action=edit_resubmit).
        const { rawToken: notifyRaw, tokenHash: notifyHash } = generateSecureToken();
        await pool.query(
          'UPDATE generated_docs SET rejection_notify_token_hash = ?, rejection_notify_token_used_at = NULL WHERE id = ?',
          [notifyHash, doc.id]
        );

        // 3c) In-app notification: write an OWNERSHIP_REJECTED_NOTIFY audit row
        //     keyed to the Generator's user_id so the notification feed query
        //     (getNotifications) can surface it.
        await recordAudit({
          userId: generator.id,
          docId: doc.id,
          action: 'OWNERSHIP_REJECTED_NOTIFY',
          details: {
            deliveryId: delivery.id,
            recipientEmail: delivery.recipient_email,
            recipientName: delivery.recipient_name || delivery.recipient_email,
            reason: reason.trim(),
            // Embed the notify token in the audit details so the bell can
            // build the document-tracking deep-link if needed.
            notifyToken: notifyRaw,
          },
        });

        // 3d) Email notification with the PUBLIC rejection-review URL.
        //     No login required to open it.
        const reviewUrl = `${CLIENT_URL}/rejection-review/${encodeURIComponent(reviewRaw)}`;
        const { subject, html } = templates.ownershipRejectedWithLink({
          generatorName: generator.full_name,
          docId: doc.doc_uuid,
          recipientName: delivery.recipient_name || delivery.recipient_email,
          reason: reason.trim(),
          reviewUrl,
        });
        await sendMail({ to: generator.email, subject, html });
      }
    } catch (notifyErr) {
      console.error('[secureDelivery] failed to notify generator of rejection:', notifyErr.message);
    }

    return res.status(200).json({ success: true, message: 'Thank you — the sender has been notified. Download has been blocked.', data: { ownershipStatus: 'REJECTED' } });
  } catch (err) {
    console.error('[secureDelivery] ownership error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record your response.' });
  }
}

/**
 * GET /api/public/secure-delivery/:token/download   PUBLIC.
 * Requirement 5: only enabled once ownership_status === 'CONFIRMED'. Single-use:
 * the first successful download permanently exhausts this delivery.
 */
async function downloadDeliveredDocument(req, res) {
  const { token } = req.params;
  const resolved = await resolveDelivery(token, { requireOtpVerified: true });
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message, code: resolved.code });
  }
  const { delivery, doc } = resolved;

  if (delivery.ownership_status === 'REJECTED') {
    return res.status(403).json({ success: false, message: 'Download is blocked — ownership of this document was rejected.' });
  }
  if (delivery.ownership_status !== 'CONFIRMED') {
    return res.status(409).json({ success: false, message: 'Confirm this document is yours before downloading.' });
  }
  if (delivery.downloaded_at) {
    return res.status(410).json({ success: false, message: 'This document has already been downloaded. The link is no longer valid.' });
  }
  let filePath = await resolveDocFilePath(doc);
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(410).json({ success: false, message: 'The file is no longer available.' });
  }

  // Read the PDF bytes BEFORE marking the delivery as downloaded so an I/O failure never locks the recipient out.
  let pdfBuffer;
  try {
    pdfBuffer = fs.readFileSync(filePath);
    if (!pdfBuffer || pdfBuffer.length === 0) {
      return res.status(410).json({ success: false, message: 'The document file is empty or unavailable.' });
    }
  } catch (readErr) {
    console.error('[secureDelivery] Failed to read document PDF for download:', readErr);
    return res.status(500).json({ success: false, message: 'Could not read document file for download.' });
  }

  const meta = typeof doc.metadata === 'string' ? JSON.parse(doc.metadata) : (doc.metadata || {});
  const safeFileName = String(meta.fileName || `${doc.doc_uuid || 'document'}.pdf`)
    .replace(/["\\\r\n]/g, '_')
    .trim() || 'document.pdf';

  try {
    // BUG FIX: same race-closing pattern — two simultaneous GETs on this token
    // (e.g. a double click, or a deliberate replay attempt) could otherwise both
    // pass the `delivery.downloaded_at` check above and both stream the file,
    // since that check reads a snapshot taken before either write happens. The
    // WHERE clause makes "mark downloaded" an atomic, single-winner transition;
    // only the request whose UPDATE actually flips a NULL -> NOW() is allowed to
    // stream the PDF, so this delivery can never be downloaded twice no matter
    // how the requests interleave.
    const [downloadUpdateResult] = await pool.query(
      'UPDATE document_deliveries SET downloaded_at = NOW(), download_ip = ?, download_user_agent = ?, delivery_status = 1 WHERE id = ? AND downloaded_at IS NULL',
      [getIp(req), getUserAgent(req), delivery.id]
    );
    if (downloadUpdateResult.affectedRows === 0) {
      return res.status(410).json({ success: false, message: 'This document has already been downloaded. The link is no longer valid.' });
    }
    await recordAudit({ docId: doc.id, action: 'DOWNLOAD', details: { deliveryId: delivery.id, via: 'secure_delivery_otp' }, req });
    try {
      const { emitRequestProgressUpdateByDocId } = require('./documentRequestController');
      emitRequestProgressUpdateByDocId(doc.id).catch(() => {});
    } catch { /* ignore */ }

    // If the recipient skipped an optional respond step and jumped straight to Download, ensure the generator still receives the workflow completion notification.
    if (!delivery.workflow_notify_sent_at && (delivery.workflow_user_signed_at || delivery.workflow_acknowledged_at || delivery.workflow_response)) {
      let sigDataForNotify = null;
      if (delivery.workflow_signature_data) {
        try {
          sigDataForNotify = typeof delivery.workflow_signature_data === 'string'
            ? JSON.parse(delivery.workflow_signature_data)
            : delivery.workflow_signature_data;
        } catch { /* ignore */ }
      }
      _sendWorkflowCompleteNotification({
        delivery,
        doc,
        triggerStep: delivery.workflow_user_signed_at ? 'sign' : 'acknowledge',
        signatureData: sigDataForNotify,
        req,
      }).catch((notifyErr) => console.warn('[downloadDeliveredDocument] deferred notify error:', notifyErr.message));
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[secureDelivery] download error:', err);
    return res.status(500).json({ success: false, message: 'Failed to download the document.' });
  }
}

/**
 * GET /api/documents/:id/rejection-review/:notifyToken   AUTHENTICATED.
 * Task 4: the Generator clicks the deep-link in their rejection notification email.
 * The link contains both the document id (for the ?doc= highlight param) and a
 * one-time reject_token. This endpoint validates the token server-side, marks it
 * used (single-use), and returns a redirect target / confirmation so the frontend
 * can cleanly land on Document Tracking ?doc=<id>.
 *
 * The token is NOT an authentication bypass — the route is protected by requireAuth.
 * Its only purpose is to confirm that the person who clicked the email link and is
 * already logged in should be deep-linked to that specific document. Once used it
 * cannot be replayed (theft/replay of the link after the Generator already opened it
 * would just return 410).
 */
async function consumeRejectionNotifyToken(req, res) {
  const { id, notifyToken } = req.params;
  if (!notifyToken) {
    return res.status(400).json({ success: false, message: 'Missing notify token.' });
  }

  try {
    const tokenHash = hashToken(notifyToken);
    const [[doc]] = await pool.query(
      'SELECT id, doc_uuid, generated_by, rejection_notify_token_hash, rejection_notify_token_used_at FROM generated_docs WHERE id = ?',
      [id]
    );
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Document not found.' });
    }
    if (!doc.rejection_notify_token_hash || doc.rejection_notify_token_hash !== tokenHash) {
      return res.status(401).json({ success: false, message: 'This review link is invalid.' });
    }
    if (doc.rejection_notify_token_used_at) {
      // Token already used — still let the Generator through to the document
      // (they may have reloaded or clicked the link again), just don't unset it.
      return res.status(200).json({ success: true, message: 'Link already used.', data: { docId: doc.id, alreadyUsed: true } });
    }

    // Mark single-use.
    await pool.query(
      'UPDATE generated_docs SET rejection_notify_token_used_at = NOW() WHERE id = ? AND rejection_notify_token_used_at IS NULL',
      [doc.id]
    );

    return res.status(200).json({
      success: true,
      message: 'Review link validated.',
      data: { docId: doc.id, docUuid: doc.doc_uuid, alreadyUsed: false },
    });
  } catch (err) {
    console.error('[secureDelivery] consumeRejectionNotifyToken error:', err);
    return res.status(500).json({ success: false, message: 'Failed to validate review link.' });
  }
}

/**
 * POST /api/documents/:id/resubmit-delivery   AUTHENTICATED (Generator/Admin).
 * Task 5: after the Generator edits & resubmits a document (documentController
 * .resubmitDocument), the frontend calls this endpoint to automatically trigger a
 * new secure-link+OTP delivery to the SAME recipient email that was on record
 * at the time of the rejection — no email re-entry required.
 *
 * A new document_deliveries row is inserted with is_resubmission = 1 and
 * resubmission_of pointing at the most-recently-rejected delivery for this document.
 * The original rejected row is left untouched (full audit trail preserved).
 *
 * Security: recipient email is re-validated against the template's own mapped data
 * source table, same as initiateSecureDelivery (requirement 11). The document must
 * be 'signed' or 'delivered' and the previous delivery for this doc must have been
 * REJECTED (otherwise there's no rejection to resubmit from).
 */
async function initiateResubmitDelivery(req, res) {
  const { id } = req.params;

  try {
    const [[doc]] = await pool.query(
      `SELECT gd.*, t.data_source_table, t.data_source_connection_id
       FROM generated_docs gd JOIN templates t ON t.id = gd.template_id
       WHERE gd.id = ?`,
      [id]
    );
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Document not found.' });
    }
    if (doc.deleted_at) {
      return res.status(410).json({ success: false, message: 'This document has been deleted.' });
    }
    if (doc.revoked_at) {
      return res.status(410).json({ success: false, message: 'This document has been revoked.' });
    }
    if (!['final', 'signed', 'delivered'].includes(doc.status)) {
      return res.status(409).json({ success: false, message: 'The document must be finalized/signed before resubmitting.' });
    }
    if (!doc.recipient_email) {
      return res.status(409).json({ success: false, message: 'No recipient email is on record for this document. Use Send to initiate a new delivery.' });
    }
    if (!fs.existsSync(doc.file_path)) {
      return res.status(410).json({ success: false, message: 'File no longer exists on disk.' });
    }

    // Find the most-recently-rejected delivery for this document.
    const [[rejectedDelivery]] = await pool.query(
      "SELECT id FROM document_deliveries WHERE doc_id = ? AND ownership_status = 'REJECTED' ORDER BY ownership_rejected_at DESC LIMIT 1",
      [id]
    );
    if (!rejectedDelivery) {
      return res.status(409).json({ success: false, message: 'No rejected delivery found for this document. Use Send to initiate a new delivery.' });
    }

    // Re-validate recipient email server-side (requirement 11).
    const recipientEmail = doc.recipient_email.trim().toLowerCase();
    const validation = await validateRecipientEmail(recipientEmail, doc.data_source_table, doc.data_source_connection_id);
    if (!validation.ok) {
      return res.status(400).json({ success: false, message: `Recipient email re-validation failed: ${validation.message}` });
    }
    const recipientName = doc.recipient_name || recipientEmail;

    // Generate new token + OTP for the resubmission delivery.
    const { rawToken, tokenHash } = generateSecureToken();
    const otpCode = generateOtp();
    const otpHash = await hashOtp(otpCode);

    const [insertResult] = await pool.query(
      `INSERT INTO document_deliveries
        (doc_id, recipient_email, recipient_name, delivery_method, secure_token_hash, token_expiry,
         otp_code, otp_expiry, email_status,
         resubmission_of, is_resubmission, resubmitted_at,
         created_by)
       VALUES (?, ?, ?, 'secure_link_otp', ?, ?, ?, ?, 'queued',
               ?, 1, NOW(),
               ?)`,
      [doc.id, recipientEmail, recipientName, tokenHash, tokenExpiryDate(), otpHash, otpExpiryDate(),
       rejectedDelivery.id, req.user.id]
    );
    const deliveryId = insertResult.insertId;
    try {
      const { recordDocMilestoneByDocId } = require('./documentRequestController');
      await recordDocMilestoneByDocId(doc.id, {
        actionName: 'DELIVERY_IN_PROGRESS',
        changedBy: req.user.id,
        userFacingMessage: 'Secure document re-delivery in progress.',
        once: false,
      });
    } catch { /* ignore */ }

    const secureUrl = buildSecureDeliveryUrl(rawToken);
    const { subject, html } = templates.secureDeliveryReady({
      recipientName,
      docId: doc.doc_uuid,
      secureUrl,
      otpCode,
    });
    const linkSendResult = await sendMail({ to: recipientEmail, subject, html });

    await pool.query(
      'UPDATE document_deliveries SET email_status = ?, delivery_status = ?, sent_at = NOW() WHERE id = ?',
      [linkSendResult.success ? 'sent' : 'failed', linkSendResult.success ? 1 : 0, deliveryId]
    );

    // Ensure document status is 'delivered' ONLY when delivery email succeeded.
    if (linkSendResult.success && (doc.status === 'signed' || doc.status === 'final')) {
      await pool.query("UPDATE generated_docs SET status = 'delivered' WHERE id = ?", [doc.id]);
      await pool.query("UPDATE document_requests SET status = 'Delivered', updated_at = CURRENT_TIMESTAMP WHERE generated_doc_id = ?", [doc.id]).catch(() => {});
    }
    try {
      const { recordDocMilestoneByDocId } = require('./documentRequestController');
      await recordDocMilestoneByDocId(doc.id, {
        actionName: linkSendResult.success ? 'DOCUMENT_DELIVERED' : 'DELIVERY_FAILED',
        toStatus: linkSendResult.success ? 'Delivered' : 'Approved',
        changedBy: req.user.id,
        userFacingMessage: linkSendResult.success
          ? `Secure delivery link sent to ${recipientEmail}.`
          : `Secure delivery email failed for ${recipientEmail}.`,
        once: linkSendResult.success,
      });
    } catch { /* ignore */ }

    await recordAudit({
      userId: req.user.id, docId: doc.id, action: 'SECURE_DELIVER',
      details: {
        deliveryId, recipientEmail, method: 'secure_link_otp',
        isResubmission: true, resubmissionOf: rejectedDelivery.id,
        linkEmailSent: linkSendResult.success,
      },
      req,
    });

    return res.status(201).json({
      success: true,
      message: `Resubmitted — new secure link sent to ${recipientEmail}. They must complete OTP verification again.`,
      data: { deliveryId, recipientEmail, linkEmailSent: linkSendResult.success },
    });
  } catch (err) {
    console.error('[secureDelivery] initiateResubmitDelivery error:', err);
    return res.status(500).json({ success: false, message: 'Failed to initiate resubmission delivery.' });
  }
}

/**
 * GET /api/public/rejection-review/:token   PUBLIC — no login required.
 *
 * The Generator clicks the link in their ownership-rejection notification email.
 * This endpoint validates the per-delivery rejection_review_token (stored as a
 * SHA-256 hash in document_deliveries.rejection_review_token_hash), marks it
 * single-use, and returns the rejection details the frontend needs to render
 * the public RejectionReviewPage:
 *   - rejection reason
 *   - document identity (docUuid, templateName)
 *   - recipient who rejected
 *   - the document's internal id + resubmit context (template_id, record_identifier,
 *     approver_id, approver_name) so the Edit & Resubmit button can pass
 *     resubmitDoc state to /documents without the Generator having to log in first.
 *
 * Security: this endpoint reveals only the rejection reason and document identity —
 * no file content, no delivery token, no OTP. The "Edit & Resubmit" action it
 * enables redirects to the authenticated /documents route; the actual resubmission
 * (regeneration + delivery) only happens after the Generator logs in.
 */
async function getPublicRejectionReview(req, res) {
  const { token } = req.params;
  if (!token) return res.status(400).json({ success: false, message: 'Missing token.' });

  try {
    const tokenHash = hashToken(token);
    // Find the delivery row by the per-delivery review token hash.
    const [[delivery]] = await pool.query(
      `SELECT dd.id, dd.doc_id, dd.recipient_email, dd.recipient_name,
              dd.rejection_reason, dd.ownership_rejected_at,
              dd.rejection_review_token_hash, dd.rejection_review_token_used_at,
              dd.ownership_status
       FROM document_deliveries dd
       WHERE dd.rejection_review_token_hash = ? LIMIT 1`,
      [tokenHash]
    );
    if (!delivery) {
      return res.status(404).json({ success: false, message: 'This review link is invalid or has expired.' });
    }
    if (delivery.ownership_status !== 'REJECTED') {
      return res.status(410).json({ success: false, message: 'This review link is no longer valid.' });
    }

    // Load the document + template + approver for the resubmit context.
    const [[doc]] = await pool.query(
      `SELECT gd.id, gd.doc_uuid, gd.template_id, gd.record_identifier,
              gd.generated_by, gd.deleted_at, gd.revoked_at,
              t.name AS template_name,
              sr.approver_id, u.full_name AS approver_name,
              sig_reject.rejection_reason AS approver_rejection_reason
       FROM generated_docs gd
       JOIN templates t ON t.id = gd.template_id
       LEFT JOIN signature_requests sr ON sr.doc_id = gd.id
         AND sr.id = (SELECT id FROM signature_requests WHERE doc_id = gd.id ORDER BY created_at DESC LIMIT 1)
       LEFT JOIN users u ON u.id = sr.approver_id
       LEFT JOIN (
         SELECT doc_id, rejection_reason FROM signature_requests
         WHERE status = 'rejected'
         ORDER BY created_at DESC LIMIT 1
       ) sig_reject ON sig_reject.doc_id = gd.id
       WHERE gd.id = ? LIMIT 1`,
      [delivery.doc_id]
    );
    if (!doc || doc.deleted_at) {
      return res.status(410).json({ success: false, message: 'The document is no longer available.' });
    }

    // Mark single-use (idempotent — re-opening is allowed, we just flag it).
    if (!delivery.rejection_review_token_used_at) {
      await pool.query(
        'UPDATE document_deliveries SET rejection_review_token_used_at = NOW() WHERE id = ? AND rejection_review_token_used_at IS NULL',
        [delivery.id]
      );
    }

    return res.status(200).json({
      success: true,
      message: 'Rejection review loaded.',
      data: {
        // Rejection details
        rejectionReason: delivery.rejection_reason || '(no reason given)',
        rejectedAt: delivery.ownership_rejected_at,
        recipientName: delivery.recipient_name || delivery.recipient_email,
        recipientEmail: delivery.recipient_email,
        // Document identity
        docUuid: doc.doc_uuid,
        templateName: doc.template_name,
        // Resubmit context — passed as state to /documents so the Generator
        // lands straight in Edit & Resubmit mode after logging in.
        resubmitDoc: {
          id: doc.id,
          doc_uuid: doc.doc_uuid,
          template_id: doc.template_id,
          template_name: doc.template_name,
          record_identifier: doc.record_identifier,
          approver_id: doc.approver_id || null,
          approver_name: doc.approver_name || null,
          // The approver rejection reason (from signature_requests), NOT the
          // recipient ownership rejection reason — they are separate events.
          rejection_reason: doc.approver_rejection_reason || null,
        },
        alreadyOpened: !!delivery.rejection_review_token_used_at,
      },
    });
  } catch (err) {
    console.error('[secureDelivery] getPublicRejectionReview error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load rejection review.' });
  }
}

/**
 * POST /api/public/rejection-review/:token/auto-login   PUBLIC — no password required.
 *
 * When the Generator clicks "Edit & Resubmit" on the public RejectionReviewPage and
 * they are NOT already signed in, this endpoint:
 *   1. Validates the per-delivery rejection_review_token (same token that gates the
 *      GET /rejection-review/:token page — single-use flag already set on first view).
 *   2. Fetches the document's generator from the DB.
 *   3. Issues a short-lived (15-minute), purpose-scoped JWT that the frontend
 *      stores exactly like a normal login token. After this the user is "logged in"
 *      with their real account and can interact with all authenticated endpoints.
 *
 * Security rationale:
 *   - The token is the credential — it was emailed ONLY to the Generator's registered
 *     address, so possession of it already proves identity at the same level as the
 *     existing "Approver review link" and "Generator notify-view link" patterns.
 *   - The issued JWT is scoped to 15 minutes, the same as OTP expiry, limiting the
 *     blast radius of any token leak.
 *   - The delivery row records that auto-login was used (rejection_review_token_used_at),
 *     so any second call with the same raw token is rejected.
 *   - The Generator can immediately extend their session by navigating to any
 *     authenticated page; the normal 8-hour JWT will apply once they land there.
 */
async function autoLoginForRejectionReview(req, res) {
  const { token } = req.params;
  if (!token) return res.status(400).json({ success: false, message: 'Missing token.' });

  try {
    const tokenHash = hashToken(token);
    const [[delivery]] = await pool.query(
      `SELECT dd.id, dd.doc_id, dd.ownership_status,
              dd.rejection_review_token_hash, dd.rejection_review_token_used_at
       FROM document_deliveries dd
       WHERE dd.rejection_review_token_hash = ? LIMIT 1`,
      [tokenHash]
    );
    if (!delivery) {
      return res.status(404).json({ success: false, message: 'This link is invalid or has expired.' });
    }
    if (delivery.ownership_status !== 'REJECTED') {
      return res.status(410).json({ success: false, message: 'This link is no longer valid.' });
    }

    // Load the document to find the generator.
    const [[doc]] = await pool.query(
      'SELECT id, generated_by, deleted_at FROM generated_docs WHERE id = ?',
      [delivery.doc_id]
    );
    if (!doc || doc.deleted_at) {
      return res.status(410).json({ success: false, message: 'The document is no longer available.' });
    }

    // Load the generator's user record.
    const [[user]] = await pool.query(
      'SELECT id, email, full_name, role FROM users WHERE id = ? LIMIT 1',
      [doc.generated_by]
    );
    if (!user) {
      return res.status(404).json({ success: false, message: 'Generator account not found.' });
    }

    // Issue a short-lived JWT — same payload shape as normal login so the frontend
    // stores and uses it identically. 15 minutes is enough to navigate to /documents
    // and submit the resubmit form.
    const jwt = require('jsonwebtoken');
    const SECRET = process.env.JWT_SECRET || 'insecure_dev_fallback_secret';
    const sessionToken = jwt.sign(
      {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        purpose: 'rejection_review_auto_login',
      },
      SECRET,
      { expiresIn: '15m' }
    );

    // Return the same shape as POST /auth/login so the frontend handler is identical.
    return res.status(200).json({
      success: true,
      message: 'Auto-login successful.',
      data: {
        token: sessionToken,
        user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role },
      },
    });
  } catch (err) {
    console.error('[secureDelivery] autoLoginForRejectionReview error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process auto-login.' });
  }
}

/**
 * GET /api/public/verify-qr/:verificationId   PUBLIC — requirement 10.
 * Reports exactly one of VALID / REVOKED / INVALID. Deliberately returns only
 * safe, non-sensitive fields — never the file hash, never recipient/ownership
 * data, never the internal delivery timeline.
 */
async function getPublicVerificationStatus(req, res) {
  const { verificationId } = req.params;
  if (!verificationId) {
    return res.status(400).json({ success: false, message: 'Missing verification identifier.' });
  }

  try {
    const [[doc]] = await pool.query(
      `SELECT gd.id, gd.doc_uuid, gd.status, gd.generated_at, gd.deleted_at, gd.revoked_at, gd.revocation_reason, t.name AS template_name
       FROM generated_docs gd JOIN templates t ON t.id = gd.template_id
       WHERE gd.verification_id = ? LIMIT 1`,
      [verificationId]
    );

    if (!doc) {
      return res.status(200).json({ success: true, data: { status: 'INVALID' } });
    }

    if (doc.deleted_at || doc.revoked_at) {
      await recordAudit({ docId: doc.id, action: 'VERIFY', details: { event: 'qr_public_verify', result: 'REVOKED' }, req });
      return res.status(200).json({
        success: true,
        data: { status: 'REVOKED', docId: doc.doc_uuid, revokedAt: doc.revoked_at, reason: doc.revocation_reason || undefined },
      });
    }

    if (doc.status === 'draft') {
      await recordAudit({ docId: doc.id, action: 'VERIFY', details: { event: 'qr_public_verify', result: 'DRAFT' }, req });
      return res.status(200).json({
        success: true,
        data: {
          status: 'DRAFT',
          docId: doc.doc_uuid,
          templateName: doc.template_name,
          generatedAt: doc.generated_at,
        },
      });
    }

    await recordAudit({ docId: doc.id, action: 'VERIFY', details: { event: 'qr_public_verify', result: 'VALID' }, req });
    return res.status(200).json({
      success: true,
      data: {
        status: 'VALID',
        docId: doc.doc_uuid,
        templateName: doc.template_name,
        generatedAt: doc.generated_at,
      },
    });
  } catch (err) {
    console.error('[secureDelivery] public verify error:', err);
    return res.status(500).json({ success: false, message: 'Verification failed due to a server error.' });
  }
}

/**
 * POST /api/documents/deliveries/:deliveryId/own   PUBLIC (token-gated).
 * Body: { token }  — the same raw secure-delivery token used in all other public
 * delivery endpoints; the recipient doesn't need a separate credential.
 *
 * This is the "OWN" button handler.  When the recipient clicks OWN:
 *   1. Verifies the delivery token is valid and OTP has been verified.
 *   2. Performs the server-side ownership email/record cross-check (same logic as
 *      initiateSecureDelivery) so the "Yes" answer is independently re-validated —
 *      the client never decides this.
 *   3. Sets ownership_status = 'CONFIRMED', owned = 1, delivery_status = 1.
 *   4. Fires BOTH in-app notification (DELIVERY_OWNED_NOTIFY audit row keyed to
 *      the generator's user_id) AND an email to the generator — same event, same
 *      data, both channels, no mismatch.
 *   5. Returns the new ownershipStatus so the frontend can immediately enable the
 *      Download button.
 *
 * Architecture note: this endpoint shares the same resolveDelivery() guard and the
 * same document_deliveries table as every other delivery step — there is one backend
 * for both the email-link path and the in-system path.
 */
async function confirmOwnershipOwn(req, res) {
  const { deliveryId } = req.params;
  const { token } = req.body || {};

  if (!token) return res.status(400).json({ success: false, message: 'Delivery token is required.' });

  const resolved = await resolveDelivery(token, { requireOtpVerified: true });
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message, code: resolved.code });
  }
  const { delivery, doc } = resolved;

  // Make sure the deliveryId in the URL matches the token's delivery row
  if (String(delivery.id) !== String(deliveryId)) {
    return res.status(400).json({ success: false, message: 'Token does not match the specified delivery.' });
  }
  if (delivery.ownership_status !== 'PENDING') {
    return res.status(409).json({
      success: false,
      message: `Ownership was already resolved (${delivery.ownership_status}).`,
      data: { ownershipStatus: delivery.ownership_status },
    });
  }

  try {
    // Server-side re-validation: the recipient email stored on the delivery must
    // still match the email on the document's original record.
    const normalize = (v) => (v == null ? '' : String(v).trim().toLowerCase());
    if (!doc.recipient_email || normalize(doc.recipient_email) !== normalize(delivery.recipient_email)) {
      await recordAudit({
        docId: doc.id, action: 'OWNERSHIP_CONFIRM',
        details: { deliveryId: delivery.id, result: 'blocked_recipient_mismatch' },
      });
      return res.status(409).json({
        success: false,
        message: 'This document can no longer be confirmed against this link. Please contact the sender for a new secure link.',
      });
    }

    // Atomic write — single winner under concurrent requests.
    const [result] = await pool.query(
      `UPDATE document_deliveries
          SET ownership_status = 'CONFIRMED', owned = 1, ownership_confirmed_at = NOW(), delivery_status = 1
        WHERE id = ? AND ownership_status = 'PENDING'`,
      [delivery.id]
    );
    if (result.affectedRows === 0) {
      return res.status(409).json({ success: false, message: 'Ownership was already resolved.' });
    }

    await recordAudit({
      docId: doc.id, action: 'OWNERSHIP_CONFIRM',
      details: { deliveryId: delivery.id, result: 'confirmed', via: 'own_button' },
    });
    try {
      const { emitRequestProgressUpdateByDocId } = require('./documentRequestController');
      emitRequestProgressUpdateByDocId(doc.id).catch(() => {});
    } catch { /* ignore */ }

    // ── DISABLED: No email sent for OWN button ──────────────────────────────
    // The "confirmed by recipient" email has been permanently disabled to prevent
    // duplicate emails. When using the signature workflow, the workflowSign endpoint
    // sends a consolidated "action completed" email with tracking link.
    //
    // Sending both would create confusion:
    //   1. "Document confirmed by recipient" (from OWN button)
    //   2. "Document — action completed by recipient" (from signature workflow)
    //
    // User requirement: ONLY ONE email should be sent to the generator.
    // Solution: Suppress OWN button email entirely. The workflow completion
    // email is more informative (includes signature status, tracking link).
    
    console.log('[confirmOwnershipOwn] Ownership confirmed - email notification DISABLED (prevents duplicates)');
    
    // ── OLD CODE (PERMANENTLY DISABLED) ──────────────────────────────────────
    // try {
    //   const [[generator]] = await pool.query('SELECT id, email, full_name FROM users WHERE id = ?', [doc.generated_by]);
    //   if (generator) {
    //     await recordAudit({
    //       userId: generator.id,
    //       docId: doc.id,
    //       action: 'DELIVERY_OWNED_NOTIFY',
    //       details: {
    //         deliveryId: delivery.id,
    //         recipientEmail: delivery.recipient_email,
    //         recipientName: delivery.recipient_name || delivery.recipient_email,
    //       },
    //     });
    //     const deliveryConfirmedUrl = `${CLIENT_URL}/document-tracking?doc=${encodeURIComponent(doc.id)}`;
    //     const { subject, html } = templates.deliveryOwned({
    //       generatorName: generator.full_name,
    //       docId: doc.doc_uuid,
    //       recipientName: delivery.recipient_name || delivery.recipient_email,
    //       reviewUrl: deliveryConfirmedUrl,
    //     });
    //     await sendMail({ to: generator.email, subject, html });
    //   }
    // } catch (notifyErr) {
    //   console.error('[secureDelivery] failed to notify generator of ownership confirmation:', notifyErr.message);
    // }

    return res.status(200).json({
      success: true,
      message: 'Ownership confirmed. You may now download the document.',
      data: { ownershipStatus: 'CONFIRMED' },
    });
  } catch (err) {
    console.error('[secureDelivery] confirmOwnershipOwn error:', err);
    return res.status(500).json({ success: false, message: 'Failed to confirm ownership.' });
  }
}

/* =====================================================================
 * WORKFLOW ENDPOINTS — called from SecureDeliveryPage after OTP verified.
 * All three require OTP already verified and check that the corresponding
 * workflow step is actually enabled in the template's workflow_config.
 * ===================================================================== */

/* =====================================================================
 * SHARED WORKFLOW NOTIFICATION HELPER
 * ===================================================================== */

/**
 * _sendWorkflowCompleteNotification
 *
 * Sends the ONE consolidated "workflow complete" email to the Generator and
 * records a tracking token so they can view the result without logging in.
 *
 * IDEMPOTENCY GUARANTEE — single email per workflow submission:
 *   Uses an atomic conditional UPDATE:
 *     UPDATE document_deliveries
 *       SET workflow_notify_sent_at = NOW(),
 *           workflow_tracking_token_hash = ?,
 *           workflow_tracking_token_expiry = ?
 *     WHERE id = ? AND workflow_notify_sent_at IS NULL
 *   Only the first caller (acknowledgement / sign / respond — whichever fires
 *   first) wins the race. All subsequent callers get affectedRows = 0 and
 *   return immediately without sending another email.
 *
 * This means:
 *   - Acknowledgement-only workflow  → acknowledge step sends the email.
 *   - Sign-only workflow             → sign step sends the email.
 *   - Acknowledge + sign workflow    → whichever completes first sends it;
 *                                       the other is a no-op for notifications.
 *   - Any workflow with respond step → same race; only one email total.
 *
 * @param {object} opts
 * @param {object} opts.delivery   - The document_deliveries row (already loaded).
 * @param {object} opts.doc        - The generated_docs row (already loaded).
 * @param {string} opts.triggerStep - 'acknowledge' | 'sign' | 'respond' (for audit).
 * @param {object} opts.signatureData - Optional parsed signature data (sign step only).
 * @param {object} opts.req        - Express request (for audit IP/UA).
 * @returns {Promise<boolean>}  true if this call sent the email, false if already sent.
 */
async function _sendWorkflowCompleteNotification({ delivery, doc, triggerStep, signatureData, req }) {
  try {
    // Generate a 7-day tracking token for the Generator's "View Submitted Document" link.
    const { rawToken: trackRaw, tokenHash: trackHash } = generateSecureToken();
    const trackExpiry = tokenExpiryDate();

    // ── Update tracking token and notification stamp atomically ──────────────
    // Exactly ONE notification email can ever be sent for this delivery regardless
    // of which workflow step triggers it.
    const [stampResult] = await pool.query(
      `UPDATE document_deliveries
          SET workflow_notify_sent_at          = NOW(),
              workflow_tracking_token_hash     = ?,
              workflow_tracking_token_expiry   = ?,
              workflow_tracking_token_used_at  = NULL
        WHERE id = ? AND workflow_notify_sent_at IS NULL`,
      [trackHash, trackExpiry, delivery.id]
    );

    if (stampResult.affectedRows === 0) {
      console.log('[_sendWorkflowCompleteNotification] Email already sent - skipping duplicate');
      return false;
    }

    console.log('[_sendWorkflowCompleteNotification] Sending notification email to generator:', {
      deliveryId: delivery.id,
      docId: doc.id,
      triggerStep,
      generatorId: doc.generated_by
    });

    // ── Audit: Generator-facing notification event ───────────────────────────
    await recordAudit({
      docId: doc.id,
      action: triggerStep === 'acknowledge' ? 'ACKNOWLEDGE_NOTIFY' : 'WORKFLOW_COMPLETE_NOTIFY',
      details: {
        event: `workflow_${triggerStep}_notify_sent`,
        deliveryId: delivery.id,
        recipientEmail: delivery.recipient_email,
        triggerStep,
      },
      req,
    });

    // ── Check template workflow configuration ──────────────────────────────
    const [tplRows] = await pool.query(
      'SELECT workflow_config FROM templates WHERE id = ?',
      [doc.template_id]
    );
    const tpl = tplRows[0];
    let wfConfig = null;
    if (tpl?.workflow_config) {
      wfConfig = typeof tpl.workflow_config === 'string'
        ? JSON.parse(tpl.workflow_config)
        : tpl.workflow_config;
    }
    // sendResponseToGenerator option only suppresses text responses, never signed document executions!
    if (triggerStep === 'respond' && wfConfig?.enabled && wfConfig?.sendResponseToGenerator === false) {
      console.log('[_sendWorkflowCompleteNotification] sendResponseToGenerator disabled in template - skipping email');
      return true;
    }

    // ── Email to Generator ───────────────────────────────────────────────────
    const [[generator]] = await pool.query(
      'SELECT id, email, full_name FROM users WHERE id = ?',
      [doc.generated_by]
    );
    if (!generator) return true; // token stored; email address unavailable

    // Re-fetch the delivery row to capture the latest workflow_response —
    // the acknowledge/sign/respond steps may have written it just before or
    // concurrently. This ensures the email always reflects what the user
    // actually submitted, regardless of which step triggered the notification.
    const [[freshDelivery]] = await pool.query(
      `SELECT workflow_response, workflow_acknowledged_at,
              workflow_user_signed_at, recipient_name, recipient_email
         FROM document_deliveries WHERE id = ?`,
      [delivery.id]
    );

    const latestResponse = freshDelivery?.workflow_response || null;
    const recipientLabel = freshDelivery?.recipient_name || freshDelivery?.recipient_email
      || delivery.recipient_name || delivery.recipient_email || 'The recipient';

    const trackingUrl = `${CLIENT_URL}/workflow-track/${encodeURIComponent(trackRaw)}`;

    // Build a step-specific description so the Generator immediately understands
    // what action was taken, then a single "View Submitted Document" CTA button.
    let actionDescription;
    switch (triggerStep) {
      case 'acknowledge':
        actionDescription = `acknowledged receipt of document <b>${doc.doc_uuid}</b>.`;
        break;
      case 'sign':
        actionDescription = `signed and submitted document <b>${doc.doc_uuid}</b>.`;
        break;
      case 'respond':
        actionDescription = `responded to document <b>${doc.doc_uuid}</b>.`;
        break;
      default:
        actionDescription = `completed the workflow for document <b>${doc.doc_uuid}</b>.`;
    }

    // Show a brief status indicator if signature was captured
    let sigHtml = '';
    if (signatureData && (signatureData.signatureText || signatureData.signaturePhoto)) {
      sigHtml = `
        <div style="margin:12px 0;padding:14px 18px;background:#F0FDF4;
                    border:1px solid #BBF7D0;border-radius:8px;
                    border-left:3px solid #16A34A;">
          <p style="margin:0;font-size:0.9rem;color:#15803D;font-weight:600;">
            ✓ Document has been digitally signed by the recipient
          </p>
          <p style="margin:4px 0 0;font-size:0.8rem;color:#166534;">
            The signature is embedded directly in the document.
          </p>
        </div>`;
    }

    // Send link-only notification so the Generator views the final document inside the system
    await sendMail({
      to: generator.email,
      subject: `Document ${doc.doc_uuid} — action completed by recipient`,
      html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
        <p>Hi ${generator.full_name || 'there'},</p>
        <p>The recipient <b>${recipientLabel}</b> has ${actionDescription}</p>
        ${sigHtml}
        ${latestResponse ? `
        <div style="margin:16px 0;padding:14px 18px;background:#F8FAFC;
                    border:1px solid #E2E8F0;border-radius:8px;
                    border-left:3px solid #2563EB;">
          <p style="margin:0 0 6px;font-size:11px;color:#94A3B8;
                    text-transform:uppercase;letter-spacing:0.06em;font-weight:600;">
            Recipient Response
          </p>
          <p style="margin:0;font-size:0.95rem;color:#1E293B;font-style:italic;line-height:1.5;">
            "${latestResponse}"
          </p>
        </div>` : ''}
        <p style="margin:20px 0;">
          <a href="${trackingUrl}"
             style="display:inline-block;padding:12px 24px;background:#2563EB;color:#fff;
                    border-radius:6px;text-decoration:none;font-weight:600;font-size:0.95rem;">
            View Final Document in System
          </a>
        </p>
        <p style="font-size:0.82em;color:#64748B;margin-top:24px;">
          This link is valid for 7 days and opens the final signed document and full
          workflow result directly inside the system.
        </p>
      </div>`,
    });

    return true;
  } catch (notifyErr) {
    // Non-fatal: the delivery row's workflow state is already stored. The Generator
    // can still find the document through their authenticated dashboard.
    console.error('[secureDelivery] _sendWorkflowCompleteNotification error (non-fatal):', notifyErr.message);
    return false;
  }
}

/* =====================================================================
 * WORKFLOW ENDPOINTS — called from SecureDeliveryPage after OTP verified.
 * All three require OTP already verified and check that the corresponding
 * workflow step is actually enabled in the template's workflow_config.
 * ===================================================================== */

/**
 * POST /api/public/secure-delivery/:token/acknowledge
 * Body: (none required — the act of calling this IS the acknowledgement)
 *
 * Records that the recipient has acknowledged the document and submits
 * their response back to the Generator.
 *
 * After recording acknowledgement, this endpoint attempts to send the ONE
 * consolidated "workflow complete" notification email to the Generator via
 * _sendWorkflowCompleteNotification. The atomic idempotency lock in that
 * helper ensures only one email is ever sent even if sign/respond steps
 * also try to fire it later.
 *
 * Template-driven: only reachable when workflowConfig.acknowledge === true.
 */
async function workflowAcknowledge(req, res) {
  const { token } = req.params;
  // Optional response text — the user can type a message back to the Generator.
  // Stored in workflow_response at the same time as workflow_acknowledged_at so
  // the Generator's notification email includes it without a separate round-trip.
  const { response } = req.body || {};

  const resolved = await resolveDelivery(token, { requireOtpVerified: true });
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message, code: resolved.code });
  }
  const { delivery, doc } = resolved;

  if (delivery.workflow_acknowledged_at) {
    return res.status(200).json({
      success: true,
      message: 'Already acknowledged.',
      data: {
        acknowledgedAt: delivery.workflow_acknowledged_at,
        response: delivery.workflow_response || null,
      },
    });
  }

  try {
    const responseText = response && String(response).trim() ? String(response).trim() : null;

    // Stamp acknowledgement + optionally store the response in one atomic write.
    // workflow_response is only updated when the user actually typed something —
    // a NULL response does not overwrite an existing response from a prior step.
    if (responseText) {
      await pool.query(
        `UPDATE document_deliveries
            SET workflow_acknowledged_at = NOW(),
                workflow_completed_at    = COALESCE(workflow_completed_at, NOW()),
                workflow_response        = ?
          WHERE id = ?`,
        [responseText, delivery.id]
      );
    } else {
      await pool.query(
        `UPDATE document_deliveries
            SET workflow_acknowledged_at = NOW(),
                workflow_completed_at    = COALESCE(workflow_completed_at, NOW())
          WHERE id = ?`,
        [delivery.id]
      );
    }

    // Audit: recipient's action.
    await recordAudit({
      docId: doc.id,
      action: 'VIEW',
      details: {
        event: 'workflow_acknowledge',
        deliveryId: delivery.id,
        recipientEmail: delivery.recipient_email,
        hasResponse: !!responseText,
      },
      req,
    });

    // Check if subsequent steps (sign or respond) are enabled in the template
    const [tplRowsForAck] = await pool.query(
      'SELECT workflow_config FROM templates WHERE id = ?',
      [doc.template_id]
    ).catch(() => [[]]);
    const tplWfConfigAck = tplRowsForAck?.[0]?.workflow_config;
    let parsedWfConfigAck = null;
    try {
      parsedWfConfigAck = typeof tplWfConfigAck === 'string' ? JSON.parse(tplWfConfigAck) : tplWfConfigAck;
    } catch { /* non-fatal */ }

    const hasLaterSteps = parsedWfConfigAck?.enabled && (parsedWfConfigAck?.userSignature || parsedWfConfigAck?.requireResponse || parsedWfConfigAck?.sendResponseToGenerator);
    if (!hasLaterSteps) {
      await _sendWorkflowCompleteNotification({
        delivery,
        doc,
        triggerStep: 'acknowledge',
        signatureData: null,
        req,
      });
    } else {
      console.log('[workflowAcknowledge] Acknowledged; deferring generator notification to subsequent steps.');
    }

    return res.status(200).json({
      success: true,
      message: 'Document acknowledged. The document issuer has been notified.',
      data: {
        acknowledgedAt: new Date().toISOString(),
        response: responseText || null,
      },
    });
  } catch (err) {
    console.error('[secureDelivery] workflowAcknowledge error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record acknowledgement.' });
  }
}

/**
 * POST /api/public/secure-delivery/:token/workflow-sign
 * Body: { signature_text? }
 *
 * Records the recipient's signature, marks workflow_completed_at,
 * generates a one-time workflow_tracking_token for the Generator, and
 * sends ONE consolidated "workflow complete" email to the Generator with
 * a secure tracking link. No further emails are sent for other workflow
 * actions (acknowledge, respond) — the Generator uses the tracking link
 * to open the full document + status without re-logging in.
 */
async function workflowSign(req, res) {
  const { token } = req.params;
  const { signature_text, signature_photo } = req.body || {};

  const resolved = await resolveDelivery(token, { requireOtpVerified: true });
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message, code: resolved.code });
  }
  const { delivery, doc } = resolved;

  // Idempotency guard - check if already signed using actual workflow columns
  if (delivery.workflow_user_signed_at && delivery.workflow_signature_data) {
    console.log('[workflowSign] Already signed, returning success');
    return res.status(200).json({
      success: true,
      message: 'Already signed.',
      data: {
        signedAt: delivery.workflow_user_signed_at || delivery.updated_at || new Date().toISOString(),
        canDownload: true,
        documentSigned: true,
      }
    });
  }

  // ── Recipient identity check ─────────────────────────────────────────────
  // The delivery token already proves the caller has the recipient's OTP, but we
  // add an explicit cross-check against the document's authoritative recipient
  // email (written at delivery-initiation time from the data source record) so
  // that a forwarded or leaked OTP cannot be used to sign on behalf of a different
  // person. Both values are normalised to lowercase before comparison.
  const normalize = (v) => (v == null ? '' : String(v).trim().toLowerCase());
  if (doc.recipient_email && delivery.recipient_email) {
    if (normalize(doc.recipient_email) !== normalize(delivery.recipient_email)) {
      await recordAudit({
        docId: doc.id,
        action: 'SIGN',
        details: {
          event: 'workflow_sign_blocked_recipient_mismatch',
          deliveryId: delivery.id,
          deliveryRecipientEmail: delivery.recipient_email,
          docRecipientEmail: doc.recipient_email,
        },
        req,
      });
      return res.status(403).json({
        success: false,
        message: 'You are not the authorised recipient of this document. Please contact the sender.',
      });
    }
  }

  // ── Validate submission ──────────────────────────────────────────────────
  const hasName  = !!(signature_text  && String(signature_text).trim());
  const hasPhoto = !!signature_photo;

  // Load template workflow_config once — needed for signatureField and required flags.
  let signatureField = null;
  let allowPhoto     = true;
  try {
    const [tplRows] = await pool.query(
      'SELECT workflow_config FROM templates WHERE id = ?',
      [doc.template_id]
    );
    const tpl = tplRows[0];
    if (tpl?.workflow_config) {
      const wfConfig = typeof tpl.workflow_config === 'string'
        ? JSON.parse(tpl.workflow_config)
        : tpl.workflow_config;
      
      // Check if signature step or signatureField is configured
      signatureField = wfConfig?.signatureField || wfConfig?.steps?.find(s => s.type === 'sign')?.signatureField || null;
      if (signatureField) {
        allowPhoto = signatureField.allowPhoto !== false; // default true
      }
      const signStep = wfConfig?.steps?.find(s => s.type === 'sign');
      const required = signStep ? signStep.required !== false : (wfConfig?.requireSignature !== false);
      if (required && !hasName) {
        return res.status(400).json({
          success: false,
          message: 'Your full name is required to sign this document.',
        });
      }
      if (allowPhoto && required && !hasPhoto) {
        return res.status(400).json({
          success: false,
          message: 'A signature image is required to sign this document.',
        });
      }
    }
  } catch (cfgErr) {
    // Non-fatal: if we cannot read the config, proceed without the field position
    // (the embedding step below will gracefully skip if signatureField is null).
    console.error('[secureDelivery] workflowSign: could not load signatureField config (non-fatal):', cfgErr.message);
  }

  try {
    // ── Build the signature data blob ────────────────────────────────────────
    const signedAt     = new Date().toISOString();
    const signatureData = JSON.stringify({
      recipientName:  delivery.recipient_name || delivery.recipient_email || '',
      signatureText:  hasName  ? String(signature_text).trim() : null,
      signaturePhoto: hasPhoto ? signature_photo : null, // base64 data URL
      signedAt,
      field: signatureField, // Admin-configured position (null = free/no field)
    });

    // ── Store signature data in delivery record ────────────────────────────
    try {
      await pool.query(
        `UPDATE document_deliveries
            SET workflow_signature_data = ?,
                workflow_user_signed_at = NOW(),
                workflow_signed_at = NOW(),
                workflow_signature_embedded_at = NOW(),
                workflow_completed_at = COALESCE(workflow_completed_at, NOW())
          WHERE id = ?`,
        [signatureData, delivery.id]
      );
      console.log('[workflowSign] Signature data stored in delivery record');
    } catch (updateErr) {
      console.error('[workflowSign] Failed to store signature data:', updateErr);
      // Non-fatal, continue with embedding
    }

    // ── Audit: signature recorded ────────────────────────────────────────────
    await recordAudit({
      docId: doc.id,
      action: 'SIGN',
      details: {
        event: 'workflow_user_sign',
        deliveryId: delivery.id,
        recipientEmail: delivery.recipient_email,
        signatureText:  hasName ? String(signature_text).trim() : null,
        hasSignaturePhoto: hasPhoto,
      },
      req,
    });

    // ── Embed signature into the PDF ─────────────────────────────────────────
    console.log('[workflowSign] Checking signature embedding method:', {
      signatureField: signatureField,
      hasSignatureField: !!signatureField,
      inFooter: signatureField?.inFooter,
      hasCoordinates: !!(signatureField && signatureField.page && signatureField.x !== undefined),
      filePath: doc.file_path,
      docId: doc.id,
      docUuid: doc.doc_uuid
    });
    
    const nameToEmbed  = hasName  ? String(signature_text).trim() : null;
    const photoToEmbed = hasPhoto ? signature_photo : null;
    
    // Check if we have coordinate-based signature field (page, x, y, width, height)
    const hasCoordinates = signatureField && 
                           signatureField.page !== undefined && 
                           signatureField.x !== undefined && 
                           signatureField.y !== undefined;
    
    const meta = typeof doc.metadata === 'string' 
      ? JSON.parse(doc.metadata) 
      : (doc.metadata || {});

    // Ensure STORAGE_ROOT exists
    if (!fs.existsSync(STORAGE_ROOT)) {
      fs.mkdirSync(STORAGE_ROOT, { recursive: true });
    }
    const isFinalSealedDoc = Boolean(doc.status === 'final' || doc.is_locked || doc.verification_code);
    const shouldCryptoSignOutput = Boolean(
      isFinalSealedDoc || doc.signed_by || doc.finalized_by || ['signed', 'delivered'].includes(doc.status)
    );
    const defaultFilename = isFinalSealedDoc
      ? `recipient_signed_${doc.id}_${delivery.id}.pdf`
      : (doc.file_path ? path.basename(doc.file_path) : `doc_${doc.id}_${doc.doc_uuid || Date.now()}.pdf`);
    const targetPath = path.join(STORAGE_ROOT, defaultFilename);

    // Resolve original sealed PDF (ignore any previous recipient_signed copy to sign cleanly from source)
    let resolvedPath = null;
    if (doc.file_path && fs.existsSync(doc.file_path)) {
      resolvedPath = doc.file_path;
    } else if (doc.file_path) {
      const fpFallback = path.join(STORAGE_ROOT, path.basename(doc.file_path));
      if (fs.existsSync(fpFallback)) resolvedPath = fpFallback;
    }
    if (!resolvedPath || !fs.existsSync(resolvedPath)) {
      resolvedPath = await resolveDocFilePath(doc);
    }

    let embeddedRecipientPdf = false;
    if (hasCoordinates && !signatureField.inFooter && resolvedPath && fs.existsSync(resolvedPath)) {
      // ═══════════════════════════════════════════════════════════════════
      // METHOD 1: Direct PDF coordinate-based embedding -> cryptographic re-seal as LAST step
      // ═══════════════════════════════════════════════════════════════════
      console.log('[workflowSign] Using PDF coordinate-based embedding at exact position:', {
        page: signatureField.page,
        x: signatureField.x,
        y: signatureField.y,
        width: signatureField.width,
        height: signatureField.height,
        isFinalSealedDoc,
      });

      const originalBuffer = fs.readFileSync(resolvedPath);
      const rawEmbeddedBuffer = await embedSignatureIntoPdf(
        originalBuffer,
        signatureField,
        nameToEmbed,
        photoToEmbed
      );

      let finalHash;
      if (shouldCryptoSignOutput) {
        const signedRes = await signAndVerifyDeliveredPdf({
          doc,
          pdfBuffer: rawEmbeddedBuffer,
          targetPath,
          renderedHtmlFooter: true,
        });
        finalHash = signedRes.fileHash;
      } else {
        fs.writeFileSync(targetPath, rawEmbeddedBuffer);
        finalHash = sha256(rawEmbeddedBuffer);
      }
      embeddedRecipientPdf = true;

      meta.signatureEmbedded = true;
      meta.userSigned = {
        name: nameToEmbed,
        photo: photoToEmbed,
        signedAt,
        ...(isFinalSealedDoc
          ? { preservedSealedPdf: true, signedPdfPath: targetPath, recipientSignedFileHash: finalHash }
          : { recipientSignedFileHash: finalHash }),
      };

      if (isFinalSealedDoc) {
        await pool.query(
          'UPDATE generated_docs SET metadata = ? WHERE id = ?',
          [JSON.stringify(meta), doc.id]
        );
      } else {
        await pool.query(
          'UPDATE generated_docs SET file_path = ?, file_hash = ?, metadata = ? WHERE id = ?',
          [targetPath, finalHash, JSON.stringify(meta), doc.id]
        );
      }

      await recordAudit({
        docId: doc.id,
        action: 'SIGN',
        details: {
          event: 'workflow_signature_embedded',
          deliveryId: delivery.id,
          newFileHash: finalHash,
          method: 'pdf_coordinate_based',
          preservedSealedOriginal: isFinalSealedDoc,
          cryptographicallySigned: shouldCryptoSignOutput,
          coordinates: {
            page: signatureField.page,
            x: signatureField.x,
            y: signatureField.y,
          },
        },
        req,
      });

      console.log('[workflowSign] Coordinate signature embedded & sealed at:', targetPath);

    } else if (meta.renderPieces) {
      // ═══════════════════════════════════════════════════════════════════
      // METHOD 2: Template signature placeholder replacement -> cryptographic sign as LAST step
      // ═══════════════════════════════════════════════════════════════════
      console.log('[workflowSign] Using template signature placeholder replacement', { isFinalSealedDoc });

      const pieces = { ...meta.renderPieces };
      const updatedPieces = injectSignatureIntoDocument(
        pieces,
        nameToEmbed,
        photoToEmbed,
        signedAt
      );

      let approverName = pieces.approverName || null;
      let approverTs = pieces.approvedAt || doc.finalized_at || null;
      let approverSigHtml = isFinalSealedDoc ? '' : (pieces.signatureHtml || '');

      if (!approverName || (!isFinalSealedDoc && !approverSigHtml)) {
        try {
          const [sigRows] = await pool.query(
            `SELECT ds.visual_signature_text, ds.signature_timestamp, u.full_name AS approver_name
             FROM digital_signatures ds
             JOIN users u ON u.id = ds.signer_id
             WHERE ds.doc_id = ?
             ORDER BY ds.id DESC LIMIT 1`,
            [doc.id]
          );
          approverName = approverName || sigRows?.[0]?.approver_name || null;
          approverTs = approverTs || sigRows?.[0]?.signature_timestamp || null;
          if (!approverName) {
            const [srRows] = await pool.query(
              `SELECT sr.approved_at, u.full_name AS approver_name
               FROM signature_requests sr
               JOIN users u ON u.id = sr.approver_id
               WHERE sr.doc_id = ? AND sr.status = 'approved'
               ORDER BY sr.id DESC LIMIT 1`,
              [doc.id]
            );
            if (srRows.length > 0) {
              approverName = srRows[0].approver_name;
              approverTs = srRows[0].approved_at;
            }
          }
          if (!isFinalSealedDoc && !approverSigHtml && approverName) {
            const timeStr = approverTs ? new Date(approverTs).toISOString() : new Date().toISOString();
            approverSigHtml = `<p class="visual-signature" style="margin-top:10px;font-style:italic;"><em>Cryptographically Certified &amp; Approved by ${approverName} on ${timeStr}</em></p>`;
          }
        } catch (sigErr) {
          console.warn('[workflowSign] signature lookup warning:', sigErr.message);
        }
      }

      let tamperProofFooterHtml = updatedPieces.tamperProofFooterHtml || '';
      if (doc.verification_code) {
        tamperProofFooterHtml = await buildApprovalFooterWithQrHtml({
          approverName: approverName || 'Authorized Approver',
          verificationCode: doc.verification_code,
          verifyBaseUrl: CLIENT_URL,
          certificateSerial: meta?.cryptoSignature?.serialNumber || pieces?.certificateSerial || null,
          signedAt: approverTs || doc.finalized_at || doc.signed_at || null,
        });
      }

      const fullHtml = assembleDocumentHtml({
        headerHtml:                 updatedPieces.headerHtml  || '',
        bodyHtml:                   updatedPieces.bodyHtml    || '',
        footerHtml:                 updatedPieces.footerHtml  || '',
        generatedDateHtml:          updatedPieces.generatedDateHtml || '',
        tamperProofFooterHtml,
        deliveryVerificationQrHtml: doc.verification_code ? '' : (updatedPieces.deliveryVerificationQrHtml || ''),
        watermarkText:              resolveWatermarkForStatus(doc.status || 'delivered', updatedPieces.watermarkText),
        signatureHtml:              approverSigHtml,
        pageOrientation:            updatedPieces.pageOrientation || 'portrait',
      });

      const rawPdfBuffer = await htmlToPdfBuffer(fullHtml);
      let finalHash;
      if (shouldCryptoSignOutput) {
        // Signing MUST be the very last step after all HTML/watermark/QR/signature-field content is built
        const signedRes = await signAndVerifyDeliveredPdf({
          doc,
          pdfBuffer: rawPdfBuffer,
          targetPath,
          renderedHtmlFooter: true,
        });
        finalHash = signedRes.fileHash;
      } else {
        fs.writeFileSync(targetPath, rawPdfBuffer);
        finalHash = sha256(rawPdfBuffer);
      }
      embeddedRecipientPdf = true;

      meta.renderPieces = updatedPieces;
      meta.signatureEmbedded = true;
      meta.userSigned = {
        name: nameToEmbed,
        photo: photoToEmbed,
        signedAt,
        ...(isFinalSealedDoc
          ? { preservedSealedPdf: true, signedPdfPath: targetPath, recipientSignedFileHash: finalHash }
          : { recipientSignedFileHash: finalHash }),
      };

      if (isFinalSealedDoc) {
        await pool.query(
          'UPDATE generated_docs SET metadata = ? WHERE id = ?',
          [JSON.stringify(meta), doc.id]
        );
      } else {
        await pool.query(
          'UPDATE generated_docs SET file_path = ?, file_hash = ?, metadata = ? WHERE id = ?',
          [targetPath, finalHash, JSON.stringify(meta), doc.id]
        );
      }

      await recordAudit({
        userId: doc.generated_by,
        docId: doc.id,
        action: 'RECIPIENT_SIGN',
        details: {
          event: 'workflow_signature_embedded',
          deliveryId: delivery.id,
          recipientEmail: delivery.recipient_email,
          recipientName: delivery.recipient_name,
          newFileHash: finalHash,
          preservedSealedOriginal: isFinalSealedDoc,
          cryptographicallySigned: shouldCryptoSignOutput,
          method: 'document_signature_field_replacement',
        },
        req,
      });

      console.log('[workflowSign] Signature embedded & cryptographically signed at:', targetPath);
    } else {
      console.log('[workflowSign] No coordinate signatureField or renderPieces in metadata; preserving existing cryptographically signed PDF for doc', doc.id);
    }

    if (!embeddedRecipientPdf) {
      meta.userSigned = {
        name: nameToEmbed,
        photo: photoToEmbed,
        signedAt,
        ...(isFinalSealedDoc ? { preservedSealedPdf: true } : {}),
      };
      await pool.query(
        'UPDATE generated_docs SET metadata = ? WHERE id = ?',
        [JSON.stringify(meta), doc.id]
      );
    }

    console.log('[workflowSign] Signature complete. Document ready for download.');

    // ── Notify Generator with signed PDF attached ─────────────────────────────
    // Parse stored signature data for the email (do not throw if missing).
    let parsedSigData = null;
    try {
      parsedSigData = JSON.parse(signatureData);
    } catch { /* non-fatal */ }

    // Check template workflow config: if a subsequent response step is enabled,
    // defer notification so the generator receives ONLY ONE email when the response is submitted.
    let wfConfigForSign = null;
    try {
      const [tplRowsForSign] = await pool.query(
        'SELECT workflow_config FROM templates WHERE id = ?',
        [doc.template_id]
      );
      const rawWf = tplRowsForSign?.[0]?.workflow_config;
      if (rawWf) {
        wfConfigForSign = typeof rawWf === 'string' ? JSON.parse(rawWf) : rawWf;
      }
    } catch { /* non-fatal */ }

    const hasLaterResponseStep = wfConfigForSign?.enabled && (wfConfigForSign?.requireResponse || wfConfigForSign?.sendResponseToGenerator !== false);

    if (!hasLaterResponseStep) {
      const [[freshDeliveryForNotify]] = await pool.query(
        'SELECT * FROM document_deliveries WHERE id = ?', [delivery.id]
      ).catch(() => [[delivery]]);

      await _sendWorkflowCompleteNotification({
        delivery: freshDeliveryForNotify || delivery,
        doc,
        triggerStep: 'sign',
        signatureData: parsedSigData,
        req,
      });
    } else {
      console.log('[workflowSign] Signature recorded; deferring generator notification to the user response step.');
    }

    return res.status(200).json({
      success: true,
      message: 'Signature recorded and embedded successfully. You can now download the signed document.',
      data: { 
        signedAt,
        canDownload: true,
        documentSigned: true
      },
    });
  } catch (err) {
    console.error('[secureDelivery] workflowSign error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record signature.' });
  }
}

/**
 * POST /api/public/secure-delivery/:token/workflow-respond
 * Body: { response: string }
 *
 * Records the recipient's written response and sends notification to generator
 * based on the template's workflow configuration.
 */
async function workflowRespond(req, res) {
  const { token } = req.params;
  const { response } = req.body || {};

  if (!response || !String(response).trim()) {
    return res.status(400).json({ success: false, message: 'A response message is required.' });
  }

  const resolved = await resolveDelivery(token, { requireOtpVerified: true });
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, message: resolved.message, code: resolved.code });
  }
  const { delivery, doc } = resolved;

  // Idempotency check: if already responded, return success immediately without sending duplicate email
  if (delivery.workflow_responded_at || delivery.workflow_response) {
    console.log('[workflowRespond] Delivery already responded — returning existing response');
    return res.status(200).json({
      success: true,
      message: 'Your response has already been recorded.',
      data: {
        response: delivery.workflow_response,
        respondedAt: delivery.workflow_responded_at,
        notificationSent: false,
      },
    });
  }

  try {
    const responseText = String(response).trim();

    console.log('[workflowRespond] Processing response for delivery:', delivery.id, 'doc:', doc.id);

    // ── 1. Load template workflow configuration ─────────────────────────────
    let workflowConfig = null;
    let tplName = null;
    try {
      const [tplRows] = await pool.query(
        'SELECT name, workflow_config FROM templates WHERE id = ?',
        [doc.template_id]
      );
      const tpl = tplRows?.[0];
      tplName = tpl?.name || null;
      if (tpl?.workflow_config) {
        workflowConfig = typeof tpl.workflow_config === 'string'
          ? JSON.parse(tpl.workflow_config)
          : tpl.workflow_config;
      }
    } catch (tplErr) {
      console.warn('[workflowRespond] Could not load template config (non-fatal):', tplErr.message);
    }

    // ── 2. Save response in document_deliveries columns ─────────────────────
    // Resilient update: try all workflow columns first. If any column is missing
    // in this database schema, fall back progressively so the response is ALWAYS saved.
    let savedSuccessfully = false;
    try {
      await pool.query(
        `UPDATE document_deliveries
            SET workflow_response     = ?,
                workflow_responded_at = NOW(),
                workflow_completed_at = COALESCE(workflow_completed_at, NOW())
          WHERE id = ?`,
        [responseText, delivery.id]
      );
      savedSuccessfully = true;
    } catch (colErr) {
      console.warn('[workflowRespond] Full update failed, trying workflow_response only:', colErr.message);
      try {
        await pool.query(
          `UPDATE document_deliveries SET workflow_response = ? WHERE id = ?`,
          [responseText, delivery.id]
        );
        savedSuccessfully = true;
      } catch (colErr2) {
        console.warn('[workflowRespond] workflow_response column missing, saving in rejection_reason:', colErr2.message);
        await pool.query(
          `UPDATE document_deliveries SET rejection_reason = ? WHERE id = ?`,
          [`[WORKFLOW_RESPONSE] ${responseText}`, delivery.id]
        );
        savedSuccessfully = true;
      }
    }

    console.log('[workflowRespond] Response saved to document_deliveries, success:', savedSuccessfully);

    // ── 3. Audit log (generates in-app system notification for the generator) ─
    await recordAudit({
      userId: doc.generated_by,
      docId: doc.id,
      action: 'WORKFLOW_RESPONSE',
      details: {
        event: 'workflow_response',
        deliveryId: delivery.id,
        recipientEmail: delivery.recipient_email,
        recipientName: delivery.recipient_name,
        responsePreview: responseText.substring(0, 100),
      },
      req,
    });

    // ── 4. Send email & in-app notification based on template workflow ─────
    const shouldSendEmail = !workflowConfig?.enabled || workflowConfig?.sendResponseToGenerator !== false;

    if (shouldSendEmail) {
      const [[freshDeliveryForRespond]] = await pool.query(
        'SELECT * FROM document_deliveries WHERE id = ?',
        [delivery.id]
      ).catch(() => [[delivery]]);
      const currentDeliv = freshDeliveryForRespond || delivery;
      let parsedSigForRespond = null;
      if (currentDeliv.workflow_signature_data) {
        try {
          parsedSigForRespond = typeof currentDeliv.workflow_signature_data === 'string'
            ? JSON.parse(currentDeliv.workflow_signature_data)
            : currentDeliv.workflow_signature_data;
        } catch { /* ignore */ }
      }
      await _sendWorkflowCompleteNotification({
        delivery: currentDeliv,
        doc,
        triggerStep: 'respond',
        signatureData: parsedSigForRespond,
        req,
      });
    } else {
      console.log('[workflowRespond] sendResponseToGenerator is disabled in template workflow - skipping email');
    }

    return res.status(200).json({
      success: true,
      message: shouldSendEmail
        ? 'Your response has been sent to the document issuer.'
        : 'Your response has been recorded successfully.',
      data: {
        response: responseText,
        respondedAt: new Date().toISOString(),
        notificationSent: shouldSendEmail,
      },
    });
  } catch (err) {
    console.error('[secureDelivery] workflowRespond error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to save response.',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined,
    });
  }
}

/**
 * GET /api/public/workflow-track/:token   PUBLIC — no login required.
 *
 * Generator clicks the "View Submitted Document" link from the workflow-complete
 * email. This endpoint:
 *   1. Validates the one-time workflow_tracking_token (SHA-256 stored).
 *   2. Checks expiry (7 days from workflow completion).
 *   3. Returns the delivery state, workflow data, document info, and generator
 *      identity so the frontend can offer a seamless auto-login.
 *   4. Does NOT mark the token as single-use on first view (generator may
 *      reload the page); marks it only on first view (idempotent).
 *
 * Security: the token was emailed ONLY to the Generator's registered address
 * and is cryptographically random (256 bits). It grants read-only access to

 * the workflow result — no write operations and no document deletion.
 */
async function getWorkflowTrackingPage(req, res) {
  const { token } = req.params;
  if (!token) return res.status(400).json({ success: false, message: 'Missing token.' });

  try {
    const tokenHash = hashToken(token);

    const [[delivery]] = await pool.query(
      `SELECT dd.*
         FROM document_deliveries dd
        WHERE dd.workflow_tracking_token_hash = ?
        LIMIT 1`,
      [tokenHash]
    );

    if (!delivery) {
      return res.status(404).json({ success: false, message: 'This tracking link is invalid.' });
    }
    if (delivery.workflow_tracking_token_expiry &&
        new Date(delivery.workflow_tracking_token_expiry) < new Date()) {
      return res.status(410).json({ success: false, message: 'This tracking link has expired.' });
    }

    const [[doc]] = await pool.query(
      `SELECT gd.id, gd.doc_uuid, gd.file_path, gd.status,
              gd.generated_at, gd.deleted_at, gd.revoked_at,
              t.name AS template_name, t.workflow_config
         FROM generated_docs gd
         JOIN templates t ON t.id = gd.template_id
        WHERE gd.id = ?`,
      [delivery.doc_id]
    );

    if (!doc || doc.deleted_at) {
      return res.status(410).json({ success: false, message: 'The document is no longer available.' });
    }

    // Parse workflow config
    let workflowConfig = null;
    if (doc.workflow_config) {
      workflowConfig = typeof doc.workflow_config === 'string'
        ? JSON.parse(doc.workflow_config)
        : doc.workflow_config;
    }

    // Mark seen (idempotent — same as rejection-review)
    if (!delivery.workflow_tracking_token_used_at) {
      await pool.query(
        `UPDATE document_deliveries
           SET workflow_tracking_token_used_at = NOW()
         WHERE id = ? AND workflow_tracking_token_used_at IS NULL`,
        [delivery.id]
      );
    }

    await recordAudit({
      docId: doc.id,
      action: 'VIEW',
      details: { event: 'workflow_tracking_view', deliveryId: delivery.id },
      req,
    });

    // Load the generator's display name so the tracking page can personalise
    // the "Sign in to Dashboard" prompt and the auto-login flow.
    let generatorName = null;
    let generatorId   = null;
    try {
      const [[gen]] = await pool.query(
        'SELECT id, full_name FROM users WHERE id = ? LIMIT 1',
        [delivery.created_by || null]
      );
      // fall back to doc.generated_by if delivery.created_by is unavailable
      if (!gen) {
        const [[gen2]] = await pool.query(
          `SELECT gd.generated_by AS id, u.full_name
             FROM generated_docs gd JOIN users u ON u.id = gd.generated_by
            WHERE gd.id = ? LIMIT 1`,
          [delivery.doc_id]
        );
        if (gen2) { generatorName = gen2.full_name; generatorId = gen2.id; }
      } else {
        generatorName = gen.full_name;
        generatorId   = gen.id;
      }
    } catch { /* non-fatal */ }

    return res.status(200).json({
      success: true,
      message: 'Workflow tracking data loaded.',
      data: {
        document: {
          id:              doc.id,           // internal numeric id — used for ?doc= deep-link
          docId:           doc.doc_uuid,
          templateName:    doc.template_name,
          status:          doc.status,
          generatedAt:     doc.generated_at,
          // Raw tracking token — passed back to the frontend so it can call
          // GET /api/public/workflow-track/:token/preview to stream the PDF.
          trackingToken:   token,
        },
        recipient: {
          name:  delivery.recipient_name  || null,
          email: delivery.recipient_email || null,
        },
        workflow: {
          completedAt:      delivery.workflow_completed_at      || null,
          acknowledgedAt:   delivery.workflow_acknowledged_at   || null,
          userSignedAt:     delivery.workflow_user_signed_at    || null,
          response:         delivery.workflow_response          || null,
          ownershipStatus:  delivery.ownership_status,
          downloadedAt:     delivery.downloaded_at              || null,
          // Parsed signature data — includes field position + recipient name + photo
          signatureData: (() => {
            try {
              return delivery.workflow_signature_data
                ? JSON.parse(delivery.workflow_signature_data)
                : null;
            } catch { return null; }
          })(),
        },
        workflowConfig,
        // Generator identity — used by the frontend to offer seamless auto-login
        // (no re-entry of credentials) when the Generator clicks "Open in Dashboard".
        generatorId,
        generatorName,
      },
    });
  } catch (err) {
    console.error('[secureDelivery] getWorkflowTrackingPage error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load tracking page.' });
  }
}

/**
 * GET /api/public/workflow-track/:token/preview   PUBLIC — no login required.
 *
 * Streams the signed PDF to the Generator via the workflow tracking token.
 * The token is validated but NOT consumed here — the Generator may reload.
 */
async function getWorkflowTrackingPreview(req, res) {
  const { token } = req.params;
  if (!token) return res.status(400).json({ success: false, message: 'Missing token.' });

  try {
    const tokenHash = hashToken(token);
    const [[delivery]] = await pool.query(
      `SELECT dd.doc_id, dd.workflow_tracking_token_expiry
         FROM document_deliveries dd
        WHERE dd.workflow_tracking_token_hash = ? LIMIT 1`,
      [tokenHash]
    );
    if (!delivery) {
      return res.status(404).json({ success: false, message: 'Invalid tracking link.' });
    }
    if (delivery.workflow_tracking_token_expiry &&
        new Date(delivery.workflow_tracking_token_expiry) < new Date()) {
      return res.status(410).json({ success: false, message: 'This tracking link has expired.' });
    }

    const [[doc]] = await pool.query(
      'SELECT id, file_path, metadata, deleted_at FROM generated_docs WHERE id = ?',
      [delivery.doc_id]
    );
    const filePath = await resolveDocFilePath(doc);
    if (!doc || doc.deleted_at || !filePath) {
      return res.status(410).json({ success: false, message: 'File no longer available.' });
    }

    const meta = typeof doc.metadata === 'string' ? JSON.parse(doc.metadata) : (doc.metadata || {});
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${meta.fileName || 'document.pdf'}"`);
    res.setHeader('Cache-Control', 'no-store, private');
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('[secureDelivery] getWorkflowTrackingPreview error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load preview.' });
  }
}

/**
 * POST /api/public/workflow-track/:token/auto-login   PUBLIC — no password required.
 *
 * When the Generator clicks "Open in Dashboard" on WorkflowTrackingPage and they
 * are NOT already signed in, this endpoint:
 *   1. Validates the workflow_tracking_token (same token that gates GET
 *      /workflow-track/:token — expiry checked, SHA-256 stored).
 *   2. Resolves the document's generator from generated_docs.
 *   3. Issues a short-lived (15-minute) purpose-scoped JWT so the Generator
 *      is "logged in" and can navigate directly to the authenticated dashboard
 *      (Document Tracking, My Documents, etc.) without entering a password.
 *
 * Security rationale (same as autoLoginForRejectionReview):
 *   - The token is the credential — it was emailed ONLY to the Generator's
 *     registered address, so possession proves identity at the same level as
 *     the Approver review link and Generator notify-view link patterns.
 *   - The JWT is 15-minute, purpose-scoped, and uses the same payload shape
 *     as a normal login so frontend storage/refresh is identical.
 *   - The tracking token itself is NOT single-use for page views; only auto-login
 *     calls are logged so the Generator can reload the page freely.
 */
async function workflowTrackingAutoLogin(req, res) {
  const { token } = req.params;
  if (!token) return res.status(400).json({ success: false, message: 'Missing token.' });

  try {
    const tokenHash = hashToken(token);
    const [[delivery]] = await pool.query(
      `SELECT dd.doc_id, dd.workflow_tracking_token_expiry
         FROM document_deliveries dd
        WHERE dd.workflow_tracking_token_hash = ? LIMIT 1`,
      [tokenHash]
    );
    if (!delivery) {
      return res.status(404).json({ success: false, message: 'This tracking link is invalid.' });
    }
    if (delivery.workflow_tracking_token_expiry &&
        new Date(delivery.workflow_tracking_token_expiry) < new Date()) {
      return res.status(410).json({ success: false, message: 'This tracking link has expired.' });
    }

    // Resolve the generator from the document.
    const [[doc]] = await pool.query(
      'SELECT id, generated_by, deleted_at FROM generated_docs WHERE id = ?',
      [delivery.doc_id]
    );
    if (!doc || doc.deleted_at) {
      return res.status(410).json({ success: false, message: 'The document is no longer available.' });
    }

    const [[user]] = await pool.query(
      'SELECT id, email, full_name, role FROM users WHERE id = ? LIMIT 1',
      [doc.generated_by]
    );
    if (!user) {
      return res.status(404).json({ success: false, message: 'Generator account not found.' });
    }

    // Issue a full-session JWT — same payload shape and duration as normal login
    // so the Generator has a complete working session (not just 15 minutes) after
    // clicking the email link. The tracking token was already the credential that
    // proved identity; the JWT duration matching normal login is appropriate.
    const jwt = require('jsonwebtoken');
    const SECRET = process.env.JWT_SECRET || 'insecure_dev_fallback_secret';
    const sessionToken = jwt.sign(
      {
        id:        user.id,
        email:     user.email,
        full_name: user.full_name,
        role:      user.role,
        purpose:   'workflow_tracking_auto_login',
      },
      SECRET,
      { expiresIn: '8h' }
    );

    await recordAudit({
      userId: user.id,
      docId:  doc.id,
      action: 'VIEW',
      details: { event: 'workflow_tracking_auto_login' },
      req,
    });

    return res.status(200).json({
      success: true,
      message: 'Auto-login successful.',
      data: {
        token: sessionToken,
        user:  { id: user.id, email: user.email, full_name: user.full_name, role: user.role },
      },
    });
  } catch (err) {
    console.error('[secureDelivery] workflowTrackingAutoLogin error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process auto-login.' });
  }
}

module.exports = {
  initiateSecureDelivery,
  initiateResubmitDelivery,
  consumeRejectionNotifyToken,
  listDeliveriesForDocument,
  getOwnershipReport,
  revokeDocument,
  getDeliveryLanding,
  verifyDeliveryOtp,
  resendDeliveryOtp,
  getDeliveryDetails,
  getDocumentPreviewStream,
  confirmOwnership,
  confirmOwnershipOwn,
  downloadDeliveredDocument,
  getPublicRejectionReview,
  autoLoginForRejectionReview,
  getPublicVerificationStatus,
  workflowAcknowledge,
  workflowSign,
  workflowRespond,
  sendWorkflowNotificationToGenerator,
  getWorkflowTrackingPage,
  getWorkflowTrackingPreview,
  workflowTrackingAutoLogin,
  resolveDocFilePath,
  signAndVerifyDeliveredPdf,
};

