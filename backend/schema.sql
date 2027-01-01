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

-- Existing installations use migrations/002_matchmaking_safety.sql after guarded preflight.
-- Additive/idempotent foundation only. Apply after verified preflight in chatzy.
-- Logical relationships and state combinations are validated by repositories, not cascading FKs.
CREATE TABLE IF NOT EXISTS matches (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  creation_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  deployment_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  server_epoch CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_a_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_b_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(16) NOT NULL,
  publication_state VARCHAR(16) NOT NULL,
  created_at BIGINT NOT NULL,
  started_at BIGINT NULL DEFAULT NULL,
  ended_at BIGINT NULL DEFAULT NULL,
  end_reason VARCHAR(32) NULL DEFAULT NULL,
  UNIQUE KEY uq_matches_creation (creation_key),
  INDEX idx_matches_recovery (deployment_id, status, server_epoch),
  INDEX idx_matches_user_a (deployment_id, user_a_id, ended_at),
  INDEX idx_matches_user_b (deployment_id, user_b_id, ended_at),
  INDEX idx_matches_retention (deployment_id, ended_at, id)
);

CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  blocked_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id),
  INDEX idx_blocks_reverse (blocked_id, blocker_id)
);

CREATE TABLE IF NOT EXISTS user_reports (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  match_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reporter_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  subject_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  category VARCHAR(32) NOT NULL,
  status VARCHAR(16) NOT NULL,
  created_at BIGINT NOT NULL,
  reviewed_at BIGINT NULL DEFAULT NULL,
  reviewed_by CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL DEFAULT NULL,
  resolution VARCHAR(24) NULL DEFAULT NULL,
  review_version BIGINT NOT NULL DEFAULT 0,
  last_review_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL DEFAULT NULL,
  UNIQUE KEY uq_reports_reporter_match (reporter_id, match_id),
  UNIQUE KEY uq_reports_review_key (last_review_key),
  INDEX idx_reports_quota (reporter_id, created_at),
  INDEX idx_reports_review (status, created_at, id),
  INDEX idx_reports_context (match_id, created_at),
  INDEX idx_reports_subject (subject_id, created_at)
);

-- Existing installations use migrations/003_student_profiles.sql.
-- Additive/idempotent student profile and campus discovery foundation.
-- Logical relationships are enforced by repositories without cascading FKs.
CREATE TABLE IF NOT EXISTS student_profiles (
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  department VARCHAR(80) NULL DEFAULT NULL,
  graduation_year INT NULL DEFAULT NULL,
  bio VARCHAR(280) NULL DEFAULT NULL,
  interests_json VARCHAR(512) NOT NULL,
  visibility VARCHAR(20) NOT NULL,
  show_graduation_year TINYINT(1) NOT NULL,
  updated_at BIGINT NOT NULL,
  INDEX idx_student_profiles_discovery (visibility, updated_at, user_id),
  INDEX idx_student_profiles_year (visibility, graduation_year, updated_at)
);
