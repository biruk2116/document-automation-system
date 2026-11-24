const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db');
const { recordAudit } = require('../utils/auditLog');
const { ROLES } = require('../utils/roles');
const { runInitiateSignature } = require('./signatureController');
const { fetchRecordById: fetchInternalRecordById } = require('./dataSourceController');
const { renderTemplate, withAutoDates } = require('../utils/templateRenderer');
const { assembleDocumentHtml, resolveWatermarkForStatus } = require('../utils/documentAssembler');
const { sha256, generateDocId, buildTamperProofFooterHtml, buildDeliveryVerificationQrHtml } = require('../utils/documentIntegrity');
const { generateVerificationId } = require('../utils/secureDeliveryToken');
const { htmlToPdfBuffer } = require('../utils/pdfGenerator');
const { buildFileName, buildStoragePath, buildRandomStorageFileName } = require('../utils/fileStorage');
const { sendMail } = require('../utils/emailService');

const VERIFY_BASE_URL = process.env.CLIENT_URL || 'http://localhost:5173';

/**
 * Standard predefined rejection reasons (Section 5 exact spec)
 */
const REJECTION_REASONS = {
  invalid_info: 'Invalid or incorrect information',
  id_not_found: 'Student/Employee ID not found',
  missing_info: 'Required information is missing',
  doc_unavailable: 'Requested document type unavailable',
  requirements_not_met: 'Request does not meet requirements',
  duplicate_request: 'Duplicate request',
  other: 'Other reason',
};

/**
 * Generate a readable unique request tracking number: REQ-YYYY-XXXXX
 */
function generateRequestNumber() {
  const yyyy = new Date().getFullYear();
  const randomHex = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `REQ-${yyyy}-${randomHex}`;
}

/**
 * Helper to record status transitions in document_request_history table (Section 11)
 */
async function recordRequestHistory({
  requestId,
  fromStatus = null,
  toStatus,
  changedBy = null,
  actionName,
  userFacingMessage = null,
  internalNotes = null,
  metadata = {},
  client = null,
}) {
  const executor = client || pool;
  try {
    await executor.query(
      `INSERT INTO document_request_history
        (request_id, from_status, to_status, changed_by, action_name, user_facing_message, internal_notes, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      [
        requestId,
        fromStatus,
        toStatus,
        changedBy,
        actionName,
        userFacingMessage,
        internalNotes,
        JSON.stringify(metadata || {}),
      ]
    );
  } catch (err) {
    console.error('[documentRequests] Failed to record history:', err.message);
  }
}

/**
 * Helper to sync live document status with request status.
 * - Delivered: document delivery completed or confirmed
 * - Approved: document signed/approved by Approver
 * - In Progress: document is generated, draft, or pending approval
 * - Revision Required: document needs revisions; request stays In Progress (NEVER marked Rejected!)
 */
async function syncRequestDocStatus(request) {
  if (!request.generated_doc_id) return request.status;

  try {
    const [docRows] = await pool.query(
      `SELECT id, status, generated_at, doc_uuid, deleted_at FROM generated_docs WHERE id = ?`,
      [request.generated_doc_id]
    );
    const doc = docRows[0];
    if (!doc) return request.status;

    request.generated_at = doc.generated_at || null;
    request.doc_uuid = doc.doc_uuid || request.doc_uuid;
    request.doc_status = doc.status;

    // Check signature request status
    const [sigRows] = await pool.query(
      `SELECT sr.status, sr.rejection_reason, sr.created_at, sr.approved_at, u.full_name AS approver_name
       FROM signature_requests sr
       LEFT JOIN users u ON u.id = sr.approver_id
       WHERE sr.doc_id = ?
       ORDER BY sr.id DESC LIMIT 1`,
      [request.generated_doc_id]
    );
    if (sigRows && sigRows.length > 0) {
      request.signature_status = sigRows[0].status;
      request.revision_reason = sigRows[0].rejection_reason;
      request.approver_name = sigRows[0].approver_name;
      request.signature_approved_at = sigRows[0].approved_at;
      request.signature_requested_at = sigRows[0].created_at;
    }

    let targetStatus = request.status;

    // Check delivery confirmation
    const [deliveries] = await pool.query(
      `SELECT ownership_status, downloaded_at, delivered_at FROM document_deliveries WHERE doc_id = ? ORDER BY id DESC LIMIT 1`,
      [request.generated_doc_id]
    );
    const deliv = deliveries[0];
    if (deliv) {
      request.delivery_sent_at = deliv.delivered_at || null;
      request.delivery_downloaded_at = deliv.downloaded_at || null;
      request.delivery_ownership_status = deliv.ownership_status || null;
    }

    if (doc.status === 'delivered' || (deliv && (deliv.ownership_status === 'CONFIRMED' || deliv.downloaded_at))) {
      targetStatus = 'Delivered';
    } else if (doc.status === 'signed' || doc.status === 'approved') {
      targetStatus = 'Approved';
    } else if (['draft', 'pending'].includes(doc.status) && !['Rejected', 'Delivered'].includes(request.status)) {
      // If doc is under revision or draft, request is in progress
      targetStatus = 'In Progress';
    }

    if (targetStatus !== request.status) {
      await pool.query(
        `UPDATE document_requests SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [targetStatus, request.id]
      );
      await recordRequestHistory({
        requestId: request.id,
        fromStatus: request.status,
        toStatus: targetStatus,
        actionName: 'STATUS_SYNC',
        userFacingMessage: `Request status transitioned to ${targetStatus}.`,
      });
      request.status = targetStatus;
    }
  } catch (err) {
    console.error('[documentRequests] sync error:', err.message);
  }

  return request.status;
}

/**
 * Derives accurate, real-time workflow stage progress with timestamps for both Recipient and Super Admin.
 * Follows the 7 sequential steps:
 * 1. Request Submitted
 * 2. Administrative Review
 * 3. Information Clarification (only when required)
 * 4. Generator Assignment (when applicable)
 * 5. Document Generation
 * 6. Approval / Revision
 * 7. Document Delivery
 */
