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
