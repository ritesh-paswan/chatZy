import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  resolveStagingMigrationConfig,
  assertApprovedStagingTargetProof
} from '../src/staging-migration-env.js';
import {
  splitSqlStatements,
  parseMigrationStatements,
  loadMigrationFiles,
  evaluateMigrationGrants,
  migrationChecksum
} from '../src/staging-migration-sql.js';
import {
  parseMigrationCliArgs,
  runStagingMigration,
  SCHEMA_MIGRATIONS_DDL,
  STUDENT_PROFILE_TABLE_SPEC
} from '../src/staging-migrator.js';
import { TABLES } from '../src/matchmaking/schema.js';
import { PHASE0_REQUIRED_TABLES } from '../src/matchmaking/database-preflight.js';

const backendDir = fileURLToPath(new URL('..', import.meta.url));
const protectedFilesFixture = [{
  path: 'backend/.env',
  content: [
    'DB_HOST=gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
    'DB_PORT=4000',
    'DB_USER=devPrefix01.dev_owner',
    'DB_PASSWORD=protected-dev-password-xyz',
    'DB_NAME=chatzy',
    'DB_SSL=true'
  ].join('\n')
}];
const disposableFilesFixture = [{
  path: 'step17b-ddl.cfg',
  content: [
    'CHATZY_TEST_DB_HOST=gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
    'CHATZY_TEST_DB_PORT=4000',
    'CHATZY_TEST_DB_USER=testPrefix99.stage1_ddl',
    'CHATZY_TEST_DB_PASSWORD=disposable-test-password-abc',
    'CHATZY_TEST_DB_NAME=chatzy',
    'CHATZY_TEST_DB_SSL=true'
  ].join('\n')
}];

function stagingEnv(overrides = {}) {
  return {
    CHATZY_MIGRATION_TARGET_ENV: 'staging',
    CHATZY_MIGRATION_CONFIRM_HOST: 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
    CHATZY_MIGRATION_TENANT_PREFIX: 'stagingPrefix77',
    CHATZY_MIGRATION_DB_HOST: 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
    CHATZY_MIGRATION_DB_PORT: '4000',
    CHATZY_MIGRATION_DB_USER: 'stagingPrefix77.staging_ddl',
    CHATZY_MIGRATION_DB_PASSWORD: 'isolated-staging-ddl-secret-999',
    CHATZY_MIGRATION_DB_NAME: 'chatzy',
    CHATZY_MIGRATION_DB_SSL: 'true',
    ...overrides
  };
}

const VALID_DDL_GRANTS = [
  "GRANT USAGE ON *.* TO 'stagingPrefix77.staging_ddl'@'%'",
  "GRANT SELECT, SHOW VIEW, CREATE, ALTER, INDEX ON `chatzy`.* TO 'stagingPrefix77.staging_ddl'@'%'",
  "GRANT INSERT, UPDATE, DELETE ON `chatzy`.`schema_migrations` TO 'stagingPrefix77.staging_ddl'@'%'",
  "GRANT INSERT, UPDATE, DELETE ON `chatzy`.`schema_migration_lock` TO 'stagingPrefix77.staging_ddl'@'%'"
];

const RUNTIME_APP_GRANTS = [
  "GRANT USAGE ON *.* TO 'stagingPrefix77.stage_app'@'%'",
  "GRANT SELECT, SHOW VIEW ON `chatzy`.* TO 'stagingPrefix77.stage_app'@'%'",
  "GRANT INSERT, UPDATE, DELETE ON `chatzy`.`users` TO 'stagingPrefix77.stage_app'@'%'",
  "GRANT INSERT, UPDATE, DELETE ON `chatzy`.`auth_sessions` TO 'stagingPrefix77.stage_app'@'%'"
];

const READ_ONLY_GRANTS = [
  "GRANT USAGE ON *.* TO 'stagingPrefix77.stage_ro'@'%'",
  "GRANT SELECT, SHOW VIEW ON `chatzy`.* TO 'stagingPrefix77.stage_ro'@'%'"
];

function makePhase1ColumnMetadata(table) {
  return TABLES[table].columns.map(([field, type, size, nullable]) => ({
    name: field,
    type,
    column_type: type,
    extra: '',
    size,
    nullable: nullable ? 'YES' : 'NO',
    collation: type === 'char' ? 'ascii_bin' : null,
    default_value: field === 'review_version' ? '0' : null
  }));
}

function makePhase1IndexMetadata(table) {
  return Object.entries(TABLES[table].indexes).flatMap(([key, [unique, ...fields]]) =>
    fields.map((field, idx) => ({
      Key_name: key,
      Column_name: field,
      Seq_in_index: idx + 1,
      Non_unique: unique ? 0 : 1,
      Sub_part: null
    }))
  );
}

