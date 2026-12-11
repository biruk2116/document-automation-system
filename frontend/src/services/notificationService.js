import { api } from './api';

export const notificationService = {
  getAll: () => api.get('/notifications'),
  markRead: (type, id) => (id ? api.post(`/notifications/${type}/${id}/read`) : api.post(`/notifications/${type}/read`)),
  markReadById: (id) => api.patch(`/notifications/${id}/read`),
  markAllRead: (keys = []) => api.post('/notifications/mark-all-read', { keys }),
  dismiss: (type, id) => (id ? api.post(`/notifications/${type}/${id}/dismiss`) : api.post(`/notifications/${type}/dismiss`)),
  dismissById: (id) => api.post(`/notifications/${id}/dismiss`),
};
