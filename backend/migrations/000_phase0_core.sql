-- Baseline Phase 0 schema extracted idempotently for tracked staging/production migrations.
-- Mirrors backend/schema.sql exactly; do not run GRANT, CREATE DATABASE, or DML here.
CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) PRIMARY KEY,
  email VARCHAR(254) NOT NULL UNIQUE,
  display_name VARCHAR(60) NOT NULL,
  college_domain VARCHAR(253) NOT NULL,
  email_verified BOOLEAN NOT NULL DEFAULT TRUE,
  adult_attested BOOLEAN NOT NULL DEFAULT TRUE,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_users_college_domain (college_domain)
);

CREATE TABLE IF NOT EXISTS verification_otps (
  email VARCHAR(254) PRIMARY KEY,
  display_name VARCHAR(60) NOT NULL,
  otp_hash CHAR(64) NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  sent_count INT NOT NULL DEFAULT 1,
  sent_window_started_at BIGINT NOT NULL,
  last_sent_at BIGINT NOT NULL,
  INDEX idx_verification_expiry (expires_at)
);
