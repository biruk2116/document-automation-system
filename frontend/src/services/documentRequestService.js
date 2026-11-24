import { api } from './api';

export const documentRequestService = {
  // --- Document Types Configuration ---
  getRequestTypes: () => api.get('/document-requests/types'),
  manageRequestTypes: () => api.get('/document-requests/types/manage'),
  createRequestType: (data) => api.post('/document-requests/types', data),
  updateRequestType: (id, data) => api.put(`/document-requests/types/${id}`, data),

  // --- Recipient Profile & Identity Verification ---
  getMyProfile: () => api.get('/document-requests/my-profile'),
  validateId: (id) => api.get(`/document-requests/validate-id?id=${encodeURIComponent(id)}`),

  // --- Recipient Operations ---
  create: (data) => api.post('/document-requests', data),
  update: (id, data) => api.put(`/document-requests/${id}`, data),
  resubmit: (id, data) => api.post(`/document-requests/${id}/resubmit`, data),
  respondClarification: (id, response) => api.post(`/document-requests/${id}/respond-clarification`, { response }),
  getMyRequests: () => api.get('/document-requests/my'),
  getMyStats: () => api.get('/document-requests/my-stats'),
  getMyReceivedDocuments: () => api.get('/document-requests/my-received-docs'),
  getTimeline: (id) => api.get(`/document-requests/${id}/timeline`),
  getAvailableTemplates: () => api.get('/document-requests/templates'),

  // --- Super Admin & Management Operations ---
  getAll: (filters = {}) => {
    const params = new URLSearchParams();
    if (filters.status && filters.status !== 'all') params.set('status', filters.status);
    if (filters.view) params.set('view', filters.view);
    if (filters.q) params.set('q', filters.q);
    if (filters.assigned_to) params.set('assigned_to', filters.assigned_to);
    const qs = params.toString();
    return api.get(`/document-requests/all${qs ? `?${qs}` : ''}`);
  },

  getById: (id) => api.get(`/document-requests/${id}`),
  getAdminOverviewStats: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return api.get(`/document-requests/stats/overview${qs ? `?${qs}` : ''}`);
  },

  validateRequest: (id, notes = '') => api.post(`/document-requests/${id}/validate`, { notes }),
  requestMoreInfo: (id, message) => api.post(`/document-requests/${id}/request-info`, { message }),
  rejectRequest: (id, { rejection_category, rejection_explanation, allow_resubmission }) =>
    api.post(`/document-requests/${id}/reject`, {
      rejection_category,
      rejection_explanation,
      allow_resubmission,
    }),

  assignGenerator: (id, { generator_id, priority = 'Normal', due_date = null, instructions = '' }) =>
    api.post(`/document-requests/${id}/assign`, {
      generator_id,
      priority,
      due_date,
      instructions,
    }),

  acceptAssignment: (id) => api.post(`/document-requests/${id}/accept`),

  generateDoc: (id, templateId, approverId = null) =>
    api.post(`/document-requests/${id}/generate`, {
      template_id: templateId,
      approver_id: approverId,
    }),

  updateStatus: (id, payload) => api.patch(`/document-requests/${id}/status`, payload),
  deleteRequest: (id) => api.delete(`/document-requests/${id}`),
  listGenerators: () => api.get('/document-requests/generators'),
};
