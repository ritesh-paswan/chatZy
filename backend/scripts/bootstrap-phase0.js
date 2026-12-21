import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof, toMysqlConnectionOptions, formatDbErrorFields } from '../src/test-db-env.js';
import { assertNoFixtureRecovery, inspectLegacyTables } from '../src/matchmaking/database-preflight.js';

const PHASE0_TABLES = Object.freeze(['users', 'verification_otps']);

/**
 * Extracts and strictly validates only the two Phase 0 DDL statements (`users`,
 * `verification_otps`) from `backend/schema.sql`, rejecting any DML or non-Phase-0 SQL.
 */
export function phase0Statements(schemaSql) {
  const cleaned = String(schemaSql || '').replace(/^\s*--[^\r\n]*/gm, '').trim();
  const cutoff = cleaned.indexOf('CREATE TABLE IF NOT EXISTS auth_sessions');
  const section = cutoff === -1 ? cleaned : cleaned.slice(0, cutoff);
  const statements = section.split(';').map(v => v.trim()).filter(Boolean);
  if (
    statements.length !== 2 ||
    statements.some((stmt, idx) =>
      !new RegExp('^CREATE TABLE IF NOT EXISTS ' + PHASE0_TABLES[idx] + '\\s*\\([\\s\\S]+\\)$').test(stmt) ||
      /\b(?:DROP|ALTER|DELETE|UPDATE|TRUNCATE|INSERT|REPLACE|REFERENCES|FOREIGN|CHECK|GRANT|REVOKE)\b/i.test(stmt)
    )
  ) {
    const error = new Error('Phase 0 bootstrap SQL scope invalid.');
    error.code = 'BOOTSTRAP_SQL_SCOPE_INVALID';
    throw error;
  }
  return statements;
}

/**
 * Executes guarded DDL-only Phase 0 bootstrap on a newly provisioned, blank disposable
 * database (`users`, `verification_otps`). Never auto-creates databases, resets data,
 * or executes DML writes.
 */
export async function runPhase0Bootstrap({
  env = process.env,
  mysqlLib = mysql,
  protectedFiles,
  manifestDirectory,
  assertNoRecovery = assertNoFixtureRecovery,
  inspectLegacy = inspectLegacyTables
} = {}) {
  let connection;
  let stage = 'validate authorization and target';
  let attemptedTable = null;
  let statementAcknowledged = false;
  const applied = [];
  const fail = code => { const e = new Error(code); e.code = code; throw e; };

  try {
    if (String(env.CHATZY_BOOTSTRAP_EMPTY_DB || '').trim() !== '1') {
      fail('BOOTSTRAP_EXPLICIT_OPT_IN_REQUIRED');
    }
    const isolated = resolveIsolatedTestDbConfig({ env, ...(protectedFiles ? { protectedFiles } : {}) });
    assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
    assertNoRecovery(manifestDirectory);
    const schemaSql = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
    const statements = phase0Statements(schemaSql);

    stage = 'connect and verify blank disposable database';
    connection = await mysqlLib.createConnection(toMysqlConnectionOptions(isolated.db, { connectTimeout: 30000 }));
    const stream = connection?.connection?.stream;
    if (stream?.encrypted !== true || stream?.authorized !== true) {
      fail('BOOTSTRAP_TLS_NOT_VERIFIED');
    }
    const query = (statement, values = []) => connection.query({ sql: statement, timeout: 45000 }, values);
    const [selected] = await query('SELECT DATABASE() AS name');
    if (selected[0]?.name !== 'chatzy') fail('BOOTSTRAP_TARGET_NOT_CHATZY');

    const [tables] = await query('SHOW TABLES');
    const existingTables = tables.map(row => Object.values(row)[0]).filter(Boolean);
    if (existingTables.length > 0) {
      fail('BOOTSTRAP_TARGET_NOT_EMPTY');
    }

    for (let index = 0; index < statements.length; index++) {
      const tableName = PHASE0_TABLES[index];
      stage = 'ddl bootstrap ' + tableName;
      attemptedTable = tableName;
      statementAcknowledged = false;
      await query(statements[index]);
      statementAcknowledged = true;
      applied.push(tableName);
      attemptedTable = null;
    }

    stage = 'verify bootstrapped base schema and empty state';
    const verified = await inspectLegacy(connection, PHASE0_TABLES, { missingCode: 'BOOTSTRAP_SCHEMA_MISSING', requireEmpty: true });
    const [ok] = await query('SELECT 1 AS ok');
    const summary = {
      bootstrap: 'PASS',
      ddlOnly: true,
      dmlExecuted: false,
      applied,
      legacy: verified.legacy,
      connectivity: ok[0]?.ok === 1 ? 1 : 0
    };
    console.info(JSON.stringify(summary));
    return summary;
  } catch (error) {
    console.error(JSON.stringify({
      bootstrapFailed: true,
      stage,
      ...formatDbErrorFields(error),
      appliedBeforeFailure: applied,
      attemptedDDL: attemptedTable ? { table: attemptedTable, statementAcknowledged, reinspectionRequired: true } : null,
      ddlIsNotTransactionallyReversible: true
    }));
    throw error;
  } finally {
    connection?.destroy?.();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runPhase0Bootstrap().catch(() => { process.exitCode = 1; });
}
