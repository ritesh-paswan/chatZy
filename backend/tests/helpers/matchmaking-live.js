import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import mysql from 'mysql2/promise';
import {
  resolveIsolatedTestDbConfig,
  assertApprovedDisposableTargetProof,
  applySanitizedProcessEnv,
  toMysqlConnectionOptions
} from '../../src/test-db-env.js';
import {
  assertNoFixtureRecovery,
  verifiedConnection,
  inspectDatabase
} from '../../src/matchmaking/database-preflight.js';
import { TABLES } from '../../src/matchmaking/schema.js';
import { MatchmakingRepository } from '../../src/matchmaking/repository.js';
import { CATEGORIES, END_REASONS, FoundationError } from '../../src/matchmaking/validation.js';
import { otpHash } from '../../src/auth-utils.js';
import { PRECHECK_SQL, verifyEmptyDatabaseRows } from './latency-diagnostic.js';
import { isAllowedCleanupSql } from './foundation-live.js';
import { settledConcurrent } from './foundation-tracker.js';

const DEFAULT_BACKEND_DIRECTORY = path.resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const frontendRequire = createRequire(new URL('../../../frontend/package.json', import.meta.url));
const defaultClientIO = frontendRequire('socket.io-client').io;

export const STAGE2_LIMITS = Object.freeze({
  precheckQueries: 50,
  workloadQueries: 90,
  cleanupQueries: 60,
  totalQueries: 200,
  connectTimeoutMs: 30000,
  helperSqlTimeoutMs: 15000,
  workloadDeadlineMs: 60000,
  cleanupDeadlineMs: 30000,
  repoSqlTimeoutMs: 3000,
  repoOperationDeadlineMs: 8000,
  poolConnectionLimit: 8
});

export const STAGE3_LIMITS = Object.freeze({
  precheckQueries: 50,
  workloadQueries: 380,
  cleanupQueries: 80,
  totalQueries: 510,
  connectTimeoutMs: 30000,
  helperSqlTimeoutMs: 15000,
  workloadDeadlineMs: 120000,
  cleanupDeadlineMs: 45000,
  repoSqlTimeoutMs: 3000,
  repoOperationDeadlineMs: 8000,
  poolConnectionLimit: 8
});

export const STAGE4_LIMITS = Object.freeze({
  precheckQueries: 50,
  workloadQueries: 600,
  cleanupQueries: 140,
  totalQueries: 790,
  connectTimeoutMs: 30000,
  helperSqlTimeoutMs: 15000,
  workloadDeadlineMs: 150000,
  cleanupDeadlineMs: 45000,
  repoSqlTimeoutMs: 3000,
  repoOperationDeadlineMs: 8000,
  poolConnectionLimit: 8
});

export const STAGE5_LIMITS = Object.freeze({
  precheckQueries: 50,
  warmupQueries: 12,
  workloadQueries: 650,
  cleanupQueries: 140,
  totalQueries: 840,
  connectTimeoutMs: 30000,
  helperSqlTimeoutMs: 15000,
  workloadDeadlineMs: 180000,
  cleanupDeadlineMs: 60000,
  repoSqlTimeoutMs: 3000,
  repoOperationDeadlineMs: 8000,
  poolConnectionLimit: 8
});

export const CONCURRENCY_LIMITS = Object.freeze({
  precheckQueries: 50,
  workloadQueriesByBatch: Object.freeze({ 2: 160, 4: 280, 8: 560 }),
  cleanupQueries: 160,
  maxWorkloadQueries: 600,
  maxCleanupQueries: 200,
  maxTotalQueries: 800,
  maxUsers: 8,
  connectTimeoutMs: 30000,
  helperSqlTimeoutMs: 15000,
  workloadDeadlineMs: 180000,
  cleanupDeadlineMs: 60000,
  repoSqlTimeoutMs: 3000,
  repoOperationDeadlineMs: 8000,
  poolConnectionLimit: 8
});

export const STAGE6_LIMITS = Object.freeze({
  maxUsers: 10,
  maxRampPerSecond: 10,
  warmupMs: 30_000,
  steadyMs: 60_000,
  churnMs: 30_000,
  precheckQueries: 50,
  warmupQueries: 12,
  workloadQueries: 600,
  cleanupQueries: 200,
  totalQueries: 800,
  connectTimeoutMs: 30_000,
  helperSqlTimeoutMs: 15_000,
  workloadDeadlineMs: 600_000,
  cleanupDeadlineMs: 60_000,
  repoSqlTimeoutMs: 3_000,
  repoReservationDeadlineMs: 5_000,
  repoOperationDeadlineMs: 8_000,
  poolConnectionLimit: 8,
  maxConcurrentWriters: 2,
  maxTimeoutRatePerMin: 5,
  maxSlowSqlWindows: 3,
  slowSqlWindowMs: 10_000,
  slowSqlP95ThresholdMs: 1_000,
  maxUnexpectedOutcomeRate: 0.02,
  minOutcomesForRateCheck: 50,
  maxCpuPercent: 85,
  maxEventLoopP95Ms: 100,
  maxRssBytes: 512 * 1024 * 1024,
  maxRssGrowthBytes: 128 * 1024 * 1024
});

export function summarizeLatencyMs(samples = []) {
  if (!Array.isArray(samples) || !samples.length) {
    return { samples: 0, min: null, p50: null, p95: null, max: null, avg: null };
  }
  const sorted = [...samples].filter(n => Number.isFinite(n)).sort((a, b) => a - b);
  if (!sorted.length) return { samples: 0, min: null, p50: null, p95: null, max: null, avg: null };
  const pct = p => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Math.round(sorted[idx] * 100) / 100;
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    samples: sorted.length,
    min: Math.round(sorted[0] * 100) / 100,
    p50: pct(50),
    p95: pct(95),
    max: Math.round(sorted[sorted.length - 1] * 100) / 100,
    avg: Math.round((sum / sorted.length) * 100) / 100
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_SQL_DANGER_RE = /;|\/\*|--|#|\b(?:INTO\s+(?:OUTFILE|DUMPFILE)|LOAD_FILE|SLEEP|BENCHMARK|DROP|ALTER|TRUNCATE|RENAME|GRANT|REVOKE)\b|(?<!\bSHOW\s)\bCREATE\b/i;
const MATCH_INSERT_SQL = "INSERT INTO matches (id,creation_key,deployment_id,server_epoch,user_a_id,user_b_id,status,publication_state,created_at,started_at,ended_at,end_reason) VALUES (?,?,?,?,?,?,'PENDING','UNPUBLISHED',?,NULL,NULL,NULL)";
const BLOCK_INSERT_SQL = 'INSERT INTO user_blocks (blocker_id,blocked_id,created_at) VALUES (?,?,?)';
const REPORT_INSERT_SQL = "INSERT INTO user_reports (id,match_id,reporter_id,subject_id,category,status,created_at,reviewed_at,reviewed_by,resolution,review_version,last_review_key) VALUES (?,?,?,?,?,'OPEN',?,NULL,NULL,NULL,0,NULL)";
const REPORT_REVIEW_STATUSES = new Set(['OPEN', 'REVIEWING', 'RESOLVED', 'DISMISSED']);

function boundedCap(value, fallback, maxAllowed, code = 'STAGE2_CONFIGURATION_INVALID') {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maxAllowed) {
    throw new FoundationError(code, 500);
  }
  return value;
}

function ownedIds(context) {
  const users = new Set((context.users || []).map(u => u.id));
  const sessions = new Set((context.sessions || []).map(s => s.id));
  const emails = new Set((context.users || []).map(u => u.email));
  const matches = new Set((context.manifest?.matches || context.matches || []).map(m => m.id));
  const creationKeys = new Set((context.manifest?.matches || context.matches || []).map(m => m.creationKey));
  const reports = new Set((context.manifest?.reports || context.reports || []).map(r => r.id));
  const probeIds = new Set(context.probeIds || []);
  return { users, sessions, emails, matches, creationKeys, reports, probeIds };
}

function normalizeSql(statement) {
  return String(statement || '').replace(/\s+/g, ' ').trim();
}

function hasValidSqlShape(sql, values) {
  if (!sql || SAFE_SQL_DANGER_RE.test(sql) || /\bLIMIT 10001\b/i.test(sql)) return false;
  if (!Array.isArray(values)) return false;
  const placeholders = (sql.match(/\?/g) || []).length;
  return placeholders === values.length;
}

function isAllowedBaseWorkloadSql(sql, values, context, { strictOwnedMatches = false } = {}) {
  if (['SELECT 1 AS ok', 'SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0', 'BEGIN PESSIMISTIC', 'START TRANSACTION', 'COMMIT', 'ROLLBACK'].includes(sql)) {
    return values.length === 0;
  }
  if (isAllowedCleanupSql(sql, 'verify', { values })) {
    return true;
  }

  const { users, sessions, emails, matches, probeIds } = ownedIds(context);
  const deploymentId = context.deploymentId;
  const domain = context.domain;

  if (sql === "INSERT INTO users (id,email,display_name,college_domain,email_verified,adult_attested,status) VALUES (?,?,?, ?,TRUE,TRUE,'active')" ||
      sql === "INSERT INTO users (id,email,display_name,college_domain,email_verified,adult_attested,status) VALUES (?,?,?,?,TRUE,TRUE,'active')") {
    return values.length === 4 && users.has(values[0]) && emails.has(values[1]) && typeof values[2] === 'string' && values[3] === domain;
  }
  if (sql === 'INSERT INTO auth_sessions (id,user_id,created_at,expires_at,revoked_at) VALUES (?,?,?,?,NULL)') {
    return values.length === 4 && sessions.has(values[0]) && users.has(values[1]);
  }
  if (sql === 'SELECT u.id, u.email, u.display_name, u.college_domain, u.status, u.email_verified, u.adult_attested, s.id AS session_id, s.expires_at, s.revoked_at FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND s.user_id=? LIMIT 1') {
    return values.length === 2 && ((sessions.has(values[0]) && users.has(values[1])) || probeIds.has(values[0]) || probeIds.has(values[1]));
  }
  const eligMatch = /^SELECT u\.id AS user_id,u\.status,u\.college_domain,u\.email_verified,u\.adult_attested,s\.id AS session_id,s\.expires_at,s\.revoked_at FROM auth_sessions s JOIN users u ON u\.id=s\.user_id WHERE s\.id IN \(([?,]+)\)$/.exec(sql);
  if (eligMatch) {
    return values.length >= 1 && values.every(v => sessions.has(v));
  }
  const blkMatch = /^SELECT blocker_id,blocked_id FROM user_blocks WHERE \(blocker_id=\? AND blocked_id IN \(([?,]+)\)\) OR \(blocked_id=\? AND blocker_id IN \(([?,]+)\)\)$/.exec(sql);
  if (blkMatch) {
    return values.length >= 4 && values.every(v => users.has(v));
  }
  if (sql === 'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE') {
    return values.length === 1 && users.has(values[0]);
  }
  if (sql === 'SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE') {
    return values.length === 1 && sessions.has(values[0]);
  }
  if (sql === 'UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, ?) WHERE id=? AND user_id=?') {
    return values.length === 3 && Number.isFinite(Number(values[0])) && sessions.has(values[1]) && users.has(values[2]);
  }
  if (sql === "SELECT id FROM matches WHERE deployment_id=? AND server_epoch<>? AND (status IN ('PENDING','ACTIVE') OR (status='ENDED' AND publication_state='UNPUBLISHED')) ORDER BY id LIMIT ?") {
    return values.length === 3 && values[0] === deploymentId && UUID_RE.test(String(values[1] || '')) && Number.isInteger(values[2]) && values[2] >= 1 && values[2] <= 100;
  }
  if (sql === 'SELECT * FROM matches WHERE id=? AND deployment_id=?' || sql === 'SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE') {
    if (values.length !== 2 || values[1] !== deploymentId) return false;
    return strictOwnedMatches ? (matches.has(values[0]) || probeIds.has(values[0])) : true;
  }
  if (sql === 'SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) LIMIT 1') {
    return values.length === 4 && values.every(v => users.has(v));
  }
  return false;
}

/**
 * Validates SQL executed during Stage 2 live workload (`!state.cleanup`) against
 * exact structural templates, placeholder counts, and owned synthetic fixture IDs.
 */
export function isAllowedStage2WorkloadSql(statement, values = [], context = {}) {
  const sql = normalizeSql(statement);
  if (!hasValidSqlShape(sql, values)) return false;
  return isAllowedBaseWorkloadSql(sql, values, context, { strictOwnedMatches: false });
}

/**
 * Validates SQL executed during Stage 3 two-student live workload (`!state.cleanup`),
 * extending Stage 2 templates strictly for owned match creation, activation,
 * publication, termination, epoch recovery, and pessimistic lock probes.
 */
export function isAllowedStage3WorkloadSql(statement, values = [], context = {}) {
  const sql = normalizeSql(statement);
  if (!hasValidSqlShape(sql, values)) return false;
  if (isAllowedBaseWorkloadSql(sql, values, context, { strictOwnedMatches: true })) return true;

  const { users, matches, creationKeys } = ownedIds(context);
  const deploymentId = context.deploymentId;

  if (sql === 'SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) FOR UPDATE') {
    return values.length === 4 && values.every(v => users.has(v));
  }
  if (sql === 'SELECT * FROM matches WHERE creation_key=? FOR UPDATE') {
    return values.length === 1 && UUID_RE.test(String(values[0] || ''));
  }
  if (sql === 'SELECT * FROM matches WHERE creation_key=? AND deployment_id=? FOR UPDATE') {
    return values.length === 2 && (creationKeys.has(values[0]) || UUID_RE.test(String(values[0] || ''))) && values[1] === deploymentId;
  }
  if (sql === "SELECT id FROM matches WHERE deployment_id=? AND status IN ('PENDING','ACTIVE') AND (user_a_id IN (?,?) OR user_b_id IN (?,?)) ORDER BY id FOR UPDATE") {
    return values.length === 5 && values[0] === deploymentId && values.slice(1).every(v => users.has(v));
  }
  if (sql === MATCH_INSERT_SQL) {
    return values.length === 7
      && UUID_RE.test(String(values[0] || ''))
      && UUID_RE.test(String(values[1] || ''))
      && values[2] === deploymentId
      && UUID_RE.test(String(values[3] || ''))
      && users.has(values[4])
      && users.has(values[5])
      && values[4] !== values[5]
      && Number.isSafeInteger(Number(values[6]));
  }
  if (sql === "UPDATE matches SET status='ACTIVE',started_at=? WHERE id=? AND deployment_id=? AND status='PENDING' AND publication_state='UNPUBLISHED'") {
    return values.length === 3 && Number.isSafeInteger(Number(values[0])) && matches.has(values[1]) && values[2] === deploymentId;
  }
  if (sql === "UPDATE matches SET publication_state='PUBLISHED' WHERE id=? AND deployment_id=? AND publication_state='UNPUBLISHED'") {
    return values.length === 2 && matches.has(values[0]) && values[1] === deploymentId;
  }
  if (sql === "UPDATE matches SET status='ENDED',ended_at=?,end_reason=?,publication_state=? WHERE id=? AND deployment_id=? AND status IN ('PENDING','ACTIVE')") {
    return values.length === 5
      && Number.isSafeInteger(Number(values[0]))
      && END_REASONS.includes(values[1])
      && ['UNPUBLISHED', 'PUBLISHED', 'ABORTED', 'UNCERTAIN'].includes(values[2])
      && matches.has(values[3])
      && values[4] === deploymentId;
  }
  if (sql === "UPDATE matches SET publication_state=? WHERE id=? AND deployment_id=? AND status='ENDED' AND publication_state='UNPUBLISHED'") {
    return values.length === 3
      && ['ABORTED', 'UNCERTAIN'].includes(values[0])
      && matches.has(values[1])
      && values[2] === deploymentId;
  }
  if (sql === "UPDATE matches SET status='ENDED',publication_state=?,ended_at=COALESCE(ended_at,?),end_reason=COALESCE(end_reason,?) WHERE id=? AND deployment_id=?") {
    return values.length === 5
      && ['PUBLISHED', 'ABORTED', 'UNCERTAIN'].includes(values[0])
      && Number.isSafeInteger(Number(values[1]))
      && END_REASONS.includes(values[2])
      && matches.has(values[3])
      && values[4] === deploymentId;
  }
  return false;
}

/**
 * Validates SQL executed during Stage 4 safety & admin moderation live workload
 * (`!state.cleanup`), extending Stage 3 templates strictly for owned participant
 * blocks, reports, admin review updates/pagination, suspension, and checks.
 */
