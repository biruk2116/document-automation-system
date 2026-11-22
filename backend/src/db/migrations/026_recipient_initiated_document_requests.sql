-- Migration 026: Recipient-Initiated Document Requests (Workflow B)
-- Full enterprise-grade support for Document Types, Dynamic Forms,
-- Request Status History, Resubmissions, and Generator Assignments.

-- 1. Create document_request_types table for admin-configurable document types and dynamic form fields
CREATE TABLE IF NOT EXISTS document_request_types (
  id SERIAL PRIMARY KEY,
  name VARCHAR(150) NOT NULL UNIQUE,
  code VARCHAR(50) NOT NULL UNIQUE,
  category VARCHAR(100) DEFAULT 'General',
  description TEXT,
  template_id INT REFERENCES templates(id) ON DELETE SET NULL,
  fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_req_types_active ON document_request_types(is_active);
CREATE INDEX IF NOT EXISTS idx_req_types_code ON document_request_types(code);

-- 2. Add columns to document_requests table
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS request_type_id INT REFERENCES document_request_types(id) ON DELETE SET NULL;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS request_data JSONB DEFAULT '{}'::jsonb;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS verified_profile JSONB DEFAULT '{}'::jsonb;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS verification_status VARCHAR(50) DEFAULT 'VERIFIED';
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS verification_notes TEXT;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS rejection_category VARCHAR(100);
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS rejection_explanation TEXT;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS allow_resubmission BOOLEAN DEFAULT TRUE;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS is_resubmitted BOOLEAN DEFAULT FALSE;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS resubmission_count INT DEFAULT 0;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS priority VARCHAR(20) DEFAULT 'Normal';
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS due_date TIMESTAMP;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS assignment_instructions TEXT;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS admin_notes TEXT;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS clarification_message TEXT;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS clarification_response TEXT;
ALTER TABLE document_requests ADD COLUMN IF NOT EXISTS attachments JSONB DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_doc_requests_type_id ON document_requests(request_type_id);
CREATE INDEX IF NOT EXISTS idx_doc_requests_priority ON document_requests(priority);
CREATE INDEX IF NOT EXISTS idx_doc_requests_resubmitted ON document_requests(is_resubmitted);

-- 3. Create document_request_history table for immutable workflow tracking timeline
CREATE TABLE IF NOT EXISTS document_request_history (
  id SERIAL PRIMARY KEY,
  request_id INT NOT NULL REFERENCES document_requests(id) ON DELETE CASCADE,
  from_status VARCHAR(50),
  to_status VARCHAR(50) NOT NULL,
  changed_by INT REFERENCES users(id) ON DELETE SET NULL,
  action_name VARCHAR(100) NOT NULL,
  user_facing_message TEXT,
  internal_notes TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_req_history_request_id ON document_request_history(request_id);
CREATE INDEX IF NOT EXISTS idx_req_history_created_at ON document_request_history(created_at);

-- 4. Seed default document request types with configured dynamic form fields
INSERT INTO document_request_types (name, code, category, description, fields)
VALUES
  (
    'Academic Transcript',
    'ACADEMIC_TRANSCRIPT',
    'Academic',
    'Official academic transcript detailing coursework, grades, and cumulative GPA.',
    '[
      {"name": "academic_year", "label": "Academic Year", "type": "text", "required": true, "placeholder": "e.g. 2024/2025"},
      {"name": "semester", "label": "Semester", "type": "select", "required": true, "options": ["Semester 1", "Semester 2", "Summer Session", "Full Academic Year"]},
      {"name": "purpose", "label": "Purpose of Request", "type": "text", "required": true, "placeholder": "e.g. Graduate School Application, Employment"},
      {"name": "copies", "label": "Number of Copies", "type": "number", "required": true, "defaultValue": 1},
      {"name": "additional_info", "label": "Additional Information / Instructions", "type": "textarea", "required": false, "placeholder": "Optional specific notes for the registrar..."}
    ]'::jsonb
  ),
  (
    'Enrollment Certificate',
    'ENROLLMENT_CERT',
    'Academic',
    'Official verification of active student enrollment status for visas, insurance, or banking.',
    '[
      {"name": "academic_year", "label": "Academic Year", "type": "text", "required": true, "placeholder": "e.g. 2024/2025"},
      {"name": "purpose", "label": "Purpose of Request", "type": "text", "required": true, "placeholder": "e.g. Visa renewal, health insurance, bank account"},
      {"name": "addressee", "label": "Addressed To (Organization / Embassy)", "type": "text", "required": false, "placeholder": "e.g. Embassy of Germany / Commercial Bank"},
      {"name": "additional_info", "label": "Additional Information", "type": "textarea", "required": false}
    ]'::jsonb
  ),
  (
    'Student Confirmation Letter',
    'STUDENT_CONFIRMATION',
    'Academic',
    'Official letter confirming student standing, major, and expected graduation.',
    '[
      {"name": "current_level", "label": "Current Year / Level", "type": "select", "required": true, "options": ["Year 1 (Freshman)", "Year 2 (Sophomore)", "Year 3 (Junior)", "Year 4 (Senior)", "Postgraduate"]},
      {"name": "purpose", "label": "Purpose of Request", "type": "text", "required": true, "placeholder": "e.g. Internship application, scholarship"},
      {"name": "expected_graduation", "label": "Expected Graduation Date", "type": "text", "required": false, "placeholder": "e.g. June 2026"},
      {"name": "additional_info", "label": "Additional Information", "type": "textarea", "required": false}
    ]'::jsonb
  ),
  (
    'Graduation Certificate',
    'GRADUATION_CERT',
    'Academic',
    'Official document certifying degree completion and graduation.',
    '[
      {"name": "graduation_year", "label": "Graduation Year", "type": "text", "required": true, "placeholder": "e.g. 2024"},
      {"name": "degree_program", "label": "Degree / Faculty", "type": "text", "required": true, "placeholder": "e.g. B.Sc. in Computer Science"},
      {"name": "purpose", "label": "Purpose of Request", "type": "text", "required": true, "placeholder": "e.g. Employment verification"},
      {"name": "additional_info", "label": "Additional Information", "type": "textarea", "required": false}
    ]'::jsonb
  ),
  (
    'Employment Certificate',
    'EMPLOYMENT_CERT',
    'Employment',
    'Official certificate verifying employment period, title, and organization affiliation.',
    '[
      {"name": "employment_period", "label": "Employment Period", "type": "text", "required": true, "placeholder": "e.g. March 2022 – Present"},
      {"name": "purpose", "label": "Purpose of Request", "type": "text", "required": true, "placeholder": "e.g. Loan application, immigration, work permit"},
      {"name": "addressee", "label": "Addressed To (Optional)", "type": "text", "required": false, "placeholder": "e.g. To Whom It May Concern"},
      {"name": "additional_info", "label": "Additional Information", "type": "textarea", "required": false}
    ]'::jsonb
  ),
  (
    'Salary Certificate',
    'SALARY_CERT',
    'Employment',
    'Official statement of remuneration, salary breakdown, and allowances.',
    '[
      {"name": "bank_name", "label": "Bank / Financial Institution", "type": "text", "required": true, "placeholder": "e.g. Commercial Bank of Ethiopia"},
      {"name": "purpose", "label": "Purpose of Request", "type": "text", "required": true, "placeholder": "e.g. Personal loan, mortgage application"},
      {"name": "include_allowances", "label": "Include Allowances / Bonus", "type": "select", "required": true, "options": ["Yes (Full Breakdown)", "Base Salary Only"]},
      {"name": "additional_info", "label": "Additional Information", "type": "textarea", "required": false}
    ]'::jsonb
  )
ON CONFLICT (code) DO NOTHING;
