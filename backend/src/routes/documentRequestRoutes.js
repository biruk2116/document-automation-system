const express = require('express');
const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const { ROLES } = require('../utils/roles');
const {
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
  streamMyRequests,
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
} = require('../controllers/documentRequestController');

const adminOnly = requireRole(ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN);
const canGenerate = requireRole(ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN, ROLES.GENERATOR, ROLES.APPROVER);

// Configuration & types
router.get('/types', requireAuth, getRequestTypes);
router.get('/types/manage', requireAuth, adminOnly, manageRequestTypes);
router.post('/types', requireAuth, adminOnly, createRequestType);
router.put('/types/:id', requireAuth, adminOnly, updateRequestType);

// Verified profile for recipient
router.get('/my-profile', requireAuth, getMyProfile);
router.get('/validate-id', requireAuth, validateRecipientId);

// External user / recipient operations
router.post('/', requireAuth, createRequest);
router.post('/:id/resubmit', requireAuth, resubmitRequest);
router.post('/:id/respond-clarification', requireAuth, respondClarification);
router.get('/my', requireAuth, getMyRequests);
router.get('/my/stream', requireAuth, streamMyRequests);
router.get('/my-stats', requireAuth, getMyRequestStats);
router.get('/my-received-docs', requireAuth, getMyReceivedDocuments);
router.get('/templates', requireAuth, getAvailableTemplates);
router.get('/:id/timeline', requireAuth, getRequestTimeline);

// Admin & management routes
router.get('/stats/overview', requireAuth, adminOnly, getAdminRequestStats);
router.get('/all', requireAuth, canGenerate, getAllRequests);
router.get('/generators', requireAuth, adminOnly, listGenerators);
router.get('/:id', requireAuth, getRequestById);

// Workflow state transition endpoints
router.post('/:id/validate', requireAuth, adminOnly, validateRequest);
router.post('/:id/request-info', requireAuth, adminOnly, requestMoreInfo);
router.post('/:id/reject', requireAuth, adminOnly, rejectRequest);
router.post('/:id/assign', requireAuth, adminOnly, assignGenerator);
router.post('/:id/accept', requireAuth, canGenerate, acceptAssignment);
router.post('/:id/generate', requireAuth, canGenerate, generateDocForRequest);
router.patch('/:id/status', requireAuth, adminOnly, updateRequestStatus);
router.put('/:id', requireAuth, updateRecipientRequest);
router.delete('/:id', requireAuth, deleteRequest);

module.exports = router;