export function isAllowedStage4WorkloadSql(statement, values = [], context = {}) {
  const sql = normalizeSql(statement);
  if (!hasValidSqlShape(sql, values)) return false;
  if (isAllowedStage3WorkloadSql(statement, values, context)) return true;

  const { users, matches, reports, probeIds } = ownedIds(context);
  const deploymentId = context.deploymentId;

  if (sql === 'SELECT created_at FROM user_blocks WHERE blocker_id=? AND blocked_id=? FOR UPDATE') {
    return values.length === 2 && users.has(values[0]) && users.has(values[1]) && values[0] !== values[1];
  }
  if (sql === 'SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=?') {
    return values.length === 1 && users.has(values[0]);
  }
  if (sql === BLOCK_INSERT_SQL) {
    return values.length === 3
      && users.has(values[0])
      && users.has(values[1])
      && values[0] !== values[1]
      && Number.isSafeInteger(Number(values[2]));
  }
  if (sql === 'SELECT * FROM user_reports WHERE reporter_id=? AND match_id=? FOR UPDATE') {
    return values.length === 2 && users.has(values[0]) && matches.has(values[1]);
  }
  if (sql === 'SELECT SUM(created_at>?) AS recent,COUNT(*) AS daily FROM user_reports WHERE reporter_id=? AND created_at>?') {
    return values.length === 3
      && Number.isSafeInteger(Number(values[0]))
      && users.has(values[1])
      && Number.isSafeInteger(Number(values[2]));
  }
  if (sql === REPORT_INSERT_SQL) {
    return values.length === 6
      && UUID_RE.test(String(values[0] || ''))
      && matches.has(values[1])
      && users.has(values[2])
      && users.has(values[3])
      && values[2] !== values[3]
      && CATEGORIES.includes(values[4])
      && Number.isSafeInteger(Number(values[5]));
  }
  if (sql === 'SELECT r.*,m.user_a_id,m.user_b_id,m.creation_key,m.server_epoch FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE r.id=? AND m.deployment_id=?'
    || sql === 'SELECT r.*,m.user_a_id,m.user_b_id FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE r.id=? AND m.deployment_id=?') {
    return values.length === 2 && (reports.has(values[0]) || probeIds.has(values[0])) && values[1] === deploymentId;
  }
  if (sql === 'SELECT r.* FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE m.deployment_id=? ORDER BY r.created_at,r.id LIMIT ?') {
    return values.length === 2 && values[0] === deploymentId && Number.isInteger(values[1]) && values[1] >= 2 && values[1] <= 26;
  }
  if (sql === 'SELECT r.* FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE m.deployment_id=? AND r.status=? ORDER BY r.created_at,r.id LIMIT ?') {
    return values.length === 3 && values[0] === deploymentId && REPORT_REVIEW_STATUSES.has(values[1]) && Number.isInteger(values[2]) && values[2] >= 2 && values[2] <= 26;
  }
  if (sql === 'SELECT r.* FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE m.deployment_id=? AND (r.created_at>? OR (r.created_at=? AND r.id>?)) ORDER BY r.created_at,r.id LIMIT ?') {
    return values.length === 5
      && values[0] === deploymentId
      && Number.isSafeInteger(Number(values[1]))
      && Number.isSafeInteger(Number(values[2]))
      && reports.has(values[3])
      && Number.isInteger(values[4])
      && values[4] >= 2
      && values[4] <= 26;
  }
  if (sql === 'SELECT r.* FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE m.deployment_id=? AND r.status=? AND (r.created_at>? OR (r.created_at=? AND r.id>?)) ORDER BY r.created_at,r.id LIMIT ?') {
    return values.length === 6
      && values[0] === deploymentId
      && REPORT_REVIEW_STATUSES.has(values[1])
      && Number.isSafeInteger(Number(values[2]))
      && Number.isSafeInteger(Number(values[3]))
      && reports.has(values[4])
      && Number.isInteger(values[5])
      && values[5] >= 2
      && values[5] <= 26;
  }
  if (sql === 'SELECT id FROM auth_sessions WHERE user_id=? ORDER BY id') {
    return values.length === 1 && users.has(values[0]);
  }
  if (sql === 'SELECT * FROM user_reports WHERE id=? AND match_id=? FOR UPDATE') {
    return values.length === 2 && reports.has(values[0]) && matches.has(values[1]);
  }
  if (sql === "UPDATE users SET status='disabled' WHERE id=?") {
    return values.length === 1 && users.has(values[0]);
  }
  if (sql === 'UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=?') {
    return values.length === 2 && Number.isSafeInteger(Number(values[0])) && users.has(values[1]);
  }
  if (sql === 'UPDATE user_reports SET status=?,reviewed_at=?,reviewed_by=?,resolution=?,review_version=review_version+1,last_review_key=? WHERE id=? AND review_version=?') {
    if (values.length !== 7) return false;
    const [status, reviewedAt, reviewedBy, resolution, operationId, reportId, expectedReviewVersion] = values;
    const validTransition = (status === 'REVIEWING' && reviewedAt === null && reviewedBy === null && resolution === null)
      || (status === 'RESOLVED' && Number.isSafeInteger(Number(reviewedAt)) && users.has(reviewedBy) && ['no_action', 'account_suspended'].includes(resolution))
      || (status === 'DISMISSED' && Number.isSafeInteger(Number(reviewedAt)) && users.has(reviewedBy) && resolution === 'dismissed');
    return validTransition
      && UUID_RE.test(String(operationId || ''))
      && reports.has(reportId)
      && Number.isSafeInteger(Number(expectedReviewVersion))
      && Number(expectedReviewVersion) >= 0;
  }
  if (sql === 'SELECT id,category,status,resolution,review_version FROM user_reports WHERE id=?') {
    return values.length === 1 && reports.has(values[0]);
  }
  if (sql === 'SELECT blocker_id,blocked_id FROM user_blocks WHERE blocker_id=? AND blocked_id=?') {
    return values.length === 2 && users.has(values[0]) && users.has(values[1]) && values[0] !== values[1];
  }
  if (sql === 'SELECT id,status FROM users WHERE id=?') {
    return values.length === 1 && users.has(values[0]);
  }
  if (sql === 'SELECT id,revoked_at FROM auth_sessions WHERE user_id=? ORDER BY id') {
    return values.length === 1 && users.has(values[0]);
  }
  return false;
}

const AUTH_SESSION_SPACED_INSERT_SQL = 'INSERT INTO auth_sessions (id, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)';
const OTP_INSERT_COMPACT_SQL = 'INSERT INTO verification_otps (email,display_name,otp_hash,expires_at,attempts,sent_count,sent_window_started_at,last_sent_at) VALUES (?,?,?,?,0,1,?,?)';
const OTP_INSERT_SPACED_SQL = 'INSERT INTO verification_otps (email, display_name, otp_hash, expires_at, attempts, sent_count, sent_window_started_at, last_sent_at) VALUES (?, ?, ?, ?, 0, 1, ?, ?)';
const OTP_UPDATE_SQL = 'UPDATE verification_otps SET display_name=?, otp_hash=?, expires_at=?, attempts=0, sent_count=?, sent_window_started_at=?, last_sent_at=? WHERE email=?';

/**
 * Validates SQL executed during Stage 5 controlled failure recovery live
 * workload (`!state.cleanup`), extending Stage 4 templates strictly for owned
 * `/api/auth/verify-otp` OTP/session checks and suspension lock validation.
 */
export function isAllowedStage5WorkloadSql(statement, values = [], context = {}) {
  const sql = normalizeSql(statement);
  if (!hasValidSqlShape(sql, values)) return false;
  if (isAllowedStage4WorkloadSql(statement, values, context)) return true;

  const { users, emails } = ownedIds(context);

  if (sql === AUTH_SESSION_SPACED_INSERT_SQL) {
    return values.length === 4
      && UUID_RE.test(String(values[0] || ''))
      && users.has(values[1])
      && Number.isSafeInteger(Number(values[2]))
      && Number.isSafeInteger(Number(values[3]));
  }
  if (sql === OTP_INSERT_COMPACT_SQL || sql === OTP_INSERT_SPACED_SQL) {
    return values.length === 6
      && emails.has(values[0])
      && typeof values[1] === 'string'
      && typeof values[2] === 'string'
      && [values[3], values[4], values[5]].every(n => Number.isSafeInteger(Number(n)));
  }
  if (sql === OTP_UPDATE_SQL) {
    return values.length === 7
      && typeof values[0] === 'string'
      && typeof values[1] === 'string'
      && [values[2], values[3], values[4], values[5]].every(n => Number.isSafeInteger(Number(n)))
      && emails.has(values[6]);
  }
  if (sql === 'SELECT sent_count, sent_window_started_at, last_sent_at FROM verification_otps WHERE email=? FOR UPDATE'
    || sql === 'SELECT email, display_name, otp_hash, expires_at, attempts FROM verification_otps WHERE email=? FOR UPDATE'
    || sql === 'UPDATE verification_otps SET attempts=attempts+1 WHERE email=?'
    || sql === 'SELECT id, status FROM users WHERE email=? FOR UPDATE'
    || sql === 'SELECT id, status, college_domain, email_verified, adult_attested FROM users WHERE email=? FOR UPDATE'
    || sql === 'DELETE FROM verification_otps WHERE email=?') {
    return values.length === 1 && emails.has(values[0]);
  }
  return false;
}

const BATCH_USER_INSERT_RE = /^INSERT INTO users \(id,email,display_name,college_domain,email_verified,adult_attested,status\) VALUES \(\?,\?,\?,\?,TRUE,TRUE,'active'\)(?:,\(\?,\?,\?,\?,TRUE,TRUE,'active'\))*$/;
const BATCH_SESSION_INSERT_RE = /^INSERT INTO auth_sessions \(id,user_id,created_at,expires_at,revoked_at\) VALUES \(\?,\?,\?,\?,NULL\)(?:,\(\?,\?,\?,\?,NULL\))*$/;

/**
 * Validates SQL executed during Stage 6 bounded 10-client live load (`!state.cleanup`),
 * permitting Stage 3 matchmaking operations, bounded batch fixture seeding (`<= 10` owned rows),
 * and owned `user_blocks` inserts while excluding OTP/admin mutations and DDL.
 */
export function isAllowedStage6WorkloadSql(statement, values = [], context = {}) {
  const sql = normalizeSql(statement);
  if (!hasValidSqlShape(sql, values)) return false;
  if (isAllowedStage3WorkloadSql(statement, values, context)) return true;

  const { users, sessions, emails } = ownedIds(context);
  const domain = context.domain;

  if (sql === 'SELECT created_at FROM user_blocks WHERE blocker_id=? AND blocked_id=? FOR UPDATE') {
    return values.length === 2 && users.has(values[0]) && users.has(values[1]) && values[0] !== values[1];
  }
  if (sql === 'SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=?') {
    return values.length === 1 && users.has(values[0]);
  }
  if (sql === BLOCK_INSERT_SQL) {
    return values.length === 3
      && users.has(values[0])
      && users.has(values[1])
      && values[0] !== values[1]
      && Number.isSafeInteger(Number(values[2]));
  }
  if (BATCH_USER_INSERT_RE.test(sql)) {
    const rowCount = values.length / 4;
    if (!Number.isInteger(rowCount) || rowCount < 1 || rowCount > STAGE6_LIMITS.maxUsers) return false;
    const seenIds = new Set();
    for (let i = 0; i < values.length; i += 4) {
      const [id, email, displayName, colDomain] = values.slice(i, i + 4);
      if (!users.has(id) || seenIds.has(id) || !emails.has(email) || typeof displayName !== 'string' || colDomain !== domain) {
        return false;
      }
      seenIds.add(id);
    }
    return true;
  }
  if (BATCH_SESSION_INSERT_RE.test(sql)) {
    const rowCount = values.length / 4;
    if (!Number.isInteger(rowCount) || rowCount < 1 || rowCount > STAGE6_LIMITS.maxUsers * 4) return false;
    const seenSessions = new Set();
    for (let i = 0; i < values.length; i += 4) {
      const [sid, uid, createdAt, expiresAt] = values.slice(i, i + 4);
      if (!sessions.has(sid) || seenSessions.has(sid) || !users.has(uid)
          || !Number.isSafeInteger(Number(createdAt)) || !Number.isSafeInteger(Number(expiresAt)) || Number(expiresAt) <= Number(createdAt)) {
        return false;
      }
      seenSessions.add(sid);
    }
    return true;
  }
  return false;
}

/**
 * Validates non-mutating Stage 5 prepared-statement warmup SQL strictly against
 * owned synthetic/probe IDs with zero DML, DDL, COMMIT, or multi-row scans.
 */
export function isAllowedStage5WarmupSql(statement, values = [], context = {}) {
  const sql = normalizeSql(statement);
  if (!hasValidSqlShape(sql, values)) return false;

  if (sql === 'BEGIN PESSIMISTIC' || sql === 'ROLLBACK' || sql === 'SELECT 1 AS ok') {
    return values.length === 0;
  }

  const { users, sessions, probeIds } = ownedIds(context);
  const deploymentId = context.deploymentId;
  const hasDeploymentId = typeof deploymentId === 'string' && deploymentId.length > 0;

  if (sql === 'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE') {
    return values.length === 1 && users.has(values[0]);
  }
  if (sql === 'SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE') {
    return values.length === 1 && sessions.has(values[0]);
  }
  if (sql === 'SELECT * FROM matches WHERE creation_key=? FOR UPDATE') {
    return values.length === 1 && probeIds.has(values[0]);
  }
  if (sql === "SELECT id FROM matches WHERE deployment_id=? AND status IN ('PENDING','ACTIVE') AND (user_a_id IN (?,?) OR user_b_id IN (?,?)) ORDER BY id FOR UPDATE") {
    return hasDeploymentId && values.length === 5 && values[0] === deploymentId && values.slice(1).every(v => users.has(v));
  }
  if (sql === 'SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) FOR UPDATE') {
    return values.length === 4 && values.every(v => users.has(v));
  }
  if (sql === 'SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE') {
    return hasDeploymentId && values.length === 2 && values[1] === deploymentId && probeIds.has(values[0]);
  }
  return false;
}

/**
 * Executes non-mutating prepared-statement warmup ONLY after verifying the
 * opaque disposable-target proof, read-only SQL allowlist, and strict TLS.
 */
export async function executeStage5WarmupSequence({
  targetProof,
  db,
  getConnection,
  statements,
  context = {},
  timeoutMs = STAGE5_LIMITS.helperSqlTimeoutMs
} = {}) {
  assertApprovedDisposableTargetProof(targetProof, db);
  if (typeof getConnection !== 'function' || !Array.isArray(statements) || statements.length === 0) {
    throw new FoundationError('STAGE5_CONFIGURATION_INVALID', 500);
  }
  for (const step of statements) {
    const values = Array.isArray(step?.values) ? step.values : [];
    if (!isAllowedStage5WarmupSql(step?.sql, values, context)) {
      throw new FoundationError('STAGE5_SQL_NOT_APPROVED', 400);
    }
  }
  const conn = await getConnection();
  assertStrictTlsConnection(conn);
  let destroyed = false;
  try {
    for (const step of statements) {
      const mode = step?.mode === 'query' ? 'query' : 'execute';
      const values = Array.isArray(step?.values) ? step.values : [];
      const req = { sql: step.sql, timeout: timeoutMs };
      if (mode === 'query') {
        await conn.query(req, values);
      } else {
        await conn.execute(req, values);
      }
    }
  } catch (err) {
    destroyed = true;
    conn.destroy();
    throw err;
  } finally {
    if (!destroyed) conn.release();
  }
}

function assertStrictTlsConnection(conn, code = 'TLS_NOT_VERIFIED') {
  const stream = conn?.connection?.stream;
  if (stream?.encrypted !== true || stream?.authorized !== true) {
    conn?.destroy?.();
    throw new FoundationError(code, 500);
  }
  return typeof stream.getProtocol === 'function' ? stream.getProtocol() : null;
}

async function databaseFingerprint(connection) {
  const result = {};
  for (const table of ['users', 'verification_otps', 'auth_sessions', 'matches', 'user_blocks', 'user_reports']) {
    const [columns] = await connection.query({ sql: 'SHOW COLUMNS FROM ' + table, timeout: STAGE2_LIMITS.helperSqlTimeoutMs });
    if (columns.some(c => !/^[a-z_]+$/.test(c.Field))) throw new FoundationError('FIXTURE_SCHEMA_INVALID', 500);
    const fields = columns.map(c => '`' + c.Field + '`').join(',');
    const [rows] = await connection.query({ sql: 'SELECT SHA2(CAST(JSON_ARRAY(' + fields + ') AS CHAR),256) AS digest FROM ' + table + ' LIMIT 10001', timeout: STAGE2_LIMITS.helperSqlTimeoutMs });
    if (rows.length > 10000) throw new FoundationError('FIXTURE_SNAPSHOT_TOO_LARGE', 503);
    const [[ddl]] = await connection.query({ sql: 'SHOW CREATE TABLE ' + table, timeout: STAGE2_LIMITS.helperSqlTimeoutMs });
    const digest = value => createHash('sha256').update(value).digest('hex');
    result[table] = {
      count: rows.length,
      rowsHash: digest(JSON.stringify(rows.map(r => r.digest).sort())),
      ddlHash: digest(ddl['Create Table'])
    };
  }
  return result;
}

/**
 * Isolated, bounded live TiDB Stage 2 matchmaking runtime harness.
 * Enforces disposable target proof, strict TLS, zero-PII manifest-before-write,
 * SQL allowlists, separate workload/cleanup budgets, and exact-ID cleanup.
 */