function createRealisticTiDbMock({
  initialTables = [],
  populatedTables = [],
  initialMigrations = [],
  initialLock = null,
  grants = VALID_DDL_GRANTS,
  tlsEncrypted = true,
  tlsAuthorized = true,
  engineComment = 'TiDB Server (Apache License 2.0) Community Edition, MySQL 8.0 compatible',
  txnMode = 'pessimistic',
  advisoryLockResult = 1,
  loseLeaseOnRefresh = false,
  failStatementSubstring = null,
  driftMatchColumn = false
} = {}) {
  const tables = new Set(initialTables);
  const nonEmpty = new Set(populatedTables);
  const migrations = new Map(initialMigrations.map(row => [row.version, { ...row }]));
  let lockRow = initialLock ? { ...initialLock } : null;
  let holdsAdvisoryLock = false;
  const queryLog = [];
  const ddlStatementsExecuted = [];
  let dmlWrites = 0;
  let destroyed = false;

  const tlsStream = {
    encrypted: tlsEncrypted,
    authorized: tlsAuthorized,
    getProtocol: () => 'TLSv1.3'
  };

  function assertOpen() {
    if (destroyed) throw new Error('Connection already closed');
  }

  async function runSql(rawInput, values = []) {
    assertOpen();
    const rawSql = typeof rawInput === 'string' ? rawInput : rawInput.sql;
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    queryLog.push(sql);

    if (sql.startsWith('SELECT DATABASE() AS database_name')) {
      return [[{ database_name: 'chatzy', engine_version: '8.0.11-TiDB-v8.5.0', engine_comment: engineComment }]];
    }
    if (sql === "SHOW VARIABLES LIKE 'tidb_txn_mode'") {
      return [[{ Variable_name: 'tidb_txn_mode', Value: txnMode }]];
    }
    if (sql === "SHOW COLLATION LIKE 'ascii_bin'") {
      return [[{ Collation: 'ascii_bin', Charset: 'ascii' }]];
    }
    if (sql === 'SHOW GRANTS FOR CURRENT_USER()') {
      return [grants.map(text => ({ [`Grants for user`]: text }))];
    }
    if (sql === 'SHOW TABLES') {
      return [[...tables].map(name => ({ Tables_in_chatzy: name }))];
    }
    if (sql.startsWith('SELECT GET_LOCK(')) {
      if (advisoryLockResult === 1) holdsAdvisoryLock = true;
      return [[{ acquired: advisoryLockResult }]];
    }
    if (sql.startsWith('SELECT RELEASE_LOCK(')) {
      holdsAdvisoryLock = false;
      return [[{ released: 1 }]];
    }
    if (sql === 'BEGIN PESSIMISTIC' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return [[]];
    }
    if (sql.startsWith('SELECT owner_token, acquired_at, lease_expires_at FROM schema_migration_lock')) {
      return [lockRow ? [{ ...lockRow }] : []];
    }
    if (sql.startsWith('INSERT INTO schema_migration_lock')) {
      dmlWrites++;
      lockRow = { lock_name: values[0], owner_token: values[1], acquired_at: values[2], lease_expires_at: values[3] };
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE schema_migration_lock SET lease_expires_at=?')) {
      dmlWrites++;
      if (loseLeaseOnRefresh || !lockRow || lockRow.owner_token !== values[2]) {
        return [{ affectedRows: 0 }];
      }
      lockRow.lease_expires_at = values[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('DELETE FROM schema_migration_lock')) {
      dmlWrites++;
      if (lockRow && lockRow.lock_name === values[0] && lockRow.owner_token === values[1]) {
        lockRow = null;
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }
    if (sql.startsWith('SHOW COLUMNS FROM `schema_migrations`')) {
      const cols = ['version', 'filename', 'checksum', 'status', 'statements_total', 'statements_applied', 'execution_ms', 'started_at', 'executed_at', 'last_error_code'];
      return [cols.map((Field, idx) => ({ Field, Key: idx === 0 ? 'PRI' : '' }))];
    }
    if (sql.startsWith('SELECT version, filename, checksum, status') && sql.includes('FROM schema_migrations')) {
      let rows = [...migrations.values()].sort((a, b) => a.version.localeCompare(b.version));
      if (sql.includes('WHERE status=?')) {
        rows = rows.filter(r => r.status === values[0]);
      }
      return [rows.map(r => ({ ...r }))];
    }
    if (sql.startsWith('INSERT INTO schema_migrations ')) {
      dmlWrites++;
      if (migrations.has(values[0])) {
        throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000' });
      }
      migrations.set(values[0], {
        version: values[0],
        filename: values[1],
        checksum: values[2],
        status: values[3],
        statements_total: values[4],
        statements_applied: 0,
        execution_ms: null,
        started_at: values[5],
        executed_at: null,
        last_error_code: null
      });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE schema_migrations SET statements_applied=? WHERE version=? AND status=?')) {
      dmlWrites++;
      const row = migrations.get(values[1]);
      if (row && row.status === values[2]) {
        row.statements_applied = values[0];
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }
    if (sql.startsWith('UPDATE schema_migrations SET status=?, statements_applied=?, execution_ms=?, executed_at=?, last_error_code=NULL WHERE version=?')) {
      dmlWrites++;
      const row = migrations.get(values[4]);
      if (row && row.status === values[5]) {
        row.status = values[0];
        row.statements_applied = values[1];
        row.execution_ms = values[2];
        row.executed_at = values[3];
        row.last_error_code = null;
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }
    if (sql.startsWith('UPDATE schema_migrations SET status=?, statements_total=?')) {
      dmlWrites++;
      const row = migrations.get(values[3]);
      if (row && [values[4], values[5]].includes(row.status)) {
        row.status = values[0];
        row.statements_total = values[1];
        row.statements_applied = 0;
        row.started_at = values[2];
        row.executed_at = null;
        row.execution_ms = null;
        row.last_error_code = null;
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }
    if (sql.startsWith('UPDATE schema_migrations SET status=?, statements_applied=?, last_error_code=? WHERE version=?')) {
      dmlWrites++;
      const row = migrations.get(values[3]);
      if (row && row.status === values[4]) {
        row.status = values[0];
        row.statements_applied = values[1];
        row.last_error_code = values[2];
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }

    const createMatch = /^CREATE TABLE IF NOT EXISTS ([a-z_]+)/i.exec(sql);
    if (createMatch) {
      ddlStatementsExecuted.push(sql);
      if (failStatementSubstring && sql.includes(failStatementSubstring)) {
        throw Object.assign(new Error('Simulated TiDB DDL failure on ' + createMatch[1]), { code: 'ER_UNKNOWN_ERROR', errno: 1105, sqlState: 'HY000' });
      }
      tables.add(createMatch[1]);
      return [{ warningStatus: 0 }];
    }

    // Legacy and Phase 1 schema parity introspection queries
    const showColMatch = /^SHOW COLUMNS FROM `([a-z_]+)`$/.exec(sql);
    if (showColMatch) {
      const name = showColMatch[1];
      if (name === 'student_profiles') {
        return [STUDENT_PROFILE_TABLE_SPEC.columns.map((Field, idx) => ({
          Field,
          Type: STUDENT_PROFILE_TABLE_SPEC.types[idx],
          Null: STUDENT_PROFILE_TABLE_SPEC.nullable.includes(Field) ? 'YES' : 'NO',
          Key: idx === 0 ? 'PRI' : ''
        }))];
      }
      const spec = PHASE0_REQUIRED_TABLES[name];
      return [spec.columns.map((Field, idx) => ({
        Field,
        Type: spec.types[idx],
        Null: Field === 'revoked_at' ? 'YES' : 'NO',
        Key: idx === 0 ? 'PRI' : ''
      }))];
    }
    const showIdxMatch = /^SHOW INDEX FROM `([a-z_]+)`$/.exec(sql);
    if (showIdxMatch) {
      const name = showIdxMatch[1];
      if (name === 'student_profiles') {
        return [[
          { Key_name: 'PRIMARY', Column_name: 'user_id', Non_unique: 0 },
          { Key_name: 'idx_student_profiles_discovery', Column_name: 'visibility', Non_unique: 1 },
          { Key_name: 'idx_student_profiles_year', Column_name: 'visibility', Non_unique: 1 }
        ]];
      }
      if (name === 'users') {
        return [[{ Key_name: 'PRIMARY', Column_name: 'id', Non_unique: 0 }, { Key_name: 'email', Column_name: 'email', Non_unique: 0 }, { Key_name: 'idx_users_college_domain', Column_name: 'college_domain', Non_unique: 1 }]];
      }
      if (name === 'verification_otps') {
        return [[{ Key_name: 'PRIMARY', Column_name: 'email', Non_unique: 0 }, { Key_name: 'idx_verification_expiry', Column_name: 'expires_at', Non_unique: 1 }]];
      }
      if (name === 'auth_sessions') {
        return [[{ Key_name: 'PRIMARY', Column_name: 'id', Non_unique: 0 }, { Key_name: 'idx_auth_sessions_user', Column_name: 'user_id', Non_unique: 1 }, { Key_name: 'idx_auth_sessions_expiry', Column_name: 'expires_at', Non_unique: 1 }]];
      }
      return [makePhase1IndexMetadata(name)];
    }
    const showDdlMatch = /^SHOW CREATE TABLE `([a-z_]+)`$/.exec(sql);
    if (showDdlMatch) {
      return [[{ 'Create Table': `CREATE TABLE \`${showDdlMatch[1]}\` (ok)` }]];
    }
    const existsMatch = /^SELECT EXISTS\(SELECT 1 FROM `([a-z_]+)` LIMIT 1\) AS has_rows$/.exec(sql);
    if (existsMatch) {
      return [[{ has_rows: nonEmpty.has(existsMatch[1]) ? 1 : 0 }]];
    }
    if (sql.includes('FROM INFORMATION_SCHEMA.COLUMNS')) {
      const cols = makePhase1ColumnMetadata(values[0]);
      if (driftMatchColumn && values[0] === 'matches') cols[0].type = 'varchar';
      return [cols];
    }
    if (sql.includes('FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS')) {
      return [[]];
    }

    throw new Error(`Unexpected SQL in test mock: ${sql}`);
  }

  return {
    connection: { stream: tlsStream },
    query: runSql,
    execute: runSql,
    destroy() { destroyed = true; },
    state: () => ({ tables, migrations, getLock: () => lockRow, holdsAdvisoryLock, queryLog, ddlStatementsExecuted, getDmlWrites: () => dmlWrites, destroyed })
  };
}

test('Staging migration discovery, schema.sql parity, and strict SQL scope checks', () => {
  const migrations = loadMigrationFiles();
  assert.deepEqual(migrations.map(m => m.version), ['000', '001', '002', '003']);
  assert.deepEqual(migrations.map(m => m.filename), [
    '000_phase0_core.sql',
    '001_auth_sessions.sql',
    '002_matchmaking_safety.sql',
    '003_student_profiles.sql'
  ]);

  const combinedStatements = migrations.flatMap(m => m.statements);
  const schemaStatements = splitSqlStatements(fs.readFileSync(path.join(backendDir, 'schema.sql'), 'utf8'));
  assert.deepEqual(combinedStatements, schemaStatements);

  // Rejects CRLF checksum drift (identical checksum regardless of line endings).
  const lf = 'CREATE TABLE IF NOT EXISTS t (id CHAR(36) PRIMARY KEY);\n';
  const crlf = 'CREATE TABLE IF NOT EXISTS t (id CHAR(36) PRIMARY KEY);\r\n';
  assert.equal(migrationChecksum(lf), migrationChecksum(crlf));

  // Rejects dangerous SQL operations even inside multi-statement migrations.
  for (const badSql of [
    'CREATE DATABASE chatzy;',
    'GRANT ALL ON chatzy.* TO "evil"@"%";',
    'INSERT INTO users VALUES ("1");',
    'DROP TABLE users;',
    'CREATE TABLE IF NOT EXISTS bad (id INT, FOREIGN KEY (id) REFERENCES users(id));'
  ]) {
    assert.throws(() => parseMigrationStatements(badSql), { code: 'MIGRATION_SQL_SCOPE_INVALID' });
  }

  // Rejects duplicate version prefix or malformed migration filename in temp dir.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-mig-dir-'));
  try {
    fs.writeFileSync(path.join(tmpDir, '001_first.sql'), 'CREATE TABLE IF NOT EXISTS a (id INT PRIMARY KEY);');
    fs.writeFileSync(path.join(tmpDir, '001_second.sql'), 'CREATE TABLE IF NOT EXISTS b (id INT PRIMARY KEY);');
    assert.throws(() => loadMigrationFiles(tmpDir), { code: 'MIGRATION_DUPLICATE_VERSION' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Target confirmation, protected dev isolation, disposable rejection, and production prohibition', () => {
  const valid = resolveStagingMigrationConfig({
    env: stagingEnv(),
    protectedFiles: protectedFilesFixture,
    disposableFiles: disposableFilesFixture
  });
  assert.equal(valid.db.host, 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com');
  assert.equal(valid.db.database, 'chatzy');
  assert.ok(assertApprovedStagingTargetProof(valid.targetProof, valid.db));

  // Fails closed on production targets, missing target confirm, host mismatches, unprefixed DB_*, localhost.
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_MIGRATION_TARGET_ENV: 'production' }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_PRODUCTION_FORBIDDEN' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_MIGRATION_TARGET_ENV: 'prod' }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_PRODUCTION_FORBIDDEN' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_MIGRATION_TARGET_ENV: undefined }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_STAGING_CONFIRMATION_REQUIRED' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_MIGRATION_CONFIRM_HOST: 'other-host.tidbcloud.com' }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_HOST_CONFIRMATION_MISMATCH' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_MIGRATION_DB_SSL: 'false' }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_TLS_REQUIRED' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_MIGRATION_DB_HOST: 'localhost', CHATZY_MIGRATION_CONFIRM_HOST: 'localhost' }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_HOST_INVALID' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({ env: { CHATZY_MIGRATION_TARGET_ENV: 'staging', DB_HOST: 'example.com' }, protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_UNPREFIXED_DB_FORBIDDEN' }
  );

  // Rejects protected dev target/prefix/password/user collisions.
  assert.throws(
    () => resolveStagingMigrationConfig({
      env: stagingEnv({ CHATZY_MIGRATION_TENANT_PREFIX: 'devPrefix01', CHATZY_MIGRATION_DB_USER: 'devPrefix01.staging_ddl' }),
      protectedFiles: protectedFilesFixture
    }),
    { code: 'MIGRATION_PROTECTED_TARGET' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({
      env: stagingEnv({ CHATZY_MIGRATION_DB_PASSWORD: 'protected-dev-password-xyz' }),
      protectedFiles: protectedFilesFixture
    }),
    { code: 'MIGRATION_PROTECTED_CREDENTIALS' }
  );

  // Rejects disposable test credentials/flags/prefixes.
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_DISPOSABLE_TEST_DB: '1' }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_DISPOSABLE_ENV_FORBIDDEN' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({
      env: stagingEnv({ CHATZY_MIGRATION_DB_USER: 'stagingPrefix77.stage1_ddl' }),
      protectedFiles: protectedFilesFixture
    }),
    { code: 'MIGRATION_DISPOSABLE_CREDENTIALS_FORBIDDEN' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({
      env: stagingEnv({ CHATZY_MIGRATION_TENANT_PREFIX: 'testPrefix99', CHATZY_MIGRATION_DB_USER: 'testPrefix99.staging_ddl' }),
      protectedFiles: protectedFilesFixture,
      disposableFiles: disposableFilesFixture
    }),
    { code: 'MIGRATION_DISPOSABLE_CREDENTIALS_FORBIDDEN' }
  );

  // Rejects root and runtime application account identifiers.
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_MIGRATION_DB_USER: 'stagingPrefix77.root' }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_ROOT_USER_FORBIDDEN' }
  );
  assert.throws(
    () => resolveStagingMigrationConfig({ env: stagingEnv({ CHATZY_MIGRATION_DB_USER: 'stagingPrefix77.stage_app' }), protectedFiles: protectedFilesFixture }),
    { code: 'MIGRATION_RUNTIME_USER_FORBIDDEN' }
  );
});

test('Grant separation rejects runtime DML and root accounts while allowing scoped DDL or dry-run read', async () => {
  const runtimeEval = evaluateMigrationGrants(RUNTIME_APP_GRANTS);
  assert.equal(runtimeEval.canDryRun, true);
  assert.equal(runtimeEval.canApply, false);
  assert.equal(runtimeEval.missingApplyPrivileges.includes('CREATE'), true);

  const rootEval = evaluateMigrationGrants(["GRANT ALL PRIVILEGES ON *.* TO 'stagingPrefix77.staging_ddl'@'%' WITH GRANT OPTION"]);
  assert.equal(rootEval.hasExcessiveGlobal, true);
  assert.equal(rootEval.canApply, false);

  // Even if username pretends to be `staging_ddl`, lacking CREATE privileges fails closed BEFORE any DDL.
  const connNoPrivs = createRealisticTiDbMock({ grants: RUNTIME_APP_GRANTS });
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connNoPrivs }
    }),
    { code: 'MIGRATION_MISSING_PRIVILEGES' }
  );
  assert.equal(connNoPrivs.state().ddlStatementsExecuted.length, 0);
  assert.equal(connNoPrivs.state().getDmlWrites(), 0);

  // Read-only account can execute --dry-run and accurately reports missingApplyPrivileges.
  const connRo = createRealisticTiDbMock({ grants: READ_ONLY_GRANTS });
  const dry = await runStagingMigration({
    args: ['--dry-run'],
    env: stagingEnv({ CHATZY_MIGRATION_DB_USER: 'stagingPrefix77.staging_ro' }),
    protectedFiles: protectedFilesFixture,
    mysqlLib: { createConnection: async () => connRo }
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.ddlExecuted, false);
  assert.equal(dry.dmlWrites, 0);
  assert.equal(dry.lockAcquired, false);
  assert.equal(dry.privilegeCheck.canApplyDDL, false);
  assert.equal(connRo.state().ddlStatementsExecuted.length, 0);
});

test('Incremental apply, metadata recording, already-applied skip, populated DB preservation, and verify-only', async () => {
  const migrations = loadMigrationFiles();
  const conn = createRealisticTiDbMock({ initialTables: [] });
  let clock = 1700000000000;

  // Initial full incremental run applies 000, 001, 002, 003 on blank staging DB.
  const firstRun = await runStagingMigration({
    args: [],
    env: stagingEnv(),
    protectedFiles: protectedFilesFixture,
    now: () => { clock += 50; return clock; },
    mysqlLib: { createConnection: async () => conn }
  });

  assert.equal(firstRun.result, 'PASS');
  assert.equal(firstRun.ddlExecuted, true);
  assert.deepEqual(firstRun.skippedAlreadyApplied, []);
  assert.deepEqual(firstRun.applied.map(r => r.version), ['000', '001', '002', '003']);
  assert.equal(firstRun.schemaVerified, true);
  assert.equal(firstRun.verifiedTables.length, 8);

  // Verify schema_migrations rows recorded version, filename, checksum, status, execution_ms, started_at, executed_at.
  for (const m of migrations) {
    const row = conn.state().migrations.get(m.version);
    assert.equal(row.filename, m.filename);
    assert.equal(row.checksum, m.checksum);
    assert.equal(row.status, 'APPLIED');
    assert.equal(row.statements_applied, m.statementsTotal);
    assert.ok(row.executed_at > row.started_at);
  }
  assert.equal(conn.state().getLock(), null);

  // Re-running on an already-migrated POPULATED staging database skips all applied files and runs 0 DDL!
  const connPopulated = createRealisticTiDbMock({
    initialTables: ['users', 'verification_otps', 'auth_sessions', 'matches', 'user_blocks', 'user_reports', 'student_profiles', 'schema_migrations', 'schema_migration_lock'],
    populatedTables: ['users', 'auth_sessions', 'matches'],
    initialMigrations: [...conn.state().migrations.values()]
  });
  const secondRun = await runStagingMigration({
    args: [],
    env: stagingEnv(),
    protectedFiles: protectedFilesFixture,
    mysqlLib: { createConnection: async () => connPopulated }
  });
  assert.equal(secondRun.result, 'PASS');
  assert.equal(secondRun.ddlExecuted, false);
  assert.deepEqual(secondRun.skippedAlreadyApplied, ['000', '001', '002', '003']);
  assert.deepEqual(secondRun.applied, []);
  assert.equal(secondRun.schemaVerified, true);

  // --verify-only confirms schema + history cleanly with 0 DDL and 0 DML writes.
  const connVerifyOnly = createRealisticTiDbMock({
    initialTables: ['users', 'verification_otps', 'auth_sessions', 'matches', 'user_blocks', 'user_reports', 'student_profiles', 'schema_migrations', 'schema_migration_lock'],
    populatedTables: ['users', 'auth_sessions', 'matches'],
    initialMigrations: [...connPopulated.state().migrations.values()]
  });
  const verifyRes = await runStagingMigration({
    args: ['--verify-only'],
    env: stagingEnv(),
    protectedFiles: protectedFilesFixture,
    mysqlLib: { createConnection: async () => connVerifyOnly }
  });
  assert.equal(verifyRes.mode, 'verify-only');
  assert.equal(verifyRes.ddlExecuted, false);
  assert.equal(verifyRes.schemaVerified, true);
  assert.equal(connVerifyOnly.state().getDmlWrites(), 0);
});

test('Checksum mismatch, filename mismatch, and disk-missing migrations fail closed before executing DDL', async () => {
  const migrations = loadMigrationFiles();
  const tamperedHistory = [{
    version: '000',
    filename: migrations[0].filename,
    checksum: 'f'.repeat(64),
    status: 'APPLIED',
    statements_total: migrations[0].statementsTotal,
    statements_applied: migrations[0].statementsTotal,
    execution_ms: 10,
    started_at: 100,
    executed_at: 110,
    last_error_code: null
  }];

  const connTampered = createRealisticTiDbMock({
    initialTables: ['users', 'verification_otps', 'schema_migrations', 'schema_migration_lock'],
    initialMigrations: tamperedHistory
  });
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connTampered }
    }),
    { code: 'MIGRATION_CHECKSUM_MISMATCH' }
  );
  // Zero application DDL executed for subsequent 001/002!
  assert.equal(connTampered.state().ddlStatementsExecuted.filter(s => s.includes('auth_sessions')).length, 0);

  // Renamed historical file fails closed even if SQL contents were identical.
  const renamedHistory = [{ ...tamperedHistory[0], checksum: migrations[0].checksum, filename: '000_renamed.sql' }];
  const connRenamed = createRealisticTiDbMock({
    initialTables: ['users', 'verification_otps', 'schema_migrations', 'schema_migration_lock'],
    initialMigrations: renamedHistory
  });
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connRenamed }
    }),
    { code: 'MIGRATION_FILENAME_MISMATCH' }
  );

  // Tracked DB migration missing on disk fails closed.
  const missingOnDisk = [{ ...tamperedHistory[0], version: '099', filename: '099_future.sql', checksum: 'a'.repeat(64) }];
  const connMissingDisk = createRealisticTiDbMock({
    initialTables: ['users', 'verification_otps', 'schema_migrations', 'schema_migration_lock'],
    initialMigrations: missingOnDisk
  });
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connMissingDisk }
    }),
    { code: 'MIGRATION_MISSING_FROM_DISK' }
  );
});

