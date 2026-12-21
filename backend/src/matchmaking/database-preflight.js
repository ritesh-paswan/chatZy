import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { FoundationError } from './validation.js';
import { TABLES, verifyTable } from './schema.js';
import { assertApprovedDisposableTargetProof, toMysqlConnectionOptions } from '../test-db-env.js';

export const PHASE0_REQUIRED_TABLES = Object.freeze({
  users: {
    columns: ['id', 'email', 'display_name', 'college_domain', 'email_verified', 'adult_attested', 'status', 'created_at'],
    types: ['char(36)', 'varchar(254)', 'varchar(60)', 'varchar(253)', 'tinyint(1)', 'tinyint(1)', 'varchar(20)', 'timestamp']
  },
  verification_otps: {
    columns: ['email', 'display_name', 'otp_hash', 'expires_at', 'attempts', 'sent_count', 'sent_window_started_at', 'last_sent_at'],
    types: ['varchar(254)', 'varchar(60)', 'char(64)', 'bigint', 'int', 'int', 'bigint', 'bigint']
  },
  auth_sessions: {
    columns: ['id', 'user_id', 'created_at', 'expires_at', 'revoked_at'],
    types: ['char(36)', 'char(36)', 'bigint', 'bigint', 'bigint']
  }
});

export function assertNoFixtureRecovery(directory = os.tmpdir()) {
  if (fs.readdirSync(directory).some(name => /^chatzy-.*fixtures.*\.json$/i.test(name))) throw new FoundationError('FIXTURE_RECOVERY_REQUIRED', 500);
}
export async function verifiedConnection(db, { targetProof } = {}) {
  if (db?.database !== 'chatzy' || !db.ssl?.rejectUnauthorized || !db.ssl?.verifyIdentity || !db.ssl?.minVersion) throw new FoundationError('PREFLIGHT_TARGET_OR_TLS_INVALID', 500);
  assertApprovedDisposableTargetProof(targetProof, db);
  const connection = await mysql.createConnection(toMysqlConnectionOptions(db, { connectTimeout: 30000 }));
  try {
    const stream = connection?.connection?.stream;
    if (stream?.encrypted !== true || stream?.authorized !== true) throw new FoundationError('TLS_NOT_VERIFIED', 500);
    const [[identity]] = await connection.query({ sql: 'SELECT DATABASE() AS database_name,VERSION() AS engine_version,@@version_comment AS engine_comment', timeout: 15000 });
    if (identity.database_name !== 'chatzy' || !/TiDB/i.test(identity.engine_version + ' ' + identity.engine_comment)) throw new FoundationError('PREFLIGHT_ENGINE_UNSUPPORTED', 500);
    const [mode] = await connection.query("SHOW VARIABLES LIKE 'tidb_txn_mode'");
    if (mode[0]?.Value !== 'pessimistic') throw new FoundationError('PREFLIGHT_PESSIMISTIC_MODE_REQUIRED', 500);
    const [collation] = await connection.query("SHOW COLLATION LIKE 'ascii_bin'");
    if (!collation.length) throw new FoundationError('PREFLIGHT_COLLATION_UNSUPPORTED', 500);
    return { connection, identity, tlsProtocol: typeof stream.getProtocol === 'function' ? stream.getProtocol() : null };
  } catch (error) { connection?.destroy?.(); throw error; }
}
export async function inspectLegacyTables(connection, tableNames = ['users', 'verification_otps', 'auth_sessions'], { missingCode = 'LEGACY_SCHEMA_MISSING', requireEmpty = false } = {}) {
  const [rows] = await connection.query('SHOW TABLES');
  const names = rows.map(row => Object.values(row)[0]);
  const legacy = {};
  for (const name of tableNames) {
    const spec = PHASE0_REQUIRED_TABLES[name];
    if (!spec) throw new FoundationError('MIGRATION_TABLE_INVALID', 500);
    if (!names.includes(name)) throw new FoundationError(missingCode, 500);
    const [columns] = await connection.query('SHOW COLUMNS FROM `' + name + '`');
    if (columns.map(row => row.Field).join() !== spec.columns.join()) throw new FoundationError('LEGACY_SCHEMA_CONFLICT', 500);
    if (columns.some((column, index) => column.Type.toLowerCase() !== spec.types[index] || column.Null !== (column.Field === 'revoked_at' ? 'YES' : 'NO')) || columns[0].Key !== 'PRI') throw new FoundationError('LEGACY_SCHEMA_TYPE_CONFLICT', 500);
    const [indexes] = await connection.query('SHOW INDEX FROM `' + name + '`');
    const indexed = field => indexes.some(row => row.Column_name === field);
    if (name === 'users' && (!indexes.some(row => row.Column_name === 'email' && Number(row.Non_unique) === 0) || !indexed('college_domain')) || name === 'verification_otps' && !indexed('expires_at') || name === 'auth_sessions' && (!indexed('user_id') || !indexed('expires_at'))) throw new FoundationError('LEGACY_SCHEMA_INDEX_CONFLICT', 500);
    const [[ddl]] = await connection.query('SHOW CREATE TABLE `' + name + '`');
    const [[existsRow]] = await connection.query('SELECT EXISTS(SELECT 1 FROM `' + name + '` LIMIT 1) AS has_rows');
    const hasRows = Number(existsRow?.has_rows);
    if (![0, 1].includes(hasRows)) throw new FoundationError('LEGACY_SCHEMA_CONFLICT', 500);
    if (requireEmpty && hasRows !== 0) throw new FoundationError('FIXTURE_TARGET_NOT_EMPTY', 503);
    legacy[name] = { ddlHash: createHash('sha256').update(ddl['Create Table']).digest('hex'), hasRows: hasRows === 1 };
  }
  return { names, legacy };
}

