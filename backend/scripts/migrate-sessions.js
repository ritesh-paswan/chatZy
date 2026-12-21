import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof, toMysqlConnectionOptions, formatDbErrorFields } from '../src/test-db-env.js';
import { inspectLegacyTables } from '../src/matchmaking/database-preflight.js';

/**
 * Applies `001_auth_sessions.sql` only after explicit isolated disposable target
 * verification, never falling back silently to `backend/.env`.
 */
export async function runSessionMigration({
  env = process.env,
  mysqlLib = mysql,
  protectedFiles,
  inspectLegacy = inspectLegacyTables
} = {}) {
  let connection;
  let stage = 'validate target configuration';
  let applied = false;
  function fail(code) { const error = new Error(code); error.code = code; throw error; }
  try {
    const isolated = resolveIsolatedTestDbConfig({ env, ...(protectedFiles ? { protectedFiles } : {}) });
    assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
    const db = isolated.db;
    if (db.database !== 'chatzy') fail('MIGRATION_TARGET_NOT_CHATZY');
    if (!db.ssl?.rejectUnauthorized || !db.ssl.verifyIdentity) fail('MIGRATION_REQUIRES_VERIFIED_TLS');
    const sql = fs.readFileSync(new URL('../migrations/001_auth_sessions.sql', import.meta.url), 'utf8').replace(/^\s*--[^\r\n]*/gm, '').trim();
    if (!/^CREATE TABLE IF NOT EXISTS auth_sessions\s*\([\s\S]*\);$/.test(sql) || sql.split(';').filter(value => value.trim()).length !== 1) fail('MIGRATION_SQL_SCOPE_INVALID');
    stage = 'connect and verify selected database';
    connection = await mysqlLib.createConnection(toMysqlConnectionOptions(db, { connectTimeout: 30000 }));
    const stream = connection?.connection?.stream;
    if (stream?.encrypted !== true || stream?.authorized !== true) fail('MIGRATION_TLS_NOT_VERIFIED');
    const query = (statement, values = []) => connection.query({ sql: statement, timeout: 45000 }, values);
    const [selected] = await query('SELECT DATABASE() AS name');
    if (selected[0]?.name !== 'chatzy') fail('MIGRATION_TARGET_NOT_CHATZY');
    stage = 'verify base Phase 0 schema';
    const baseBefore = await inspectLegacy(connection, ['users', 'verification_otps'], { missingCode: 'LEGACY_AUTH_TABLES_MISSING' });
    const sessionTableExisted = baseBefore.names.includes('auth_sessions');
    console.info(JSON.stringify({ targetDatabaseVerified: 'chatzy', tlsCertificateAndHostnameVerified: true, legacySchemaVerified: true, migration: '001_auth_sessions.sql', sessionTableExisted }));
    stage = 'apply additive session-table migration';
    await query(sql);
    applied = true;
    stage = 'verify session-table structure';
    const [columns] = await query('SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS length, IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION', ['chatzy', 'auth_sessions']);
    const expected = [['id', 'char', 36, 'NO'], ['user_id', 'char', 36, 'NO'], ['created_at', 'bigint', null, 'NO'], ['expires_at', 'bigint', null, 'NO'], ['revoked_at', 'bigint', null, 'YES']];
    if (columns.length !== expected.length || expected.some(([name, type, length, nullable], index) => columns[index].name !== name || columns[index].type !== type || columns[index].nullable !== nullable || (length !== null && Number(columns[index].length) !== length))) fail('SESSION_SCHEMA_COLUMN_MISMATCH');
    const [indexes] = await query('SHOW INDEX FROM auth_sessions');
    for (const [name, column, unique] of [['PRIMARY', 'id', 0], ['idx_auth_sessions_user', 'user_id', 1], ['idx_auth_sessions_expiry', 'expires_at', 1]]) {
      const rows = indexes.filter(row => row.Key_name === name);
      if (rows.length !== 1 || rows[0].Column_name !== column || Number(rows[0].Non_unique) !== unique) fail('SESSION_SCHEMA_INDEX_MISMATCH');
    }
    const [ddl] = await query('SHOW CREATE TABLE auth_sessions');
    if (!ddl[0]?.['Create Table']?.includes('`revoked_at`')) fail('SESSION_SCHEMA_DDL_MISMATCH');
    const baseAfter = await inspectLegacy(connection, ['users', 'verification_otps'], { missingCode: 'LEGACY_AUTH_TABLES_MISSING' });
    if (JSON.stringify(baseBefore.legacy) !== JSON.stringify(baseAfter.legacy)) fail('LEGACY_SCHEMA_OR_PRESENCE_CHANGED');
    const [ok] = await query('SELECT 1 AS ok');
    const summary = {
      migrationApplied: true,
      sessionSchemaVerified: true,
      legacyBefore: baseBefore.legacy,
      legacyAfter: baseAfter.legacy,
      legacyPreserved: true,
      connectionTest: ok[0].ok
    };
    console.info(JSON.stringify(summary));
    return summary;
  } catch (error) {
    console.error(JSON.stringify({
      migrationFailed: true,
      stage,
      ...formatDbErrorFields(error),
      statementAcknowledged: applied,
      reinspectionRequired: true
    }));
    throw error;
  } finally { connection?.destroy?.(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSessionMigration().catch(() => { process.exitCode = 1; });
}