export async function matchmakingLive(options = {}) {
  const env = options.env || process.env;
  if (env.CHATZY_MATCHMAKING_LIVE !== '1') {
    throw new FoundationError('MATCHMAKING_LIVE_OPT_IN_REQUIRED', 403);
  }

  const backendDirectory = options.backendDirectory || DEFAULT_BACKEND_DIRECTORY;
  const manifestDirectory = options.manifestDirectory || os.tmpdir();
  const resolveTestDb = options.resolveTestDb || resolveIsolatedTestDbConfig;
  const assertNoRecovery = options.assertNoRecovery || assertNoFixtureRecovery;
  const verifyConn = options.verifiedConnection || verifiedConnection;
  const inspectDb = options.inspectDatabase || inspectDatabase;
  const mysqlLib = options.mysql || mysql;
  const clientIO = options.clientIO || defaultClientIO;

  const stage = options.stage || 'stage2';
  if (!['stage2', 'stage3', 'stage4', 'stage5', 'stage6', 'concurrency'].includes(stage)) {
    throw new FoundationError('STAGE2_CONFIGURATION_INVALID', 500);
  }
  if (stage === 'stage6' && env.CHATZY_MATCHMAKING_STAGE6_LIVE !== '1') {
    throw new FoundationError('MATCHMAKING_LIVE_OPT_IN_REQUIRED', 403);
  }
  const errPrefix = stage === 'stage6' ? 'STAGE6' : stage === 'stage5' ? 'STAGE5' : stage === 'stage4' ? 'STAGE4' : stage === 'concurrency' ? 'CONCURRENCY' : stage === 'stage3' ? 'STAGE3' : 'STAGE2';
  const stageDefaults = stage === 'stage6' ? STAGE6_LIMITS : stage === 'stage5' ? STAGE5_LIMITS : stage === 'stage4' ? STAGE4_LIMITS : stage === 'concurrency' ? CONCURRENCY_LIMITS : stage === 'stage3' ? STAGE3_LIMITS : STAGE2_LIMITS;
  const userCount = boundedCap(
    options.userCount,
    stage === 'stage6' ? STAGE6_LIMITS.maxUsers : (stage === 'stage4' || stage === 'stage5') ? 4 : stage === 'stage3' ? 2 : stage === 'concurrency' ? 2 : 1,
    stage === 'concurrency' ? CONCURRENCY_LIMITS.maxUsers : 10,
    `${errPrefix}_CONFIGURATION_INVALID`
  );
  const sessionsPerUser = boundedCap(options.sessionsPerUser, (stage === 'concurrency' || stage === 'stage6') ? 1 : 2, 4, `${errPrefix}_CONFIGURATION_INVALID`);
  const maxConcurrentWriters = stage === 'stage6'
    ? boundedCap(options.maxConcurrentWriters, STAGE6_LIMITS.maxConcurrentWriters, STAGE6_LIMITS.maxConcurrentWriters, `${errPrefix}_CONFIGURATION_INVALID`)
    : STAGE2_LIMITS.poolConnectionLimit;
  if (stage === 'stage6' && options.rampPerSecond !== undefined) {
    if (!Number.isFinite(options.rampPerSecond) || options.rampPerSecond <= 0 || options.rampPerSecond > STAGE6_LIMITS.maxRampPerSecond) {
      throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 500);
    }
  }
  const precheckLimit = boundedCap(options.precheckLimit, stageDefaults.precheckQueries, stage === 'stage6' ? STAGE6_LIMITS.precheckQueries : 100, `${errPrefix}_CONFIGURATION_INVALID`);
  const defaultWorkloadLimit = stage === 'concurrency'
    ? (CONCURRENCY_LIMITS.workloadQueriesByBatch[userCount] ?? Math.min(CONCURRENCY_LIMITS.maxWorkloadQueries, Math.max(160, userCount * 70)))
    : stageDefaults.workloadQueries;
  const workloadLimit = boundedCap(
    options.workloadLimit,
    defaultWorkloadLimit,
    stage === 'stage6' ? STAGE6_LIMITS.workloadQueries : (stage === 'stage4' || stage === 'stage5') ? 1000 : stage === 'concurrency' ? CONCURRENCY_LIMITS.maxWorkloadQueries : stage === 'stage3' ? 1000 : 200,
    `${errPrefix}_CONFIGURATION_INVALID`
  );
  const cleanupLimit = boundedCap(
    options.cleanupLimit,
    stageDefaults.cleanupQueries,
    stage === 'stage6' ? STAGE6_LIMITS.cleanupQueries : (stage === 'stage4' || stage === 'stage5') ? 300 : stage === 'concurrency' ? CONCURRENCY_LIMITS.maxCleanupQueries : stage === 'stage3' ? 250 : 150,
    `${errPrefix}_CONFIGURATION_INVALID`
  );
  if (stage === 'concurrency' && precheckLimit + workloadLimit + cleanupLimit > CONCURRENCY_LIMITS.maxTotalQueries) {
    throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 500);
  }
  const warmupLimit = (stage === 'stage5' || stage === 'stage6')
    ? boundedCap(options.warmupLimit, STAGE5_LIMITS.warmupQueries, stage === 'stage6' ? STAGE6_LIMITS.warmupQueries : 24, `${errPrefix}_CONFIGURATION_INVALID`)
    : 0;
  const totalLimit = stage === 'stage6'
    ? boundedCap(
        options.totalLimit,
        Math.min(STAGE6_LIMITS.totalQueries, precheckLimit + workloadLimit + cleanupLimit),
        STAGE6_LIMITS.totalQueries,
        `${errPrefix}_CONFIGURATION_INVALID`
      )
    : precheckLimit + workloadLimit + cleanupLimit;
  if (stage === 'stage6' && totalLimit <= cleanupLimit) {
    throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 500);
  }
  const workloadDeadlineMs = boundedCap(options.workloadDeadlineMs, stageDefaults.workloadDeadlineMs, 600000, `${errPrefix}_CONFIGURATION_INVALID`);
  const cleanupDeadlineMs = boundedCap(options.cleanupDeadlineMs, stageDefaults.cleanupDeadlineMs, stage === 'stage6' ? STAGE6_LIMITS.cleanupDeadlineMs : 120000, `${errPrefix}_CONFIGURATION_INVALID`);
  const now = typeof options.now === 'function' ? options.now : Date.now;

  const isolated = resolveTestDb({
    env,
    backendDirectory,
    ...(options.protectedFiles ? { protectedFiles: options.protectedFiles } : {})
  });
  assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
  assertNoRecovery(manifestDirectory);

  const runId = randomUUID();
  const scope = randomUUID();
  const epoch = randomUUID();
  const domain = options.domain || `${stage}-${runId}.test`;
  const jwtSecret = options.jwtSecret || randomBytes(32).toString('hex');
  const otpHmacKey = options.otpHmacKey || randomBytes(32).toString('hex');
  const cursorSecret = options.cursorSecret || randomBytes(32);

  const shouldSanitizeProcessEnv = options.sanitizeProcessEnv !== undefined
    ? options.sanitizeProcessEnv !== false
    : env === process.env;
  if (shouldSanitizeProcessEnv) {
    applySanitizedProcessEnv(process.env, isolated, {
      CHATZY_DISABLE_DOTENV: '1',
      MATCHMAKING_ENABLED: 'false',
      HOST: '127.0.0.1',
      NODE_ENV: 'development',
      TRUST_PROXY_HOPS: '0',
      COOKIE_SAMESITE: 'lax',
      WEB_ORIGINS: 'http://localhost:5173',
      ALLOWED_COLLEGE_DOMAINS: domain,
      JWT_SECRET: jwtSecret,
      OTP_HMAC_KEY: otpHmacKey,
      SAFETY_ADMIN_USER_IDS: '',
      MATCHMAKING_DEPLOYMENT_ID: '',
      RESEND_API_KEY: '',
      EMAIL_FROM: ''
    });
  }

  let precheckQueries = 0;
  const countPrecheckConn = conn => {
    const baseQuery = conn.query.bind(conn);
    const baseExec = conn.execute.bind(conn);
    const track = (fn, input, values = []) => {
      const sql = typeof input === 'string' ? input : input.sql;
      if (precheckQueries >= precheckLimit) throw new FoundationError(`${errPrefix}_PRECHECK_BUDGET_EXCEEDED`, 503);
      if (SAFE_SQL_DANGER_RE.test(normalizeSql(sql))) {
        throw new FoundationError(`${errPrefix}_SQL_NOT_APPROVED`, 400);
      }
      precheckQueries++;
      return fn(input, values);
    };
    conn.query = (input, values = []) => track(baseQuery, input, values);
    conn.execute = (input, values = []) => track(baseExec, input, values);
    return conn;
  };

  let tlsProtocol = null;
  let beforeSchemaSummary;
  let beforeFingerprint;
  const verified = await verifyConn(isolated.db, { targetProof: isolated.targetProof });
  tlsProtocol = verified.tlsProtocol || null;
  precheckQueries += 3; // identity + tidb_txn_mode + ascii_bin inside verifiedConnection
  const trackedPreConn = countPrecheckConn(verified.connection);
  try {
    const [emptyRows] = await trackedPreConn.query({ sql: PRECHECK_SQL, timeout: STAGE2_LIMITS.helperSqlTimeoutMs });
    if (!verifyEmptyDatabaseRows(emptyRows).ok) throw new FoundationError('FIXTURE_TARGET_NOT_EMPTY', 503);
    beforeSchemaSummary = await inspectDb(trackedPreConn, { requireEmpty: true });
    if (beforeSchemaSummary.existing.length !== Object.keys(TABLES).length) {
      throw new FoundationError('MATCHMAKING_SCHEMA_MISSING', 500);
    }
    beforeFingerprint = await databaseFingerprint(trackedPreConn);
  } finally {
    trackedPreConn.destroy?.();
  }

  const users = Array.from({ length: userCount }, (_, i) => ({
    id: randomUUID(),
    email: `${stage}-user${i}@${domain}`,
    displayName: stage === 'stage4'
      ? (i < 2 ? `Stage4 Participant ${i}` : `Stage4 Admin ${i - 2}`)
      : stage === 'stage5'
        ? (i < 3 ? `Stage5 Participant ${i}` : `Stage5 Admin ${i - 3}`)
        : `${stage === 'stage3' ? 'Stage3' : stage === 'concurrency' ? 'Concurrency' : 'Stage2'} User ${i}`,
    collegeDomain: domain
  }));
  const sessions = users.flatMap(user =>
    Array.from({ length: sessionsPerUser }, () => ({ id: randomUUID(), userId: user.id }))
  );
  const defaultAdminIds = stage === 'stage4' && userCount >= 4
    ? users.slice(2, 4).map(u => u.id)
    : stage === 'stage5' && userCount >= 4
      ? users.slice(3, 4).map(u => u.id)
      : [];
  const effectiveAdminIds = options.runtimeOptions?.adminUserIds
    ? [...options.runtimeOptions.adminUserIds]
    : [...defaultAdminIds];
  const probeIds = [randomUUID(), randomUUID()];
  const manifestPath = path.join(manifestDirectory, `chatzy-matchmaking-fixtures-${runId}.json`);
  const manifest = {
    version: 1,
    stage,
    database: 'chatzy',
    runId,
    domain,
    deploymentId: scope,
    users,
    adminUserIds: effectiveAdminIds,
    sessions,
    otps: [],
    matches: [],
    reports: [],
    blocks: [],
    operations: []
  };
  const save = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });

  const state = {
    started: now(),
    warmup: false,
    cleanup: false,
    cleanupStage: null,
    cleanupStarted: null,
    queries: 0,
    warmupQueries: 0,
    workloadQueries: 0,
    cleanupQueries: 0,
    held: 0,
    peak: 0,
    activeWriters: 0,
    peakWriters: 0,
    ended: false,
    manifestRetained: false,
    poolEndCount: 0,
    workloadBudgetStop: false
  };

  const context = { manifest, users, sessions, probeIds, domain, deploymentId: scope };
  const allowWorkloadSql = stage === 'stage6'
    ? isAllowedStage6WorkloadSql
    : stage === 'stage5'
      ? isAllowedStage5WorkloadSql
      : stage === 'stage4'
        ? isAllowedStage4WorkloadSql
        : (stage === 'stage3' || stage === 'concurrency')
          ? isAllowedStage3WorkloadSql
          : isAllowedStage2WorkloadSql;
  function authorizeAndCountSql(statement, values = []) {
    if (!state.cleanup && state.warmup) {
      if (stage !== 'stage5' && stage !== 'stage6') {
        throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 500);
      }
      if (!isAllowedStage5WarmupSql(statement, values, context)) {
        throw new FoundationError(`${errPrefix}_SQL_NOT_APPROVED`, 400);
      }
      if (
        state.warmupQueries >= warmupLimit
        || precheckQueries + state.warmupQueries + state.workloadQueries >= totalLimit - cleanupLimit
        || precheckQueries + state.queries >= totalLimit
        || now() - state.started > workloadDeadlineMs
      ) {
        state.workloadBudgetStop = true;
        throw new FoundationError(`${errPrefix}_WARMUP_BUDGET_EXCEEDED`, 503);
      }
      state.warmupQueries++;
      state.queries++;
      return;
    }
    if (!state.cleanup) {
      if (
        state.workloadQueries >= workloadLimit
        || ((stage === 'stage5' || stage === 'stage6') && precheckQueries + state.warmupQueries + state.workloadQueries >= totalLimit - cleanupLimit)
        || (stage === 'stage6' && precheckQueries + state.queries >= totalLimit)
        || now() - state.started > workloadDeadlineMs
      ) {
        state.workloadBudgetStop = true;
        throw new FoundationError(`${errPrefix}_WORKLOAD_BUDGET_EXCEEDED`, 503);
      }
      if (!allowWorkloadSql(statement, values, context)) {
        throw new FoundationError(`${errPrefix}_SQL_NOT_APPROVED`, 400);
      }
      const sqlNorm = normalizeSql(statement);
      // Record newly inserted resource identity in the on-disk recovery manifest BEFORE wire dispatch.
      if ((stage === 'stage3' || stage === 'stage4' || stage === 'stage5' || stage === 'stage6' || stage === 'concurrency') && sqlNorm === MATCH_INSERT_SQL) {
        if (!manifest.matches.some(m => m.id === values[0])) {
          manifest.matches.push({ id: values[0], creationKey: values[1] });
          save();
        }
      }
      if ((stage === 'stage4' || stage === 'stage5') && sqlNorm === REPORT_INSERT_SQL) {
        if (!manifest.reports.some(r => r.id === values[0])) {
          manifest.reports.push({ id: values[0], matchId: values[1], reporterId: values[2] });
          save();
        }
      }
      if ((stage === 'stage4' || stage === 'stage5' || stage === 'stage6') && sqlNorm === BLOCK_INSERT_SQL) {
        if (!manifest.blocks.some(b => b.blockerId === values[0] && b.blockedId === values[1])) {
          manifest.blocks.push({ blockerId: values[0], blockedId: values[1] });
          save();
        }
      }
      if (stage === 'stage5' && sqlNorm === AUTH_SESSION_SPACED_INSERT_SQL) {
        if (!manifest.sessions.some(s => s.id === values[0])) {
          manifest.sessions.push({ id: values[0], userId: values[1] });
          if (!sessions.some(s => s.id === values[0])) sessions.push({ id: values[0], userId: values[1] });
          save();
        }
      }
      if (stage === 'stage5' && (sqlNorm === OTP_INSERT_COMPACT_SQL || sqlNorm === OTP_INSERT_SPACED_SQL)) {
        if (!manifest.otps.includes(values[0])) {
          manifest.otps.push(values[0]);
          save();
        }
      }
      state.workloadQueries++;
      state.queries++;
      return;
    }
    if (!isAllowedCleanupSql(statement, state.cleanupStage, {
      values,
      manifest,
      users,
      domain,
      deploymentId: scope,
      ...(state.cleanupStage === 'delete' ? { operationName: 'fixture_cleanup' } : {}),
      ...(state.cleanupStage === 'verify' ? { operationName: 'fixture_verify' } : {})
    })) {
      throw new FoundationError(`${errPrefix}_CLEANUP_SQL_REJECTED`, 400);
    }
    if (state.cleanupQueries >= cleanupLimit || (stage === 'stage6' && precheckQueries + state.queries >= totalLimit)) {
      throw new FoundationError(`${errPrefix}_CLEANUP_BUDGET_EXCEEDED`, 503);
    }
    if (state.cleanupStarted !== null && now() - state.cleanupStarted > cleanupDeadlineMs) {
      throw new FoundationError(`${errPrefix}_CLEANUP_DEADLINE_EXCEEDED`, 504);
    }
    state.cleanupQueries++;
    state.queries++;
  }

  const rawPool = options.rawPool || mysqlLib.createPool(toMysqlConnectionOptions(isolated.db, {
    waitForConnections: true,
    connectionLimit: STAGE2_LIMITS.poolConnectionLimit,
    maxIdle: 4,
    idleTimeout: 60000,
    enableKeepAlive: true,
    connectTimeout: STAGE2_LIMITS.connectTimeoutMs,
    timezone: 'Z'
  }));

  const queryDurationsMs = [];
  const sqlTimingSamples = [];
  const poolWaitMs = [];
  let poolAcquisitions = 0;
  const sqlErrorsByCode = {};
  const faultState = { loseNextCommitReplies: 0, afterSqlPrefix: null, shouldLoseCommit: null, commitRepliesDropped: 0 };
  const recordBoundedSample = (arr, ms, maxLen = 2000) => {
    if (arr.length < maxLen && Number.isFinite(ms)) arr.push(ms);
  };
  const recordSqlTimingSample = (atMs, durationMs) => {
    if (sqlTimingSamples.length < 2000 && Number.isFinite(durationMs)) {
      sqlTimingSamples.push({ at: atMs, durationMs });
    }
  };
  const recordSqlError = err => {
    const key = err?.code || err?.name || 'SQL_ERROR';
    sqlErrorsByCode[key] = (sqlErrorsByCode[key] || 0) + 1;
    if (['DB_OPERATION_TIMEOUT', 'ETIMEDOUT', 'PROTOCOL_SEQUENCE_TIMEOUT'].includes(key) && timeoutEvents.length < 256) {
      timeoutEvents.push({ at: performance.now(), wallAt: now(), lane: 'sql', code: key });
    }
  };

  const wrapConnection = raw => {
    assertStrictTlsConnection(raw);
    const baseExec = raw.execute.bind(raw);
    const baseQuery = raw.query.bind(raw);
    const baseRelease = raw.release.bind(raw);
    const baseDestroy = raw.destroy.bind(raw);
    let closed = false;
    let inTx = false;
    let connHoldingWriter = false;
    let lastTxWriteSql = '';
    const isWriteSql = sqlNorm => /^(?:INSERT|UPDATE|DELETE)\b/i.test(sqlNorm);
    const acquireWriterSlot = () => {
      if (connHoldingWriter) return false;
      if (stage === 'stage6' && state.activeWriters >= maxConcurrentWriters) {
        throw new FoundationError('STAGE6_WRITER_LIMIT_EXCEEDED', 503);
      }
      state.activeWriters++;
      state.peakWriters = Math.max(state.peakWriters, state.activeWriters);
      connHoldingWriter = true;
      return true;
    };
    const releaseWriterSlot = () => {
      if (connHoldingWriter) {
        connHoldingWriter = false;
        state.activeWriters = Math.max(0, state.activeWriters - 1);
      }
    };
    const noteSql = sqlNorm => {
      if (/^(?:START TRANSACTION|BEGIN\b|COMMIT|ROLLBACK)/.test(sqlNorm)) {
        if (sqlNorm !== 'COMMIT') lastTxWriteSql = '';
        return;
      }
      if (isWriteSql(sqlNorm)) {
        lastTxWriteSql = sqlNorm;
      }
    };
    raw.execute = async (input, values = []) => {
      const sqlText = typeof input === 'string' ? input : input.sql;
      const sqlNorm = normalizeSql(sqlText);
      const beginsTx = /^(?:START TRANSACTION|BEGIN\b)/i.test(sqlNorm);
      const endsTx = /^(?:COMMIT|ROLLBACK)\b/i.test(sqlNorm);
      if (beginsTx) inTx = true;
      const acquiredAuto = (stage === 'stage6' && !state.cleanup && isWriteSql(sqlNorm)) ? acquireWriterSlot() : false;
      const t0 = performance.now();
      try {
        authorizeAndCountSql(sqlText, values);
        noteSql(sqlNorm);
        return await baseExec(input, values);
      } catch (err) {
        recordSqlError(err);
        throw err;
      } finally {
        if (acquiredAuto && !inTx) releaseWriterSlot();
        if (endsTx) {
          inTx = false;
          releaseWriterSlot();
        }
        const dur = performance.now() - t0;
        recordBoundedSample(queryDurationsMs, dur);
        recordSqlTimingSample(now(), dur);
      }
    };
    raw.query = async (input, values = []) => {
      const sqlText = typeof input === 'string' ? input : input.sql;
      const sqlNorm = normalizeSql(sqlText);
      const beginsTx = /^(?:START TRANSACTION|BEGIN\b)/i.test(sqlNorm);
      const endsTx = /^(?:COMMIT|ROLLBACK)\b/i.test(sqlNorm);
      if (beginsTx) inTx = true;
      const acquiredAuto = (stage === 'stage6' && !state.cleanup && isWriteSql(sqlNorm)) ? acquireWriterSlot() : false;
      const t0 = performance.now();
      try {
        authorizeAndCountSql(sqlText, values);
        noteSql(sqlNorm);
        const result = await baseQuery(input, values);
        if (
          stage === 'stage5'
          && !state.cleanup
          && sqlNorm === 'COMMIT'
          && faultState.loseNextCommitReplies > 0
          && (!faultState.afterSqlPrefix || lastTxWriteSql.startsWith(faultState.afterSqlPrefix))
          && (!faultState.shouldLoseCommit || faultState.shouldLoseCommit(raw, lastTxWriteSql))
        ) {
          lastTxWriteSql = '';
          faultState.loseNextCommitReplies--;
          faultState.commitRepliesDropped++;
          const injected = Object.assign(
            new Error('Synthetic commit reply loss after isolated database COMMIT.'),
            { code: 'PROTOCOL_CONNECTION_LOST', _stage5Injected: true }
          );
          recordSqlError(injected);
          throw injected;
        }
        if (sqlNorm === 'COMMIT') lastTxWriteSql = '';
        return result;
      } catch (err) {
        if (sqlNorm === 'COMMIT') lastTxWriteSql = '';
        if (!err?._stage5Injected) recordSqlError(err);
        throw err;
      } finally {
        if (acquiredAuto && !inTx) releaseWriterSlot();
        if (endsTx) {
          inTx = false;
          releaseWriterSlot();
        }
        const dur = performance.now() - t0;
        recordBoundedSample(queryDurationsMs, dur);
        recordSqlTimingSample(now(), dur);
      }
    };
    raw.release = () => {
      inTx = false;
      releaseWriterSlot();
      if (!closed) { closed = true; state.held = Math.max(0, state.held - 1); }
      return baseRelease();
    };
    raw.destroy = () => {
      inTx = false;
      releaseWriterSlot();
      if (!closed) { closed = true; state.held = Math.max(0, state.held - 1); }
      return baseDestroy();
    };
    return raw;
  };

  const trackedPool = {
    async getConnection() {
      const p0 = performance.now();
      const conn = await rawPool.getConnection();
      poolAcquisitions++;
      recordBoundedSample(poolWaitMs, performance.now() - p0);
      state.held++;
      state.peak = Math.max(state.peak, state.held);
      try {
        return wrapConnection(conn);
      } catch (error) {
        state.held = Math.max(0, state.held - 1);
        throw error;
      }
    },
    async query(input, values = []) {
      const conn = await trackedPool.getConnection();
      let destroy = false;
      try { return await conn.query(input, values); }
      catch (err) { destroy = true; conn.destroy(); throw err; }
      finally { if (!destroy) conn.release(); }
    },
    async execute(input, values = []) {
      const conn = await trackedPool.getConnection();
      let destroy = false;
      try { return await conn.execute(input, values); }
      catch (err) { destroy = true; conn.destroy(); throw err; }
      finally { if (!destroy) conn.release(); }
    },
    async end() {
      state.poolEndCount++;
      state.ended = true;
      return rawPool.end();
    }
  };

  let createRuntime = options.createRuntime;
  let sharedPool = null;
  let jwtSignToken = options.signToken;
  if (!createRuntime || !jwtSignToken) {
    const runtimeMod = await import('../../src/matchmaking/runtime.js');
    const dbMod = await import('../../src/db.js');
    const jwtMod = (await import('jsonwebtoken')).default;
    createRuntime ||= runtimeMod.createMatchmakingRuntime;
    sharedPool = dbMod.pool;
    jwtSignToken ||= (userId, sessionId, { expiresIn = '2h', secret = jwtSecret } = {}) =>
      jwtMod.sign({}, secret, {
        algorithm: 'HS256',
        expiresIn,
        subject: userId,
        issuer: 'chatzy-api',
        audience: 'chatzy-web',
        jwtid: sessionId
      });
  }

  const runtime = createRuntime({
    enabled: true,
    pool: trackedPool,
    closePool: false,
    deploymentId: scope,
    serverEpoch: epoch,
    collegeDomains: [domain],
    adminUserIds: defaultAdminIds,
    webOrigins: ['http://localhost:5173'],
    jwtSecret,
    otpHmacKey,
    cursorSecret,
    nodeEnv: 'development',
    host: '127.0.0.1',
    port: 0,
    rateLimitEnabled: false,
    autoStartEngine: true,
    shutdownTimeoutMs: 5000,
    ...(stage === 'stage6'
      ? {
          ...(options.runtimeOptions || {}),
          limits: { reservationWorkers: maxConcurrentWriters, ...(options.runtimeOptions?.limits || {}) }
        }
      : (options.runtimeOptions || {}))
  });

  const clients = [];
  const socketDiags = [];
  const timeoutEvents = [];
  const admissionDiagnostics = {
    acquiresByLane: {},
    waitMsByLane: {},
    admissionTimeouts: {},
    busyRejections: {},
    operationTimeouts: {},
    connectionTimeouts: {},
    peakWaitingByLane: {}
  };
  let attemptSeq = 0;

  if (runtime.admission && typeof runtime.admission.acquire === 'function' && typeof runtime.admission.run === 'function') {
    const baseAcquire = runtime.admission.acquire.bind(runtime.admission);
    const baseRun = runtime.admission.run.bind(runtime.admission);
    const recordWaiting = lane => {
      const snap = runtime.admission.snapshot?.();
      if (snap?.[lane]) {
        admissionDiagnostics.peakWaitingByLane[lane] = Math.max(
          admissionDiagnostics.peakWaitingByLane[lane] || 0,
          snap[lane].waiting || 0
        );
      }
    };
    const recordWaitSample = (lane, ms) => {
      const bucket = (admissionDiagnostics.waitMsByLane[lane] ??= []);
      recordBoundedSample(bucket, ms);
    };
    runtime.admission.acquire = async lane => {
      admissionDiagnostics.acquiresByLane[lane] = (admissionDiagnostics.acquiresByLane[lane] || 0) + 1;
      const w0 = performance.now();
      try {
        const release = await baseAcquire(lane);
        recordWaitSample(lane, performance.now() - w0);
        recordWaiting(lane);
        return release;
      } catch (error) {
        recordWaitSample(lane, performance.now() - w0);
        recordWaiting(lane);
        if (error?.code === 'DB_ADMISSION_TIMEOUT') {
          admissionDiagnostics.admissionTimeouts[lane] = (admissionDiagnostics.admissionTimeouts[lane] || 0) + 1;
          if (timeoutEvents.length < 256) {
            timeoutEvents.push({ at: performance.now(), wallAt: now(), lane, code: 'DB_ADMISSION_TIMEOUT' });
          }
        } else if (error?.code === 'BUSY') {
          admissionDiagnostics.busyRejections[lane] = (admissionDiagnostics.busyRejections[lane] || 0) + 1;
        }
        throw error;
      }
    };
    runtime.admission.run = async (lane, work) => {
      try {
        return await baseRun(lane, work);
      } catch (error) {
        if (error?.code === 'DB_OPERATION_TIMEOUT') {
          admissionDiagnostics.operationTimeouts[lane] = (admissionDiagnostics.operationTimeouts[lane] || 0) + 1;
          if (timeoutEvents.length < 256) {
            timeoutEvents.push({ at: performance.now(), wallAt: now(), lane, code: 'DB_OPERATION_TIMEOUT' });
          }
        } else if (error?.code === 'DB_CONNECTION_TIMEOUT') {
          admissionDiagnostics.connectionTimeouts[lane] = (admissionDiagnostics.connectionTimeouts[lane] || 0) + 1;
          if (timeoutEvents.length < 256) {
            timeoutEvents.push({ at: performance.now(), wallAt: now(), lane, code: 'DB_CONNECTION_TIMEOUT' });
          }
        }
        throw error;
      }
    };
  }

  function snapshotAdmissionDiagnostics() {
    const waitMsSummaryByLane = {};
    for (const [lane, arr] of Object.entries(admissionDiagnostics.waitMsByLane)) {
      waitMsSummaryByLane[lane] = summarizeLatencyMs(arr);
    }
    return {
      acquiresByLane: { ...admissionDiagnostics.acquiresByLane },
      admissionTimeouts: { ...admissionDiagnostics.admissionTimeouts },
      busyRejections: { ...admissionDiagnostics.busyRejections },
      operationTimeouts: { ...admissionDiagnostics.operationTimeouts },
      connectionTimeouts: { ...admissionDiagnostics.connectionTimeouts },
      peakWaitingByLane: { ...admissionDiagnostics.peakWaitingByLane },
      waitMsByLane: waitMsSummaryByLane
    };
  }

  let cleanupPromise = null;
  let seeded = false;

  const baseUrl = () => `http://127.0.0.1:${runtime.httpServer.address()?.port}`;
  const tokenForUser = (userIndex = 0, sessionOffset = 0, opts = {}) => {
    const s = sessions[userIndex * sessionsPerUser + sessionOffset];
    if (!s) throw new FoundationError(`${errPrefix}_FIXTURE_SESSION_MISSING`, 500);
    return jwtSignToken(s.userId, s.id, opts);
  };
  const actor = (userIndex = 0, sessionOffset = 0, ttlMs = 7200_000) => {
    const s = sessions[userIndex * sessionsPerUser + sessionOffset];
    if (!s) throw new FoundationError(`${errPrefix}_FIXTURE_SESSION_MISSING`, 500);
    return { userId: s.userId, sessionId: s.id, tokenExpiresAt: now() + ttlMs };
  };

  async function request(route, { method = 'GET', tok = null, body, origin = 'http://localhost:5173' } = {}) {
    const headers = {
      ...(origin ? { Origin: origin } : {}),
      ...(tok ? { Cookie: `chatzy_session=${tok}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    };
    const res = await fetch(`${baseUrl()}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000)
    });
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed, cookie: res.headers.get('set-cookie') };
  }

  function sanitizeSocketError(raw) {
    if (!raw) return null;
    const text = String(raw).trim();
    if (!text) return null;
    if (text === 'Authentication required') return 'AUTH_REQUIRED_OR_ADMISSION_FAILURE';
    if (text === 'Forbidden origin') return 'ORIGIN_FORBIDDEN';
    if (text === 'timeout') return 'CLIENT_CONNECT_TIMEOUT';
    if (/^[A-Z0-9_]{2,64}$/.test(text)) return text;
    if (/^[a-z0-9 _-]{2,64}$/i.test(text)) return text.replace(/\s+/g, '_').toLowerCase();
    return 'SOCKET_CONNECT_FAILED';
  }

  async function connectSocket({
    tok,
    origin = 'http://localhost:5173',
    transport = 'websocket',
    waitState = true,
    timeoutMs = 5000,
    label = null
  } = {}) {
    const attemptId = ++attemptSeq;
    const startPerf = performance.now();
    const client = clientIO(baseUrl(), {
      transports: [transport],
      forceNew: true,
      reconnection: false,
      autoConnect: false,
      timeout: timeoutMs,
      extraHeaders: {
        ...(origin ? { Origin: origin } : {}),
        ...(tok ? { Cookie: `chatzy_session=${tok}` } : {})
      }
    });
    clients.push(client);
    const packets = [];
    client.onAny((event, payload) => packets.push({ event, payload }));
    const waitEvent = waitState ? 'match:state' : 'authenticated';
    const outcome = await new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.off(waitEvent, onReady);
        client.off('connect_error', onConnectError);
        client.off('unauthorized', onUnauthorized);
        client.off('disconnect', onDisconnect);
        resolve(value);
      };
      const onReady = payload => finish({ ok: true, phase: 'connected', rejectionReason: null, initial: payload });
      const onConnectError = err => finish({ ok: false, phase: 'middleware_rejected', error: err.message, rejectionReason: sanitizeSocketError(err?.message) });
      const onUnauthorized = payload => finish({ ok: false, phase: 'unauthorized', error: payload?.code || 'unauthorized', rejectionReason: sanitizeSocketError(payload?.code || 'unauthorized') });
      const onDisconnect = reason => finish({ ok: false, phase: 'disconnected', error: reason || 'disconnect', rejectionReason: sanitizeSocketError(reason || 'disconnect') });
      const timer = setTimeout(() => {
        client.disconnect();
        finish({ ok: false, phase: 'timeout', error: 'timeout', rejectionReason: 'CLIENT_CONNECT_TIMEOUT' });
      }, timeoutMs);
      client.once(waitEvent, onReady);
      client.once('connect_error', onConnectError);
      client.once('unauthorized', onUnauthorized);
      client.once('disconnect', onDisconnect);
      client.connect();
    });
    const endPerf = performance.now();
    const overlappingTimeouts = timeoutEvents.filter(evt => evt.at >= startPerf && evt.at <= endPerf);
    const admissionTimeoutLanes = [...new Set(overlappingTimeouts.filter(evt => evt.code === 'DB_ADMISSION_TIMEOUT').map(evt => evt.lane))];
    const operationTimeoutLanes = [...new Set(overlappingTimeouts.filter(evt => evt.code === 'DB_OPERATION_TIMEOUT' || evt.code === 'DB_CONNECTION_TIMEOUT').map(evt => evt.lane))];
    const diagnostic = Object.freeze({
      attemptId,
      ...(label ? { label: String(label) } : {}),
      ok: outcome.ok,
      phase: outcome.phase,
      rejectionReason: outcome.rejectionReason,
      durationMs: Math.round((endPerf - startPerf) * 100) / 100,
      waitState: Boolean(waitState),
      hadAuthAdmissionTimeout: admissionTimeoutLanes.includes('authentication'),
      hadDbAdmissionTimeout: admissionTimeoutLanes.length > 0,
      hadDbOperationTimeout: operationTimeoutLanes.length > 0,
      admissionTimeoutLanes,
      operationTimeoutLanes
    });
    socketDiags.push(diagnostic);
    return { client, packets, diagnostic, ...outcome };
  }

  const reqPayload = (conn, event, extra = {}) => {
    if (event === 'match:status') return { requestId: randomUUID(), epoch: null, ...extra };
    const serverSocket = runtime.io.of('/').sockets.get(conn.client.id);
    const snap = serverSocket && runtime.engine?.state.connection(serverSocket.id)
      ? runtime.engine.state.snapshot(serverSocket.id)
      : { epoch: runtime.epoch, revision: 0 };
    return { requestId: randomUUID(), epoch: snap.epoch, knownRevision: snap.revision, ...extra };
  };

  const emitAck = (conn, event, extra = {}, timeoutMs = (stage === 'stage3' || stage === 'stage4' || stage === 'stage5') ? 12000 : 8000) =>
    conn.client.timeout(timeoutMs).emitWithAck(event, reqPayload(conn, event, extra));

  async function waitUntil(predicate, timeoutMs = 15000, pollMs = 15, label = 'condition') {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await predicate();
      if (value) return value;
      await new Promise(resolve => {
        const t = setTimeout(resolve, pollMs);
        t?.unref?.();
      });
    }
    throw new FoundationError(`${errPrefix}_WAIT_TIMEOUT:${label}`, 504);
  }

  function waitForPacket(conn, predicate, timeoutMs = 15000, fromIndex = 0, label = 'packet') {
    for (let i = fromIndex; i < conn.packets.length; i++) {
      if (predicate(conn.packets[i])) return Promise.resolve(conn.packets[i]);
    }
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      const onPacket = (event, payload) => {
        if (done) return;
        const pkt = { event, payload };
        if (predicate(pkt)) {
          done = true;
          clearTimeout(timer);
          conn.client.offAny(onPacket);
          resolve(pkt);
        }
      };
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        conn.client.offAny(onPacket);
        reject(new FoundationError(`${errPrefix}_PACKET_TIMEOUT:${label}`, 504));
      }, timeoutMs);
      timer?.unref?.();
      conn.client.onAny(onPacket);
    });
  }

  function waitForDisconnect(conn, timeoutMs = 10000) {
    if (!conn.client.connected) return Promise.resolve('already_disconnected');
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        conn.client.off('disconnect', onDisc);
        reject(new FoundationError(`${errPrefix}_DISCONNECT_TIMEOUT`, 504));
      }, timeoutMs);
      timer?.unref?.();
      const onDisc = reason => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(reason);
      };
      conn.client.once('disconnect', onDisc);
    });
  }

  async function helperSql(statement, values = []) {
    const conn = await trackedPool.getConnection();
    let destroyed = false;
    try {
      const [rows] = await conn.execute({ sql: statement, timeout: STAGE2_LIMITS.helperSqlTimeoutMs }, values);
      return rows;
    } catch (error) {
      destroyed = true;
      conn.destroy();
      throw error;
    } finally {
      if (!destroyed) conn.release();
    }
  }

  async function seed() {
    if (seeded) return;
    seeded = true;
    const createdAt = now();
    const expiresAt = createdAt + 7200_000;
    if (stage === 'stage6' && users.length > 1) {
      const userPlaceholders = users.map(() => "(?,?,?,?,TRUE,TRUE,'active')").join(',');
      const userValues = users.flatMap(u => [u.id, u.email, u.displayName, u.collegeDomain]);
      await helperSql(
        `INSERT INTO users (id,email,display_name,college_domain,email_verified,adult_attested,status) VALUES ${userPlaceholders}`,
        userValues
      );
      if (sessions.length > 0) {
        const sessionPlaceholders = sessions.map(() => '(?,?,?,?,NULL)').join(',');
        const sessionValues = sessions.flatMap(s => [s.id, s.userId, createdAt, expiresAt]);
        await helperSql(
          `INSERT INTO auth_sessions (id,user_id,created_at,expires_at,revoked_at) VALUES ${sessionPlaceholders}`,
          sessionValues
        );
      }
      return;
    }
    for (const u of users) {
      await helperSql(
        "INSERT INTO users (id,email,display_name,college_domain,email_verified,adult_attested,status) VALUES (?,?,?,?,TRUE,TRUE,'active')",
        [u.id, u.email, u.displayName, u.collegeDomain]
      );
    }
    for (const s of sessions) {
      await helperSql(
        'INSERT INTO auth_sessions (id,user_id,created_at,expires_at,revoked_at) VALUES (?,?,?,?,NULL)',
        [s.id, s.userId, createdAt, expiresAt]
      );
    }
  }

  async function seedOtp(userIndex, code) {
    if (stage !== 'stage5') throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 500);
    const u = users[userIndex];
    if (!u) throw new FoundationError(`${errPrefix}_FIXTURE_USER_MISSING`, 500);
    const ts = now();
    const hash = otpHash(u.email, String(code), otpHmacKey);
    if (!manifest.otps.includes(u.email)) {
      manifest.otps.push(u.email);
      save();
    }
    await helperSql('DELETE FROM verification_otps WHERE email=?', [u.email]);
    await helperSql(
      OTP_INSERT_COMPACT_SQL,
      [u.email, u.displayName, hash, ts + 600_000, ts, ts]
    );
    return { email: u.email, code: String(code) };
  }

  function injectNextCommitReplyLoss({ count = 1, afterSqlPrefix = null, predicate = null } = {}) {
    if (stage !== 'stage5') throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 500);
    if (!Number.isInteger(count) || count < 0 || count > 10) {
      throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 500);
    }
    faultState.loseNextCommitReplies = count;
    faultState.afterSqlPrefix = typeof afterSqlPrefix === 'string' && afterSqlPrefix ? afterSqlPrefix : null;
    faultState.shouldLoseCommit = typeof predicate === 'function' ? predicate : null;
  }

  async function warmupPreparedStatements(warmOptions = {}) {
    if (stage !== 'stage5' && stage !== 'stage6') {
      throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 500);
    }
    if (state.cleanup || cleanupPromise || state.warmup) {
      throw new FoundationError(`${errPrefix}_CONFIGURATION_INVALID`, 409);
    }
    assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
    if (!seeded) {
      await seed();
    }
    const statements = Array.isArray(warmOptions.statements)
      ? warmOptions.statements
      : [
          { mode: 'query', sql: 'BEGIN PESSIMISTIC', values: [] },
          {
            mode: 'execute',
            sql: 'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE',
            values: [users[0].id]
          },
          {
            mode: 'execute',
            sql: 'SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE',
            values: [sessions[0].id]
          },
          {
            mode: 'execute',
            sql: 'SELECT * FROM matches WHERE creation_key=? FOR UPDATE',
            values: [probeIds[0]]
          },
          {
            mode: 'execute',
            sql: "SELECT id FROM matches WHERE deployment_id=? AND status IN ('PENDING','ACTIVE') AND (user_a_id IN (?,?) OR user_b_id IN (?,?)) ORDER BY id FOR UPDATE",
            values: [scope, users[0].id, users[1].id, users[0].id, users[1].id]
          },
          {
            mode: 'execute',
            sql: 'SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) FOR UPDATE',
            values: [users[0].id, users[1].id, users[1].id, users[0].id]
          },
          {
            mode: 'execute',
            sql: 'SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE',
            values: [probeIds[0], scope]
          },
          { mode: 'query', sql: 'ROLLBACK', values: [] }
        ];
    const beforeWarmup = state.warmupQueries;
    const t0 = performance.now();
    state.warmup = true;
    try {
      await executeStage5WarmupSequence({
        targetProof: isolated.targetProof,
        db: isolated.db,
        getConnection: () => trackedPool.getConnection(),
        statements,
        context,
        timeoutMs: STAGE5_LIMITS.helperSqlTimeoutMs
      });
    } finally {
      state.warmup = false;
    }
    return {
      warmedStatements: state.warmupQueries - beforeWarmup,
      warmupQueries: state.warmupQueries,
      durationMs: Math.round((performance.now() - t0) * 100) / 100
    };
  }

  async function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      faultState.loseNextCommitReplies = 0;
      faultState.afterSqlPrefix = null;
      faultState.shouldLoseCommit = null;
      for (const c of clients) {
        try { c.disconnect(); } catch {}
      }

      let shutdownReceipt = null;
      let shutdownFailure = null;
      try {
        shutdownReceipt = await runtime.shutdown({ timeoutMs: 5000 });
      } catch (err) {
        shutdownFailure = err;
      }

      state.cleanup = true;
      state.cleanupStarted = now();
      state.cleanupStage = 'reconcile';

      try {
        // Bounded reconciliation on any uncertain session/coordinator outcomes before deletes.
        if (runtime.fences.recoveryGauges().unknown > 0 || runtime.coordinator.gauges().unresolvedPairs > 0 ||
            runtime.coordinator.gauges().unresolvedReports > 0 || runtime.coordinator.gauges().unresolvedReviews > 0) {
          await runtime.coordinator.reconcilePending();
          await runtime.sessions.reconcilePending();
        }
        const unresolvedSessions = runtime.fences.recoveryGauges().unknown;
        const cg = runtime.coordinator.gauges();
        const unresolvedSafety = cg.unresolvedPairs + cg.unresolvedReports + cg.unresolvedReviews;
        if (shutdownFailure || !shutdownReceipt?.drained || unresolvedSessions > 0 || unresolvedSafety > 0) {
          throw new FoundationError(`${errPrefix}_UNCERTAIN_STATE_RETAINED`, 503);
        }

        state.cleanupStage = 'delete';
        for (const r of manifest.reports) {
          await helperSql('DELETE FROM user_reports WHERE id=? AND match_id=? AND reporter_id=?', [r.id, r.matchId, r.reporterId]);
        }
        for (const b of manifest.blocks) {
          await helperSql('DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?', [b.blockerId, b.blockedId]);
        }
        for (const m of manifest.matches) {
          await helperSql('DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?', [m.id, m.creationKey, scope]);
        }
        for (const s of manifest.sessions) {
          await helperSql('DELETE FROM auth_sessions WHERE id=? AND user_id=?', [s.id, s.userId]);
        }
        for (const email of manifest.otps) {
          await helperSql('DELETE FROM verification_otps WHERE email=?', [email]);
        }
        for (const u of users) {
          await helperSql('DELETE FROM users WHERE id=? AND email=? AND college_domain=?', [u.id, u.email, domain]);
        }

        let remaining = 0;
        for (const r of manifest.reports) remaining += Number((await helperSql('SELECT COUNT(*) AS n FROM user_reports WHERE id=?', [r.id]))[0].n);
        for (const b of manifest.blocks) remaining += Number((await helperSql('SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=? AND blocked_id=?', [b.blockerId, b.blockedId]))[0].n);
        for (const m of manifest.matches) remaining += Number((await helperSql('SELECT COUNT(*) AS n FROM matches WHERE id=? OR creation_key=?', [m.id, m.creationKey]))[0].n);
        for (const s of manifest.sessions) remaining += Number((await helperSql('SELECT COUNT(*) AS n FROM auth_sessions WHERE id=?', [s.id]))[0].n);
        for (const u of users) {
          remaining += Number((await helperSql('SELECT COUNT(*) AS n FROM users WHERE id=? OR email=?', [u.id, u.email]))[0].n);
          if (stage !== 'stage6' || manifest.otps.length > 0) {
            remaining += Number((await helperSql('SELECT COUNT(*) AS n FROM verification_otps WHERE email=?', [u.email]))[0].n);
          }
        }
        if (remaining > 0) throw new FoundationError(`${errPrefix}_CLEANUP_INCOMPLETE`, 500);

        state.cleanupStage = 'verify';
        const conn = await trackedPool.getConnection();
        let afterFingerprint;
        let destroyed = false;
        try {
          const [emptyAfter] = await conn.query({ sql: PRECHECK_SQL, timeout: STAGE2_LIMITS.helperSqlTimeoutMs });
          if (!verifyEmptyDatabaseRows(emptyAfter).ok) throw new FoundationError(`${errPrefix}_POST_VERIFY_NOT_EMPTY`, 500);
          afterFingerprint = await databaseFingerprint(conn);
        } catch (err) {
          destroyed = true;
          conn.destroy();
          throw err;
        } finally {
          if (!destroyed) conn.release();
        }
        if (JSON.stringify(afterFingerprint) !== JSON.stringify(beforeFingerprint)) {
          throw new FoundationError(`${errPrefix}_FINGERPRINT_CHANGED`, 500);
        }

        fs.unlinkSync(manifestPath);
        const cleanupField = stage === 'stage6'
          ? 'stage6Cleanup'
          : stage === 'stage5'
            ? 'stage5Cleanup'
            : stage === 'stage4'
              ? 'stage4Cleanup'
              : stage === 'concurrency'
                ? 'concurrencyCleanup'
                : stage === 'stage3'
                  ? 'stage3Cleanup'
                  : 'stage2Cleanup';
        const receipt = {
          stage,
          [cleanupField]: 'PASS',
          remainingFixtures: 0,
          precheckQueries,
          ...((stage === 'stage5' || stage === 'stage6') ? { warmupQueries: state.warmupQueries } : {}),
          workloadQueries: state.workloadQueries,
          cleanupQueries: state.cleanupQueries,
          totalQueries: precheckQueries + state.queries,
          limits: {
            precheckQueries: precheckLimit,
            ...((stage === 'stage5' || stage === 'stage6') ? { warmupQueries: warmupLimit } : {}),
            workloadQueries: workloadLimit,
            cleanupQueries: cleanupLimit,
            totalQueries: totalLimit
          },
          tlsProtocol,
          fingerprintsVerified: true,
          manifestRemoved: true,
          ...(stage === 'stage5' ? { faultsInjected: { commitRepliesDropped: faultState.commitRepliesDropped } } : {}),
          ...(stage === 'stage6' ? { writerStats: { activeWriters: state.activeWriters, peakConcurrentWriters: state.peakWriters, maxConcurrentWriters } } : {}),
          socketDiagnostics: [...socketDiags],
          admissionDiagnostics: snapshotAdmissionDiagnostics(),
          dbQueryStats: {
            queryLatencyMs: summarizeLatencyMs(queryDurationsMs),
            sqlErrorsByCode: { ...sqlErrorsByCode }
          },
          poolStats: {
            poolLimit: STAGE2_LIMITS.poolConnectionLimit,
            peakActiveConnections: state.peak,
            acquisitions: poolAcquisitions,
            acquisitionWaitMs: summarizeLatencyMs(poolWaitMs)
          }
        };
        return receipt;
      } catch (error) {
        state.manifestRetained = true;
        save();
        throw new FoundationError(error?.code || `${errPrefix}_RECOVERY_REQUIRED`, 503, { manifestPath, retained: true });
      } finally {
        state.cleanupStage = null;
        await trackedPool.end().catch(() => {});
        await sharedPool?.end?.().catch(() => {});
      }
    })();
    return cleanupPromise;
  }

  return {
    stage,
    runId,
    scope,
    epoch,
    domain,
    users,
    adminUserIds: effectiveAdminIds,
    sessions,
    probeIds,
    manifest,
    manifestPath,
    runtime,
    state,
    tlsProtocol,
    beforeFingerprint,
    limits: {
      precheckQueries: precheckLimit,
      ...((stage === 'stage5' || stage === 'stage6') ? { warmupQueries: warmupLimit } : {}),
      workloadQueries: workloadLimit,
      cleanupQueries: cleanupLimit,
      totalQueries: totalLimit
    },
    metrics: () => ({
      precheckQueries,
      ...((stage === 'stage5' || stage === 'stage6') ? { warmupQueries: state.warmupQueries } : {}),
      workloadQueries: state.workloadQueries,
      cleanupQueries: state.cleanupQueries,
      totalQueries: precheckQueries + state.queries,
      heldConnections: state.held,
      peakConnections: state.peak,
      activeWriters: state.activeWriters,
      peakConcurrentWriters: state.peakWriters,
      manifestRetained: state.manifestRetained,
      faultsInjected: { commitRepliesDropped: faultState.commitRepliesDropped }
    }),
    seed,
    ...(stage === 'stage5' ? { seedOtp, injectNextCommitReplyLoss, warmupPreparedStatements } : {}),
    ...(stage === 'stage6' ? { pool: trackedPool, warmupPreparedStatements, timeoutEvents: () => [...timeoutEvents], sqlTimingSamples: () => [...sqlTimingSamples], writerStats: () => ({ activeWriters: state.activeWriters, peakConcurrentWriters: state.peakWriters, maxConcurrentWriters }) } : {}),
    helperSql,
    actor,
    token: tokenForUser,
    signToken: jwtSignToken,
    request,
    connect: connectSocket,
    socketDiagnostics: () => [...socketDiags],
    admissionDiagnostics: snapshotAdmissionDiagnostics,
    dbQueryDiagnostics: () => ({
      queryLatencyMs: summarizeLatencyMs(queryDurationsMs),
      sqlErrorsByCode: { ...sqlErrorsByCode }
    }),
    poolDiagnostics: () => ({
      poolLimit: STAGE2_LIMITS.poolConnectionLimit,
      peakActiveConnections: state.peak,
      heldConnections: state.held,
      acquisitions: poolAcquisitions,
      acquisitionWaitMs: summarizeLatencyMs(poolWaitMs)
    }),
    emitAck,
    reqPayload,
    waitUntil,
    waitForPacket,
    waitForDisconnect,
    assertInvariants: () => {
      assert.equal(runtime.engine.assertInvariants(), true);
      assert.ok(state.peak <= STAGE2_LIMITS.poolConnectionLimit);
    },
    cleanup
  };
}