test('Isolated staging credential file outside repo succeeds while .env, in-repo, or conflicting files fail closed', () => {
  const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-staging-creds-'));
  try {
    const validFile = path.join(isolatedDir, 'staging-ddl.cfg');
    fs.writeFileSync(validFile, [
      'CHATZY_MIGRATION_DB_HOST=gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
      'CHATZY_MIGRATION_DB_PORT=4000',
      'CHATZY_MIGRATION_DB_USER=stagingPrefix77.staging_ddl',
      'CHATZY_MIGRATION_DB_PASSWORD=isolated-file-secret-123',
      'CHATZY_MIGRATION_DB_NAME=chatzy',
      'CHATZY_MIGRATION_DB_SSL=true'
    ].join('\n'));

    const resolved = resolveStagingMigrationConfig({
      env: {
        CHATZY_MIGRATION_TARGET_ENV: 'staging',
        CHATZY_MIGRATION_CONFIRM_HOST: 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
        CHATZY_MIGRATION_TENANT_PREFIX: 'stagingPrefix77',
        CHATZY_STAGING_MIGRATION_ENV_FILE: validFile
      },
      protectedFiles: protectedFilesFixture
    });
    assert.equal(resolved.source, 'staging_env_file');
    assert.equal(resolved.db.user, 'stagingPrefix77.staging_ddl');

    // Rejects dotfile inside/outside repo, files inside repo, disposable-named files, and inline mixing.
    const badDotfile = path.join(isolatedDir, '.env.staging');
    fs.writeFileSync(badDotfile, 'CHATZY_MIGRATION_DB_HOST=x\n');
    assert.throws(
      () => resolveStagingMigrationConfig({
        env: { CHATZY_MIGRATION_TARGET_ENV: 'staging', CHATZY_MIGRATION_CONFIRM_HOST: 'x', CHATZY_STAGING_MIGRATION_ENV_FILE: badDotfile },
        protectedFiles: protectedFilesFixture
      }),
      { code: 'MIGRATION_DOTENV_FORBIDDEN' }
    );
    assert.throws(
      () => resolveStagingMigrationConfig({
        env: {
          CHATZY_MIGRATION_TARGET_ENV: 'staging',
          CHATZY_MIGRATION_CONFIRM_HOST: 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
          CHATZY_STAGING_MIGRATION_ENV_FILE: path.join(backendDir, 'staging-ddl.cfg')
        },
        protectedFiles: protectedFilesFixture
      }),
      { code: 'MIGRATION_DOTENV_FORBIDDEN' }
    );
    const badDispName = path.join(isolatedDir, 'step17b-staging.cfg');
    fs.writeFileSync(badDispName, 'CHATZY_MIGRATION_DB_HOST=x\n');
    assert.throws(
      () => resolveStagingMigrationConfig({
        env: { CHATZY_MIGRATION_TARGET_ENV: 'staging', CHATZY_MIGRATION_CONFIRM_HOST: 'x', CHATZY_STAGING_MIGRATION_ENV_FILE: badDispName },
        protectedFiles: protectedFilesFixture
      }),
      { code: 'MIGRATION_DISPOSABLE_CREDENTIALS_FORBIDDEN' }
    );
    assert.throws(
      () => resolveStagingMigrationConfig({
        env: {
          CHATZY_MIGRATION_TARGET_ENV: 'staging',
          CHATZY_MIGRATION_CONFIRM_HOST: 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
          CHATZY_MIGRATION_DB_HOST: 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
          CHATZY_STAGING_MIGRATION_ENV_FILE: validFile
        },
        protectedFiles: protectedFilesFixture
      }),
      { code: 'MIGRATION_CONFIG_CONFLICT' }
    );
  } finally {
    fs.rmSync(isolatedDir, { recursive: true, force: true });
  }
});

