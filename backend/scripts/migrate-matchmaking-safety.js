import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof, formatDbErrorFields } from '../src/test-db-env.js';
import { assertNoFixtureRecovery, verifiedConnection, inspectDatabase, verifyEmptyTables, verifyLocking } from '../src/matchmaking/database-preflight.js';
import { migrationStatements, verifyTable, TABLES } from '../src/matchmaking/schema.js';

/**
 * Runs guarded preflight locking (`--preflight`, zero DDL) OR additive `002_matchmaking_safety.sql`
 * DDL (`--ddl-only` or default, zero DML lock probing) against an explicitly isolated disposable DB.
 */
export async function runSafetyMigration({
  args = process.argv.slice(2),
  env = process.env,
  protectedFiles,
  manifestDirectory,
  verifyConn = verifiedConnection,
  verifyEmpty = verifyEmptyTables,
  inspectDb = inspectDatabase,
  verifyLock = verifyLocking
} = {}) {
  let connection, stage = 'configuration and recovery preflight';
  let attemptedTable = null, statementAcknowledged = false;
  const applied = [];
  try {
    if (args.some(arg => !['--preflight', '--ddl-only'].includes(arg)) || (args.includes('--preflight') && args.includes('--ddl-only'))) {
      throw Object.assign(new Error('Invalid option'), { code: 'INVALID_MIGRATION_OPTION' });
    }
    const isPreflight = args.includes('--preflight');
    const isolated = resolveIsolatedTestDbConfig({ env, ...(protectedFiles ? { protectedFiles } : {}) });
    assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
    assertNoFixtureRecovery(manifestDirectory);
    const sql = fs.readFileSync(new URL('../migrations/002_matchmaking_safety.sql', import.meta.url), 'utf8');
    const statements = migrationStatements(sql);
    const verified = await verifyConn(isolated.db, { targetProof: isolated.targetProof }); connection = verified.connection;
    stage = 'bounded emptiness check before schema inspection';
    await verifyEmpty(connection, ['users', 'verification_otps', 'auth_sessions', ...Object.keys(TABLES)]);
    stage = 'existing schema and conflict preflight';
    const before = await inspectDb(connection, { requireEmpty: true });
    if (isPreflight) {
      stage = 'synthetic locking and current-read preflight';
      const locking = await verifyLock(isolated.db, { targetProof: isolated.targetProof, manifestDirectory });
      const preflightSummary = { preflight: 'PASS', target: 'chatzy', ddlExecuted: false, engine: verified.identity.engine_version, tlsProtocol: verified.tlsProtocol, tlsCertificateAndHostnameVerified: true, locking, legacyBefore: before.legacy, existingFoundationTables: before.existing.map(row => row.name) };
      console.info(JSON.stringify(preflightSummary));
      return preflightSummary;
    }
    for (let index = 0; index < statements.length; index++) {
      const name = Object.keys(TABLES)[index]; stage = 'additive create and verify ' + name;
      attemptedTable = name; statementAcknowledged = false;
      await connection.query({ sql: statements[index], timeout: 45000 });
      statementAcknowledged = true;
      applied.push(name);
      await verifyTable(connection, name);
      attemptedTable = null;
    }
    stage = 'post-migration preservation and connectivity';
    const after = await inspectDb(connection, { requireEmpty: true });
    if (JSON.stringify(before.legacy) !== JSON.stringify(after.legacy)) throw Object.assign(new Error('Legacy changed'), { code: 'LEGACY_SCHEMA_OR_COUNTS_CHANGED' });
    const [[ok]] = await connection.query('SELECT 1 AS ok');
    const resultSummary = { migration: '002_matchmaking_safety.sql', result: 'PASS', ddlOnly: true, dmlExecuted: false, applied, schemas: after.existing, legacyAfter: after.legacy, legacyPreserved: true, connectivity: ok.ok };
    console.info(JSON.stringify(resultSummary));
    return resultSummary;
  } catch (error) {
    console.error(JSON.stringify({
      result: 'FAIL',
      stage,
      ...formatDbErrorFields(error),
      appliedBeforeFailure: applied,
      attemptedDDL: attemptedTable ? { table: attemptedTable, statementAcknowledged, reinspectionRequired: true } : null,
      ddlIsNotTransactionallyReversible: true,
      fixtureRecoveryRequired: Boolean(error.details?.manifest)
    }));
    throw error;
  } finally { connection?.destroy(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSafetyMigration().catch(() => { process.exitCode = 1; });
}