/**
 * Shared Stage 2 database & runtime validation suite reused identically by both
 * the live TiDB entrypoint and the offline mocked-pool tests.
 */
export async function runStage2Validation(h) {
  await h.seed();

  // 1. Startup schema & health check.
  const started = await h.runtime.start();
  assert.equal(started.ready, true);
  assert.equal(started.availability, 'READY');
  assert.equal(h.runtime.status().schemaVerified, true);
  const health = await h.request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.availability, 'READY');

  // 2. CandidateReader eligibility + socket auth rejection checks.
  const eligibility = await h.runtime.engine.reader.eligibility([h.actor(0, 0)]);
  assert.equal(eligibility.get(h.users[0].id), true);

  const missingTokConn = await h.connect({ tok: null, waitState: false, timeoutMs: 2500 });
  assert.equal(missingTokConn.ok, false);

  const unknownSessionConn = await h.connect({
    tok: h.signToken(h.probeIds[0], h.probeIds[1]),
    waitState: false,
    timeoutMs: 2500
  });
  assert.equal(unknownSessionConn.ok, false);

  // 3. Primary + secondary tabs: concurrent join ownership check, cancel, IDLE null-resource leave.
  const primaryTok = h.token(0, 0);
  const secondaryTok = h.token(0, 1);
  const primary = await h.connect({ tok: primaryTok });
  const secondary = await h.connect({ tok: secondaryTok });
  assert.equal(primary.ok, true);
  assert.equal(secondary.ok, true);
  assert.equal(primary.initial.snapshot.state, 'IDLE');
  assert.equal(primary.initial.snapshot.ownership, 'none');

  const joinAck = await h.emitAck(primary, 'match:join');
  assert.equal(joinAck.ok, true);
  assert.equal(joinAck.code, 'JOINED');
  assert.equal(joinAck.snapshot.state, 'QUEUED');
  assert.equal(joinAck.snapshot.ownership, 'self');
  const searchId = joinAck.snapshot.search?.searchId;
  assert.ok(searchId);

  const conflictAck = await h.emitAck(secondary, 'match:join');
  assert.equal(conflictAck.ok, false);
  assert.equal(conflictAck.code, 'OWNERSHIP_CONFLICT');

  const cancelAck = await h.emitAck(primary, 'match:cancel', { searchId });
  assert.equal(cancelAck.ok, true);
  assert.equal(cancelAck.code, 'CANCELLED');
  assert.equal(cancelAck.snapshot.state, 'IDLE');
  assert.equal(cancelAck.snapshot.ownership, 'none');

  const releaseAck = await h.emitAck(primary, 'match:leave', { searchId: null, matchId: null });
  assert.equal(releaseAck.ok, true);
  assert.equal(releaseAck.code, 'LEFT');
  assert.equal(releaseAck.snapshot.state, 'IDLE');
  assert.equal(releaseAck.snapshot.ownership, 'none');

  // 4. Isolated /api/auth/logout revocation & disconnect without disturbing independent secondary session.
  const primaryDisconnected = new Promise(resolve => primary.client.once('disconnect', resolve));
  const logout = await h.request('/api/auth/logout', { method: 'POST', tok: primaryTok });
  assert.equal(logout.status, 200);
  await primaryDisconnected;
  assert.equal(primary.client.connected, false);
  assert.equal((await h.request('/api/auth/me', { tok: primaryTok })).status, 401);
  assert.equal(secondary.client.connected, true);
  const secStatus = await h.emitAck(secondary, 'match:status');
  assert.equal(secStatus.code, 'STATE');
  assert.equal(secStatus.snapshot.ownership, 'none');

  const reconnectRevoked = await h.connect({ tok: primaryTok, timeoutMs: 2500 });
  assert.equal(reconnectRevoked.ok, false);

  h.assertInvariants();
  return h.cleanup();
}