test('Interrupted mid-migration TiDB DDL partial failure leaves FAILED progress, blocks normal runs, and recovers via --reconcile-version', async () => {
  const connInterrupted = createRealisticTiDbMock({
    initialTables: [],
    failStatementSubstring: 'CREATE TABLE IF NOT EXISTS user_reports'
  });

  // Statement 1 (matches) and 2 (user_blocks) apply, statement 3 (user_reports) fails mid-002.
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connInterrupted }
    }),
    { code: 'ER_UNKNOWN_ERROR' }
  );

  const row002 = connInterrupted.state().migrations.get('002');
  assert.equal(row002.status, 'FAILED');
  assert.equal(row002.statements_applied, 2);
  assert.equal(row002.statements_total, 3);
  assert.equal(row002.last_error_code, 'ER_UNKNOWN_ERROR');
  assert.equal(connInterrupted.state().tables.has('matches'), true);
  assert.equal(connInterrupted.state().tables.has('user_reports'), false);
  // Lock was released cleanly in finally even on DDL failure!
  assert.equal(connInterrupted.state().getLock(), null);

  // Subsequent normal apply blocks with MIGRATION_INCOMPLETE_RECOVERY_REQUIRED and clear instructions.
  const connFollowup = createRealisticTiDbMock({
    initialTables: [...connInterrupted.state().tables],
    initialMigrations: [...connInterrupted.state().migrations.values()]
  });
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connFollowup }
    }),
    err => err.code === 'MIGRATION_INCOMPLETE_RECOVERY_REQUIRED' &&
      Array.isArray(err.details) &&
      err.details[0].statementsApplied === 2 &&
      err.details[0].ddlIsNotTransactionallyReversible === true
  );

  // Reconciling resolved version 002 completes idempotently and verifies full schema!
  const connReconcile = createRealisticTiDbMock({
    initialTables: [...connFollowup.state().tables],
    initialMigrations: [...connFollowup.state().migrations.values()]
  });
  const reconcileRes = await runStagingMigration({
    args: ['--reconcile-version=002'],
    env: stagingEnv(),
    protectedFiles: protectedFilesFixture,
    mysqlLib: { createConnection: async () => connReconcile }
  });
  assert.equal(reconcileRes.result, 'PASS');
  assert.equal(reconcileRes.applied[0].version, '002');
  assert.equal(reconcileRes.applied[0].reconciled, true);
  assert.equal(reconcileRes.schemaVerified, true);
  assert.equal(connReconcile.state().migrations.get('002').status, 'APPLIED');

  // Cannot reconcile a version that is already APPLIED.
  const connReconcileApplied = createRealisticTiDbMock({
    initialTables: [...connReconcile.state().tables],
    initialMigrations: [...connReconcile.state().migrations.values()]
  });
  await assert.rejects(
    runStagingMigration({
      args: ['--reconcile-version=002'],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connReconcileApplied }
    }),
    { code: 'MIGRATION_VERSION_ALREADY_APPLIED' }
  );

  // Stale RUNNING row left by hard crash (before FAILED mark) also blocks apply and recovers via --reconcile-version.
  const migrations = loadMigrationFiles();
  const crashedRow = {
    version: '002',
    filename: migrations[2].filename,
    checksum: migrations[2].checksum,
    status: 'RUNNING',
    statements_total: 3,
    statements_applied: 1,
    execution_ms: null,
    started_at: 100,
    executed_at: null,
    last_error_code: null
  };
  const connHardCrash = createRealisticTiDbMock({
    initialTables: ['users', 'verification_otps', 'auth_sessions', 'matches', 'schema_migrations', 'schema_migration_lock'],
    initialMigrations: [
      { version: '000', filename: migrations[0].filename, checksum: migrations[0].checksum, status: 'APPLIED', statements_total: 2, statements_applied: 2, execution_ms: 10, started_at: 10, executed_at: 20, last_error_code: null },
      { version: '001', filename: migrations[1].filename, checksum: migrations[1].checksum, status: 'APPLIED', statements_total: 1, statements_applied: 1, execution_ms: 10, started_at: 30, executed_at: 40, last_error_code: null },
      crashedRow
    ]
  });
  await assert.rejects(
    runStagingMigration({ args: [], env: stagingEnv(), protectedFiles: protectedFilesFixture, mysqlLib: { createConnection: async () => connHardCrash } }),
    { code: 'MIGRATION_INCOMPLETE_RECOVERY_REQUIRED' }
  );
  const connRecoverCrash = createRealisticTiDbMock({
    initialTables: [...connHardCrash.state().tables],
    initialMigrations: [...connHardCrash.state().migrations.values()]
  });
  const recoveredCrash = await runStagingMigration({
    args: ['--reconcile-version=002'],
    env: stagingEnv(),
    protectedFiles: protectedFilesFixture,
    mysqlLib: { createConnection: async () => connRecoverCrash }
  });
  assert.equal(recoveredCrash.result, 'PASS');
  assert.equal(connRecoverCrash.state().migrations.get('002').status, 'APPLIED');
});