function computeWorkflowProgress(r) {
  const isRejected = r.status === 'Rejected';
  const isDelivered = r.status === 'Delivered';
  const isApproved = r.status === 'Approved' || r.doc_status === 'approved' || r.signature_status === 'approved';
  const isUnderRevision = (r.signature_status === 'rejected' || r.doc_status === 'revision_required');
  const isAwaitingApproval = (r.signature_status === 'pending' || r.doc_status === 'pending');
  const isGenerated = Boolean(r.generated_doc_id);
  const isAssigned = Boolean(r.assigned_to);

  let currentStage = 'submitted';
  let detailedStatus = 'Submitted — Awaiting Review';

  if (isRejected) {
    currentStage = 'rejected';
    detailedStatus = `Rejected: ${r.rejection_reason || 'Administrative Decision'}`;
  } else if (isDelivered) {
    currentStage = 'delivered';
    detailedStatus = 'Delivered & Ready for Download';
  } else if (isApproved) {
    currentStage = 'approved';
    detailedStatus = r.approver_name ? `Approved by ${r.approver_name}` : 'Approved — Ready for Delivery';
  } else if (isUnderRevision) {
    currentStage = 'revision';
    detailedStatus = `Under Revision: ${r.revision_reason || 'Approver requested changes'}`;
  } else if (isAwaitingApproval) {
    currentStage = 'awaiting_approval';
    detailedStatus = r.approver_name ? `Awaiting Approval from ${r.approver_name}` : 'Awaiting Approver Review';
  } else if (isGenerated) {
    currentStage = 'generated';
    detailedStatus = 'Document Generated — Preparing for Approval';
  } else if (isAssigned) {
    currentStage = 'generating';
    detailedStatus = r.assigned_to_name ? `Assigned to ${r.assigned_to_name}` : 'Assigned to Generator';
  } else if (r.status === 'Under Review') {
    currentStage = 'review';
    detailedStatus = 'Under Administrator Review';
  } else if (r.status === 'Info Requested') {
    currentStage = 'info_requested';
    detailedStatus = 'Clarification Requested by Admin';
  }

  const stages = [];

  // 1. Request Submitted
  stages.push({
    step: 1,
    id: 'submission',
    title: 'Request Submitted',
    label: 'Request Submitted',
    status: 'Completed',
    responsible_person: r.requester_name || 'Authorized Recipient',
    role: 'Recipient',
    timestamp: r.created_at,
    completed: true,
    active: false,
    details: `Submitted by registered user (${r.requester_email || 'Verified Account'})`,
  });

  // 2. Administrative Review
  const hasReview = Boolean(r.reviewed_at || r.reviewed_by_name || !['Submitted', 'Pending'].includes(r.status));
  const isReviewActive = r.status === 'Submitted' || r.status === 'Under Review' || r.status === 'Pending';

  stages.push({
    step: 2,
    id: 'review',
    title: 'Administrative Review',
    label: isRejected
      ? 'Request Rejected by Administrator'
      : isReviewActive
      ? 'Administrative Review in Progress'
      : 'Administrative Review Completed',
    status: isRejected ? 'Rejected' : isReviewActive ? 'In Progress' : 'Completed',
    responsible_person: r.reviewed_by_name || 'Super Admin',
    role: 'Super Admin',
    timestamp: r.reviewed_at || (hasReview ? r.created_at : null),
    completed: (hasReview && !isReviewActive) || isRejected,
    active: isReviewActive,
    failed: isRejected,
    details: isRejected
      ? (r.rejection_explanation || r.rejection_reason || 'Request rejected by Super Admin.')
      : (r.admin_notes || (isReviewActive ? 'Reviewing request validity and requirements' : 'Verified and accepted')),
  });

  // 3. Information Clarification (only when required)
  if (r.status === 'Info Requested' || r.clarification_message) {
    const isClarificationActive = r.status === 'Info Requested';
    stages.push({
      step: 3,
      id: 'clarification',
      title: 'Information Clarification',
      label: isClarificationActive ? 'Clarification Required from Recipient' : 'Clarification Provided',
      status: isClarificationActive ? 'Clarification Required' : 'Completed',
      responsible_person: isClarificationActive ? (r.requester_name || 'Recipient') : (r.reviewed_by_name || 'Super Admin'),
      role: isClarificationActive ? 'Recipient' : 'Super Admin',
      timestamp: r.clarification_requested_at || r.updated_at,
      completed: !isClarificationActive && Boolean(r.clarification_response),
      active: isClarificationActive,
      details: r.clarification_message
        ? `Inquiry: "${r.clarification_message}"${r.clarification_response ? ` | Response: "${r.clarification_response}"` : ''}`
        : (r.clarification_response ? `Response: "${r.clarification_response}"` : null),
    });
  }

  // If rejected, do not add subsequent stages
  if (isRejected) {
    return {
      current_stage: 'rejected',
      detailed_status: `Rejected: ${r.rejection_reason || 'Administrative Decision'}`,
      assigned_generator: null,
      is_under_revision: false,
      is_awaiting_approval: false,
      approver_name: null,
      stages,
    };
  }

  // 4. Generator Assignment (when applicable)
  if (isAssigned || isGenerated || isApproved || isDelivered) {
    const isAssignActive = r.status === 'Assigned';
    stages.push({
      step: 4,
      id: 'assignment',
      title: 'Generator Assignment',
      label: r.assigned_to_name ? `Assigned to ${r.assigned_to_name}` : 'Generator Assigned',
      status: isAssignActive ? 'Assigned' : 'Completed',
      responsible_person: r.assigned_to_name || 'Document Generator',
      role: 'Generator',
      timestamp: r.assigned_at || null,
      completed: isGenerated || isApproved || isDelivered || ['In Progress', 'Approved', 'Delivered'].includes(r.status),
      active: isAssignActive,
      details: r.assignment_instructions ? `Instructions: ${r.assignment_instructions}` : null,
    });
  }

  // 5. Document Generation
  if (isAssigned || isGenerated || isApproved || isDelivered) {
    const isGenActive = (r.status === 'In Progress' || (isAssigned && !isGenerated));
    stages.push({
      step: 5,
      id: 'generation',
      title: 'Document Generation',
      label: isGenerated ? 'Document Generated' : 'Generating Official Document',
      status: isGenerated ? 'Completed' : (isGenActive ? 'In Progress' : 'Pending'),
      responsible_person: r.assigned_to_name || 'Document Generator',
      role: 'Generator',
      timestamp: r.generated_at || null,
      completed: isGenerated,
      active: isGenActive,
      details: isGenerated && r.doc_uuid ? `Document UUID: ${r.doc_uuid}` : null,
    });
  }

  // 6. Approval / Revision
  if (isGenerated || isApproved || isDelivered || isAwaitingApproval || isUnderRevision) {
    const isApprovalActive = isAwaitingApproval || isUnderRevision;
    stages.push({
      step: 6,
      id: 'approval_revision',
      title: 'Approval / Revision',
      label: isUnderRevision
        ? 'Under Revision'
        : isApproved
        ? `Approved by ${r.approver_name || 'Authorized Signer'}`
        : 'Awaiting Approver Signature',
      status: isUnderRevision
        ? 'Under Revision'
        : isApproved
        ? 'Completed'
        : (isAwaitingApproval ? 'Awaiting Signature' : 'Pending'),
      responsible_person: r.approver_name || 'Authorized Signer',
      role: 'Approver',
      timestamp: r.signature_approved_at || null,
      completed: isApproved || isDelivered,
      active: isApprovalActive,
      details: isUnderRevision && r.revision_reason ? `Revision: ${r.revision_reason}` : (isApproved ? 'Cryptographically stamped & approved' : null),
    });
  }

  // 7. Document Delivery
  if (isApproved || isDelivered) {
    stages.push({
      step: 7,
      id: 'delivery',
      title: 'Document Delivery',
      label: isDelivered ? 'Document Delivered & Available' : 'Ready for Delivery',
      status: isDelivered ? 'Completed' : 'Pending',
      responsible_person: r.requester_name || 'Recipient',
      role: 'Recipient',
      timestamp: r.delivery_sent_at || r.delivery_downloaded_at || (isDelivered ? r.updated_at : null),
      completed: isDelivered,
      active: isApproved && !isDelivered,
      details: isDelivered ? 'Securely delivered to recipient' : 'Ready for release',
    });
  }

  return {
    current_stage: currentStage,
    detailed_status: detailedStatus,
    assigned_generator: r.assigned_to_name || null,
    is_under_revision: isUnderRevision,
    is_awaiting_approval: isAwaitingApproval,
    approver_name: r.approver_name || null,
    stages,
  };
}

/**
 * Helper to retrieve verified recipient information from external organization database (employees table)
 * Never trust client-submitted personal identity info (Section 3, Step 2)
 */
async function getVerifiedRecipientProfile(userId, employeeIdHint = null, emailHint = null) {
  let user = null;
  if (userId) {
    const [uRows] = await pool.query('SELECT id, full_name, email, role, employee_id FROM users WHERE id = ?', [userId]);
    user = uRows[0] || null;
  }

  const employeeId = (employeeIdHint || user?.employee_id || '').toString().trim();
  const email = (emailHint || user?.email || '').toString().trim();
  const authoritativeName = user?.full_name || 'Authorized Recipient';

  let employeeRecord = null;
  try {
    if (employeeId) {
      const [eRows] = await pool.query('SELECT * FROM employees WHERE LOWER(employee_id) = LOWER(?) LIMIT 1', [employeeId]);
      if (eRows.length > 0) employeeRecord = eRows[0];
    }
    if (!employeeRecord && email) {
      const [eRows] = await pool.query('SELECT * FROM employees WHERE LOWER(email) = LOWER(?) LIMIT 1', [email]);
      if (eRows.length > 0) employeeRecord = eRows[0];
    }
  } catch (err) {
    console.warn('[documentRequests] External employee lookup fallback:', err.message);
  }

  if (employeeRecord) {
    return {
      verified: true,
      source: 'organization_database',
      employee_id: employeeRecord.employee_id,
      full_name: authoritativeName, // Exact registered user name, never placeholder or Abebe Kebede
      department: employeeRecord.department || 'General',
      position: employeeRecord.position || 'Staff',
      email: user?.email || employeeRecord.email || email,
      hire_date: employeeRecord.hire_date || null,
      salary: employeeRecord.salary || null,
      status: employeeRecord.status || 'active',
      salary_breakdown: employeeRecord.salary_breakdown || null,
    };
  }

  // Fallback to authenticated user record if not yet linked to employees table
  return {
    verified: false,
    source: 'user_account',
    employee_id: user?.employee_id || `USR-${user?.id || '000'}`,
    full_name: authoritativeName,
    email: user?.email || email,
    department: 'General',
    position: 'Staff',
    status: 'active',
  };
}

// ==========================================
// DOCUMENT REQUEST TYPES & CONFIGURATION
// ==========================================

/**
 * GET /api/document-requests/types
 * Lists active document types for recipient request selection
 */
async function getRequestTypes(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT drt.id, drt.name, drt.code, drt.category, drt.description, drt.template_id, drt.fields, drt.is_active,
              t.name AS default_template_name
       FROM document_request_types drt
       LEFT JOIN templates t ON t.id = drt.template_id
       WHERE drt.is_active = TRUE
       ORDER BY drt.category ASC, drt.name ASC`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    console.error('[documentRequests] getRequestTypes error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch document request types.' });
  }
}

/**
 * GET /api/document-requests/types/manage (Super Admin)
 */
async function manageRequestTypes(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT drt.*, t.name AS default_template_name
       FROM document_request_types drt
       LEFT JOIN templates t ON t.id = drt.template_id
       ORDER BY drt.id ASC`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    console.error('[documentRequests] manageRequestTypes error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch request types.' });
  }
}

/**
 * POST /api/document-requests/types (Super Admin)
 */
async function createRequestType(req, res) {
  const { name, code, category, description, template_id, fields } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ success: false, message: 'Name is required.' });
  }
  const cleanCode = (code || name.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()).trim();

  try {
    const [insertResult] = await pool.query(
      `INSERT INTO document_request_types (name, code, category, description, template_id, fields, is_active)
       VALUES (?, ?, ?, ?, ?, ?, TRUE)`,
      [
        name.trim(),
        cleanCode,
        category || 'General',
        description || null,
        template_id ? parseInt(template_id, 10) : null,
        JSON.stringify(fields || []),
      ]
    );

    return res.status(201).json({
      success: true,
      message: 'Document request type created successfully.',
      data: { id: insertResult.insertId, name, code: cleanCode },
    });
  } catch (err) {
    console.error('[documentRequests] createRequestType error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create request type.' });
  }
}

/**
 * PUT /api/document-requests/types/:id (Super Admin)
 */
