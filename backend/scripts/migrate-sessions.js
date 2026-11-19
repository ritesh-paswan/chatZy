import fs from 'node:fs';
import mysql from 'mysql2/promise';
import { config } from '../src/config.js';
import { safeErrorCode } from '../src/http-errors.js';

let connection;
let stage = 'validate target configuration';
function fail(code) { const error = new Error(code); error.code = code; throw error; }
try {
  if (config.db.database !== 'chatzy') fail('MIGRATION_TARGET_NOT_CHATZY');
  if (!config.db.ssl?.rejectUnauthorized || !config.db.ssl.verifyIdentity) fail('MIGRATION_REQUIRES_VERIFIED_TLS');
  const sql = fs.readFileSync(new URL('../migrations/001_auth_sessions.sql', import.meta.url), 'utf8').replace(/^\s*--[^\r\n]*/gm, '').trim();
  if (!/^CREATE TABLE IF NOT EXISTS auth_sessions\s*\([\s\S]*\);$/.test(sql) || sql.split(';').filter(value => value.trim()).length !== 1) fail('MIGRATION_SQL_SCOPE_INVALID');
  stage = 'connect and verify selected database';
  connection = await mysql.createConnection({ ...config.db, connectTimeout: 30000 });
  if (!connection.connection.stream.encrypted || !connection.connection.stream.authorized) fail('MIGRATION_TLS_NOT_VERIFIED');
  const query = (statement, values = []) => connection.query({ sql: statement, timeout: 45000 }, values);
  const [selected] = await query('SELECT DATABASE() AS name');
  if (selected[0]?.name !== 'chatzy') fail('MIGRATION_TARGET_NOT_CHATZY');
  const [tables] = await query('SHOW TABLES');
  const names = tables.map(row => Object.values(row)[0]);
  if (!names.includes('users') || !names.includes('verification_otps')) fail('LEGACY_AUTH_TABLES_MISSING');
  const [before] = await query('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM verification_otps) AS verification_otps');
  console.info(JSON.stringify({ targetDatabaseVerified: 'chatzy', tlsCertificateAndHostnameVerified: true, legacyTablesPresent: true, migration: '001_auth_sessions.sql', sessionTableExisted: names.includes('auth_sessions') }));
  stage = 'apply additive session-table migration';
  await query(sql);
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
  const [after] = await query('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM verification_otps) AS verification_otps');
  const [ok] = await query('SELECT 1 AS ok');
  console.info(JSON.stringify({ migrationApplied: true, sessionSchemaVerified: true, legacyRowCountsBefore: before[0], legacyRowCountsAfter: after[0], connectionTest: ok[0].ok }));
} catch (error) {
  console.error(JSON.stringify({ migrationFailed: true, stage, errorCode: safeErrorCode(error) }));
  process.exitCode = 1;
} finally { if (connection) connection.destroy(); }
