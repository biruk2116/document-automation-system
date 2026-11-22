const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const {
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  dismissNotification,
} = require('../controllers/notificationController');

router.get('/', requireAuth, getNotifications);
router.post('/mark-all-read', requireAuth, markAllNotificationsRead);
router.patch('/:id/read', requireAuth, markNotificationRead);
router.post('/:id/read', requireAuth, markNotificationRead);
router.post('/:type/:id/read', requireAuth, markNotificationRead);
router.post('/:id/dismiss', requireAuth, dismissNotification);
router.post('/:type/:id/dismiss', requireAuth, dismissNotification);

module.exports = router;