async function updateRequestType(req, res) {
  const id = parseInt(req.params.id, 10);
  const { name, category, description, template_id, fields, is_active } = req.body;

  try {
    await pool.query(
      `UPDATE document_request_types
       SET name = COALESCE(?, name),
           category = COALESCE(?, category),
           description = COALESCE(?, description),
           template_id = ?,
           fields = COALESCE(?, fields),
           is_active = COALESCE(?, is_active),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        name ? name.trim() : null,
        category || null,
        description !== undefined ? description : null,
        template_id ? parseInt(template_id, 10) : null,
        fields ? JSON.stringify(fields) : null,
        is_active !== undefined ? Boolean(is_active) : null,
        id,
      ]
    );
    return res.status(200).json({ success: true, message: 'Document request type updated.' });
  } catch (err) {
    console.error('[documentRequests] updateRequestType error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update request type.' });
  }
}

// ==========================================
// RECIPIENT PROFILE & DATA ACCESS
// ==========================================

/**
 * GET /api/document-requests/validate-id?id=...
 * Recipient identity is matched exclusively by registered account email.
 * Student/Employee ID is informational only.
 */
async function validateRecipientId(req, res) {
  const employeeId = (req.query.id || req.query.employee_id || '').toString().trim();

  try {
    const [uRows] = await pool.query('SELECT id, full_name, email, role, employee_id FROM users WHERE id = ?', [req.user.id]);
    const authUser = uRows[0] || req.user;

    let emp = null;
    if (authUser.email) {
      const [rows] = await pool.query(
        'SELECT employee_id, full_name, email, department, position, status, hire_date FROM employees WHERE LOWER(email) = LOWER(?) LIMIT 1',
        [authUser.email]
      );
      if (rows.length > 0) emp = rows[0];
    }

    return res.status(200).json({
      success: true,
      valid: true,
      message: 'Recipient authenticated by registered email.',
      employee: {
        employee_id: employeeId || authUser.employee_id || emp?.employee_id || `USR-${authUser.id}`,
        full_name: authUser.full_name, // Exact registered name
        email: authUser.email,         // Exact registered email
        department: emp?.department || 'General',
        position: emp?.position || 'Staff',
        status: emp?.status || 'active',
      },
    });
  } catch (err) {
    console.error('[documentRequests] validateRecipientId error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process request.' });
  }
}

/**
 * GET /api/document-requests/my-profile
 * Retrieves verified profile for the logged in recipient based exclusively on registered email.
 */
async function getMyProfile(req, res) {
  try {
    const [uRows] = await pool.query('SELECT id, full_name, email, role, employee_id FROM users WHERE id = ?', [req.user.id]);
    const authUser = uRows[0] || req.user;
    const profile = await getVerifiedRecipientProfile(authUser.id, authUser.employee_id, authUser.email);
    profile.full_name = authUser.full_name;
    profile.email = authUser.email;
    return res.status(200).json({ success: true, data: profile });
  } catch (err) {
    console.error('[documentRequests] getMyProfile error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load recipient profile.' });
  }
}

// ==========================================
// RECIPIENT WORKFLOW (WORKFLOW B)
// ==========================================

/**
 * POST /api/document-requests
 * Recipient enters:
 * 1. Document Type (manual text input)
 * 2. Student/Employee ID (informational only)
 * 3. Description (why needed + any requirements)
 * Matches recipient exclusively by registered account email.
 */
async function createRequest(req, res) {
  const {
    document_type,
    request_type_id,
    template_id,
    employee_id,
    description,
    purpose,
    additional_info,
    request_data,
    attachments,
  } = req.body;

  const cleanPurpose = (description || purpose || '').toString().trim();
  const cleanDescription = cleanPurpose;
  const cleanEmployeeId = (employee_id || req.user.employee_id || '').toString().trim();

  if (!cleanPurpose) {
    return res.status(400).json({ success: false, message: 'Description is required. Please explain why you need the document.' });
  }

  const cleanAdditionalInfo = additional_info ? additional_info.trim() : null;
  const parsedRequestData = typeof request_data === 'object' && request_data !== null ? request_data : {};
  const parsedAttachments = Array.isArray(attachments) ? attachments : [];

  try {
    // 1. Authoritative Recipient Identity Resolution — exclusively via authenticated account
    const [uRows] = await pool.query('SELECT id, full_name, email, role, employee_id FROM users WHERE id = ?', [req.user.id]);
    if (!uRows || uRows.length === 0) {
      return res.status(401).json({ success: false, message: 'Authenticated user account not found.' });
    }
    const authUser = uRows[0];

    // Authoritative registered user identity — NEVER placeholder or random seed
    const recipientName = authUser.full_name;
    const recipientEmail = authUser.email;

    // Optional organizational lookup strictly by registered email
    let employeeRecord = null;
    try {
      if (recipientEmail) {
        const [empRows] = await pool.query(
          'SELECT employee_id, full_name, email, department, position, status, hire_date FROM employees WHERE LOWER(email) = LOWER(?) LIMIT 1',
          [recipientEmail]
        );
        if (empRows.length > 0) employeeRecord = empRows[0];
      }
    } catch (eErr) {
      console.warn('[documentRequests] email lookup warning:', eErr.message);
    }

    // Student/Employee ID is informational only — never used as identity-matching or verification key
    const resolvedEmployeeId = cleanEmployeeId || authUser.employee_id || employeeRecord?.employee_id || `USR-${authUser.id}`;

    const verifiedProfile = {
      verified: true,
      source: 'registered_account',
      employee_id: resolvedEmployeeId,
      full_name: recipientName,
      email: recipientEmail,
      department: employeeRecord?.department || 'General',
      position: employeeRecord?.position || 'Staff',
      status: employeeRecord?.status || 'active',
      hire_date: employeeRecord?.hire_date || null,
    };

    // 2. Resolve Document Type & template
    let resolvedTypeId = request_type_id ? parseInt(request_type_id, 10) : null;
    let resolvedDocTypeName = document_type ? document_type.trim() : null;
    let resolvedTemplateId = template_id ? parseInt(template_id, 10) : null;

    if (resolvedTypeId) {
      const [typeRows] = await pool.query('SELECT * FROM document_request_types WHERE id = ?', [resolvedTypeId]);
      if (typeRows.length > 0) {
        if (!resolvedDocTypeName) resolvedDocTypeName = typeRows[0].name;
        if (!resolvedTemplateId && typeRows[0].template_id) {
          resolvedTemplateId = typeRows[0].template_id;
        }
      }
    }

    if (!resolvedDocTypeName && resolvedTemplateId) {
      const [tplRows] = await pool.query('SELECT name FROM templates WHERE id = ?', [resolvedTemplateId]);
      if (tplRows.length > 0) resolvedDocTypeName = tplRows[0].name;
    }

    const docTypeFinal = resolvedDocTypeName || 'Official Document';

    // 3. Generate unique request number
    let requestNumber = generateRequestNumber();
    let attempts = 0;
    while (attempts < 5) {
      const [dupRows] = await pool.query('SELECT id FROM document_requests WHERE request_number = ?', [requestNumber]);
      if (dupRows.length === 0) break;
      requestNumber = generateRequestNumber();
      attempts++;
    }

    // 4. Duplicate request detection (same user + same type active)
    let isPotentialDuplicate = false;
    const [existingRows] = await pool.query(
      `SELECT id, request_number, status FROM document_requests 
       WHERE user_id = ? AND (document_type = ? OR request_type_id = ?) 
         AND status IN ('Submitted', 'Pending', 'Under Review', 'In Progress', 'Assigned')
         AND deleted_at IS NULL
       LIMIT 1`,
      [req.user.id, docTypeFinal, resolvedTypeId]
    );
    if (existingRows.length > 0) {
      isPotentialDuplicate = true;
    }

    // 5. Insert new request with exact registered user identity
    const [insertResult] = await pool.query(
      `INSERT INTO document_requests
        (request_number, user_id, requester_name, requester_email, employee_id, document_type,
         request_type_id, template_id, purpose, additional_info, status, request_data,
         verified_profile, verification_status, verification_notes, attachments)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Submitted', ?, ?, ?, ?, ?)`,
      [
        requestNumber,
        req.user.id,
        recipientName,  // Authoritative registered user name
        recipientEmail, // Authoritative registered user email
        verifiedProfile.employee_id,
        docTypeFinal,
        resolvedTypeId,
        resolvedTemplateId,
        cleanPurpose,
        cleanAdditionalInfo,
        JSON.stringify(parsedRequestData),
        JSON.stringify(verifiedProfile),
        verifiedProfile.verified ? 'VERIFIED' : 'UNVERIFIED',
        isPotentialDuplicate ? `Notice: User has an active request ${existingRows[0].request_number} with status ${existingRows[0].status}.` : null,
        JSON.stringify(parsedAttachments),
      ]
    );

    const newRequestId = insertResult.insertId;

    // 6. Record initial history
    await recordRequestHistory({
      requestId: newRequestId,
      fromStatus: null,
      toStatus: 'Submitted',
      changedBy: req.user.id,
      actionName: 'REQUEST_SUBMITTED',
      userFacingMessage: 'Document request submitted by recipient.',
      metadata: { requestNumber, documentType: docTypeFinal },
    });

    // 7. Notify Super Admins via In-System Notification & Email
    // Both notifications must display exactly the same 5 pieces of information:
    // 1. Registered Recipient Name
    // 2. Student/Employee ID
    // 3. Requested Document Type
    // 4. Request Description
    // 5. Request ID
    const notifMessageText = `Registered Recipient Name: ${verifiedProfile.full_name}\nStudent/Employee ID: ${cleanEmployeeId}\nRequested Document Type: ${docTypeFinal}\nRequest Description: ${cleanPurpose}\nRequest ID: ${requestNumber}`;
    const [superAdmins] = await pool.query(
      "SELECT id, email, full_name FROM users WHERE role IN ('super_admin', 'system_admin') AND is_active = 1"
    );

    for (const sa of superAdmins) {
      await pool.query(
        `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
         VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
        [
          sa.id,
          notifMessageText,
          newRequestId,
          req.user.id,
          `/admin/document-requests/${newRequestId}`
        ]
      ).catch(() => {});

      if (sa.email) {
        sendMail({
          to: sa.email,
          subject: `New Document Request: ${docTypeFinal} - ${verifiedProfile.full_name} (${requestNumber})`,
          text: `A new document request has been submitted:\n\n1. Registered Recipient Name: ${verifiedProfile.full_name}\n2. Student/Employee ID: ${cleanEmployeeId}\n3. Requested Document Type: ${docTypeFinal}\n4. Request Description: ${cleanPurpose}\n5. Request ID: ${requestNumber}\n\nReview Request:\n${VERIFY_BASE_URL}/admin/document-requests/${newRequestId}`,
          html: `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;">
              <h2 style="margin-top: 0; color: #1e293b; font-size: 20px; border-bottom: 2px solid #2563eb; padding-bottom: 8px;">
                New Document Request Submitted
              </h2>
              <p style="color: #475569; font-size: 14px; margin-bottom: 20px;">
                A recipient has submitted a new official document request requiring review:
              </p>
              <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px; font-size: 14px;">
                <tbody>
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 10px 8px; font-weight: 600; color: #334155; width: 42%;">1. Registered Recipient Name:</td>
                    <td style="padding: 10px 8px; color: #0f172a; font-weight: 700;">${verifiedProfile.full_name}</td>
                  </tr>
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 10px 8px; font-weight: 600; color: #334155;">2. Student/Employee ID:</td>
                    <td style="padding: 10px 8px; color: #2563eb; font-family: monospace; font-weight: 700;">${cleanEmployeeId}</td>
                  </tr>
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 10px 8px; font-weight: 600; color: #334155;">3. Requested Document Type:</td>
                    <td style="padding: 10px 8px; color: #0f172a; font-weight: 600;">${docTypeFinal}</td>
                  </tr>
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 10px 8px; font-weight: 600; color: #334155;">4. Request Description:</td>
                    <td style="padding: 10px 8px; color: #334155;">${cleanPurpose}</td>
                  </tr>
                  <tr>
                    <td style="padding: 10px 8px; font-weight: 600; color: #334155;">5. Request ID:</td>
                    <td style="padding: 10px 8px; color: #0f172a; font-weight: 700; font-family: monospace;">${requestNumber}</td>
                  </tr>
                </tbody>
              </table>
              <div style="text-align: center; margin-top: 24px;">
                <a href="${VERIFY_BASE_URL}/admin/document-requests/${newRequestId}" 
                   style="display: inline-block; background-color: #2563eb; color: #ffffff; padding: 12px 28px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px;">
                  Review Request
                </a>
              </div>
            </div>
          `,
        }).catch((emailErr) => {
          console.warn('[documentRequests] Super admin email notification error:', emailErr.message);
        });
      }
    }

    // 8. Record audit log
    await recordAudit({
      userId: req.user.id,
      action: 'REQUEST_DOCUMENT',
      details: { requestId: newRequestId, requestNumber, purpose: cleanPurpose, documentType: docTypeFinal },
      req,
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      message: 'Document request submitted successfully.',
      data: {
        id: newRequestId,
        request_number: requestNumber,
        status: 'Submitted',
        document_type: docTypeFinal,
        purpose: cleanPurpose,
        created_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[documentRequests] createRequest error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit document request.' });
  }
}

/**
 * POST /api/document-requests/:id/resubmit
 * Section 5 Step 5: Recipient resubmits corrected information after rejection.
 * Preserves original rejection record and status history.
 */
async function resubmitRequest(req, res) {
  const id = parseInt(req.params.id, 10);
  const { purpose, request_data, additional_info } = req.body;

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Request not found.' });
    }
    const dr = drRows[0];

    // Ownership check
    if (dr.user_id !== req.user.id) {
      return res.status(403).json({ success: false, message: 'You can only resubmit your own requests.' });
    }

    if (dr.status !== 'Rejected') {
      return res.status(400).json({ success: false, message: `Only rejected requests can be resubmitted. Current status: ${dr.status}` });
    }

    if (dr.allow_resubmission === false) {
      return res.status(403).json({ success: false, message: 'Resubmission was not permitted for this request.' });
    }

    const cleanPurpose = purpose ? purpose.trim() : dr.purpose;
    const cleanAddInfo = additional_info !== undefined ? additional_info.trim() : dr.additional_info;
    const newRequestData = request_data ? { ...(dr.request_data || {}), ...request_data } : dr.request_data;
    const newCount = (dr.resubmission_count || 0) + 1;

    await pool.query(
      `UPDATE document_requests
       SET status = 'Submitted',
           purpose = ?,
           additional_info = ?,
           request_data = ?,
           is_resubmitted = TRUE,
           resubmission_count = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [cleanPurpose, cleanAddInfo, JSON.stringify(newRequestData), newCount, id]
    );

    // Record in history (preserving rejection record)
    await recordRequestHistory({
      requestId: id,
      fromStatus: 'Rejected',
      toStatus: 'Submitted',
      changedBy: req.user.id,
      actionName: 'REQUEST_RESUBMITTED',
      userFacingMessage: 'Corrected information submitted by recipient for review.',
      metadata: { resubmissionCount: newCount },
    });

    // Notify Super Admins
    const [superAdmins] = await pool.query("SELECT id FROM users WHERE role = 'super_admin' AND is_active = 1");
    for (const sa of superAdmins) {
      await pool.query(
        `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
         VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
        [
          sa.id,
          `Request ${dr.request_number} was resubmitted by ${dr.requester_name} with corrections.`,
          id,
          req.user.id,
          `/admin/document-requests?request=${id}`
        ]
      ).catch(() => {});
    }

    await recordAudit({
      userId: req.user.id,
      action: 'UPDATE_REQUEST',
      details: { requestId: id, action: 'RESUBMIT', count: newCount },
      req,
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Request resubmitted successfully. It will now be reviewed by the administration.',
      data: { id, status: 'Submitted', resubmission_count: newCount },
    });
  } catch (err) {
    console.error('[documentRequests] resubmitRequest error:', err);
    return res.status(500).json({ success: false, message: 'Failed to resubmit request.' });
  }
}

/**
 * POST /api/document-requests/:id/respond-clarification
 * Recipient answers administrative clarification request.
 */
async function respondClarification(req, res) {
  const id = parseInt(req.params.id, 10);
  const { response } = req.body;

  if (!response || !response.trim()) {
    return res.status(400).json({ success: false, message: 'Please provide a response message.' });
  }

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    if (dr.user_id !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Unauthorized.' });
    }

    await pool.query(
      `UPDATE document_requests
       SET clarification_response = ?, status = 'Under Review', updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [response.trim(), id]
    );

    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: 'Under Review',
      changedBy: req.user.id,
      actionName: 'CLARIFICATION_RESPONDED',
      userFacingMessage: 'Recipient provided requested clarification.',
      internalNotes: response.trim(),
    });

    // Notify Super Admins
    const [superAdmins] = await pool.query(
      "SELECT id, email, full_name FROM users WHERE role IN ('super_admin', 'system_admin') AND is_active = 1"
    );
    for (const sa of superAdmins) {
      await pool.query(
        `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
         VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
        [
          sa.id,
          `Clarification response provided by ${dr.requester_name} for request ${dr.request_number} (${dr.document_type}): ${response.trim()}`,
          id,
          req.user.id,
          `/admin/document-requests?request=${id}`
        ]
      ).catch(() => {});

      if (sa.email) {
        sendMail({
          to: sa.email,
          subject: `Clarification Provided: Request ${dr.request_number} - ${dr.requester_name}`,
          text: `Recipient ${dr.requester_name} has responded to the clarification request for ${dr.document_type} (${dr.request_number}):\n\n"${response.trim()}"\n\nReview Request:\n${VERIFY_BASE_URL}/admin/document-requests?request=${id}`,
          html: `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;">
              <h2 style="margin-top: 0; color: #1e293b; font-size: 20px; border-bottom: 2px solid #10b981; padding-bottom: 8px;">
                Clarification Response Provided
              </h2>
              <p style="color: #475569; font-size: 14px;">
                Recipient <strong>${dr.requester_name}</strong> (ID: <code>${dr.employee_id}</code>) has responded to the clarification request for <strong>${dr.document_type}</strong> (<code>${dr.request_number}</code>):
              </p>
              <div style="background-color: #ecfdf5; border-left: 4px solid #10b981; padding: 12px 16px; margin: 16px 0; border-radius: 4px; font-size: 14px; color: #065f46;">
                ${response.trim().replace(/\n/g, '<br/>')}
              </div>
              <div style="text-align: center; margin-top: 24px;">
                <a href="${VERIFY_BASE_URL}/admin/document-requests?request=${id}" 
                   style="display: inline-block; background-color: #2563eb; color: #ffffff; padding: 12px 28px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px;">
                  Review Request in Dashboard
                </a>
              </div>
            </div>
          `,
        }).catch(() => {});
      }
    }

    return res.status(200).json({ success: true, message: 'Clarification submitted successfully.' });
  } catch (err) {
    console.error('[documentRequests] respondClarification error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit clarification.' });
  }
}

/**
 * GET /api/document-requests/my
 * External user views only their own requests.
 */
async function getMyRequests(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT 
        dr.*,
        COALESCE(u_requester.full_name, dr.requester_name) AS requester_name,
        COALESCE(u_requester.email, dr.requester_email) AS requester_email,
        t.name AS template_name,
        t.category AS template_category,
        gd.doc_uuid,
        gd.file_path,
        gd.verification_id,
        gd.status AS doc_status,
        u_assignee.full_name AS assigned_to_name,
        u_reviewer.full_name AS reviewed_by_name
       FROM document_requests dr
       LEFT JOIN users u_requester ON u_requester.id = dr.user_id
       LEFT JOIN templates t ON t.id = dr.template_id
       LEFT JOIN generated_docs gd ON gd.id = dr.generated_doc_id
       LEFT JOIN users u_assignee ON u_assignee.id = dr.assigned_to
       LEFT JOIN users u_reviewer ON u_reviewer.id = dr.reviewed_by
       WHERE dr.user_id = ? AND dr.deleted_at IS NULL
       ORDER BY dr.created_at DESC`,
      [req.user.id]
    );

    for (const row of rows) {
      if (row.generated_doc_id) {
        await syncRequestDocStatus(row);
      }
      row.workflow_progress = computeWorkflowProgress(row);
    }

    return res.status(200).json({
      success: true,
      message: 'Your document requests fetched.',
      data: rows,
    });
  } catch (err) {
    console.error('[documentRequests] getMyRequests error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch your requests.' });
  }
}