test('TiDB concurrency lock prevents overlapping migration execution via GET_LOCK and lease row', async () => {
  const connAdvisoryBusy = createRealisticTiDbMock({ advisoryLockResult: 0 });
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connAdvisoryBusy }
    }),
    { code: 'MIGRATION_LOCK_BUSY' }
  );
  assert.equal(connAdvisoryBusy.state().migrations.size, 0);

  const nowTs = 1700000000000;
  const connActiveLease = createRealisticTiDbMock({
    initialTables: ['schema_migrations', 'schema_migration_lock'],
    initialLock: { lock_name: 'chatzy:staging:schema_migrations', owner_token: 'other-owner', acquired_at: nowTs - 1000, lease_expires_at: nowTs + 600000 }
  });
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      now: () => nowTs,
      mysqlLib: { createConnection: async () => connActiveLease }
    }),
    { code: 'MIGRATION_LOCK_BUSY' }
  );

  // Stale expired lease row can be reclaimed when advisory lock is free; lost lock mid-run fails closed.
  const connLostLease = createRealisticTiDbMock({
    initialTables: ['schema_migrations', 'schema_migration_lock'],
    initialLock: { lock_name: 'chatzy:staging:schema_migrations', owner_token: 'dead-owner', acquired_at: 100, lease_expires_at: 200 },
    loseLeaseOnRefresh: true
  });
  await assert.rejects(
    runStagingMigration({
      args: [],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      now: () => nowTs,
      mysqlLib: { createConnection: async () => connLostLease }
    }),
    { code: 'MIGRATION_LOCK_LOST' }
  );
});