async function awaitMatchPair(h, aConn, bConn, aFrom, bFrom, previousMatchIds, label) {
  const [foundA, foundB, stateA, stateB] = await Promise.all([
    h.waitForPacket(aConn, p => p.event === 'match:found', 15000, aFrom, `${label}-a-found`),
    h.waitForPacket(bConn, p => p.event === 'match:found', 15000, bFrom, `${label}-b-found`),
    h.waitForPacket(aConn, p => p.event === 'match:state' && p.payload.snapshot.state === 'MATCHED', 15000, aFrom, `${label}-a-matched`),
    h.waitForPacket(bConn, p => p.event === 'match:state' && p.payload.snapshot.state === 'MATCHED', 15000, bFrom, `${label}-b-matched`)
  ]);

  const matchId = foundA.payload.matchId;
  assert.match(matchId, UUID_RE);
  assert.equal(foundB.payload.matchId, matchId);
  assert.equal(previousMatchIds.has(matchId), false);
  assert.equal(stateA.payload.snapshot.ownership, 'self');
  assert.equal(stateB.payload.snapshot.ownership, 'self');
  assert.equal(stateA.payload.snapshot.match?.matchId, matchId);
  assert.equal(stateB.payload.snapshot.match?.matchId, matchId);
  assert.equal(foundA.payload.mode, 'text');
  assert.deepEqual(foundA.payload.partner, { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });
  assert.deepEqual(foundB.payload.partner, { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });

  // Wait for background publication proof (`markPublished`) and inspect active TiDB row.
  await h.waitUntil(() => h.runtime.engine.state.proof(matchId)?.persisted === true, 12000, 15, `${label}-persisted`);
  const row = await h.runtime.repository.getMatch(matchId);
  assert.ok(row);
  assert.equal(row.status, 'ACTIVE');
  assert.equal(row.publication_state, 'PUBLISHED');
  assert.deepEqual([row.user_a_id, row.user_b_id], [h.users[0].id, h.users[1].id].sort());

  // Confirm RoomManager holds exactly one private room bound to both owning sockets.
  assert.equal(h.runtime.rooms.gauges().rooms, 1);
  const roomName = `match:${h.epoch}:${h.runtime.engine.state.proof(matchId).roomKey}`;
  const roomMembers = h.runtime.io.of('/').adapter.rooms.get(roomName);
  assert.equal(roomMembers?.size, 2);
  assert.equal(roomMembers?.has(aConn.client.id), true);
  assert.equal(roomMembers?.has(bConn.client.id), true);

  previousMatchIds.add(matchId);
  return { matchId, foundA, foundB, stateA, stateB };
}