/**
 * GET /api/document-requests/my-stats
 */
async function getMyRequestStats(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT status, COUNT(*) as count 
       FROM document_requests 
       WHERE user_id = ? AND deleted_at IS NULL
       GROUP BY status`,
      [req.user.id]
    );

    const counts = {
      Submitted: 0,
      Pending: 0,
      'In Progress': 0,
      Approved: 0,
      Delivered: 0,
      Rejected: 0,
      total: 0,
    };

    for (const r of rows) {
      const c = parseInt(r.count, 10);
      counts.total += c;
      const st = (r.status || '').toLowerCase();
      if (st === 'submitted' || st === 'pending' || st === 'under review') {
        counts.Pending += c;
        counts.Submitted += c;
      } else if (st === 'in progress' || st === 'assigned') {
        counts['In Progress'] += c;
      } else if (st === 'approved') {
        counts.Approved += c;
      } else if (st === 'delivered') {
        counts.Delivered += c;
        counts.Approved += c;
      } else if (st === 'rejected') {
        counts.Rejected += c;
      }
    }

    return res.status(200).json({ success: true, data: counts });
  } catch (err) {
    console.error('[documentRequests] getMyRequestStats error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch user request stats.' });
  }
}

/**
 * GET /api/document-requests/my-received-docs
 * Recipient Received Documents list with secure download links (Section 10)
 */
async function getMyReceivedDocuments(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT 
         dr.id AS request_id,
         dr.request_number,
         dr.document_type,
         dr.purpose,
         dr.status AS request_status,
         gd.id AS doc_id,
         gd.doc_uuid,
         gd.verification_id,
         gd.status AS doc_status,
         gd.generated_at,
         gd.file_path,
         t.name AS template_name,
         u_gen.full_name AS generator_name,
         deliv.ownership_status,
         deliv.downloaded_at
       FROM document_requests dr
       JOIN generated_docs gd ON gd.id = dr.generated_doc_id
       LEFT JOIN templates t ON t.id = gd.template_id
       LEFT JOIN users u_gen ON u_gen.id = gd.generated_by
       LEFT JOIN document_deliveries deliv ON deliv.doc_id = gd.id
       WHERE dr.user_id = ? AND gd.deleted_at IS NULL AND (gd.status IN ('signed', 'delivered') OR dr.status IN ('Approved', 'Delivered'))
       ORDER BY gd.generated_at DESC`,
      [req.user.id]
    );

    const receivedList = rows.map((r) => ({
      ...r,
      can_download: true,
      download_url: `/api/documents/${r.doc_id}/pdf`,
      view_url: `/verify-qr/${r.verification_id}`,
    }));

    return res.status(200).json({ success: true, data: receivedList });
  } catch (err) {
    console.error('[documentRequests] getMyReceivedDocuments error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch received documents.' });
  }
}

