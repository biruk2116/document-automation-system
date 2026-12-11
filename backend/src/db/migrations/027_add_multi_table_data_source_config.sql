-- Migration 027: Add data_source_config to templates table
-- Enables single database connection with multi-table mapping, cross-table joins,
-- and one-to-one / one-to-many relationship document generation.

ALTER TABLE templates ADD COLUMN IF NOT EXISTS data_source_config TEXT;