export async function verifyEmptyTables(connection, tableNames) {
  const [rows] = await connection.query('SHOW TABLES');
  const present = rows.map(row => Object.values(row)[0]).filter(name => tableNames.includes(name));
  if (!present.length) return { checked: [] };
  const sql = present.map(name => "SELECT '" + name + "' AS name,EXISTS(SELECT 1 FROM `" + name + "` LIMIT 1) AS has_rows").join(' UNION ALL ');
  const [resultRows] = await connection.query({ sql, timeout: 15000 });
  if (!Array.isArray(resultRows) || resultRows.length !== present.length || new Set(resultRows.map(r => r?.name)).size !== present.length || resultRows.some(r => !present.includes(r?.name) || ![0, 1].includes(Number(r?.has_rows)))) {
    throw new FoundationError('FIXTURE_TARGET_NOT_EMPTY', 503);
  }
  if (resultRows.some(r => Number(r.has_rows) !== 0)) throw new FoundationError('FIXTURE_TARGET_NOT_EMPTY', 503);
  return { checked: present };
}

export async function inspectDatabase(connection, { requireEmpty = false } = {}) {
  const { names, legacy } = await inspectLegacyTables(connection, ['users', 'verification_otps', 'auth_sessions'], { requireEmpty });
  const existing = [];
  for (const name of Object.keys(TABLES)) if (names.includes(name)) existing.push(await verifyTable(connection, name));
  return { legacy, existing };
}

