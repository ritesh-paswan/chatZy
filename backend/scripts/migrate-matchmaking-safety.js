import fs from 'node:fs';
import { config } from '../src/config.js';
import { safeErrorCode } from '../src/http-errors.js';
import { assertNoFixtureRecovery, verifiedConnection, inspectDatabase, verifyLocking } from '../src/matchmaking/database-preflight.js';
import { migrationStatements, verifyTable, TABLES } from '../src/matchmaking/schema.js';

let connection, stage = 'configuration and recovery preflight';
let attemptedTable = null, statementAcknowledged = false;
const applied = [];
try {
  if (process.argv.slice(2).some(arg => arg !== '--preflight')) throw Object.assign(new Error('Invalid option'), { code: 'INVALID_MIGRATION_OPTION' });
  assertNoFixtureRecovery();
  const sql = fs.readFileSync(new URL('../migrations/002_matchmaking_safety.sql', import.meta.url), 'utf8');
  const statements = migrationStatements(sql);
  const verified = await verifiedConnection(config.db); connection = verified.connection;
  stage = 'existing schema and conflict preflight';
  const before = await inspectDatabase(connection);
  stage = 'synthetic locking and current-read preflight';
  const locking = await verifyLocking(config.db);
  console.info(JSON.stringify({ preflight: 'PASS', target: 'chatzy', engine: verified.identity.engine_version, tlsProtocol: verified.tlsProtocol, tlsCertificateAndHostnameVerified: true, locking, legacyBefore: before.legacy, existingFoundationTables: before.existing.map(row => row.name) }));
  if (!process.argv.includes('--preflight')) {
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
    const after = await inspectDatabase(connection);
    if (JSON.stringify(before.legacy) !== JSON.stringify(after.legacy)) throw Object.assign(new Error('Legacy changed'), { code: 'LEGACY_SCHEMA_OR_COUNTS_CHANGED' });
    const [[ok]] = await connection.query('SELECT 1 AS ok');
    console.info(JSON.stringify({ migration: '002_matchmaking_safety.sql', result: 'PASS', applied, schemas: after.existing, legacyAfter: after.legacy, legacyPreserved: true, connectivity: ok.ok }));
  }
} catch (error) {
  console.error(JSON.stringify({ result: 'FAIL', stage, errorCode: safeErrorCode(error), appliedBeforeFailure: applied, attemptedDDL: attemptedTable ? { table: attemptedTable, statementAcknowledged, reinspectionRequired: true } : null, ddlIsNotTransactionallyReversible: true, fixtureRecoveryRequired: Boolean(error.details?.manifest) }));
  process.exitCode = 1;
} finally { connection?.destroy(); }