/**
 * GET /api/document-requests/:id/timeline
 * Section 11: Request tracking workflow timeline based on actual status history.
 * Strips internal notes for regular recipients.
 */
async function getRequestTimeline(req, res) {
  const id = parseInt(req.params.id, 10);
  try {
    const [drRows] = await pool.query(
      `SELECT dr.*,
              COALESCE(u_requester.full_name, dr.requester_name) AS requester_name,
              COALESCE(u_requester.email, dr.requester_email) AS requester_email,
              u_assignee.full_name AS assigned_to_name,
              u_reviewer.full_name AS reviewed_by_name,
              gd.doc_uuid,
              gd.status AS doc_status
       FROM document_requests dr
       LEFT JOIN users u_requester ON u_requester.id = dr.user_id
       LEFT JOIN users u_assignee ON u_assignee.id = dr.assigned_to
       LEFT JOIN users u_reviewer ON u_reviewer.id = dr.reviewed_by
       LEFT JOIN generated_docs gd ON gd.id = dr.generated_doc_id
       WHERE dr.id = ? AND dr.deleted_at IS NULL`,
      [id]
    );
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    const isAdmin = [ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN].includes(req.user.role);
    const isAssignedGen = req.user.role === 'generator' && dr.assigned_to === req.user.id;
    const isOwner = dr.user_id === req.user.id;

    if (!isAdmin && !isAssignedGen && !isOwner) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }

    if (dr.generated_doc_id) {
      await syncRequestDocStatus(dr);
    }
    const workflow = computeWorkflowProgress(dr);

    const [historyRows] = await pool.query(
      `SELECT 
         drh.id,
         drh.from_status,
         drh.to_status,
         drh.action_name,
         drh.user_facing_message,
         ${isAdmin ? 'drh.internal_notes,' : ''}
         drh.metadata,
         drh.created_at,
         u.full_name AS changed_by_name,
         u.role AS changed_by_role
       FROM document_request_history drh
       LEFT JOIN users u ON u.id = drh.changed_by
       WHERE drh.request_id = ?
       ORDER BY drh.created_at ASC`,
      [id]
    );

    return res.status(200).json({
      success: true,
      data: {
        request: dr,
        stages: workflow.stages,
        workflow,
        history: historyRows,
      },
    });
  } catch (err) {
    console.error('[documentRequests] getRequestTimeline error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load timeline.' });
  }
}

// ==========================================
// SUPER ADMIN & GENERATOR ACTIONS
// ==========================================

/**
 * GET /api/document-requests/all
 * Role-based request listing with full search, status, and view filtering.
 */
async function getAllRequests(req, res) {
  const { status, view, q, assigned_to } = req.query;

  const conditions = ['dr.deleted_at IS NULL'];
  const params = [];

  // Role enforcement
  if (req.user.role === 'recipient' || req.user.role === 'user') {
    conditions.push('dr.user_id = ?');
    params.push(req.user.id);
  } else if (req.user.role === 'generator') {
    conditions.push('dr.assigned_to = ?');
    params.push(req.user.id);
  } else if (assigned_to) {
    conditions.push('dr.assigned_to = ?');
    params.push(parseInt(assigned_to, 10));
  }

  // Views filter
  if (view) {
    if (view === 'new') {
      conditions.push("dr.status IN ('Submitted', 'Pending', 'Under Review')");
    } else if (view === 'assigned') {
      conditions.push("dr.status = 'Assigned'");
    } else if (view === 'in_progress') {
      conditions.push("dr.status = 'In Progress'");
    } else if (view === 'completed') {
      conditions.push("dr.status IN ('Approved', 'Delivered')");
    } else if (view === 'rejected') {
      conditions.push("dr.status = 'Rejected'");
    }
  }

  if (status && status !== 'all') {
    conditions.push('dr.status = ?');
    params.push(status);
  }

  if (q && q.trim()) {
    const term = `%${q.trim().toLowerCase()}%`;
    conditions.push(
      '(LOWER(dr.request_number) LIKE ? OR LOWER(dr.requester_name) LIKE ? OR LOWER(dr.requester_email) LIKE ? OR LOWER(dr.purpose) LIKE ? OR LOWER(dr.document_type) LIKE ?)'
    );
    params.push(term, term, term, term, term);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const [rows] = await pool.query(
      `SELECT 
        dr.*,
        COALESCE(u_requester.full_name, dr.requester_name) AS requester_name,
        COALESCE(u_requester.email, dr.requester_email) AS requester_email,
        t.name AS template_name,
        t.category AS template_category,
        gd.doc_uuid,
        gd.status AS doc_status,
        u_assignee.full_name AS assigned_to_name,
        u_assignee.email AS assigned_to_email,
        u_reviewer.full_name AS reviewed_by_name
       FROM document_requests dr
       LEFT JOIN users u_requester ON u_requester.id = dr.user_id
       LEFT JOIN templates t ON t.id = dr.template_id
       LEFT JOIN generated_docs gd ON gd.id = dr.generated_doc_id
       LEFT JOIN users u_assignee ON u_assignee.id = dr.assigned_to
       LEFT JOIN users u_reviewer ON u_reviewer.id = dr.reviewed_by
       ${whereClause}
       ORDER BY dr.created_at DESC`,
      params
    );

    for (const row of rows) {
      if (row.generated_doc_id) {
        await syncRequestDocStatus(row);
      }
      row.workflow_progress = computeWorkflowProgress(row);
    }

    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    console.error('[documentRequests] getAllRequests error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch requests.' });
  }
}

/**
 * GET /api/document-requests/:id
 * Detailed request view with verified organization check, dynamic fields, and status history.
 */
async function getRequestById(req, res) {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ success: false, message: 'Invalid ID.' });

  try {
    const [drRows] = await pool.query(
      `SELECT 
        dr.*,
        COALESCE(u_requester.full_name, dr.requester_name) AS requester_name,
        COALESCE(u_requester.email, dr.requester_email) AS requester_email,
        t.name AS template_name,
        t.category AS template_category,
        t.data_source_table,
        gd.doc_uuid,
        gd.status AS doc_status,
        gd.verification_id,
        u_requester.avatar_url AS requester_avatar,
        u_requester.created_at AS requester_joined_at,
        u_assignee.full_name AS assigned_to_name,
        u_assignee.email AS assigned_to_email,
        u_reviewer.full_name AS reviewed_by_name
       FROM document_requests dr
       LEFT JOIN templates t ON t.id = dr.template_id
       LEFT JOIN generated_docs gd ON gd.id = dr.generated_doc_id
       LEFT JOIN users u_requester ON u_requester.id = dr.user_id
       LEFT JOIN users u_assignee ON u_assignee.id = dr.assigned_to
       LEFT JOIN users u_reviewer ON u_reviewer.id = dr.reviewed_by
       WHERE dr.id = ? AND dr.deleted_at IS NULL`,
      [id]
    );

    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    const isAdmin = [ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN].includes(req.user.role);
    const isAssignedGen = req.user.role === 'generator' && dr.assigned_to === req.user.id;
    const isOwner = dr.user_id === req.user.id;

    if (!isAdmin && !isAssignedGen && !isOwner) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }

    if (dr.generated_doc_id) {
      await syncRequestDocStatus(dr);
    }

    const [historyRows] = await pool.query(
      `SELECT 
         drh.id,
         drh.from_status,
         drh.to_status,
         drh.action_name,
         drh.user_facing_message,
         ${isAdmin ? 'drh.internal_notes,' : ''}
         drh.metadata,
         drh.created_at,
         u.full_name AS changed_by_name,
         u.role AS changed_by_role
       FROM document_request_history drh
       LEFT JOIN users u ON u.id = drh.changed_by
       WHERE drh.request_id = ?
       ORDER BY drh.created_at ASC`,
      [id]
    );

    dr.workflow_progress = computeWorkflowProgress(dr);

    // Check external employee record for live verification comparison
    let liveExternalRecord = null;
    try {
      if (dr.employee_id) {
        const [empRows] = await pool.query('SELECT * FROM employees WHERE LOWER(employee_id) = LOWER(?) LIMIT 1', [dr.employee_id]);
        if (empRows.length > 0) liveExternalRecord = empRows[0];
      }
    } catch {}

    return res.status(200).json({
      success: true,
      data: {
        request: dr,
        liveExternalRecord,
        history: historyRows,
      },
    });
  } catch (err) {
    console.error('[documentRequests] getRequestById error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch details.' });
  }
}

/**
 * POST /api/document-requests/:id/validate (Super Admin)
 * Super Admin validates that request is legitimate and sufficient.
 */