test('Dry-run executes zero DDL or DML writes, detects schema drift cleanly, and never leaks credentials', async () => {
  const connBlank = createRealisticTiDbMock({ initialTables: [] });
  const logs = [];
  const origInfo = console.info;
  const origErr = console.error;
  console.info = msg => logs.push(msg);
  console.error = msg => logs.push(msg);
  try {
    const dryRes = await runStagingMigration({
      args: ['--dry-run'],
      env: stagingEnv(),
      protectedFiles: protectedFilesFixture,
      mysqlLib: { createConnection: async () => connBlank }
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.ddlExecuted, false);
    assert.equal(dryRes.dmlWrites, 0);
    assert.deepEqual(dryRes.pending.map(m => m.version), ['000', '001', '002', '003']);
    assert.equal(dryRes.schemaVerification.status, 'DEFERRED_PENDING_MIGRATIONS');
    assert.equal(connBlank.state().ddlStatementsExecuted.length, 0);
    assert.equal(connBlank.state().tables.has('schema_migrations'), false);

    // Schema drift detected post-migration fails closed cleanly.
    const connDrift = createRealisticTiDbMock({
      initialTables: [],
      driftMatchColumn: true
    });
    await assert.rejects(
      runStagingMigration({
        args: [],
        env: stagingEnv(),
        protectedFiles: protectedFilesFixture,
        mysqlLib: { createConnection: async () => connDrift }
      }),
      { code: 'MIGRATION_COLUMN_CONFLICT' }
    );

    // Confirm TLS rejection & CLI error parsing fail closed without exposing secrets in logs.
    const connNoTls = createRealisticTiDbMock({ tlsAuthorized: false });
    await assert.rejects(
      runStagingMigration({
        args: [],
        env: stagingEnv(),
        protectedFiles: protectedFilesFixture,
        mysqlLib: { createConnection: async () => connNoTls }
      }),
      { code: 'MIGRATION_TLS_NOT_VERIFIED' }
    );

    assert.throws(() => parseMigrationCliArgs(['--dry-run', '--verify-only']), { code: 'INVALID_MIGRATION_OPTION' });
    assert.throws(() => parseMigrationCliArgs(['--unknown-flag']), { code: 'INVALID_MIGRATION_OPTION' });

    const serializedLogs = logs.join('\n');
    assert.equal(serializedLogs.includes('isolated-staging-ddl-secret-999'), false);
    assert.equal(serializedLogs.includes('protected-dev-password-xyz'), false);
    assert.equal(serializedLogs.includes('stagingPrefix77'), false);
    assert.equal(serializedLogs.includes('gateway01.ap-southeast-1'), false);
    assert.ok(SCHEMA_MIGRATIONS_DDL.includes('CREATE TABLE IF NOT EXISTS schema_migrations'));
  } finally {
    console.info = origInfo;
    console.error = origErr;
  }
});

test('Real CLI subprocess fails closed on missing confirmation or production target without leaking secrets', () => {
  const scriptPath = path.join(backendDir, 'scripts', 'migrate-staging.js');
  const prodRun = spawnSync(process.execPath, [scriptPath, '--dry-run'], {
    env: {
      PATH: process.env.PATH || '',
      CHATZY_MIGRATION_TARGET_ENV: 'production',
      CHATZY_MIGRATION_DB_PASSWORD: 'super-secret-prod-password'
    },
    encoding: 'utf8'
  });
  assert.equal(prodRun.status, 1);
  const prodOut = `${prodRun.stdout}\n${prodRun.stderr}`;
  assert.equal(prodOut.includes('MIGRATION_PRODUCTION_FORBIDDEN'), true);
  assert.equal(prodOut.includes('super-secret-prod-password'), false);

  const missingRun = spawnSync(process.execPath, [scriptPath], {
    env: {
      PATH: process.env.PATH || '',
      CHATZY_MIGRATION_DB_PASSWORD: 'super-secret-missing-password'
    },
    encoding: 'utf8'
  });
  assert.equal(missingRun.status, 1);
  const missingOut = `${missingRun.stdout}\n${missingRun.stderr}`;
  assert.equal(missingOut.includes('MIGRATION_STAGING_CONFIRMATION_REQUIRED'), true);
  assert.equal(missingOut.includes('super-secret-missing-password'), false);
});
