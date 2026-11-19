-- Run these statements in your MySQL or TiDB database once.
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

-- Existing installations can apply migrations/001_auth_sessions.sql separately.
CREATE TABLE IF NOT EXISTS auth_sessions (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT NULL DEFAULT NULL,
  INDEX idx_auth_sessions_user (user_id),
  INDEX idx_auth_sessions_expiry (expires_at)
);
