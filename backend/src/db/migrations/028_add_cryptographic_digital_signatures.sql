-- Migration 028: Add Cryptographic Digital Signatures & Versioning
-- Supports real PKCS#7 / CMS / X.509 embedded PDF signatures with versioning and audit integrity

-- 1. Table for immutable document version tracking (preserves original draft when signed)
CREATE TABLE IF NOT EXISTS document_versions (
  id SERIAL PRIMARY KEY,
  doc_id INT NOT NULL,
  version_number INT NOT NULL DEFAULT 1,
  version_type VARCHAR(50) NOT NULL, -- 'draft', 'signed'
  file_path VARCHAR(255) NOT NULL,
  file_hash VARCHAR(128) NOT NULL,
  created_by INT,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (doc_id) REFERENCES generated_docs(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_doc_versions_doc_id ON document_versions(doc_id);

-- 2. Table for individual approver X.509 certificates and encrypted PKCS#12 bundles
CREATE TABLE IF NOT EXISTS approver_certificates (
  id SERIAL PRIMARY KEY,
  approver_id INT NOT NULL UNIQUE,
  certificate_pem TEXT NOT NULL,
  encrypted_p12 TEXT NOT NULL,
  p12_salt VARCHAR(64) NOT NULL,
  p12_iv VARCHAR(64) NOT NULL,
  p12_auth_tag VARCHAR(64) NOT NULL,
  serial_number VARCHAR(128) NOT NULL,
  subject_dn VARCHAR(255) NOT NULL,
  issuer_dn VARCHAR(255) NOT NULL,
  valid_from TIMESTAMP NOT NULL,
  valid_to TIMESTAMP NOT NULL,
  fingerprint_sha256 VARCHAR(128) NOT NULL,
  is_revoked SMALLINT NOT NULL DEFAULT 0,
  revoked_at TIMESTAMP,
  revocation_reason TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (approver_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_approver_certs_user ON approver_certificates(approver_id);

-- 3. Enhance digital_signatures table for cryptographic auditability
DO $$
BEGIN
  -- Make visual_signature_text nullable to decouple from pseudo-approval text
  ALTER TABLE digital_signatures ALTER COLUMN visual_signature_text DROP NOT NULL;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS signature_algorithm VARCHAR(64) DEFAULT 'RSA-SHA256';
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS digest_algorithm VARCHAR(32) DEFAULT 'SHA-256';
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS certificate_serial VARCHAR(128);
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS certificate_issuer VARCHAR(255);
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS certificate_subject VARCHAR(255);
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS cert_valid_from TIMESTAMP;
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS cert_valid_to TIMESTAMP;
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS verification_status VARCHAR(64) DEFAULT 'VALID';
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS document_version_id INT;
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS signature_hash VARCHAR(128);
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS pkcs7_detached_length INT;
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS byte_range VARCHAR(100);

-- 4. Foreign key for document_version_id if versions table exists
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'fk_sig_doc_version' AND table_name = 'digital_signatures'
  ) THEN
    ALTER TABLE digital_signatures
    ADD CONSTRAINT fk_sig_doc_version
    FOREIGN KEY (document_version_id) REFERENCES document_versions(id) ON DELETE SET NULL;
  END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;
