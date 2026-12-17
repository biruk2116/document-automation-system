const express = require('express');
const router = express.Router();
const { requireAuth, requireDocStreamAuth, requireRole } = require('../middleware/auth');
const { ROLES } = require('../utils/roles');
const {
  previewDocument,
  generateDocument,
  generateBulkDocuments,
  validateBulkGeneration,
  getBulkStatus,
  getDocumentViewLink,
  viewDocument,
  downloadDocument,
  deleteDocument,
  resubmitDocument,
  listRejectedDocuments,
  getRejectionContext,
  correctAndResubmitDocument,
  getApprovedDocMetaByToken,
  streamApprovedDocPdfByToken,
} = require('../controllers/documentController');

// RBAC matrix: "Generate a PDF (Single/Bulk)" — super_admin, system_admin, generator, approver
const canGenerate = requireRole(ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN, ROLES.GENERATOR, ROLES.APPROVER);

router.get('/rejected', requireAuth, canGenerate, listRejectedDocuments);
router.get('/:id/rejection-context', requireAuth, canGenerate, getRejectionContext);
router.post('/:id/correct-and-resubmit', requireAuth, canGenerate, correctAndResubmitDocument);

router.post('/preview', requireAuth, canGenerate, previewDocument);
router.post('/validate-bulk', requireAuth, canGenerate, validateBulkGeneration);
router.post('/generate', requireAuth, canGenerate, generateDocument);
router.post('/generate/bulk', requireAuth, canGenerate, generateBulkDocuments);
router.get('/bulk-status/:jobId', requireAuth, canGenerate, getBulkStatus);
router.get('/approved-view/:token', requireAuth, getApprovedDocMetaByToken);
router.get('/approved-view/:token/pdf', requireAuth, streamApprovedDocPdfByToken);
router.get('/:id/view-link', requireAuth, getDocumentViewLink);
router.get('/:id/view/:filename?', requireDocStreamAuth, viewDocument);
router.get('/:id/download/:filename?', requireDocStreamAuth, downloadDocument); // role checked inside controller
// Ownership/admin check happens inside the controller (owner-or-admin), same pattern
// as downloadDocument's role check above — canGenerate here is just "must be a role
// that's allowed to have generated documents in the first place".
router.delete('/:id', requireAuth, canGenerate, deleteDocument);
// Edit & Resubmit for a rejected document — ownership/admin check happens inside
// the controller (owner-or-admin), same pattern as delete above.
router.post('/:id/resubmit', requireAuth, canGenerate, resubmitDocument);

module.exports = router;