async function validateRequest(req, res) {
  const id = parseInt(req.params.id, 10);
  const { notes } = req.body;

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    await pool.query(
      `UPDATE document_requests
       SET status = 'Under Review',
           reviewed_by = ?,
           reviewed_at = CURRENT_TIMESTAMP,
           admin_notes = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [req.user.id, notes || null, id]
    );

    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: 'Under Review',
      changedBy: req.user.id,
      actionName: 'REQUEST_VALIDATED',
      userFacingMessage: 'Super Admin validated the request. Proceeding to generation/assignment.',
      internalNotes: notes || null,
    });

    await pool.query(
      `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
      [
        dr.user_id,
        `Your document request (${dr.request_number}) has been validated by Super Admin.`,
        id,
        req.user.id,
        `/my-requests`
      ]
    ).catch(() => {});

    await recordAudit({
      userId: req.user.id,
      action: 'UPDATE_REQUEST',
      details: { requestId: id, action: 'VALIDATE' },
      req,
    }).catch(() => {});

    return res.status(200).json({ success: true, message: 'Request validated successfully.' });
  } catch (err) {
    console.error('[documentRequests] validateRequest error:', err);
    return res.status(500).json({ success: false, message: 'Failed to validate request.' });
  }
}

/**
 * POST /api/document-requests/:id/request-info (Super Admin)
 * Super Admin requests more information from recipient.
 */
async function requestMoreInfo(req, res) {
  const id = parseInt(req.params.id, 10);
  const { message } = req.body;

  if (!message || !message.trim()) {
    return res.status(400).json({ success: false, message: 'Explanation of what is needed is required.' });
  }

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    await pool.query(
      `UPDATE document_requests
       SET status = 'Info Requested',
           clarification_message = ?,
           reviewed_by = ?,
           reviewed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [message.trim(), req.user.id, id]
    );

    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: 'Info Requested',
      changedBy: req.user.id,
      actionName: 'INFO_REQUESTED',
      userFacingMessage: `Administration requested additional information: ${message.trim()}`,
      internalNotes: message.trim(),
    });

    // In-system notification to Recipient
    await pool.query(
      `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
      [
        dr.user_id,
        `Additional Information Requested for ${dr.document_type || 'Request'} (${dr.request_number}): ${message.trim()}`,
        id,
        req.user.id,
        `/my-requests`
      ]
    ).catch(() => {});

    // Email notification to Recipient's registered email
    const recipientEmail = dr.requester_email;
    if (recipientEmail) {
      sendMail({
        to: recipientEmail,
        subject: `Information Requested for Your Document Request: ${dr.request_number} (${dr.document_type || 'Official Document'})`,
        text: `Hello ${dr.requester_name},\n\nAdministration has requested additional information regarding your document request (${dr.request_number} - ${dr.document_type}):\n\n"${message.trim()}"\n\nPlease visit your dashboard to respond and provide the requested details:\n${VERIFY_BASE_URL}/my-requests\n\nThank you,\nDocument Automation System`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;">
            <h2 style="margin-top: 0; color: #1e293b; font-size: 20px; border-bottom: 2px solid #f59e0b; padding-bottom: 8px;">
              Information Requested for Your Document Request
            </h2>
            <p style="color: #475569; font-size: 14px;">
              Hello <strong>${dr.requester_name}</strong>,
            </p>
            <p style="color: #475569; font-size: 14px;">
              Administration has reviewed your request <strong>${dr.request_number}</strong> (<em>${dr.document_type || 'Official Document'}</em>) and requested the following additional information:
            </p>
            <div style="background-color: #fffbeb; border-left: 4px solid #f59e0b; padding: 12px 16px; margin: 16px 0; border-radius: 4px; font-size: 14px; color: #92400e; line-height: 1.5;">
              ${message.trim().replace(/\n/g, '<br/>')}
            </div>
            <div style="text-align: center; margin-top: 24px;">
              <a href="${VERIFY_BASE_URL}/my-requests" 
                 style="display: inline-block; background-color: #2563eb; color: #ffffff; padding: 12px 28px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px;">
                View &amp; Respond to Request
              </a>
            </div>
          </div>
        `,
      }).catch((emailErr) => {
        console.warn('[documentRequests] Recipient clarification email error:', emailErr.message);
      });
    }

    return res.status(200).json({ success: true, message: 'Clarification request sent to recipient.' });
  } catch (err) {
    console.error('[documentRequests] requestMoreInfo error:', err);
    return res.status(500).json({ success: false, message: 'Failed to request additional information.' });
  }
}

/**
 * POST /api/document-requests/:id/reject (Super Admin)
 * Section 5: Exact Super Admin Rejection Workflow execution.
 */
async function rejectRequest(req, res) {
  const id = parseInt(req.params.id, 10);
  const { rejection_category, rejection_explanation, allow_resubmission } = req.body;

  if (!rejection_category || !REJECTION_REASONS[rejection_category]) {
    return res.status(400).json({
      success: false,
      message: `Invalid rejection reason. Must be one of: ${Object.keys(REJECTION_REASONS).join(', ')}`,
    });
  }

  if (!rejection_explanation || !rejection_explanation.trim()) {
    return res.status(400).json({
      success: false,
      message: 'Rejection explanation is required and must explain the decision clearly.',
    });
  }

  const resubmissionAllowed = allow_resubmission === true || allow_resubmission === 'true';
  const categoryLabel = REJECTION_REASONS[rejection_category];
  const cleanExplanation = rejection_explanation.trim();

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    if (['Delivered', 'Approved'].includes(dr.status)) {
      return res.status(400).json({ success: false, message: `Cannot reject a request that is already ${dr.status}.` });
    }

    await pool.query(
      `UPDATE document_requests
       SET status = 'Rejected',
           rejection_category = ?,
           rejection_reason = ?,
           rejection_explanation = ?,
           allow_resubmission = ?,
           reviewed_by = ?,
           reviewed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [rejection_category, categoryLabel, cleanExplanation, resubmissionAllowed, req.user.id, id]
    );

    // Record immutable history
    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: 'Rejected',
      changedBy: req.user.id,
      actionName: 'REQUEST_REJECTED',
      userFacingMessage: `Request rejected: ${categoryLabel}. Explanation: ${cleanExplanation}`,
      internalNotes: `Reason Category: ${rejection_category}. Allow Resubmission: ${resubmissionAllowed}`,
      metadata: { rejectionCategory: rejection_category, allowResubmission: resubmissionAllowed },
    });

    // Notify Recipient
    const resubmitNotice = resubmissionAllowed ? ' You may correct the information and resubmit.' : ' Resubmission is not permitted for this request.';
    await pool.query(
      `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
      [
        dr.user_id,
        `Your document request (${dr.request_number}) was rejected. Reason: ${categoryLabel}.${resubmitNotice}`,
        id,
        req.user.id,
        `/my-requests`
      ]
    ).catch(() => {});

    await recordAudit({
      userId: req.user.id,
      action: 'REJECT',
      details: {
        requestId: id,
        requestNumber: dr.request_number,
        rejectionCategory: rejection_category,
        allowResubmission: resubmissionAllowed,
      },
      req,
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Request rejected and recipient notified.',
      data: { id, status: 'Rejected', allow_resubmission: resubmissionAllowed },
    });
  } catch (err) {
    console.error('[documentRequests] rejectRequest error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reject request.' });
  }
}

/**
 * POST /api/document-requests/:id/assign (Super Admin)
 * Section 7: Forward / assign request to a Generator with Priority, Due Date, and Instructions.
 */
async function assignGenerator(req, res) {
  const id = parseInt(req.params.id, 10);
  const { generator_id, priority, due_date, instructions } = req.body;

  if (!generator_id) {
    return res.status(400).json({ success: false, message: 'generator_id is required.' });
  }

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    const [genRows] = await pool.query(
      `SELECT id, full_name, email, role FROM users 
       WHERE id = ? AND is_active = 1 AND role IN ('generator', 'system_admin', 'super_admin')`,
      [generator_id]
    );

    if (genRows.length === 0) {
      return res.status(400).json({ success: false, message: 'Selected user is not an active generator.' });
    }
    const genUser = genRows[0];

    const cleanPriority = ['Low', 'Normal', 'High', 'Urgent'].includes(priority) ? priority : 'Normal';
    const cleanDueDate = due_date ? new Date(due_date) : null;
    const cleanInstructions = instructions ? instructions.trim() : null;

    await pool.query(
      `UPDATE document_requests 
       SET assigned_to = ?,
           assigned_at = CURRENT_TIMESTAMP,
           priority = ?,
           due_date = ?,
           assignment_instructions = ?,
           status = 'Assigned',
           reviewed_by = ?,
           reviewed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [genUser.id, cleanPriority, cleanDueDate, cleanInstructions, req.user.id, id]
    );

    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: 'Assigned',
      changedBy: req.user.id,
      actionName: 'GENERATOR_ASSIGNED',
      userFacingMessage: `Request assigned to document generator (${cleanPriority} priority).`,
      internalNotes: `Assigned to ${genUser.full_name}. Instructions: ${cleanInstructions || 'None'}`,
      metadata: { generatorId: genUser.id, generatorName: genUser.full_name, priority: cleanPriority },
    });

    // Notify Generator
    const notifMessage = `Super Admin ${req.user.full_name} assigned request "${dr.document_type || dr.purpose}" (${dr.request_number}) to you. Priority: ${cleanPriority}.`;
    await pool.query(
      `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
      [
        genUser.id,
        notifMessage,
        id,
        req.user.id,
        `/admin/document-requests?request=${id}`
      ]
    ).catch(() => {});

    await recordAudit({
      userId: req.user.id,
      action: 'UPDATE_REQUEST',
      details: { requestId: id, action: 'ASSIGN_GENERATOR', assignedTo: genUser.id, priority: cleanPriority },
      req,
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: `Request forwarded to ${genUser.full_name} with ${cleanPriority} priority.`,
      data: { id, assigned_to: genUser.id, assigned_to_name: genUser.full_name, status: 'Assigned' },
    });
  } catch (err) {
    console.error('[documentRequests] assignGenerator error:', err);
    return res.status(500).json({ success: false, message: 'Failed to assign generator.' });
  }
}

/**
 * POST /api/document-requests/:id/accept (Generator)
 * Generator accepts assignment and begins processing
 */
async function acceptAssignment(req, res) {
  const id = parseInt(req.params.id, 10);
  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    if (req.user.role === 'generator' && dr.assigned_to !== req.user.id) {
      return res.status(403).json({ success: false, message: 'You are not assigned to this request.' });
    }

    await pool.query(
      `UPDATE document_requests SET status = 'In Progress', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [id]
    );

    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: 'In Progress',
      changedBy: req.user.id,
      actionName: 'ASSIGNMENT_ACCEPTED',
      userFacingMessage: 'Document generator accepted assignment and started processing.',
    });

    return res.status(200).json({ success: true, message: 'Assignment accepted. Request is now in progress.' });
  } catch (err) {
    console.error('[documentRequests] acceptAssignment error:', err);
    return res.status(500).json({ success: false, message: 'Failed to accept assignment.' });
  }
}

