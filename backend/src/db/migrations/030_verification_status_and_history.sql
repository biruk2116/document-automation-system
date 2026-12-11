-- Migration 030: Verification Status Model & Independent Verification History

ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS signature_format VARCHAR(64) DEFAULT 'adbe.pkcs7.detached';
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS signature_integrity_status VARCHAR(24) DEFAULT 'VALID';
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS certificate_trust_status VARCHAR(24) DEFAULT 'TRUSTED';
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS authenticity_status VARCHAR(24) DEFAULT 'AUTHENTIC';
ALTER TABLE digital_signatures ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS document_verifications (
  id BIGSERIAL PRIMARY KEY,
  doc_id INT NOT NULL REFERENCES generated_docs(id) ON DELETE CASCADE,
  verification_code VARCHAR(40),
  verified_by_user_id INT REFERENCES users(id) ON DELETE SET NULL,
  verification_source VARCHAR(32) NOT NULL DEFAULT 'INTERNAL',
  signature_integrity VARCHAR(24) NOT NULL,
  certificate_trust VARCHAR(24) NOT NULL,
  document_workflow VARCHAR(24) NOT NULL,
  document_authenticity VARCHAR(24) NOT NULL,
  details_json TEXT,
  ip_address VARCHAR(45),
  verified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_doc_verifications_doc_id ON document_verifications(doc_id);
CREATE INDEX IF NOT EXISTS idx_doc_verifications_verified_at ON document_verifications(verified_at);