// Only exact, pre-manifested synthetic users/sessions are written. No DDL is used for probing.
export async function verifyLocking(db, { targetProof, manifestDirectory = os.tmpdir() } = {}) {
  assertApprovedDisposableTargetProof(targetProof, db);
  assertNoFixtureRecovery(manifestDirectory);
  const runId = randomUUID(), domain = `foundation-${runId}.test`;
  const users = [0, 1].map(index => ({ id: randomUUID(), email: `probe${index}@${domain}`, sessionId: randomUUID() })).sort((a, b) => a.id.localeCompare(b.id));
  const manifest = path.join(manifestDirectory, `chatzy-foundation-fixtures-${runId}.json`);
  fs.writeFileSync(manifest, JSON.stringify({ database: 'chatzy', runId, domain, users, matches: [], reports: [], blocks: [] }), { mode: 0o600, flag: 'wx' });
  let first, second, created = false, settled = false, cleaned = false;
  try {
    first = (await verifiedConnection(db, { targetProof })).connection; second = (await verifiedConnection(db, { targetProof })).connection;
    const execute = (conn, sql, values = []) => conn.execute({ sql, timeout: 15000 }, values);
    await first.query('BEGIN PESSIMISTIC');
    for (const user of users) {
      await execute(first, "INSERT INTO users (id,email,display_name,college_domain,email_verified,adult_attested,status) VALUES (?,?,?, ?,TRUE,TRUE,'active')", [user.id, user.email, 'Synthetic Lock Probe', domain]);
      await execute(first, 'INSERT INTO auth_sessions (id,user_id,created_at,expires_at,revoked_at) VALUES (?,?,?,?,NULL)', [user.sessionId, user.id, Date.now(), Date.now() + 300000]);
    }
    await first.commit(); created = true;
    await first.query('BEGIN PESSIMISTIC');
    for (const user of users) await execute(first, 'SELECT id,status FROM users WHERE id=? FOR UPDATE', [user.id]);
    for (const user of [...users].sort((a, b) => a.sessionId.localeCompare(b.sessionId))) await execute(first, 'SELECT id FROM auth_sessions WHERE id=? FOR UPDATE', [user.sessionId]);
    await second.query('BEGIN PESSIMISTIC');
    const [[snapshot]] = await execute(second, 'SELECT status FROM users WHERE id=?', [users[0].id]);
    if (snapshot.status !== 'active') throw new FoundationError('PREFLIGHT_FIXTURE_INVALID', 500);
    const blocked = execute(second, 'SELECT status FROM users WHERE id=? FOR UPDATE', [users[0].id]).then(value => { settled = true; return value; });
    blocked.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 200));
    if (settled) throw new FoundationError('PREFLIGHT_LOCK_NOT_EXCLUSIVE', 500);
    await execute(first, 'UPDATE users SET status=? WHERE id=? AND email=?', ['disabled', users[0].id, users[0].email]);
    await first.commit();
    const [[current]] = await blocked;
    if (current.status !== 'disabled') throw new FoundationError('PREFLIGHT_CURRENT_READ_FAILED', 500);
    await second.rollback();
    await first.query('BEGIN PESSIMISTIC');
    for (const user of users) await execute(first, 'SELECT id FROM users WHERE id=? FOR UPDATE', [user.id]);
    for (const user of users) {
      await execute(first, 'DELETE FROM auth_sessions WHERE id=? AND user_id=?', [user.sessionId, user.id]);
      await execute(first, 'DELETE FROM users WHERE id=? AND email=? AND college_domain=?', [user.id, user.email, domain]);
    }
    await first.commit();
    for (const user of users) {
      const [remaining] = await execute(first, 'SELECT id FROM users WHERE id=? UNION ALL SELECT id FROM auth_sessions WHERE id=?', [user.id, user.sessionId]);
      if (remaining.length) throw new FoundationError('PREFLIGHT_FIXTURE_CLEANUP_INCOMPLETE', 500);
    }
    cleaned = true; fs.unlinkSync(manifest);
    return { pessimisticLocks: true, currentLockingReadAfterCommit: true, canonicalUserAndSessionLocks: true, syntheticUsers: users.length, remainingFixtures: 0 };
  } catch (error) {
    // An uncertain write is never silently cleaned by a wildcard or mistaken for a rollback.
    if (first) await first.rollback().catch(() => {});
    if (second) await second.rollback().catch(() => {});
    if (!cleaned) throw new FoundationError('PREFLIGHT_PROBE_OR_CLEANUP_FAILED', 500, { manifest, committedFixtures: created, safeCode: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'PROBE_FAILED' });
    throw error;
  } finally { first?.destroy(); second?.destroy(); }
}