/**
 * Shared Stage 3 two-student matchmaking & lifecycle validation suite reused
 * identically by both the live TiDB entrypoint and offline mocked-pool tests.
 */
export async function runStage3Validation(h) {
  await h.seed();

  // 1. Scoped epoch recovery (MM-DB-004/005/010) + startup schema verification.
  let priorEpoch = randomUUID();
  while (priorEpoch === h.epoch || priorEpoch === h.scope) priorEpoch = randomUUID();
  const staleMatchId = randomUUID();
  const staleCreationKey = randomUUID();
  const oldRepo = new MatchmakingRepository({
    pool: h.runtime.pool,
    admission: h.runtime.admission,
    deploymentId: h.scope,
    serverEpoch: priorEpoch,
    collegeDomains: [h.domain],
    now: h.runtime.repository.now,
    monotonicNow: h.runtime.repository.monotonicNow
  });
  await oldRepo.createPending({
    id: staleMatchId,
    creationKey: staleCreationKey,
    actors: [h.actor(0, 0), h.actor(1, 0)]
  });

  const started = await h.runtime.start();
  assert.equal(started.ready, true);
  assert.equal(started.availability, 'READY');
  assert.equal(started.recoveredCount, 1);
  assert.equal(h.runtime.status().schemaVerified, true);

  const staleAfter = await h.runtime.repository.getMatch(staleMatchId);
  assert.equal(staleAfter?.status, 'ENDED');
  assert.equal(staleAfter?.publication_state, 'ABORTED');
  assert.equal(staleAfter?.end_reason, 'server_restart');
  assert.equal(staleAfter?.server_epoch, priorEpoch);

  const health = await h.request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.availability, 'READY');

  // 2. Connect Student A (2 tabs) and Student B (2 tabs) sequentially within preserved
  //    2-slot / 250ms DatabaseAdmission limits, then race concurrent join & cancel.
  const tokA1 = h.token(0, 0);
  const tokA2 = h.token(0, 1);
  const tokB1 = h.token(1, 0);
  const tokB2 = h.token(1, 1);
  const a1 = await h.connect({ tok: tokA1, timeoutMs: 8000, label: 'userA-tab1' });
  const a2 = await h.connect({ tok: tokA2, timeoutMs: 8000, label: 'userA-tab2' });
  const b1 = await h.connect({ tok: tokB1, timeoutMs: 8000, label: 'userB-tab1' });
  const b2 = await h.connect({ tok: tokB2, timeoutMs: 8000, label: 'userB-tab2' });
  for (const conn of [a1, a2, b1, b2]) {
    assert.equal(conn.ok, true, `Socket connect failed: ${JSON.stringify(conn.diagnostic)}`);
    assert.equal(conn.initial.snapshot.state, 'IDLE');
    assert.equal(conn.initial.snapshot.ownership, 'none');
  }

  const a1BeforeRace = a1.packets.length;
  const a2BeforeRace = a2.packets.length;
  const [raceA1, raceA2] = await Promise.all([
    h.emitAck(a1, 'match:join'),
    h.emitAck(a2, 'match:join')
  ]);
  assert.deepEqual([raceA1.code, raceA2.code].sort(), ['JOINED', 'OWNERSHIP_CONFLICT']);
  const ownerA = raceA1.code === 'JOINED' ? a1 : a2;
  const altA = ownerA === a1 ? a2 : a1;
  const searchIdRace = (raceA1.code === 'JOINED' ? raceA1 : raceA2).snapshot.search.searchId;
  await h.waitForPacket(altA, p => p.event === 'match:state' && p.payload.snapshot.state === 'QUEUED' && p.payload.snapshot.ownership === 'other', 8000, altA === a2 ? a2BeforeRace : a1BeforeRace, 'altA-ownership-other');

  const altCancel = await h.emitAck(altA, 'match:cancel', { searchId: searchIdRace });
  assert.equal(altCancel.ok, false);
  assert.equal(altCancel.code, 'OWNERSHIP_CONFLICT');

  const cancelAck = await h.emitAck(ownerA, 'match:cancel', { searchId: searchIdRace });
  assert.equal(cancelAck.ok, true);
  assert.equal(cancelAck.code, 'CANCELLED');
  assert.equal(cancelAck.snapshot.state, 'IDLE');
  assert.equal(cancelAck.snapshot.ownership, 'none');

  // 3. Match 1: both students enter matchmaking, pair, verify room/publication/no-multi-match, then match:skip.
  const seenMatches = new Set([staleMatchId]);
  const a1m1From = a1.packets.length;
  const a2m1From = a2.packets.length;
  const b1m1From = b1.packets.length;
  const b2m1From = b2.packets.length;

  const [j1A, j1B] = await Promise.all([h.emitAck(a1, 'match:join'), h.emitAck(b1, 'match:join')]);
  assert.equal(j1A.code, 'JOINED');
  assert.equal(j1B.code, 'JOINED');

  const m1 = await awaitMatchPair(h, a1, b1, a1m1From, b1m1From, seenMatches, 'match1');
  const [a2Matched, b2Matched] = await Promise.all([
    h.waitForPacket(a2, p => p.event === 'match:state' && p.payload.snapshot.state === 'MATCHED' && p.payload.snapshot.ownership === 'other' && p.payload.snapshot.match === null, 8000, a2m1From, 'a2-matched-other'),
    h.waitForPacket(b2, p => p.event === 'match:state' && p.payload.snapshot.state === 'MATCHED' && p.payload.snapshot.ownership === 'other' && p.payload.snapshot.match === null, 8000, b2m1From, 'b2-matched-other')
  ]);
  assert.ok(a2Matched && b2Matched);

  // Neither user may acquire a second simultaneous match across owner or secondary tabs
  // (issued sequentially so 4 probes never exceed the 2-slot foreground admission lane).
  const dupA1 = await h.emitAck(a1, 'match:join');
  const dupA2 = await h.emitAck(a2, 'match:join');
  const dupB1 = await h.emitAck(b1, 'match:join');
  const dupB2 = await h.emitAck(b2, 'match:join');
  assert.equal(dupA1.ok, false);
  assert.equal(dupA1.code, 'ALREADY_MATCHED');
  assert.equal(dupA2.ok, false);
  assert.equal(dupA2.code, 'OWNERSHIP_CONFLICT');
  assert.equal(dupB1.ok, false);
  assert.equal(dupB1.code, 'ALREADY_MATCHED');
  assert.equal(dupB2.ok, false);
  assert.equal(dupB2.code, 'OWNERSHIP_CONFLICT');
  assert.equal(h.runtime.engine.gauges().matches, 1);

  // Student A skips Match 1 -> ENDED/skip, auto-requeued; Student B notified partner_left -> READY/IDLE.
  const a1SkipFrom = a1.packets.length;
  const b1SkipFrom = b1.packets.length;
  const skipAck = await h.emitAck(a1, 'match:skip', { matchId: m1.matchId });
  assert.equal(skipAck.ok, true);
  assert.equal(skipAck.code, 'SKIPPED');
  assert.equal(skipAck.snapshot.state, 'QUEUED');
  assert.equal(skipAck.snapshot.ownership, 'self');
  assert.ok(skipAck.snapshot.search?.searchId);

  const [end1A, end1B] = await Promise.all([
    h.waitForPacket(a1, p => p.event === 'match:ended' && p.payload.matchId === m1.matchId, 10000, a1SkipFrom, 'm1-a-ended'),
    h.waitForPacket(b1, p => p.event === 'match:ended' && p.payload.matchId === m1.matchId, 10000, b1SkipFrom, 'm1-b-ended'),
    h.waitForPacket(b1, p => p.event === 'match:state' && p.payload.snapshot.state === 'IDLE' && p.payload.snapshot.availability === 'READY' && p.payload.snapshot.ownership === 'self', 12000, b1SkipFrom, 'm1-b-ready')
  ]);
  assert.equal(end1A.payload.reason, 'skipped');
  assert.equal(end1B.payload.reason, 'partner_left');
  await h.waitUntil(() => h.runtime.engine.state.proof(m1.matchId) === null && h.runtime.engine.state.account(h.users[0].id)?.availability === 'READY', 12000, 15, 'm1-settled');
  const m1Ended = await h.runtime.repository.getMatch(m1.matchId);
  assert.equal(m1Ended?.status, 'ENDED');
  assert.equal(m1Ended?.publication_state, 'PUBLISHED');
  assert.equal(m1Ended?.end_reason, 'skip');

  // 4. Match 2: Student B joins against auto-requeued Student A -> pair -> Student B match:leave.
  const a1m2From = a1.packets.length;
  const b1m2From = b1.packets.length;
  const j2B = await h.emitAck(b1, 'match:join');
  assert.equal(j2B.code, 'JOINED');

  const m2 = await awaitMatchPair(h, a1, b1, a1m2From, b1m2From, seenMatches, 'match2');
  const a1LeaveFrom = a1.packets.length;
  const b1LeaveFrom = b1.packets.length;
  const leaveAck = await h.emitAck(b1, 'match:leave', { searchId: null, matchId: m2.matchId });
  assert.equal(leaveAck.ok, true);
  assert.equal(leaveAck.code, 'LEFT');
  assert.equal(leaveAck.snapshot.state, 'IDLE');
  assert.equal(leaveAck.snapshot.ownership, 'none');

  const [end2A, end2B] = await Promise.all([
    h.waitForPacket(a1, p => p.event === 'match:ended' && p.payload.matchId === m2.matchId, 10000, a1LeaveFrom, 'm2-a-ended'),
    h.waitForPacket(b1, p => p.event === 'match:ended' && p.payload.matchId === m2.matchId, 10000, b1LeaveFrom, 'm2-b-ended'),
    h.waitForPacket(a1, p => p.event === 'match:state' && p.payload.snapshot.state === 'IDLE' && p.payload.snapshot.availability === 'READY' && p.payload.snapshot.ownership === 'self', 12000, a1LeaveFrom, 'm2-a-ready'),
    h.waitForPacket(b1, p => p.event === 'match:state' && p.payload.snapshot.state === 'IDLE' && p.payload.snapshot.availability === 'READY' && p.payload.snapshot.ownership === 'none', 12000, b1LeaveFrom, 'm2-b-ready')
  ]);
  assert.equal(end2A.payload.reason, 'partner_left');
  assert.equal(end2B.payload.reason, 'left');
  await h.waitUntil(() => h.runtime.engine.state.proof(m2.matchId) === null, 12000, 15, 'm2-settled');
  const m2Ended = await h.runtime.repository.getMatch(m2.matchId);
  assert.equal(m2Ended?.status, 'ENDED');
  assert.equal(m2Ended?.publication_state, 'PUBLISHED');
  assert.equal(m2Ended?.end_reason, 'left');

  // 5. Match 3: concurrent entry -> transport disconnect ends active match & queued disconnect clears search.
  const a1m3From = a1.packets.length;
  const b1m3From = b1.packets.length;
  const [j3A, j3B] = await Promise.all([h.emitAck(a1, 'match:join'), h.emitAck(b1, 'match:join')]);
  assert.equal(j3A.code, 'JOINED');
  assert.equal(j3B.code, 'JOINED');

  const m3 = await awaitMatchPair(h, a1, b1, a1m3From, b1m3From, seenMatches, 'match3');
  const a1DiscFrom = a1.packets.length;
  b1.client.disconnect();

  const [end3A] = await Promise.all([
    h.waitForPacket(a1, p => p.event === 'match:ended' && p.payload.matchId === m3.matchId, 12000, a1DiscFrom, 'm3-a-ended'),
    h.waitForPacket(a1, p => p.event === 'match:state' && p.payload.snapshot.state === 'IDLE' && p.payload.snapshot.availability === 'READY' && p.payload.snapshot.ownership === 'self', 12000, a1DiscFrom, 'm3-a-ready')
  ]);
  assert.equal(end3A.payload.reason, 'partner_left');
  await h.waitUntil(() => h.runtime.engine.state.proof(m3.matchId) === null && h.runtime.rooms.gauges().rooms === 0, 12000, 15, 'm3-settled');
  const m3Ended = await h.runtime.repository.getMatch(m3.matchId);
  assert.equal(m3Ended?.status, 'ENDED');
  assert.equal(m3Ended?.publication_state, 'PUBLISHED');
  assert.equal(m3Ended?.end_reason, 'disconnect');

  const b1Queue = await h.connect({ tok: tokB1 });
  assert.equal(b1Queue.ok, true);
  assert.equal((await h.emitAck(b1Queue, 'match:join')).code, 'JOINED');
  assert.equal(h.runtime.engine.gauges().queued, 1);
  b1Queue.client.disconnect();
  await h.waitUntil(() => h.runtime.engine.gauges().queued === 0 && h.runtime.engine.state.connectionsFor(h.users[1].id).length === 1, 8000, 15, 'b1-queue-disconnect');

  // 6. Session revocation prevents further matchmaking actions (both HTTP logout & direct DB revocation).
  const a1LogoutDisc = h.waitForDisconnect(a1, 10000);
  const logout = await h.request('/api/auth/logout', { method: 'POST', tok: tokA1 });
  assert.equal(logout.status, 200);
  await a1LogoutDisc;
  assert.equal((await h.request('/api/auth/me', { tok: tokA1 })).status, 401);
  assert.equal((await h.connect({ tok: tokA1, timeoutMs: 2500 })).ok, false);
  const a2Status = await h.emitAck(a2, 'match:status');
  assert.equal(a2Status.code, 'STATE');
  assert.equal(a2Status.snapshot.ownership, 'none');

  const b1Revoked = await h.connect({ tok: tokB1 });
  assert.equal(b1Revoked.ok, true);
  const b1Actor = h.actor(1, 0);
  await h.helperSql(
    'UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, ?) WHERE id=? AND user_id=?',
    [Date.now(), b1Actor.sessionId, b1Actor.userId]
  );
  const b1RevDisc = h.waitForDisconnect(b1Revoked, 10000);
  const revJoin = await h.emitAck(b1Revoked, 'match:join');
  assert.equal(revJoin.ok, false);
  assert.equal(revJoin.code, 'SESSION_REVOKED');
  await b1RevDisc;
  assert.equal((await h.connect({ tok: tokB1, timeoutMs: 2500 })).ok, false);
  assert.equal(h.runtime.engine.gauges().queued, 0);
  const b2Status = await h.emitAck(b2, 'match:status');
  assert.equal(b2Status.code, 'STATE');
  assert.equal(b2Status.snapshot.ownership, 'none');

  h.assertInvariants();
  assert.equal(h.runtime.rooms.gauges().rooms, 0);
  return h.cleanup();
}

/**
 * Shared Stage 4 safety & admin moderation validation suite (4 synthetic users:
 * 2 participants + 2 authorized administrators) reused identically across live
 * TiDB validation and deterministic offline mocked-pool tests.
 */
