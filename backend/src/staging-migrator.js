import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { resolveStagingMigrationConfig, assertApprovedStagingTargetProof } from './staging-migration-env.js';
import { loadMigrationFiles, evaluateMigrationGrants } from './staging-migration-sql.js';
import { inspectDatabase, inspectLegacyTables } from './matchmaking/database-preflight.js';
import { TABLES } from './matchmaking/schema.js';
import { formatDbErrorFields, toMysqlConnectionOptions } from './test-db-env.js';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const LOCK_NAME = 'chatzy:staging:schema_migrations';
const DEFAULT_LOCK_LEASE_MS = 15 * 60 * 1000;

export const SCHEMA_MIGRATIONS_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  filename VARCHAR(255) NOT NULL,
  checksum CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(16) NOT NULL,
  statements_total INT NOT NULL,
  statements_applied INT NOT NULL DEFAULT 0,
  execution_ms BIGINT NULL DEFAULT NULL,
  started_at BIGINT NOT NULL,
  executed_at BIGINT NULL DEFAULT NULL,
  last_error_code VARCHAR(64) NULL DEFAULT NULL
)`;

export const SCHEMA_MIGRATION_LOCK_DDL = `CREATE TABLE IF NOT EXISTS schema_migration_lock (
  lock_name VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  owner_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  acquired_at BIGINT NOT NULL,
  lease_expires_at BIGINT NOT NULL
)`;

function fail(code, message, details = null) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  throw error;
}

/**
 * Parses mutually exclusive staging migration CLI options fail-closed.
 */
export function parseMigrationCliArgs(args = []) {
  const list = Array.isArray(args) ? args : [];
  let mode = null;
  let reconcileVersion = null;

  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i] || '').trim();
    if (arg === '--dry-run') {
      if (mode) fail('INVALID_MIGRATION_OPTION', 'Conflicting migration mode flags specified.');
      mode = 'dry-run';
    } else if (arg === '--verify-only') {
      if (mode) fail('INVALID_MIGRATION_OPTION', 'Conflicting migration mode flags specified.');
      mode = 'verify-only';
    } else if (arg === '--apply') {
      if (mode) fail('INVALID_MIGRATION_OPTION', 'Conflicting migration mode flags specified.');
      mode = 'apply';
    } else if (arg.startsWith('--reconcile-version=')) {
      if (mode) fail('INVALID_MIGRATION_OPTION', 'Conflicting migration mode flags specified.');
      mode = 'reconcile';
      reconcileVersion = arg.slice('--reconcile-version='.length).trim();
    } else if (arg === '--reconcile-version') {
      if (mode || i + 1 >= list.length) fail('INVALID_MIGRATION_OPTION', 'Expected version value after --reconcile-version.');
      mode = 'reconcile';
      reconcileVersion = String(list[++i] || '').trim();
    } else {
      fail('INVALID_MIGRATION_OPTION', `Unsupported migration CLI option: ${arg}`);
    }
  }

  if (mode === 'reconcile' && !/^\d{3}$/.test(reconcileVersion || '')) {
    fail('INVALID_MIGRATION_OPTION', 'Reconcile version must be a 3-digit migration version (e.g. 001).');
  }

  return Object.freeze({ mode: mode || 'apply', reconcileVersion });
}

async function verifyTrackingTable(connection) {
  const expectedColumns = [
    'version',
    'filename',
    'checksum',
    'status',
    'statements_total',
    'statements_applied',
    'execution_ms',
    'started_at',
    'executed_at',
    'last_error_code'
  ];
  const [columns] = await connection.query('SHOW COLUMNS FROM `schema_migrations`');
  if (columns.map(c => c.Field).join() !== expectedColumns.join() || columns[0]?.Key !== 'PRI') {
    fail('MIGRATION_TRACKING_SCHEMA_CONFLICT', 'Existing schema_migrations table structure does not match expected metadata layout.');
  }
}

export const STUDENT_PROFILE_TABLE_SPEC = Object.freeze({
  columns: ['user_id', 'department', 'graduation_year', 'bio', 'interests_json', 'visibility', 'show_graduation_year', 'updated_at'],
  types: ['char(36)', 'varchar(80)', 'int', 'varchar(280)', 'varchar(512)', 'varchar(20)', 'tinyint(1)', 'bigint'],
  nullable: ['department', 'graduation_year', 'bio'],
  indexes: ['PRIMARY', 'idx_student_profiles_discovery', 'idx_student_profiles_year']
});

async function verifyStudentProfileTable(connection, present) {
  if (!present.has('student_profiles')) {
    fail('MIGRATION_SCHEMA_VERIFICATION_FAILED', 'student_profiles table is missing after migration 003.');
  }
  const [columns] = await connection.query('SHOW COLUMNS FROM `student_profiles`');
  if (columns.map(c => c.Field).join() !== STUDENT_PROFILE_TABLE_SPEC.columns.join()
    || columns.some((c, idx) => String(c.Type || '').toLowerCase() !== STUDENT_PROFILE_TABLE_SPEC.types[idx]
      || c.Null !== (STUDENT_PROFILE_TABLE_SPEC.nullable.includes(c.Field) ? 'YES' : 'NO'))
    || columns[0]?.Key !== 'PRI') {
    fail('MIGRATION_COLUMN_CONFLICT', 'student_profiles column definition conflicts with expected schema.');
  }
  const [indexes] = await connection.query('SHOW INDEX FROM `student_profiles`');
  const keyNames = new Set((indexes || []).map(r => r.Key_name));
  if (STUDENT_PROFILE_TABLE_SPEC.indexes.some(name => !keyNames.has(name))) {
    fail('MIGRATION_INDEX_CONFLICT', 'student_profiles required index is missing.');
  }
}

/**
 * Verifies post-migration database schema parity non-destructively (`requireEmpty: false`)
 * against the repository Phase 0 + Phase 1 (+ optional Phase 2 profile) application tables.
 */
export async function verifyApplicationSchema(connection, {
  appliedVersions = new Set(['000', '001', '002']),
  inspectDb = inspectDatabase,
  inspectLegacy = inspectLegacyTables
} = {}) {
  const [rows] = await connection.query('SHOW TABLES');
  const present = new Set(rows.map(row => Object.values(row)[0]).filter(Boolean));
  if (!present.has('schema_migrations')) {
    fail('MIGRATION_TRACKING_TABLE_MISSING', 'schema_migrations tracking table is missing.');
  }
  await verifyTrackingTable(connection);

  if (appliedVersions.has('002')) {
    const inspected = await inspectDb(connection, { requireEmpty: false });
    const expectedPhase1 = Object.keys(TABLES);
    const verifiedPhase1 = new Set(inspected.existing.map(item => item.name));
    if (verifiedPhase1.size !== expectedPhase1.length || expectedPhase1.some(name => !verifiedPhase1.has(name))) {
      fail('MIGRATION_SCHEMA_VERIFICATION_FAILED', 'Not all Phase 1 tables exist after migration.');
    }
    const tables = ['users', 'verification_otps', 'auth_sessions', ...expectedPhase1];
    if (appliedVersions.has('003')) {
      await verifyStudentProfileTable(connection, present);
      tables.push('student_profiles');
    }
    tables.push('schema_migrations');
    return {
      verified: true,
      tables,
      legacy: inspected.legacy,
      phase1: inspected.existing
    };
  }

  if (appliedVersions.has('001')) {
    const inspected = await inspectLegacy(connection, ['users', 'verification_otps', 'auth_sessions'], {
      missingCode: 'MIGRATION_SCHEMA_VERIFICATION_FAILED',
      requireEmpty: false
    });
    return { verified: true, tables: ['users', 'verification_otps', 'auth_sessions', 'schema_migrations'], legacy: inspected.legacy, phase1: [] };
  }

  if (appliedVersions.has('000')) {
    const inspected = await inspectLegacy(connection, ['users', 'verification_otps'], {
      missingCode: 'MIGRATION_SCHEMA_VERIFICATION_FAILED',
      requireEmpty: false
    });
    return { verified: true, tables: ['users', 'verification_otps', 'schema_migrations'], legacy: inspected.legacy, phase1: [] };
  }

  return { verified: true, tables: ['schema_migrations'], legacy: {}, phase1: [] };
}

function classifyHistoryAgainstDisk(diskMigrations, dbRows) {
  const byVersion = new Map(diskMigrations.map(m => [m.version, m]));
  const dbByVersion = new Map();
  const applied = [];
  const incomplete = [];

  for (const row of dbRows) {
    dbByVersion.set(row.version, row);
    const disk = byVersion.get(row.version);
    if (!disk) {
      fail('MIGRATION_MISSING_FROM_DISK', `Database records tracked migration ${row.version}, which is absent on disk.`);
    }
    if (row.filename !== disk.filename) {
      fail('MIGRATION_FILENAME_MISMATCH', `Tracked migration ${row.version} filename differs from disk.`);
    }
    if (row.checksum !== disk.checksum) {
      fail('MIGRATION_CHECKSUM_MISMATCH', `Historical migration ${row.version} (${row.filename}) checksum does not match repository file.`);
    }
    if (row.status === 'APPLIED') {
      applied.push(row);
    } else if (row.status === 'RUNNING' || row.status === 'FAILED') {
      incomplete.push(row);
    } else {
      fail('MIGRATION_STATUS_INVALID', `Unknown migration tracking status for version ${row.version}.`);
    }
  }

  const pending = diskMigrations.filter(m => !dbByVersion.has(m.version));
  return { applied, incomplete, pending, dbByVersion };
}

function buildRecoveryInstructions(row) {
  return {
    version: row.version,
    filename: row.filename,
    status: row.status,
    statementsApplied: Number(row.statements_applied ?? 0),
    statementsTotal: Number(row.statements_total ?? 0),
    lastErrorCode: row.last_error_code ?? null,
    ddlIsNotTransactionallyReversible: true,
    steps: [
      'Inspect TiDB DDL job status with `ADMIN SHOW DDL JOBS 10;` and inspect objects via `SHOW TABLES;` / `SHOW CREATE TABLE <table>;`.',
      'Verify whether the interrupted DDL committed or failed asynchronously on TiDB before touching schema_migrations.',
      'For idempotent `CREATE TABLE IF NOT EXISTS` migrations verified safe to resume, run `--reconcile-version=' + row.version + '` using the staging DDL account.',
      'Never run `DELETE FROM schema_migrations` blindly or downgrade schema with DROP statements.'
    ]
  };
}

/**
 * Executes non-disposable incremental staging migrations with fail-closed isolation,
 * TiDB cluster-wide `GET_LOCK` + persistent lease lock, per-statement progress tracking,
 * checksum verification, dry-run mode, and post-migration schema verification.
 */
export async function runStagingMigration({
  args = process.argv.slice(2),
  env = process.env,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  mysqlLib = mysql,
  protectedFiles,
  disposableFiles = [],
  now = Date.now,
  leaseTtlMs = DEFAULT_LOCK_LEASE_MS,
  inspectDb = inspectDatabase,
  inspectLegacy = inspectLegacyTables
} = {}) {
  let connection;
  let stage = 'parse options and validate configuration';
  let advisoryLockHeld = false;
  let lockLeaseHeld = false;
  const ownerToken = randomUUID();
  const appliedThisRun = [];
  let activeAttempt = null;
  let currentMode = 'apply';

  try {
    const cli = parseMigrationCliArgs(args);
    currentMode = cli.mode;

    const diskMigrations = loadMigrationFiles(migrationsDir);
    const resolved = resolveStagingMigrationConfig({
      env,
      protectedFiles,
      disposableFiles
    });
    assertApprovedStagingTargetProof(resolved.targetProof, resolved.db);

    stage = 'connect and verify staging TLS and TiDB engine';
    connection = await mysqlLib.createConnection(toMysqlConnectionOptions(resolved.db, { connectTimeout: 30000 }));
    const stream = connection?.connection?.stream;
    if (stream?.encrypted !== true || stream?.authorized !== true) {
      fail('MIGRATION_TLS_NOT_VERIFIED', 'TLS certificate and hostname verification did not complete.');
    }

    const query = (sql, values = []) => connection.query({ sql, timeout: 60000 }, values);
    const execute = (sql, values = []) => connection.execute({ sql, timeout: 60000 }, values);

    const [[identity]] = await query('SELECT DATABASE() AS database_name, VERSION() AS engine_version, @@version_comment AS engine_comment');
    if (identity?.database_name !== 'chatzy') {
      fail('MIGRATION_TARGET_NOT_CHATZY', 'Connected database schema must be chatzy.');
    }
    if (!/TiDB/i.test(`${identity.engine_version || ''} ${identity.engine_comment || ''}`)) {
      fail('MIGRATION_ENGINE_UNSUPPORTED', 'Target database engine must report TiDB.');
    }
    const [txnMode] = await query("SHOW VARIABLES LIKE 'tidb_txn_mode'");
    if (txnMode[0]?.Value !== 'pessimistic') {
      fail('MIGRATION_PESSIMISTIC_MODE_REQUIRED', 'TiDB pessimistic transaction mode is required.');
    }
    const [asciiCollation] = await query("SHOW COLLATION LIKE 'ascii_bin'");
    if (!asciiCollation.length) {
      fail('MIGRATION_COLLATION_UNSUPPORTED', 'Required ascii_bin collation is unavailable.');
    }

    stage = 'verify separated migration account privileges';
    const [grantRows] = await query('SHOW GRANTS FOR CURRENT_USER()');
    const grants = evaluateMigrationGrants(grantRows);
    if (grants.hasExcessiveGlobal) {
      fail('MIGRATION_EXCESSIVE_PRIVILEGES', 'Excessive global/GRANT OPTION privileges are prohibited for staging migrations.');
    }
    if (cli.mode === 'dry-run' || cli.mode === 'verify-only') {
      if (!grants.canDryRun) {
        fail('MIGRATION_MISSING_PRIVILEGES', 'Migration account lacks required read/inspection privileges.');
      }
    } else if (!grants.canApply) {
      fail('MIGRATION_MISSING_PRIVILEGES', 'Migration account lacks required DDL or schema_migrations tracking privileges.');
    }

    const [tableRows] = await query('SHOW TABLES');
    const presentTables = new Set(tableRows.map(row => Object.values(row)[0]).filter(Boolean));

    if (cli.mode === 'dry-run') {
      stage = 'dry-run inspection (read-only, zero DDL)';
      let dbRows = [];
      if (presentTables.has('schema_migrations')) {
        await verifyTrackingTable(connection);
        const [rows] = await query(
          'SELECT version, filename, checksum, status, statements_total, statements_applied, execution_ms, started_at, executed_at, last_error_code FROM schema_migrations ORDER BY version ASC'
        );
        dbRows = rows;
      }
      const { applied, incomplete, pending } = classifyHistoryAgainstDisk(diskMigrations, dbRows);
      if (incomplete.length > 0) {
        fail(
          'MIGRATION_INCOMPLETE_RECOVERY_REQUIRED',
          'Interrupted or failed migration detected during dry-run.',
          incomplete.map(buildRecoveryInstructions)
        );
      }

      let schemaVerification = { verified: false, status: 'DEFERRED_PENDING_MIGRATIONS' };
      if (pending.length === 0 && presentTables.has('schema_migrations')) {
        const appliedSet = new Set(applied.map(r => r.version));
        const res = await verifyApplicationSchema(connection, { appliedVersions: appliedSet, inspectDb, inspectLegacy });
        schemaVerification = { verified: res.verified, status: 'PASS', tables: res.tables };
      }

      const dryRunSummary = {
        mode: 'dry-run',
        targetEnv: 'staging',
        database: 'chatzy',
        dryRun: true,
        ddlExecuted: false,
        dmlWrites: 0,
        lockAcquired: false,
        tlsVerified: true,
        privilegeCheck: {
          canDryRun: grants.canDryRun,
          canApplyDDL: grants.canApply,
          missingApplyPrivileges: grants.missingApplyPrivileges
        },
        alreadyApplied: applied.map(r => ({ version: r.version, filename: r.filename, checksum: r.checksum, executedAt: Number(r.executed_at) })),
        pending: pending.map(m => ({ version: m.version, filename: m.filename, checksum: m.checksum, statementsTotal: m.statementsTotal })),
        schemaVerification
      };
      console.info(JSON.stringify(dryRunSummary));
      return dryRunSummary;
    }

    if (cli.mode === 'verify-only') {
      stage = 'verify tracking and application schema (read-only)';
      if (!presentTables.has('schema_migrations')) {
        fail('MIGRATION_TRACKING_TABLE_MISSING', 'schema_migrations table has not been initialized yet.');
      }
      await verifyTrackingTable(connection);
      const [dbRows] = await query(
        'SELECT version, filename, checksum, status, statements_total, statements_applied, execution_ms, started_at, executed_at, last_error_code FROM schema_migrations ORDER BY version ASC'
      );
      const { applied, incomplete, pending } = classifyHistoryAgainstDisk(diskMigrations, dbRows);
      if (incomplete.length > 0) {
        fail('MIGRATION_INCOMPLETE_RECOVERY_REQUIRED', 'Incomplete migration requires manual reconciliation.', incomplete.map(buildRecoveryInstructions));
      }
      if (pending.length > 0) {
        fail('MIGRATION_PENDING_UNAPPLIED', `Pending unapplied migrations exist: ${pending.map(m => m.version).join(', ')}`);
      }
      const appliedSet = new Set(applied.map(r => r.version));
      const verified = await verifyApplicationSchema(connection, { appliedVersions: appliedSet, inspectDb, inspectLegacy });
      const verifySummary = {
        mode: 'verify-only',
        targetEnv: 'staging',
        database: 'chatzy',
        ddlExecuted: false,
        dmlWrites: 0,
        appliedCount: applied.length,
        schemaVerified: verified.verified,
        tables: verified.tables
      };
      console.info(JSON.stringify(verifySummary));
      return verifySummary;
    }

    stage = 'initialize tracking metadata and acquire TiDB concurrency lock';
    await query(SCHEMA_MIGRATIONS_DDL);
    await query(SCHEMA_MIGRATION_LOCK_DDL);

    const [[advisoryRow]] = await execute('SELECT GET_LOCK(?, 1) AS acquired', [LOCK_NAME]);
    if (Number(advisoryRow?.acquired) !== 1) {
      fail('MIGRATION_LOCK_BUSY', 'Another staging migration process currently holds the TiDB cluster advisory lock.');
    }
    advisoryLockHeld = true;

    const currentTs = now();
    await query('BEGIN PESSIMISTIC');
    let lockTxActive = true;
    try {
      const [lockRows] = await execute(
        'SELECT owner_token, acquired_at, lease_expires_at FROM schema_migration_lock WHERE lock_name = ? FOR UPDATE',
        [LOCK_NAME]
      );
      if (lockRows.length > 0 && Number(lockRows[0].lease_expires_at) > currentTs) {
        await query('ROLLBACK');
        lockTxActive = false;
        fail('MIGRATION_LOCK_BUSY', 'Active migration lease in schema_migration_lock has not expired or been released.');
      }
      await execute(
        'INSERT INTO schema_migration_lock (lock_name, owner_token, acquired_at, lease_expires_at) VALUES (?, ?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE owner_token=VALUES(owner_token), acquired_at=VALUES(acquired_at), lease_expires_at=VALUES(lease_expires_at)',
        [LOCK_NAME, ownerToken, currentTs, currentTs + leaseTtlMs]
      );
      await query('COMMIT');
      lockTxActive = false;
      lockLeaseHeld = true;
    } catch (error) {
      if (lockTxActive) await query('ROLLBACK').catch(() => {});
      throw error;
    }

    const refreshLease = async () => {
      const ts = now();
      const [updateRes] = await execute(
        'UPDATE schema_migration_lock SET lease_expires_at=? WHERE lock_name=? AND owner_token=?',
        [ts + leaseTtlMs, LOCK_NAME, ownerToken]
      );
      if (Number(updateRes?.affectedRows ?? 1) !== 1) {
        fail('MIGRATION_LOCK_LOST', 'Staging migration lock ownership was lost or invalidated mid-run.');
      }
    };

    stage = 'inspect historical migrations and detect drift';
    await verifyTrackingTable(connection);
    const [dbRows] = await query(
      'SELECT version, filename, checksum, status, statements_total, statements_applied, execution_ms, started_at, executed_at, last_error_code FROM schema_migrations ORDER BY version ASC'
    );
    const { applied, incomplete, pending, dbByVersion } = classifyHistoryAgainstDisk(diskMigrations, dbRows);

    let queueToExecute = [];
    if (cli.mode === 'reconcile') {
      const otherIncomplete = incomplete.filter(row => row.version !== cli.reconcileVersion);
      if (otherIncomplete.length > 0) {
        fail('MIGRATION_INCOMPLETE_RECOVERY_REQUIRED', 'Resolve other incomplete migrations first.', otherIncomplete.map(buildRecoveryInstructions));
      }
      const targetRow = dbByVersion.get(cli.reconcileVersion);
      if (!targetRow) {
        fail('MIGRATION_VERSION_NOT_FOUND', `Migration version ${cli.reconcileVersion} has no tracked incomplete entry in schema_migrations.`);
      }
      if (targetRow.status === 'APPLIED') {
        fail('MIGRATION_VERSION_ALREADY_APPLIED', `Migration version ${cli.reconcileVersion} is already marked APPLIED.`);
      }
      const diskTarget = diskMigrations.find(m => m.version === cli.reconcileVersion);
      queueToExecute = [{ migration: diskTarget, isReconcile: true, priorRow: targetRow }];
    } else {
      if (incomplete.length > 0) {
        fail(
          'MIGRATION_INCOMPLETE_RECOVERY_REQUIRED',
          'Incomplete or failed migration exists; inspect TiDB DDL state before running --reconcile-version.',
          incomplete.map(buildRecoveryInstructions)
        );
      }
      queueToExecute = pending.map(migration => ({ migration, isReconcile: false, priorRow: null }));
    }

    for (const item of queueToExecute) {
      const { migration, isReconcile } = item;
      stage = `${isReconcile ? 'reconcile' : 'apply'} ${migration.filename}`;
      await refreshLease();

      const startedAt = now();
      activeAttempt = {
        version: migration.version,
        filename: migration.filename,
        statementsApplied: 0,
        statementsTotal: migration.statementsTotal
      };

      if (isReconcile) {
        await execute(
          'UPDATE schema_migrations SET status=?, statements_total=?, statements_applied=0, started_at=?, executed_at=NULL, execution_ms=NULL, last_error_code=NULL WHERE version=? AND status IN (?, ?)',
          ['RUNNING', migration.statementsTotal, startedAt, migration.version, 'RUNNING', 'FAILED']
        );
      } else {
        await execute(
          'INSERT INTO schema_migrations (version, filename, checksum, status, statements_total, statements_applied, execution_ms, started_at, executed_at, last_error_code) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, NULL, NULL)',
          [migration.version, migration.filename, migration.checksum, 'RUNNING', migration.statementsTotal, startedAt]
        );
      }

      try {
        for (let idx = 0; idx < migration.statements.length; idx++) {
          await query(migration.statements[idx]);
          activeAttempt.statementsApplied = idx + 1;
          await execute(
            'UPDATE schema_migrations SET statements_applied=? WHERE version=? AND status=?',
            [activeAttempt.statementsApplied, migration.version, 'RUNNING']
          );
        }
        const finishedAt = now();
        const executionMs = Math.max(0, finishedAt - startedAt);
        await execute(
          'UPDATE schema_migrations SET status=?, statements_applied=?, execution_ms=?, executed_at=?, last_error_code=NULL WHERE version=? AND status=?',
          ['APPLIED', migration.statementsTotal, executionMs, finishedAt, migration.version, 'RUNNING']
        );
        appliedThisRun.push({
          version: migration.version,
          filename: migration.filename,
          checksum: migration.checksum,
          statementsApplied: migration.statementsTotal,
          executionMs,
          reconciled: isReconcile
        });
        activeAttempt = null;
      } catch (migrationError) {
        const safeFields = formatDbErrorFields(migrationError);
        await execute(
          'UPDATE schema_migrations SET status=?, statements_applied=?, last_error_code=? WHERE version=? AND status=?',
          ['FAILED', activeAttempt.statementsApplied, safeFields.errorCode, migration.version, 'RUNNING']
        ).catch(() => {});
        throw migrationError;
      }
    }

    stage = 'post-migration schema parity verification';
    const [finalRows] = await query(
      'SELECT version, filename, checksum, status, executed_at FROM schema_migrations WHERE status=? ORDER BY version ASC',
      ['APPLIED']
    );
    const appliedSet = new Set(finalRows.map(r => r.version));
    const schemaVerification = await verifyApplicationSchema(connection, { appliedVersions: appliedSet, inspectDb, inspectLegacy });

    const summary = {
      mode: cli.mode,
      targetEnv: 'staging',
      database: 'chatzy',
      result: 'PASS',
      tlsVerified: true,
      ddlExecuted: appliedThisRun.length > 0,
      skippedAlreadyApplied: applied.map(r => r.version),
      applied: appliedThisRun,
      totalAppliedTracked: finalRows.length,
      schemaVerified: schemaVerification.verified,
      verifiedTables: schemaVerification.tables
    };
    console.info(JSON.stringify(summary));
    return summary;
  } catch (error) {
    console.error(JSON.stringify({
      migrationFailed: true,
      mode: currentMode,
      stage,
      ...formatDbErrorFields(error),
      appliedBeforeFailure: appliedThisRun,
      attemptedMigration: activeAttempt
        ? {
            ...activeAttempt,
            ddlIsNotTransactionallyReversible: true,
            reinspectionRequired: true,
            recoveryCommand: `npm --prefix backend run db:migrate:staging -- --reconcile-version=${activeAttempt.version}`
          }
        : null,
      recoveryDetails: error.details ?? null
    }));
    throw error;
  } finally {
    if (connection) {
      if (lockLeaseHeld) {
        await connection.execute({ sql: 'DELETE FROM schema_migration_lock WHERE lock_name=? AND owner_token=?', timeout: 5000 }, [LOCK_NAME, ownerToken]).catch(() => {});
      }
      if (advisoryLockHeld) {
        await connection.execute({ sql: 'SELECT RELEASE_LOCK(?)', timeout: 5000 }, [LOCK_NAME]).catch(() => {});
      }
      connection.destroy?.();
    }
  }
}
