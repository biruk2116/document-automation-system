-- Migration 025: Update user & request fields and create notifications table
--
-- 1. Ensure phone and employee_id in users are nullable
ALTER TABLE users ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE users ALTER COLUMN employee_id DROP NOT NULL;

-- 2. Ensure document_type and employee_id in document_requests are nullable
ALTER TABLE document_requests ALTER COLUMN document_type DROP NOT NULL;
ALTER TABLE document_requests ALTER COLUMN employee_id DROP NOT NULL;

-- 3. Create notifications table for real-time alerting between Super Admin, Generator, and User
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL,
  message TEXT NOT NULL,
  request_id INT NULL,
  sender_id INT NULL,
  link VARCHAR(255) NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (request_id) REFERENCES document_requests(id) ON DELETE SET NULL,
  FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_is_read ON notifications(is_read);
CREATE INDEX IF NOT EXISTS idx_notifications_request_id ON notifications(request_id);