export async function runStage4Validation(h) {
  assert.equal(h.users.length, 4);
  assert.equal(h.adminUserIds.length, 2);

  await h.seed();
  if (!h.runtime.status().started) {
    const started = await h.runtime.start();
    assert.equal(started.ready, true);
    assert.equal(started.availability, 'READY');
  }
  const health = await h.request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.availability, 'READY');

  const tokA1 = h.token(0, 0);
  const tokB1 = h.token(1, 0);
  const tokB2 = h.token(1, 1);
  const tokAdmin1 = h.token(2, 0);
  const tokAdmin2 = h.token(3, 0);

  // 1. Pre-report admin authorization boundaries (anonymous, participants, origin, empty listing, 404).
  assert.equal((await h.request('/api/admin/safety/reports')).status, 401);
  const pAListDenied = await h.request('/api/admin/safety/reports', { tok: tokA1 });
  assert.equal(pAListDenied.status, 403);
  assert.equal(pAListDenied.body.code, 'ADMIN_FORBIDDEN');

  const pBReviewDenied = await h.request(`/api/admin/safety/reports/${h.probeIds[0]}/review`, {
    method: 'POST',
    tok: tokB1,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(pBReviewDenied.status, 403);
  assert.equal(pBReviewDenied.body.code, 'ADMIN_FORBIDDEN');

  const badOrigin = await h.request(`/api/admin/safety/reports/${h.probeIds[0]}/review`, {
    method: 'POST',
    tok: tokAdmin1,
    origin: 'https://untrusted.example',
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(badOrigin.status, 403);
  assert.ok(badOrigin.body?.code === 'ORIGIN_NOT_ALLOWED' || badOrigin.body?.error === 'Forbidden origin');

  const emptyQueue = await h.request('/api/admin/safety/reports', { tok: tokAdmin1 });
  assert.equal(emptyQueue.status, 200);
  assert.equal(emptyQueue.body.code, 'REPORTS_LISTED');
  assert.deepEqual(emptyQueue.body.reports, []);
  assert.equal(emptyQueue.body.nextCursor, null);

  const missingReport = await h.request(`/api/admin/safety/reports/${h.probeIds[0]}/review`, {
    method: 'POST',
    tok: tokAdmin2,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(missingReport.status, 404);
  assert.equal(missingReport.body.code, 'REPORT_NOT_FOUND');

  // 2. Match 1: sequential handshake connect, concurrent join, concurrent duplicate safety:report.
  const a1 = await h.connect({ tok: tokA1, timeoutMs: 8000, label: 'stage4-pA-1' });
  const b1 = await h.connect({ tok: tokB1, timeoutMs: 8000, label: 'stage4-pB-1' });
  const b2 = await h.connect({ tok: tokB2, timeoutMs: 8000, label: 'stage4-pB-2' });
  assert.equal(a1.ok, true);
  assert.equal(b1.ok, true);
  assert.equal(b2.ok, true);

  const seenMatches = new Set();
  const aFrom1 = a1.packets.length;
  const bFrom1 = b1.packets.length;
  const [joinA1, joinB1] = await Promise.all([
    h.emitAck(a1, 'match:join'),
    h.emitAck(b1, 'match:join')
  ]);
  assert.equal(joinA1.code, 'JOINED');
  assert.equal(joinB1.code, 'JOINED');
  const { matchId: m1Id } = await awaitMatchPair(h, a1, b1, aFrom1, bFrom1, seenMatches, 'stage4-m1');

  const repServiceRace = await settledConcurrent([
    () => h.runtime.service.report(h.actor(0, 0), m1Id, 'harassment'),
    () => h.runtime.service.report(h.actor(0, 0), m1Id, 'spam')
  ]);
  assert.equal(repServiceRace.filter(r => r.result === 'created').length, 1);
  assert.equal(repServiceRace.filter(r => r.result === 'already_exists').length, 1);
  const reportAId = repServiceRace[0].reportId;
  assert.match(reportAId, UUID_RE);
  assert.equal(repServiceRace[1].reportId, reportAId);

  const repAConfirmStart = a1.packets.length;
  const dupSocketAck = await h.emitAck(a1, 'safety:report', { matchId: m1Id, category: 'spam' });
  assert.equal(dupSocketAck.ok, true);
  assert.equal(dupSocketAck.code, 'DUPLICATE_REPORT');
  assert.equal(dupSocketAck.reportId, reportAId);
  await h.waitUntil(
    () => a1.packets.slice(repAConfirmStart).some(p => p.event === 'safety:confirmed' && p.payload.matchId === m1Id && p.payload.result === 'already_exists'),
    8000,
    15,
    'stage4-dup-report-confirmed'
  );
  assert.equal(h.runtime.engine.gauges().matches, 1);

  const rARows = await h.helperSql('SELECT id,category,status,resolution,review_version FROM user_reports WHERE id=?', [reportAId]);
  assert.equal(rARows.length, 1);
  assert.equal(rARows[0].status, 'OPEN');
  assert.equal(rARows[0].resolution, null);
  assert.equal(Number(rARows[0].review_version), 0);

  // Reciprocal participant B report on the active match without terminating the match.
  const bRepAck = await h.emitAck(b1, 'safety:report', { matchId: m1Id, category: 'other' });
  assert.equal(bRepAck.ok, true);
  assert.equal(bRepAck.code, 'REPORTED');
  const reportBId = bRepAck.reportId;
  assert.notEqual(reportBId, reportAId);
  assert.equal(h.runtime.engine.gauges().matches, 1);

  // Unauthorized participants remain rejected on persisted reports.
  assert.equal((await h.request(`/api/admin/safety/reports/${reportBId}/review`, {
    method: 'POST',
    tok: tokA1,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'DISMISSED', resolution: 'dismissed' }
  })).status, 403);
  assert.equal((await h.request('/api/admin/safety/reports', { tok: tokB1 })).status, 403);

  // Leave Match 1 cleanly to open post-match window before admin pagination & CAS review checks.
  const bEndIdx1 = b1.packets.length;
  const m1EndB = h.waitForPacket(b1, p => p.event === 'match:ended' && p.payload.matchId === m1Id, 12000, bEndIdx1, 'stage4-m1-end-b');
  const leave1 = await h.emitAck(a1, 'match:leave', { searchId: null, matchId: m1Id });
  assert.equal(leave1.ok, true);
  assert.equal(leave1.code, 'LEFT');
  const m1EndedB = await m1EndB;
  assert.equal(m1EndedB.payload.reason, 'partner_left');
  assert.equal(m1EndedB.payload.reportWindowEndsAt, m1EndedB.payload.endedAt + 86400000);
  await h.waitUntil(() => h.runtime.engine.gauges().matches === 0, 8000, 15, 'stage4-m1-settled');

  // 3. Admin pagination, cursor binding isolation, strict schema rejection, and concurrent two-admin CAS race.
  const page1 = await h.request('/api/admin/safety/reports?limit=1&status=OPEN', { tok: tokAdmin1 });
  assert.equal(page1.status, 200);
  assert.equal(page1.body.reports.length, 1);
  assert.equal(typeof page1.body.nextCursor, 'string');

  const wrongAdminCursor = await h.request(
    `/api/admin/safety/reports?limit=1&status=OPEN&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
    { tok: tokAdmin2 }
  );
  assert.equal(wrongAdminCursor.status, 400);
  assert.equal(wrongAdminCursor.body.code, 'INVALID_CURSOR');

  const page2 = await h.request(
    `/api/admin/safety/reports?limit=1&status=OPEN&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
    { tok: tokAdmin1 }
  );
  assert.equal(page2.status, 200);
  assert.equal(page2.body.reports.length, 1);
  assert.equal(page2.body.nextCursor, null);
  assert.deepEqual(
    [page1.body.reports[0].reportId, page2.body.reports[0].reportId].sort(),
    [reportAId, reportBId].sort()
  );

  const extraFieldReject = await h.request(`/api/admin/safety/reports/${reportAId}/review`, {
    method: 'POST',
    tok: tokAdmin1,
    body: {
      operationId: randomUUID(),
      expectedReviewVersion: 0,
      status: 'REVIEWING',
      resolution: null,
      subjectId: h.users[1].id
    }
  });
  assert.equal(extraFieldReject.status, 400);
  assert.equal(extraFieldReject.body.code, 'INVALID_PAYLOAD');

  const claimOpId = randomUUID();
  const claimed = await h.request(`/api/admin/safety/reports/${reportAId}/review`, {
    method: 'POST',
    tok: tokAdmin1,
    body: { operationId: claimOpId, expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.code, 'REVIEW_APPLIED');
  assert.equal(claimed.body.report.status, 'REVIEWING');
  assert.equal(claimed.body.report.reviewVersion, 1);
  assert.equal(claimed.body.report.resolution, null);

  const idempotentReplay = await h.request(`/api/admin/safety/reports/${reportAId}/review`, {
    method: 'POST',
    tok: tokAdmin1,
    body: { operationId: claimOpId, expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(idempotentReplay.status, 200);
  assert.equal(idempotentReplay.body.code, 'REVIEW_ALREADY_APPLIED');

  const reusedKeyConflict = await h.request(`/api/admin/safety/reports/${reportAId}/review`, {
    method: 'POST',
    tok: tokAdmin1,
    body: { operationId: claimOpId, expectedReviewVersion: 0, status: 'DISMISSED', resolution: 'dismissed' }
  });
  assert.equal(reusedKeyConflict.status, 409);
  assert.equal(reusedKeyConflict.body.code, 'OPERATION_ID_REUSED');

  const casRace = await settledConcurrent([
    () => h.request(`/api/admin/safety/reports/${reportAId}/review`, {
      method: 'POST',
      tok: tokAdmin1,
      body: { operationId: randomUUID(), expectedReviewVersion: 1, status: 'RESOLVED', resolution: 'no_action' }
    }),
    () => h.request(`/api/admin/safety/reports/${reportAId}/review`, {
      method: 'POST',
      tok: tokAdmin2,
      body: { operationId: randomUUID(), expectedReviewVersion: 1, status: 'DISMISSED', resolution: 'dismissed' }
    })
  ]);
  const casWinners = casRace.filter(res => res.status === 200 && res.body.code === 'REVIEW_APPLIED');
  const casLosers = casRace.filter(res => res.status === 409 && res.body.code === 'REVIEW_CONFLICT');
  assert.equal(casWinners.length, 1);
  assert.equal(casLosers.length, 1);
  assert.equal(casWinners[0].body.report.reviewVersion, 2);

  const postTerminalReject = await h.request(`/api/admin/safety/reports/${reportAId}/review`, {
    method: 'POST',
    tok: tokAdmin2,
    body: { operationId: randomUUID(), expectedReviewVersion: 2, status: 'REVIEWING', resolution: null }
  });
  assert.equal(postTerminalReject.status, 409);
  assert.equal(postTerminalReject.body.code, 'INVALID_STATE');

  const dismissB = await h.request(`/api/admin/safety/reports/${reportBId}/review`, {
    method: 'POST',
    tok: tokAdmin2,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'DISMISSED', resolution: 'dismissed' }
  });
  assert.equal(dismissB.status, 200);
  assert.equal(dismissB.body.code, 'REVIEW_APPLIED');
  assert.equal(dismissB.body.report.status, 'DISMISSED');
  assert.equal((await h.request('/api/auth/me', { tok: tokA1 })).status, 200);
  assert.equal((await h.request('/api/auth/me', { tok: tokB1 })).status, 200);

  // 4. Match 2: active report, active safety:block, duplicate + reciprocal safety:block, matchmaking exclusion.
  const aFrom2 = a1.packets.length;
  const bFrom2 = b1.packets.length;
  assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b1, 'match:join')).code, 'JOINED');
  const { matchId: m2Id } = await awaitMatchPair(h, a1, b1, aFrom2, bFrom2, seenMatches, 'stage4-m2');

  const repCAck = await h.emitAck(a1, 'safety:report', { matchId: m2Id, category: 'threat_or_safety' });
  assert.equal(repCAck.ok, true);
  assert.equal(repCAck.code, 'REPORTED');
  const reportCId = repCAck.reportId;

  const aEndFrom2 = a1.packets.length;
  const bEndFrom2 = b1.packets.length;
  const m2EndA = h.waitForPacket(a1, p => p.event === 'match:ended' && p.payload.matchId === m2Id, 12000, aEndFrom2, 'stage4-m2-block-end-a');
  const m2EndB = h.waitForPacket(b1, p => p.event === 'match:ended' && p.payload.matchId === m2Id, 12000, bEndFrom2, 'stage4-m2-block-end-b');
  const blkA = await h.emitAck(a1, 'safety:block', { matchId: m2Id });
  assert.equal(blkA.ok, true);
  assert.equal(blkA.code, 'BLOCKED');
  assert.equal((await m2EndA).payload.reason, 'left');
  assert.equal((await m2EndB).payload.reason, 'partner_left');
  await h.waitUntil(
    () => h.runtime.engine.gauges().matches === 0 && h.runtime.rooms.gauges().rooms === 0,
    8000,
    15,
    'stage4-m2-blocked-ended'
  );
  const m2Row = await h.runtime.repository.getMatch(m2Id);
  assert.equal(m2Row.status, 'ENDED');
  assert.equal(m2Row.publication_state, 'PUBLISHED');
  assert.equal(m2Row.end_reason, 'blocked');

  const blkADup = await h.emitAck(a1, 'safety:block', { matchId: m2Id });
  assert.equal(blkADup.ok, true);
  assert.equal(blkADup.code, 'BLOCK_ALREADY_EXISTS');

  const blkB = await h.emitAck(b1, 'safety:block', { matchId: m2Id });
  assert.equal(blkB.ok, true);
  assert.equal(blkB.code, 'BLOCKED');

  assert.equal((await h.helperSql('SELECT blocker_id,blocked_id FROM user_blocks WHERE blocker_id=? AND blocked_id=?', [h.users[0].id, h.users[1].id])).length, 1);
  assert.equal((await h.helperSql('SELECT blocker_id,blocked_id FROM user_blocks WHERE blocker_id=? AND blocked_id=?', [h.users[1].id, h.users[0].id])).length, 1);
  assert.equal(await h.runtime.repository.reciprocalBlock(h.users[0].id, h.users[1].id), true);

  // Blocked pair cannot re-pair when both enter matchmaking.
  const passesBeforeBlockCheck = h.runtime.engine.gauges().metrics.passes;
  const joinBlockedA = await h.emitAck(a1, 'match:join');
  const joinBlockedB = await h.emitAck(b1, 'match:join');
  assert.equal(joinBlockedA.code, 'JOINED');
  assert.equal(joinBlockedB.code, 'JOINED');
  await h.runtime.engine.step();
  await h.waitUntil(
    () => h.runtime.engine.gauges().metrics.passes >= passesBeforeBlockCheck + 1 && h.runtime.engine.gauges().jobs === 0,
    8000,
    20,
    'stage4-blocked-exclusion-passes'
  );
  assert.equal(h.runtime.engine.gauges().matches, 0);
  const cancelBlockedA = await h.emitAck(a1, 'match:cancel', { searchId: joinBlockedA.snapshot.search.searchId });
  assert.equal(cancelBlockedA.code, 'CANCELLED');

  // 5. Admin 2 account_suspended moderation revokes all sessions, drops queued match state, and disconnects sockets.
  const b1Disc = h.waitForDisconnect(b1, 10000);
  const b2Disc = h.waitForDisconnect(b2, 10000);
  const suspendRes = await h.request(`/api/admin/safety/reports/${reportCId}/review`, {
    method: 'POST',
    tok: tokAdmin2,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
  });
  assert.equal(suspendRes.status, 200);
  assert.equal(suspendRes.body.code, 'REVIEW_APPLIED');
  assert.equal(suspendRes.body.report.status, 'RESOLVED');
  assert.equal(suspendRes.body.report.resolution, 'account_suspended');
  assert.equal(suspendRes.body.report.reviewVersion, 1);

  await Promise.all([b1Disc, b2Disc]);
  assert.equal(b1.client.connected, false);
  assert.equal(b2.client.connected, false);
  await h.waitUntil(() => h.runtime.engine.gauges().queued === 0, 8000, 15, 'stage4-suspended-dequeued');

  const uBRow = await h.helperSql('SELECT id,status FROM users WHERE id=?', [h.users[1].id]);
  assert.equal(uBRow[0].status, 'disabled');
  const bSessionRows = await h.helperSql('SELECT id,revoked_at FROM auth_sessions WHERE user_id=? ORDER BY id', [h.users[1].id]);
  assert.equal(bSessionRows.length, 2);
  assert.equal(bSessionRows.every(row => row.revoked_at !== null), true);

  assert.equal((await h.request('/api/auth/me', { tok: tokB1 })).status, 401);
  assert.equal((await h.request('/api/auth/me', { tok: tokB2 })).status, 401);
  assert.equal((await h.connect({ tok: tokB1, timeoutMs: 2500 })).ok, false);
  assert.equal((await h.connect({ tok: tokB2, timeoutMs: 2500 })).ok, false);

  // Partner A stays connected/active and never observes internal suspension or subject IDs.
  const a1Status = await h.emitAck(a1, 'match:status');
  assert.equal(a1Status.code, 'STATE');
  assert.equal(a1Status.snapshot.state, 'IDLE');
  assert.equal((await h.request('/api/auth/me', { tok: tokA1 })).status, 200);
  const aSerialized = JSON.stringify(a1.packets);
  assert.equal(aSerialized.includes('account_suspended'), false);
  assert.equal(aSerialized.includes(h.users[1].id), false);

  h.assertInvariants();
  assert.equal(h.runtime.rooms.gauges().rooms, 0);
  assert.equal(h.runtime.coordinator.gauges().pendingOps, 0);
  return h.cleanup();
}

/**
 * Dedicated four-socket simultaneous-connect stress probe exposing production
 * 2-slot / 250ms DatabaseAdmission capacity limits without masking saturation.
 */
export async function runConcurrentConnectStressProbe(h, { connectTimeoutMs = 8000 } = {}) {
  await h.seed();
  if (!h.runtime.status().started) {
    const started = await h.runtime.start();
    assert.equal(started.ready, true);
  }
  const tokens = [
    [h.token(0, 0), 'stress-userA-tab1'],
    [h.token(0, 1), 'stress-userA-tab2'],
    [h.token(1, 0), 'stress-userB-tab1'],
    [h.token(1, 1), 'stress-userB-tab2']
  ];
  const before = h.admissionDiagnostics();
  const sumVals = obj => Object.values(obj || {}).reduce((acc, n) => acc + Number(n || 0), 0);
  const connections = await Promise.all(
    tokens.map(([tok, label]) => h.connect({ tok, timeoutMs: connectTimeoutMs, label }))
  );
  const after = h.admissionDiagnostics();
  const diffMap = (a, b) => {
    const out = {};
    for (const key of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
      const delta = (a?.[key] || 0) - (b?.[key] || 0);
      if (delta > 0) out[key] = delta;
    }
    return out;
  };
  const admissionTimeouts = diffMap(after.admissionTimeouts, before.admissionTimeouts);
  const operationTimeouts = diffMap(after.operationTimeouts, before.operationTimeouts);
  const connectionTimeouts = diffMap(after.connectionTimeouts, before.connectionTimeouts);
  for (const c of connections) {
    try { c.client.disconnect(); } catch {}
  }
  return {
    scenario: 'concurrent_4_socket_connect_probe',
    attempted: connections.length,
    succeeded: connections.filter(c => c.ok).length,
    failed: connections.filter(c => !c.ok).length,
    totalAdmissionTimeouts: sumVals(admissionTimeouts),
    admissionTimeouts,
    operationTimeouts,
    connectionTimeouts,
    peakWaitingByLane: after.peakWaitingByLane,
    sockets: connections.map(c => c.diagnostic)
  };
}

/**
 * Executes a live stage runner and guarantees sanitized reporting of SQL counts,
 * cleanup outcome, recovery-manifest disposition, and socket/admission diagnostics
 * on BOTH success and failure without printing secrets, hosts, or PII.
 */
export async function executeLiveStage(stage, runner, { options = {}, log = console.info } = {}) {
  const h = await matchmakingLive({ ...options, stage });
  try {
    const receipt = await runner(h);
    log(JSON.stringify(receipt));
    return receipt;
  } catch (error) {
    let cleanupReceipt = null;
    let cleanupError = null;
    try {
      cleanupReceipt = await h.cleanup();
    } catch (cErr) {
      cleanupError = cErr;
    }
    const metrics = h.metrics();
    const failureReport = {
      stage,
      status: 'FAIL',
      errorCode: error?.code || error?.name || 'STAGE_FAILED',
      cleanup: cleanupReceipt ? {
        status: cleanupReceipt.stage6Cleanup || cleanupReceipt.stage5Cleanup || cleanupReceipt.stage4Cleanup || cleanupReceipt.concurrencyCleanup || cleanupReceipt.stage3Cleanup || cleanupReceipt.stage2Cleanup || 'PASS',
        remainingFixtures: cleanupReceipt.remainingFixtures,
        fingerprintsVerified: cleanupReceipt.fingerprintsVerified,
        manifestRemoved: cleanupReceipt.manifestRemoved
      } : {
        status: 'FAIL',
        errorCode: cleanupError?.code || cleanupError?.name || 'CLEANUP_FAILED',
        manifestRetained: Boolean(metrics.manifestRetained || cleanupError)
      },
      sqlCounts: {
        precheckQueries: metrics.precheckQueries,
        ...((stage === 'stage5' || stage === 'stage6') ? { warmupQueries: metrics.warmupQueries } : {}),
        workloadQueries: metrics.workloadQueries,
        cleanupQueries: metrics.cleanupQueries,
        totalQueries: metrics.totalQueries,
        limits: h.limits
      },
      recoveryManifest: {
        retained: Boolean(metrics.manifestRetained || cleanupError),
        removed: Boolean(cleanupReceipt?.manifestRemoved)
      },
      socketDiagnostics: h.socketDiagnostics(),
      admissionDiagnostics: h.admissionDiagnostics()
    };
    log(JSON.stringify(failureReport));
    throw error;
  }
}

/**
 * Shared Stage 5 controlled failure-recovery validation suite reused identically
 * by both the live TiDB entrypoint and offline mocked-pool tests.
 */
export async function runStage5Validation(h) {
  await h.seed();
  await h.warmupPreparedStatements();

  // 1. Scoped restart recovery across prior-epoch PENDING, ACTIVE/UNPUBLISHED, and ENDED/UNPUBLISHED rows.
  let priorEpoch = randomUUID();
  while (priorEpoch === h.epoch || priorEpoch === h.scope) priorEpoch = randomUUID();
  const oldRepo = new MatchmakingRepository({
    pool: h.runtime.pool,
    admission: h.runtime.admission,
    deploymentId: h.scope,
    serverEpoch: priorEpoch,
    collegeDomains: [h.domain],
    now: h.runtime.repository.now,
    monotonicNow: h.runtime.repository.monotonicNow
  });

  const priorEndedId = randomUUID();
  await oldRepo.createPending({ id: priorEndedId, creationKey: randomUUID(), actors: [h.actor(0, 0), h.actor(1, 0)] });
  await oldRepo.activate(priorEndedId, [h.actor(0, 0), h.actor(1, 0)]);
  await oldRepo.terminate(priorEndedId, 'left');

  const priorPendingId = randomUUID();
  await oldRepo.createPending({ id: priorPendingId, creationKey: randomUUID(), actors: [h.actor(0, 0), h.actor(1, 0)] });

  const priorActiveId = randomUUID();
  await oldRepo.createPending({ id: priorActiveId, creationKey: randomUUID(), actors: [h.actor(2, 0), h.actor(3, 0)] });
  await oldRepo.activate(priorActiveId, [h.actor(2, 0), h.actor(3, 0)]);

  const started = await h.runtime.start();
  assert.equal(started.ready, true);
  assert.equal(started.availability, 'READY');
  assert.equal(started.recoveredCount, 3);
  assert.equal(h.runtime.status().schemaVerified, true);

  const priorEndedAfter = await h.runtime.repository.getMatch(priorEndedId);
  assert.equal(priorEndedAfter?.status, 'ENDED');
  assert.equal(priorEndedAfter?.publication_state, 'UNCERTAIN');

  const priorPendingAfter = await h.runtime.repository.getMatch(priorPendingId);
  assert.equal(priorPendingAfter?.status, 'ENDED');
  assert.equal(priorPendingAfter?.publication_state, 'ABORTED');
  assert.equal(priorPendingAfter?.end_reason, 'server_restart');

  const priorActiveAfter = await h.runtime.repository.getMatch(priorActiveId);
  assert.equal(priorActiveAfter?.status, 'ENDED');
  assert.equal(priorActiveAfter?.publication_state, 'UNCERTAIN');
  assert.equal(priorActiveAfter?.end_reason, 'server_restart');

  // 2. Connect Student A, Student B (2 tabs), Student C, and prepare Admin token.
  const tokA1 = h.token(0, 0);
  const tokB1 = h.token(1, 0);
  const tokB2 = h.token(1, 1);
  const tokC1 = h.token(2, 0);
  const tokAdmin = h.token(3, 0);

  const a1 = await h.connect({ tok: tokA1, timeoutMs: 8000, label: 'stage5-userA-tab1' });
  const b1 = await h.connect({ tok: tokB1, timeoutMs: 8000, label: 'stage5-userB-tab1' });
  const b2 = await h.connect({ tok: tokB2, timeoutMs: 8000, label: 'stage5-userB-tab2' });
  const c1 = await h.connect({ tok: tokC1, timeoutMs: 8000, label: 'stage5-userC-tab1' });
  for (const conn of [a1, b1, b2, c1]) {
    assert.equal(conn.ok, true, `Socket connect failed: ${JSON.stringify(conn.diagnostic)}`);
    assert.equal(conn.initial.snapshot.state, 'IDLE');
  }

  // Scenario 2: createPending lost COMMIT reply (WRITE_OUTCOME_UNKNOWN) -> safe ABORT + single re-pair, zero duplicate active match.
  const seenMatches = new Set([priorEndedId, priorPendingId, priorActiveId]);
  const aRecoveredFrom = a1.packets.length;
  const bRecoveredFrom = b1.packets.length;

  const jA = await h.emitAck(a1, 'match:join');
  assert.equal(jA.code, 'JOINED');
  // Arm the fault scoped specifically to `INSERT INTO matches` BEFORE b1 joins
  // so `match:join`'s read-only eligibility transaction never triggers it early.
  h.injectNextCommitReplyLoss({ count: 1, afterSqlPrefix: 'INSERT INTO matches' });
  const jB = await h.emitAck(b1, 'match:join');
  assert.equal(jB.code, 'JOINED');

  await h.waitUntil(
    async () => {
      if (h.runtime.engine.gauges().jobs > 0 || h.runtime.engine.state.availability !== 'READY') {
        await h.runtime.engine.step();
      }
      if (h.metrics().faultsInjected.commitRepliesDropped !== 1 || h.manifest.matches.length < 4) {
        return false;
      }
      const aborted = await h.runtime.repository.getMatch(h.manifest.matches[3].id);
      return aborted?.status === 'ENDED' && aborted?.publication_state === 'ABORTED';
    },
    15000,
    25,
    'stage5-createPending-lost-commit-aborted'
  );
  const abortedCreateRow = await h.runtime.repository.getMatch(h.manifest.matches[3].id);
  assert.equal(abortedCreateRow?.status, 'ENDED');
  assert.equal(abortedCreateRow?.publication_state, 'ABORTED');
  seenMatches.add(abortedCreateRow.id);

  // Recover engine availability if still recovering; awaitMatchPair handles both
  // autoStartEngine-driven and explicit step()-driven re-pairing cleanly.
  await h.waitUntil(async () => {
    if (h.runtime.engine.state.availability !== 'READY') {
      await h.runtime.engine.step();
    }
    return h.runtime.engine.state.availability === 'READY' || seenMatches.size > 4;
  }, 15000, 25, 'stage5-outage-cleared-ready');
  await h.runtime.engine.step();
  const mRec = await awaitMatchPair(h, a1, b1, aRecoveredFrom, bRecoveredFrom, seenMatches, 'stage5-recovered-match');
  const mRecId = mRec.matchId;
  const mRecRow = await h.runtime.repository.getMatch(mRecId);

  // 3. Lost COMMIT reply recovery across safety:report, safety:block, HTTP /logout, and account_suspended review, plus definite rollbacks.
  // 3a. safety:report commit loss -> SERVICE_UNAVAILABLE + unresolvedReports === 1 -> reconcilePending() -> idempotent DUPLICATE_REPORT.
  h.injectNextCommitReplyLoss({ count: 1, afterSqlPrefix: 'INSERT INTO user_reports' });
  const repLostAck = await h.emitAck(a1, 'safety:report', { matchId: mRecId, category: 'harassment' });
  assert.equal(repLostAck.ok, false);
  assert.equal(repLostAck.code, 'SERVICE_UNAVAILABLE');
  assert.equal(h.runtime.coordinator.gauges().unresolvedReports, 1);

  await h.runtime.coordinator.reconcilePending();
  await h.waitUntil(() => h.runtime.coordinator.gauges().unresolvedReports === 0, 8000, 15, 'stage5-report-reconciled');
  const repRetryAck = await h.emitAck(a1, 'safety:report', { matchId: mRecId, category: 'harassment' });
  assert.equal(repRetryAck.ok, true);
  assert.equal(repRetryAck.code, 'DUPLICATE_REPORT');
  const reportBId = repRetryAck.reportId;
  assert.ok(reportBId);

  // 3b. safety:block commit loss -> SERVICE_UNAVAILABLE + unresolvedPairs === 1 -> reconcilePending() ends match + reciprocal block enforced.
  h.injectNextCommitReplyLoss({ count: 1, afterSqlPrefix: 'INSERT INTO user_blocks' });
  const blkLostAck = await h.emitAck(a1, 'safety:block', { matchId: mRecId });
  assert.equal(blkLostAck.ok, false);
  assert.equal(blkLostAck.code, 'SERVICE_UNAVAILABLE');
  assert.equal(h.runtime.coordinator.gauges().unresolvedPairs, 1);

  await h.runtime.coordinator.reconcilePending();
  await h.runtime.engine.step();
  await h.waitUntil(
    () => h.runtime.coordinator.gauges().unresolvedPairs === 0
      && h.runtime.engine.gauges().matches === 0
      && h.runtime.rooms.gauges().rooms === 0,
    12000,
    15,
    'stage5-block-reconciled-match-ended'
  );
  const mAfterBlock = await h.runtime.repository.getMatch(mRecId);
  assert.equal(mAfterBlock.status, 'ENDED');
  assert.equal(await h.runtime.repository.reciprocalBlock(h.users[0].id, h.users[1].id), true);
  const blkRetryAck = await h.emitAck(a1, 'safety:block', { matchId: mRecId });
  assert.equal(blkRetryAck.ok, true);
  assert.equal(blkRetryAck.code, 'BLOCK_ALREADY_EXISTS');

  // 3c. HTTP /api/auth/logout commit loss -> PENDING/UNCERTAIN fence (500 fail-closed) -> reconcilePending() -> REVOKED (401).
  h.injectNextCommitReplyLoss({ count: 1, afterSqlPrefix: 'UPDATE auth_sessions SET revoked_at' });
  const logoutLost = await h.request('/api/auth/logout', { method: 'POST', tok: tokB2 });
  assert.equal(logoutLost.status, 500);
  assert.equal(h.runtime.fences.recoveryGauges().unknown, 1);
  assert.equal((await h.request('/api/auth/me', { tok: tokB2 })).status, 500);
  assert.equal((await h.connect({ tok: tokB2, timeoutMs: 2500 })).ok, false);
  await h.runtime.sessions.reconcilePending();
  assert.equal(h.runtime.fences.recoveryGauges().unknown, 0);
  assert.equal((await h.request('/api/auth/me', { tok: tokB2 })).status, 401);
  const bRowsAfterLogout = await h.helperSql('SELECT id,revoked_at FROM auth_sessions WHERE user_id=? ORDER BY id', [h.users[1].id]);
  const b2Row = bRowsAfterLogout.find(r => r.id === h.sessions[3].id);
  assert.ok(b2Row);
  assert.notEqual(b2Row.revoked_at, null);

  // 3d. Definite rollback checks on admin review (OPERATION_ID_REUSED + REVIEW_CONFLICT).
  const claimOpId = randomUUID();
  const claimRes = await h.request(`/api/admin/safety/reports/${reportBId}/review`, {
    method: 'POST',
    tok: tokAdmin,
    body: { operationId: claimOpId, expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.body.report.reviewVersion, 1);

  const reusedRes = await h.request(`/api/admin/safety/reports/${reportBId}/review`, {
    method: 'POST',
    tok: tokAdmin,
    body: { operationId: claimOpId, expectedReviewVersion: 0, status: 'DISMISSED', resolution: 'dismissed' }
  });
  assert.equal(reusedRes.status, 409);
  assert.equal(reusedRes.body.code, 'OPERATION_ID_REUSED');

  const staleCasRes = await h.request(`/api/admin/safety/reports/${reportBId}/review`, {
    method: 'POST',
    tok: tokAdmin,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'no_action' }
  });
  assert.equal(staleCasRes.status, 409);
  assert.equal(staleCasRes.body.code, 'REVIEW_CONFLICT');

  // 3e. Uncertain account_suspended commit reply loss -> WRITE_OUTCOME_UNKNOWN (503) -> fenced + reconciled.
  const b1DiscFromSuspend = h.waitForDisconnect(b1, 10000);
  h.injectNextCommitReplyLoss({ count: 1, afterSqlPrefix: 'UPDATE user_reports SET status=' });
  const suspendLostRes = await h.request(`/api/admin/safety/reports/${reportBId}/review`, {
    method: 'POST',
    tok: tokAdmin,
    body: { operationId: randomUUID(), expectedReviewVersion: 1, status: 'RESOLVED', resolution: 'account_suspended' }
  });
  assert.equal(suspendLostRes.status, 503);
  assert.equal(suspendLostRes.body.code, 'WRITE_OUTCOME_UNKNOWN');
  assert.equal(h.runtime.coordinator.gauges().unresolvedReviews, 1);
  assert.equal((await h.request('/api/auth/me', { tok: tokB1 })).status, 500);

  await h.runtime.coordinator.reconcilePending();
  await b1DiscFromSuspend;
  await h.waitUntil(() => h.runtime.coordinator.gauges().unresolvedReviews === 0, 8000, 15, 'stage5-suspend-review-reconciled');
  assert.equal((await h.request('/api/auth/me', { tok: tokB1 })).status, 401);
  const bDisabledRow = await h.helperSql('SELECT id,status FROM users WHERE id=?', [h.users[1].id]);
  assert.equal(bDisabledRow[0].status, 'disabled');
  const bSessionsAfter = await h.helperSql('SELECT id,revoked_at FROM auth_sessions WHERE user_id=? ORDER BY id', [h.users[1].id]);
  assert.equal(bSessionsAfter.every(r => r.revoked_at !== null), true);

  // 4. MM-DB-016: deterministic /api/auth/verify-otp rollback for disabled account + concurrent verify-otp vs account_suspended race.
  await h.seedOtp(1, '654321');
  const disabledVerifyRes = await h.request('/api/auth/verify-otp', {
    method: 'POST',
    body: { email: h.users[1].email, code: '654321' }
  });
  assert.equal(disabledVerifyRes.status, 403);
  const bSessionsPostOtp = await h.helperSql('SELECT id,revoked_at FROM auth_sessions WHERE user_id=? ORDER BY id', [h.users[1].id]);
  assert.equal(bSessionsPostOtp.length, 2);
  assert.equal(bSessionsPostOtp.every(r => r.revoked_at !== null), true);

  // Pair Student A and Student C so Admin can suspend Student C while Student C submits /api/auth/verify-otp.
  const aFromC = a1.packets.length;
  const cFromC = c1.packets.length;
  assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(c1, 'match:join')).code, 'JOINED');
  await h.runtime.engine.step();
  const [foundA2, foundC2, stateA2, stateC2] = await Promise.all([
    h.waitForPacket(a1, p => p.event === 'match:found', 15000, aFromC, 'stage5-ac-a-found'),
    h.waitForPacket(c1, p => p.event === 'match:found', 15000, cFromC, 'stage5-ac-c-found'),
    h.waitForPacket(a1, p => p.event === 'match:state' && p.payload.snapshot.state === 'MATCHED', 15000, aFromC, 'stage5-ac-a-matched'),
    h.waitForPacket(c1, p => p.event === 'match:state' && p.payload.snapshot.state === 'MATCHED', 15000, cFromC, 'stage5-ac-c-matched')
  ]);
  const mCId = foundA2.payload.matchId;
  assert.equal(foundC2.payload.matchId, mCId);
  assert.equal(seenMatches.has(mCId), false);
  assert.ok(stateA2 && stateC2);
  seenMatches.add(mCId);
  await h.waitUntil(() => h.runtime.engine.state.proof(mCId)?.persisted === true, 12000, 15, 'stage5-ac-persisted');

  const repCAck = await h.emitAck(a1, 'safety:report', { matchId: mCId, category: 'spam' });
  assert.equal(repCAck.ok, true);
  assert.equal(repCAck.code, 'REPORTED');
  const repCId = repCAck.reportId;

  const leaveCAck = await h.emitAck(a1, 'match:leave', { searchId: null, matchId: mCId });
  assert.equal(leaveCAck.ok, true);
  assert.equal(leaveCAck.code, 'LEFT');
  await h.waitUntil(() => h.runtime.engine.gauges().matches === 0 && h.runtime.rooms.gauges().rooms === 0, 8000, 15, 'stage5-ac-ended');

  await h.seedOtp(2, '246810');
  const c1Disc = h.waitForDisconnect(c1, 10000);
  const [verifyRaceRes, suspendRaceRes] = await settledConcurrent([
    () => h.request('/api/auth/verify-otp', {
      method: 'POST',
      body: { email: h.users[2].email, code: '246810' }
    }),
    () => h.request(`/api/admin/safety/reports/${repCId}/review`, {
      method: 'POST',
      tok: tokAdmin,
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
    })
  ]);
  assert.equal(suspendRaceRes.status, 200);
  assert.equal(suspendRaceRes.body.code, 'REVIEW_APPLIED');
  assert.equal([200, 403].includes(verifyRaceRes.status), true);
  await c1Disc;
  assert.equal((await h.request('/api/auth/me', { tok: tokC1 })).status, 401);
  if (verifyRaceRes.cookie && verifyRaceRes.cookie.startsWith('chatzy_session=')) {
    assert.equal((await h.request('/api/auth/me', { tok: verifyRaceRes.cookie.slice('chatzy_session='.length) })).status, 401);
  }
  const cUserRow = await h.helperSql('SELECT id,status FROM users WHERE id=?', [h.users[2].id]);
  assert.equal(cUserRow[0].status, 'disabled');
  const cSessionRows = await h.helperSql('SELECT id,revoked_at FROM auth_sessions WHERE user_id=? ORDER BY id', [h.users[2].id]);
  assert.equal(cSessionRows.every(r => r.revoked_at !== null), true);

  // 5. MM-PERF-010: Critical lanes make bounded progress while ordinary foreground/background lanes are saturated.
  const saturatedLeases = await Promise.all([
    h.runtime.admission.acquire('foreground'),
    h.runtime.admission.acquire('foreground'),
    h.runtime.admission.acquire('background'),
    h.runtime.admission.acquire('background')
  ]);
  try {
    const [fgBlocked, critInteractive, critMaint] = await Promise.all([
      h.runtime.repository.getMatch(mRecId).then(
        () => ({ ok: true }),
        error => ({ ok: false, code: error?.code })
      ),
      h.runtime.repository.transaction(
        'critical-interactive',
        { kind: 'stage5-critical-interactive', userId: h.users[0].id },
        async tx => {
          const usersMap = await h.runtime.repository.lockUsers(tx, [h.users[0].id]);
          return usersMap.get(h.users[0].id)?.status;
        }
      ),
      h.runtime.repository.reconcileCreation({
        creationKey: mRecRow.creation_key,
        userIds: [h.users[0].id, h.users[1].id]
      })
    ]);
    assert.equal(fgBlocked.ok, false);
    assert.equal(fgBlocked.code, 'DB_ADMISSION_TIMEOUT');
    assert.equal(critInteractive, 'active');
    assert.equal(critMaint.outcome, 'PRESENT');
    assert.equal(critMaint.match.id, mRecId);
  } finally {
    for (const release of saturatedLeases) release();
  }

  h.assertInvariants();
  assert.equal(h.runtime.rooms.gauges().rooms, 0);
  assert.equal(h.runtime.coordinator.gauges().pendingOps, 0);
  assert.equal(h.runtime.fences.recoveryGauges().unknown, 0);
  return h.cleanup();
}
