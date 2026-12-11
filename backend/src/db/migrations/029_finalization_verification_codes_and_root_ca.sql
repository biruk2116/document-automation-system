-- Migration 029: Document Finalization (FINAL status), Verification Codes, HMAC Integrity & Organizational Root CA
-- Preserves all existing records, tables, statuses ('draft', 'pending', 'signed', 'rejected', 'delivered'), and workflows.

-- 1. Safely extend document_status enum (if PostgreSQL enum type exists) to support 'final'
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'document_status') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum
      WHERE enumlabel = 'final' AND enumtypid = 'document_status'::regtype
    ) THEN
      ALTER TYPE document_status ADD VALUE 'final';
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- 2. Safely extend action_type and audit_action enums for signing/finalization/public verify audit trail
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'audit_action') THEN
    IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'CRYPTO_SIGN' AND enumtypid = 'audit_action'::regtype) THEN
      ALTER TYPE audit_action ADD VALUE 'CRYPTO_SIGN';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'FINALIZE_DOCUMENT' AND enumtypid = 'audit_action'::regtype) THEN
      ALTER TYPE audit_action ADD VALUE 'FINALIZE_DOCUMENT';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'PUBLIC_VERIFY' AND enumtypid = 'audit_action'::regtype) THEN
      ALTER TYPE audit_action ADD VALUE 'PUBLIC_VERIFY';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'CERTIFICATE_ISSUED' AND enumtypid = 'audit_action'::regtype) THEN
      ALTER TYPE audit_action ADD VALUE 'CERTIFICATE_ISSUED';
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'action_type') THEN
    IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'CRYPTO_SIGN' AND enumtypid = 'action_type'::regtype) THEN
      ALTER TYPE action_type ADD VALUE 'CRYPTO_SIGN';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'FINALIZE_DOCUMENT' AND enumtypid = 'action_type'::regtype) THEN
      ALTER TYPE action_type ADD VALUE 'FINALIZE_DOCUMENT';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'PUBLIC_VERIFY' AND enumtypid = 'action_type'::regtype) THEN
      ALTER TYPE action_type ADD VALUE 'PUBLIC_VERIFY';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'CERTIFICATE_ISSUED' AND enumtypid = 'action_type'::regtype) THEN
      ALTER TYPE action_type ADD VALUE 'CERTIFICATE_ISSUED';
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- 3. Organizational Certificate Authority table for real X.509 CA -> Approver cert chain
CREATE TABLE IF NOT EXISTS das_certificate_authorities (
  id SERIAL PRIMARY KEY,
  ca_name VARCHAR(120) NOT NULL UNIQUE,
  certificate_pem TEXT NOT NULL,
  encrypted_p12 TEXT NOT NULL,
  p12_salt VARCHAR(64) NOT NULL,
  p12_iv VARCHAR(64) NOT NULL,
  p12_auth_tag VARCHAR(64) NOT NULL,
  serial_number VARCHAR(128) NOT NULL,
  subject_dn VARCHAR(255) NOT NULL,
  fingerprint_sha256 VARCHAR(128) NOT NULL,
  valid_from TIMESTAMP NOT NULL,
  valid_to TIMESTAMP NOT NULL,
  is_active SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 4. Link approver certificates to issuing CA
ALTER TABLE approver_certificates ADD COLUMN IF NOT EXISTS ca_id INT REFERENCES das_certificate_authorities(id) ON DELETE SET NULL;
ALTER TABLE approver_certificates ADD COLUMN IF NOT EXISTS issuer_fingerprint_sha256 VARCHAR(128);

-- 5. Add finalization & unique public verification code columns to generated_docs
ALTER TABLE generated_docs ADD COLUMN IF NOT EXISTS verification_code VARCHAR(40);
ALTER TABLE generated_docs ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMP;
ALTER TABLE generated_docs ADD COLUMN IF NOT EXISTS finalized_by INT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE generated_docs ADD COLUMN IF NOT EXISTS finalized_version_id INT;
ALTER TABLE generated_docs ADD COLUMN IF NOT EXISTS finalization_hmac VARCHAR(64);
ALTER TABLE generated_docs ADD COLUMN IF NOT EXISTS is_locked BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_generated_docs_verification_code
  ON generated_docs(verification_code)
  WHERE verification_code IS NOT NULL;

-- 6. Associate verification codes and HMAC seals with immutable document_versions
ALTER TABLE document_versions ADD COLUMN IF NOT EXISTS verification_code VARCHAR(40);
ALTER TABLE document_versions ADD COLUMN IF NOT EXISTS is_final BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE document_versions ADD COLUMN IF NOT EXISTS hmac_signature VARCHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_document_versions_verification_code
  ON document_versions(verification_code)
  WHERE verification_code IS NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'fk_generated_docs_finalized_version' AND table_name = 'generated_docs'
  ) THEN
    ALTER TABLE generated_docs
      ADD CONSTRAINT fk_generated_docs_finalized_version
      FOREIGN KEY (finalized_version_id) REFERENCES document_versions(id) ON DELETE SET NULL;
  END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- 7. Enforce database-level immutability: FINAL / locked documents cannot revert to DRAFT/PENDING/REJECTED
CREATE OR REPLACE FUNCTION prevent_final_status_downgrade()
RETURNS TRIGGER AS $$
BEGIN
  IF (OLD.status::text = 'final' OR OLD.is_locked = TRUE) THEN
    IF NEW.status::text IN ('draft', 'pending', 'rejected') THEN
      RAISE EXCEPTION 'Security policy violation: FINAL or locked document cannot revert to %', NEW.status;
    END IF;
    IF OLD.verification_code IS NOT NULL AND NEW.verification_code IS DISTINCT FROM OLD.verification_code THEN
      RAISE EXCEPTION 'Security policy violation: verification_code is immutable once finalized';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_final_status_downgrade ON generated_docs;
CREATE TRIGGER trg_prevent_final_status_downgrade
  BEFORE UPDATE ON generated_docs
  FOR EACH ROW
  EXECUTE FUNCTION prevent_final_status_downgrade();