/**
 * Internal helper to generate PDF using existing document generation engine
 */
async function generatePdfForRequestCore({ dr, template, reqUser, approverId = null, req = null }) {
  // Fetch external organization record (employees table) or verified profile
  const identifier = dr.employee_id || dr.user_id;
  let rawRecord = null;
  try {
    if (template.data_source_table) {
      rawRecord = await fetchInternalRecordById(template.data_source_table, identifier);
    }
  } catch {}

  const dynamicData = typeof dr.request_data === 'string' ? JSON.parse(dr.request_data) : (dr.request_data || {});
  const verified = typeof dr.verified_profile === 'string' ? JSON.parse(dr.verified_profile) : (dr.verified_profile || {});

  const record = {
    ...(rawRecord || {}),
    ...verified,
    ...dynamicData,
    id: dr.user_id,
    employee_id: dr.employee_id || `USR-${dr.user_id}`,
    full_name: dr.requester_name,
    email: dr.requester_email,
  };

  const singularKey = (template.data_source_table || 'record').replace(/s$/, '');
  const dataContext = withAutoDates({
    [singularKey]: record,
    [template.data_source_table || 'records']: record,
    ...record,
    ...dynamicData,
  });

  const warnings = [];
  const headerHtml = renderTemplate(template.header_html || '', dataContext, warnings);
  const bodyHtml = renderTemplate(template.body_html || '', dataContext, warnings);
  const footerHtml = renderTemplate(template.footer_html || '', dataContext, warnings);

  const automaticDateHtml = `
    <div class="doc-generated-date">
      <em><strong>Generated Date:</strong> ${dataContext.generation_date_gc} &nbsp;/&nbsp; ${dataContext.generation_date_ec}</em>
    </div>
  `;

  const docUuid = generateDocId();
  const verificationId = generateVerificationId();

  const [hashVerifyFooterHtml, deliveryVerifyFooterHtml] = await Promise.all([
    buildTamperProofFooterHtml(docUuid, VERIFY_BASE_URL),
    buildDeliveryVerificationQrHtml(verificationId, VERIFY_BASE_URL),
  ]);

  const fullHtml = assembleDocumentHtml({
    headerHtml,
    bodyHtml,
    footerHtml,
    tamperProofFooterHtml: hashVerifyFooterHtml,
    deliveryVerificationQrHtml: deliveryVerifyFooterHtml,
    watermarkText: resolveWatermarkForStatus('draft', template.watermark_text),
    generatedDateHtml: automaticDateHtml,
  });

  const pdfBuffer = await htmlToPdfBuffer(fullHtml);
  const fileHash = sha256(pdfBuffer);
  const fileName = buildFileName(template.name, record.employee_id || dr.user_id);
  const storageFileName = buildRandomStorageFileName();
  const storagePath = buildStoragePath(storageFileName);
  fs.writeFileSync(storagePath, pdfBuffer);

  const metadata = JSON.stringify({
    fileName,
    requestId: dr.id,
    requestNumber: dr.request_number,
    requestData: dynamicData,
    renderPieces: {
      headerHtml,
      bodyHtml,
      footerHtml,
      generatedDateHtml: automaticDateHtml,
      tamperProofFooterHtml: hashVerifyFooterHtml,
      deliveryVerificationQrHtml: deliveryVerifyFooterHtml,
      watermarkText: template.watermark_text,
    },
  });

  const [insertResult] = await pool.query(
    `INSERT INTO generated_docs
      (doc_uuid, verification_id, template_id, generated_by, recipient_id, recipient_email, recipient_name, record_identifier, file_path, file_hash, status, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
    [
      docUuid,
      verificationId,
      template.id,
      reqUser.id,
      dr.user_id,
      dr.requester_email,
      dr.requester_name,
      record.employee_id || dr.user_id,
      storagePath,
      fileHash,
      metadata,
    ]
  );

  const generatedDocId = insertResult.insertId;

  // Link document to request
  await pool.query(
    `UPDATE document_requests
     SET generated_doc_id = ?, template_id = ?, status = 'In Progress', updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [generatedDocId, template.id, dr.id]
  );

  await recordRequestHistory({
    requestId: dr.id,
    fromStatus: dr.status,
    toStatus: 'In Progress',
    changedBy: reqUser.id,
    actionName: 'DOCUMENT_GENERATED',
    userFacingMessage: `Official document (${docUuid}) generated from template "${template.name}".`,
    metadata: { docUuid, generatedDocId, templateId: template.id },
  });

  // If approverId provided, initiate existing signature approval workflow (BR-003)
  let approvalInitiated = false;
  if (approverId && Number(approverId) !== reqUser.id) {
    const sigRes = await runInitiateSignature({
      docId: generatedDocId,
      approverId: Number(approverId),
      userId: reqUser.id,
      req,
      note: `Recipient Request ${dr.request_number}: ${dr.document_type || dr.purpose}`,
    });
    if (sigRes.ok) {
      approvalInitiated = true;
      await recordRequestHistory({
        requestId: dr.id,
        fromStatus: 'In Progress',
        toStatus: 'In Progress',
        changedBy: reqUser.id,
        actionName: 'APPROVAL_INITIATED',
        userFacingMessage: `Document submitted for approval by ${sigRes.approverName}.`,
        metadata: { approverId, signatureRequestId: sigRes.signatureRequestId },
      });
    }
  }

  return { generatedDocId, docUuid, verificationId, fileName, approvalInitiated };
}

/**
 * POST /api/document-requests/:id/generate (Super Admin or Generator)
 * Sections 6 & 8: Generates document, creates PDF, links to request, and initiates approval.
 */
async function generateDocForRequest(req, res) {
  const id = parseInt(req.params.id, 10);
  const { template_id, approver_id } = req.body;

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    // Authorization check
    const isAdmin = [ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN].includes(req.user.role);
    const isAssigned = req.user.role === 'generator' && dr.assigned_to === req.user.id;
    if (!isAdmin && !isAssigned) {
      return res.status(403).json({ success: false, message: 'You are not authorized to generate a document for this request.' });
    }

    const resolvedTemplateId = template_id || dr.template_id;
    if (!resolvedTemplateId) {
      return res.status(400).json({ success: false, message: 'Please select a compatible document template.' });
    }

    const [tplRows] = await pool.query('SELECT * FROM templates WHERE id = ?', [resolvedTemplateId]);
    if (tplRows.length === 0) return res.status(404).json({ success: false, message: 'Template not found.' });
    const template = tplRows[0];

    const genResult = await generatePdfForRequestCore({
      dr,
      template,
      reqUser: req.user,
      approverId,
      req,
    });

    // Notify Super Admin if generator generated it
    if (req.user.role === 'generator') {
      const [superAdmins] = await pool.query("SELECT id FROM users WHERE role = 'super_admin' AND is_active = 1");
      for (const sa of superAdmins) {
        await pool.query(
          `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
           VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
          [
            sa.id,
            `Generator ${req.user.full_name} generated document ${genResult.docUuid} for request ${dr.request_number}.`,
            dr.id,
            req.user.id,
            `/admin/document-requests?request=${dr.id}`
          ]
        ).catch(() => {});
      }
    }

    // Notify Recipient
    await pool.query(
      `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, FALSE, CURRENT_TIMESTAMP)`,
      [
        dr.user_id,
        `Your document for request ${dr.request_number} has been generated and is undergoing processing.`,
        dr.id,
        req.user.id,
        `/my-requests`
      ]
    ).catch(() => {});

    await recordAudit({
      userId: req.user.id,
      docId: genResult.generatedDocId,
      action: 'GENERATE',
      details: { docUuid: genResult.docUuid, templateId: template.id, requestId: dr.id },
      req,
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      message: `Document ${genResult.docUuid} generated successfully.`,
      data: {
        docId: genResult.generatedDocId,
        docUuid: genResult.docUuid,
        verificationId: genResult.verificationId,
        templateName: template.name,
        approvalInitiated: genResult.approvalInitiated,
        requestId: dr.id,
      },
    });
  } catch (err) {
    console.error('[documentRequests] generateDocForRequest error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to generate document.' });
  }
}

/**
 * GET /api/document-requests/generators
 * Active users with generator/admin roles for assignment dropdown.
 */
async function listGenerators(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT id, full_name, email, role 
       FROM users 
       WHERE role IN ('generator', 'system_admin', 'super_admin') AND is_active = 1
       ORDER BY full_name ASC`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    console.error('[documentRequests] listGenerators error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch generators.' });
  }
}

/**
 * GET /api/document-requests/templates
 * Active templates for the document request dropdown.
 */
