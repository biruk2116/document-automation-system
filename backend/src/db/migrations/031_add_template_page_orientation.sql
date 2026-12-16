-- Migration 031: Add A4 page orientation support to templates ('portrait' | 'landscape')
ALTER TABLE templates
  ADD COLUMN IF NOT EXISTS page_orientation VARCHAR(20) NOT NULL DEFAULT 'portrait';
