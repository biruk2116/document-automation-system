-- Migration 024: Add document_requests table and employee_id to users
--
-- Enables external users (e.g. role 'recipient') to submit requests for documents,
-- tracks request lifecycle statuses (Pending, Under Review, Accepted, In Progress, Rejected, Approved, Delivered),
-- and allows SUPER_ADMIN to review, accept/reject, assign to generators, or generate directly.

-- 1. Add employee_id to users
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS employee_id VARCHAR(100) NULL;

CREATE INDEX IF NOT EXISTS idx_users_employee_id ON users(employee_id);

-- 2. Create document_requests table
CREATE TABLE IF NOT EXISTS document_requests (
  id SERIAL PRIMARY KEY,
  request_number VARCHAR(50) NOT NULL UNIQUE,
  user_id INT NOT NULL,
  requester_name VARCHAR(255) NOT NULL,
  requester_email VARCHAR(255) NOT NULL,
  employee_id VARCHAR(100) NOT NULL,
  document_type VARCHAR(255) NOT NULL,
  template_id INT NULL,
  purpose TEXT NOT NULL,
  additional_info TEXT NULL,
  status VARCHAR(50) NOT NULL DEFAULT 'Pending',
  rejection_reason TEXT NULL,
  assigned_to INT NULL,
  assigned_at TIMESTAMP NULL,
  reviewed_by INT NULL,
  reviewed_at TIMESTAMP NULL,
  generated_doc_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (template_id) REFERENCES templates(id) ON DELETE SET NULL,
  FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (generated_doc_id) REFERENCES generated_docs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_doc_requests_user_id ON document_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_doc_requests_status ON document_requests(status);
CREATE INDEX IF NOT EXISTS idx_doc_requests_assigned_to ON document_requests(assigned_to);
CREATE INDEX IF NOT EXISTS idx_doc_requests_generated_doc ON document_requests(generated_doc_id);