async function getAvailableTemplates(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT id, name, category, description, watermark_text, data_source_table 
       FROM templates 
       WHERE status = 'active' AND deleted_at IS NULL
       ORDER BY category ASC, name ASC`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    console.error('[documentRequests] getAvailableTemplates error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch available templates.' });
  }
}

/**
 * GET /api/document-requests/stats/overview
 * Overview metrics for Super Admin dashboard
 */
async function getAdminRequestStats(req, res) {
  try {
    const [statusRows] = await pool.query(
      `SELECT status, COUNT(*) as count 
       FROM document_requests 
       WHERE deleted_at IS NULL
       GROUP BY status`
    );

    const statusCounts = {
      Submitted: 0,
      Pending: 0,
      'Under Review': 0,
      Assigned: 0,
      'In Progress': 0,
      Approved: 0,
      Delivered: 0,
      Rejected: 0,
      total: 0,
    };

    for (const r of statusRows) {
      const c = parseInt(r.count, 10);
      statusCounts.total += c;
      const st = r.status || '';
      if (statusCounts[st] !== undefined) {
        statusCounts[st] += c;
      }
      if (['Submitted', 'Pending', 'Under Review'].includes(st)) {
        statusCounts.Pending += c;
      }
    }

    const [timelineRows] = await pool.query(
      `SELECT 
         DATE(created_at) as date_val,
         COUNT(*) as count
       FROM document_requests
       WHERE deleted_at IS NULL AND created_at >= CURRENT_DATE - INTERVAL '30 day'
       GROUP BY DATE(created_at)
       ORDER BY DATE(created_at) ASC`
    );

    const [generatorRows] = await pool.query(
      `SELECT 
         u.id as generator_id,
         u.full_name as generator_name,
         COUNT(dr.id) as count
       FROM document_requests dr
       JOIN users u ON u.id = dr.assigned_to
       WHERE dr.deleted_at IS NULL
       GROUP BY u.id, u.full_name
       ORDER BY count DESC
       LIMIT 10`
    );

    return res.status(200).json({
      success: true,
      data: {
        statusCounts,
        timeline: (timelineRows || []).map((r) => ({
          date: r.date_val ? new Date(r.date_val).toISOString().split('T')[0] : '',
          count: parseInt(r.count, 10),
        })),
        generatorBreakdown: (generatorRows || []).map((r) => ({
          id: r.generator_id,
          name: r.generator_name,
          count: parseInt(r.count, 10),
        })),
      },
    });
  } catch (err) {
    console.error('[documentRequests] getAdminRequestStats error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch admin stats.' });
  }
}

/**
 * PUT /api/document-requests/:id
 * Allows recipient to edit their own submitted request while in 'Submitted' or 'Pending' status.
 * Enforces strict ownership and workflow stage protection (cannot edit after review/assignment/progress/approval).
 */
async function updateRecipientRequest(req, res) {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    return res.status(400).json({ success: false, message: 'Invalid request ID.' });
  }

  const { document_type, employee_id, description, purpose } = req.body;
  const cleanPurpose = (description || purpose || '').toString().trim();
  const cleanDocType = (document_type || '').toString().trim();
  const cleanEmployeeId = (employee_id || '').toString().trim();

  if (!cleanPurpose && !cleanDocType && !cleanEmployeeId) {
    return res.status(400).json({ success: false, message: 'No updated fields provided.' });
  }

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ? AND deleted_at IS NULL', [id]);
    if (drRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Request not found.' });
    }
    const dr = drRows[0];

    const isAdmin = ['super_admin', 'system_admin'].includes(req.user.role);
    if (!isAdmin) {
      if (dr.user_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'You are not authorized to edit this request.' });
      }
      if (!['Submitted', 'Pending'].includes(dr.status)) {
        return res.status(400).json({
          success: false,
          message: 'This request has already progressed and can no longer be edited.',
        });
      }
    }

    const updatedDocType = cleanDocType || dr.document_type;
    const updatedEmployeeId = cleanEmployeeId || dr.employee_id;
    const updatedPurpose = cleanPurpose || dr.purpose;

    let updatedVerifiedProfile = dr.verified_profile;
    if (typeof updatedVerifiedProfile === 'string') {
      try {
        updatedVerifiedProfile = JSON.parse(updatedVerifiedProfile);
      } catch (_) {}
    }
    if (updatedVerifiedProfile && typeof updatedVerifiedProfile === 'object') {
      updatedVerifiedProfile.employee_id = updatedEmployeeId;
    }

    await pool.query(
      `UPDATE document_requests
       SET document_type = ?,
           employee_id = ?,
           purpose = ?,
           verified_profile = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [updatedDocType, updatedEmployeeId, updatedPurpose, JSON.stringify(updatedVerifiedProfile), id]
    );

    // Keep active in-system notifications synchronized with the updated request details
    const updatedNotifMessage = `Registered Recipient Name: ${dr.requester_name}\nStudent/Employee ID: ${updatedEmployeeId}\nRequested Document Type: ${updatedDocType}\nRequest Description: ${updatedPurpose}\nRequest ID: ${dr.request_number}`;
    await pool.query(
      `UPDATE notifications
       SET message = ?
       WHERE request_id = ?`,
      [updatedNotifMessage, id]
    ).catch(() => {});

    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: dr.status,
      changedBy: req.user.id,
      actionName: 'REQUEST_EDITED',
      userFacingMessage: 'Request updated by recipient.',
      internalNotes: `Recipient updated fields: document_type="${updatedDocType}", employee_id="${updatedEmployeeId}".`,
      metadata: {
        previous: { document_type: dr.document_type, employee_id: dr.employee_id, purpose: dr.purpose },
        updated: { document_type: updatedDocType, employee_id: updatedEmployeeId, purpose: updatedPurpose },
      },
    });

    await recordAudit({
      userId: req.user.id,
      action: 'EDIT_DOCUMENT_REQUEST',
      details: { requestId: id, requestNumber: dr.request_number },
      req,
    });

    return res.status(200).json({
      success: true,
      message: 'Request updated successfully.',
      data: {
        id,
        document_type: updatedDocType,
        employee_id: updatedEmployeeId,
        purpose: updatedPurpose,
        description: updatedPurpose,
      },
    });
  } catch (err) {
    console.error('[documentRequests] updateRecipientRequest error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update request.' });
  }
}

/**
 * DELETE /api/document-requests/:id (Super Admin or Recipient Owner)
 * Safe soft-deletion / archival of document request.
 * Enforces ownership and stage protection: recipients can only cancel/delete requests
 * in 'Submitted' or 'Pending' status. Preserves historical records, audit logs, and related documents.
 */
async function deleteRequest(req, res) {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    return res.status(400).json({ success: false, message: 'Invalid request ID.' });
  }

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Request not found.' });
    }
    const dr = drRows[0];
    if (dr.deleted_at) {
      return res.status(400).json({ success: false, message: 'Request has already been deleted and archived.' });
    }

    const isAdmin = ['super_admin', 'system_admin'].includes(req.user.role);
    if (!isAdmin) {
      // Recipient ownership check
      if (dr.user_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'You are not authorized to delete this request.' });
      }
      // Stage check: only allow delete for Submitted or Pending
      if (!['Submitted', 'Pending'].includes(dr.status)) {
        return res.status(400).json({
          success: false,
          message: 'This request has already progressed and can no longer be deleted.',
        });
      }
    }

    const newStatus = isAdmin ? 'Archived' : 'Cancelled';

    await pool.query(
      `UPDATE document_requests 
       SET deleted_at = CURRENT_TIMESTAMP, 
           status = ?, 
           updated_at = CURRENT_TIMESTAMP 
       WHERE id = ?`,
      [newStatus, id]
    );

    // Dismiss and mark read any pending in-system notifications for this request so it is immediately removed from alerts
    await pool.query(
      `UPDATE notifications 
       SET is_dismissed = TRUE, is_read = TRUE 
       WHERE request_id = ?`,
      [id]
    ).catch(() => {});

    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: newStatus,
      changedBy: req.user.id,
      actionName: isAdmin ? 'REQUEST_DELETED' : 'REQUEST_CANCELLED',
      userFacingMessage: isAdmin
        ? `Request ${dr.request_number} was deleted and archived by Super Admin.`
        : `Request ${dr.request_number} was cancelled and deleted by the recipient.`,
      internalNotes: 'Safe soft deletion; historical audit records and related documents preserved.',
    });

    await recordAudit({
      userId: req.user.id,
      action: 'DELETE_DOCUMENT_REQUEST',
      details: {
        requestId: dr.id,
        requestNumber: dr.request_number,
        previousStatus: dr.status,
        recipientEmail: dr.requester_email,
        deletedByRole: req.user.role,
      },
      req,
    });

    return res.status(200).json({
      success: true,
      message: `Request ${dr.request_number} deleted successfully.`,
    });
  } catch (err) {
    console.error('[documentRequests] deleteRequest error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete request.' });
  }
}

/**
 * PATCH /api/document-requests/:id/status
 * Generic status updater for admin
 */
async function updateRequestStatus(req, res) {
  const id = parseInt(req.params.id, 10);
  const { status, rejection_reason, assigned_to } = req.body;

  try {
    const [drRows] = await pool.query('SELECT * FROM document_requests WHERE id = ?', [id]);
    if (drRows.length === 0) return res.status(404).json({ success: false, message: 'Request not found.' });
    const dr = drRows[0];

    await pool.query(
      `UPDATE document_requests
       SET status = COALESCE(?, status),
           rejection_reason = COALESCE(?, rejection_reason),
           assigned_to = COALESCE(?, assigned_to),
           reviewed_by = ?,
           reviewed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [status || null, rejection_reason || null, assigned_to !== undefined ? assigned_to : null, req.user.id, id]
    );

    await recordRequestHistory({
      requestId: id,
      fromStatus: dr.status,
      toStatus: status || dr.status,
      changedBy: req.user.id,
      actionName: 'STATUS_UPDATED',
      userFacingMessage: `Status updated to ${status || dr.status}.`,
    });

    return res.status(200).json({ success: true, message: 'Request status updated.' });
  } catch (err) {
    console.error('[documentRequests] updateStatus error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update status.' });
  }
}

module.exports = {
  getRequestTypes,
  manageRequestTypes,
  createRequestType,
  updateRequestType,
  getMyProfile,
  validateRecipientId,
  createRequest,
  resubmitRequest,
  respondClarification,
  getMyRequests,
  getMyRequestStats,
  getMyReceivedDocuments,
  getRequestTimeline,
  getAllRequests,
  getRequestById,
  validateRequest,
  requestMoreInfo,
  rejectRequest,
  assignGenerator,
  acceptAssignment,
  generateDocForRequest,
  listGenerators,
  getAvailableTemplates,
  getAdminRequestStats,
  deleteRequest,
  updateRecipientRequest,
  updateRequestStatus,
  syncRequestDocStatus,
};
