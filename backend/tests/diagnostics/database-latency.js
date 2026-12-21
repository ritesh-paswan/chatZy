// Explicit, single-attempt test diagnostic. Never imported by application startup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { MatchmakingRepository } from '../../src/matchmaking/repository.js';
import { FoundationError } from '../../src/matchmaking/validation.js';
import { assertNoFixtureRecovery } from '../../src/matchmaking/database-preflight.js';
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof, applySanitizedProcessEnv, toMysqlConnectionOptions, TestDbEnvError } from '../../src/test-db-env.js';
import { driverDiagnostic } from '../helpers/foundation-tracker.js';
import { DiagnosticError, DiagnosticControl, newScope, buildPlan, createRecovery, schemaFingerprint, dataFingerprint, PRECHECK_SQL, assertEmptyDatabase, assertUnused, safePlan, boundedBlockPlan, startRuntimeObservation } from '../helpers/latency-diagnostic.js';

const SAFE_PRE_LOCK_CODES = new Set([
  'TEST_DB_TARGET_UNVERIFIED',
  'TEST_DB_TARGET_MISMATCH',
  'DIAG_TLS_NOT_VERIFIED',
  'DIAG_TARGET_INVALID',
  'DIAG_MODE_INVALID',
  'DIAG_SCHEMA_INVALID',
  'DIAG_DATABASE_NOT_EMPTY',
  'DIAG_SCOPE_OVERLAP',
  'DIAG_BLOCK_PLAN_NOT_BOUNDED',
  'DIAG_SQL_NOT_APPROVED',
  'DIAG_BASELINE_INVALID',
  'DIAG_CONFIGURATION_INVALID'
]);

const stop = code => { throw new DiagnosticError(code); };

/**
 * Validates required non-database configuration explicitly prior to importing `config.js`
 * or opening any database pool, never exposing secret values in errors.
 */
export function validateRequiredNonDbEnv(env = process.env) {
  const nodeEnv = String(env.NODE_ENV ?? 'development').trim();
  if (nodeEnv !== 'development') stop('DIAG_CONFIGURATION_INVALID');
  if (String(env.MATCHMAKING_ENABLED ?? 'false').trim() !== 'false') stop('DIAG_CONFIGURATION_INVALID');
  const host = String(env.HOST || '').trim() || '127.0.0.1';
  if (!isIP(host) || host !== '127.0.0.1') stop('DIAG_CONFIGURATION_INVALID');
  const jwtSecret = String(env.JWT_SECRET || '').trim();
  const otpHmacKey = String(env.OTP_HMAC_KEY || '').trim();
  if (jwtSecret.length < 32 || otpHmacKey.length < 32 || jwtSecret === otpHmacKey) stop('DIAG_CONFIGURATION_INVALID');
  const webOrigins = String(env.WEB_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean);
  const collegeDomains = String(env.ALLOWED_COLLEGE_DOMAINS || '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
  if (!webOrigins.length || !collegeDomains.length) stop('DIAG_CONFIGURATION_INVALID');
  const proxyHops = Number(env.TRUST_PROXY_HOPS || 0);
  if (!Number.isInteger(proxyHops) || proxyHops < 0 || proxyHops > 10) stop('DIAG_CONFIGURATION_INVALID');
  const sameSite = String(env.COOKIE_SAMESITE || 'lax').trim().toLowerCase();
  if (!['lax', 'strict'].includes(sameSite)) stop('DIAG_CONFIGURATION_INVALID');
}

export function validateConfiguration(config) {
  if (config.nodeEnv !== 'development' || config.matchmaking.enabled || config.db.database !== 'chatzy' || !config.db.ssl?.rejectUnauthorized || !config.db.ssl?.verifyIdentity || !config.db.ssl?.minVersion || !config.db.host || !config.db.user || !config.db.password) stop('DIAG_CONFIGURATION_INVALID');
}

export async function runControlledDiagnostic({ pool, scope, plan, control, recovery, directory, targetProof }) {
  control.claimAttempt();
  const result = { status: 'STOPPED', poolLimit: 8, applicationBudgetMs: 3000, limits: { statements: 30, workloadMs: 60000, totalMs: 90000, workers: 1, observers: 0 }, estimatedPlans: {}, probes: [], serverMetrics: { available: false, rows: [] }, fingerprintsVerified: false, manifestRemoved: false, manifestArchived: false, manifestDisposition: 'RETAINED_ACTIVE_RECOVERY', outcomeDisposition: 'UNCERTAIN_TRANSACTION_OR_STATE' };
  const observeEnd = startRuntimeObservation(control);
  let mainLease, beforeSchema, beforeData, serverId, serverStart, txLease, probeNumber = 0, probeDeadlineTimer;
  const destroyTransport = () => {
    control.stop('DIAG_ATTEMPT_DEADLINE');
    const core = control.lease?.raw.connection;
    if (core?.stream && !core.stream.destroyed) core.stream.destroy(Object.assign(new Error('Diagnostic deadline reached.'), { code: 'ETIMEDOUT' }));
  };
  const workloadTimer = setTimeout(() => control.stop('DIAG_WORKLOAD_DEADLINE'), Math.max(1, 60000 - control.offset()));
  const totalTimer = setTimeout(destroyTransport, Math.max(1, 90000 - control.offset()));
  const acquire = async cleanup => {
    const lease = await control.acquire(pool, { cleanup });
    const stream = lease.raw.connection?.stream;
    if (!stream?.encrypted || !stream.authorized) stop('DIAG_TLS_NOT_VERIFIED');
    result.tlsProtocol ||= stream.getProtocol();
    return lease;
  };
  const send = (lease, label, overrideValues) => {
    const entry = plan[label];
    const left = (entry.cleanup ? 90000 : 60000) - control.offset();
    if (left <= 0) stop('DIAG_WORKLOAD_STOPPED');
    return control.sql(lease, label, { sql: entry.sql, timeout: Math.max(1, Math.min(3000, Math.ceil(left))) }, overrideValues || entry.values);
  };
  const guardedPool = { getConnection: async () => {
    txLease = await acquire(false);
    const labelOf = input => {
      const text = typeof input === 'string' ? input : input.sql;
      const tail = text === 'BEGIN PESSIMISTIC' ? 'begin' : text === 'ROLLBACK' ? 'rollback' : text === plan.probe1_read.sql ? 'read' : null;
      if (!tail) stop('DIAG_SQL_NOT_APPROVED');
      return 'probe' + probeNumber + '_' + tail;
    };
    const query = (input, values = []) => {
      const label = labelOf(input);
      if (label.endsWith('_begin')) probeDeadlineTimer = setTimeout(() => control.stop('DIAG_PROBE_DEADLINE'), typeof input === 'string' ? 3000 : input.timeout);
      if (label.endsWith('_rollback')) clearTimeout(probeDeadlineTimer);
      return control.sql(txLease, label, input, values);
    };
    return {
      query, execute: query,
      release: () => control.release(txLease),
      destroy: () => {
        const lease = txLease;
        lease.raw.destroy();
        // Destruction is not an acknowledged server rollback. Preserve the lease
        // and recovery marker if the transaction or driver settlement is unknown.
        lease.disposalRequested = true;
      }
    };
  } };
  const repository = new MatchmakingRepository({ pool: guardedPool, deploymentId: scope.deployment, serverEpoch: scope.runId, collegeDomains: ['diagnostic.test'] });
  try {
    assertApprovedDisposableTargetProof(targetProof);
    if (plan.empty_before?.sql !== PRECHECK_SQL) stop('DIAG_SQL_NOT_APPROVED');
    mainLease = await acquire(false);
    const [[identity]] = await send(mainLease, 'identity');
    if (identity.database_name !== 'chatzy' || !/TiDB/i.test(identity.engine_version || '')) stop('DIAG_TARGET_INVALID');
    serverId = identity.connection_id; serverStart = new Date(identity.server_time);
    result.database = 'chatzy'; result.engineVersion = /^[0-9A-Za-z._-]{1,100}$/.test(identity.engine_version) ? identity.engine_version : 'TiDB';
    const [mode] = await send(mainLease, 'mode');
    if (mode[0]?.Value !== 'pessimistic') stop('DIAG_MODE_INVALID');
    beforeSchema = await schemaFingerprint((await send(mainLease, 'schema_before'))[0]);
    const emptyCheck = assertEmptyDatabase((await send(mainLease, 'empty_before'))[0]);
    beforeData = dataFingerprint((await send(mainLease, 'data_before'))[0]);
    assertUnused((await send(mainLease, 'scope_before'))[0]);
    result.preflight = {
      schema: 'PASS',
      emptyPrecheck: { verifiedEmpty: emptyCheck.ok },
      targetApproved: true,
      unusedScope: true,
      recoveryRegisteredBeforeExecution: true,
      toctouWindow: 'non-locking read sequence immediately preceding LIMIT 10001 data_before snapshot; concurrent external writers are prohibited',
      beforeSchema,
      beforeData
    };
    if ((await send(mainLease, 'baseline1'))[0][0]?.ok !== 1) stop('DIAG_BASELINE_INVALID');
    for (const label of Object.keys(plan).filter(name => name.startsWith('plan_'))) result.estimatedPlans[label] = safePlan((await send(mainLease, label))[0], scope);
    if (!boundedBlockPlan(result.estimatedPlans.plan_block)) stop('DIAG_BLOCK_PLAN_NOT_BOUNDED');
    if ((await send(mainLease, 'baseline2'))[0][0]?.ok !== 1) stop('DIAG_BASELINE_INVALID');
    control.release(mainLease); mainLease = null;
    for (const n of [1, 2]) {
      probeNumber = n; const marker = new FoundationError('DIAGNOSTIC_ROLLBACK', 503); const startMs = control.offset();
      try {
        await repository.withDeadline({ timeoutMs: 3000 }, () => repository.transaction('background', { kind: 'read-only-diagnostic' }, async tx => {
          const rows = await tx.q(plan.probe1_read.sql, plan.probe1_read.values);
          if (rows.length) { control.stop('DIAG_SCOPE_OVERLAP'); stop('DIAG_SCOPE_OVERLAP'); }
          if (control.stopped) stop('DIAG_PROBE_DEADLINE');
          throw marker; // Uses the production rollback/disposal path.
        }));
        stop('DIAG_ROLLBACK_UNCONFIRMED');
      } catch (error) { if (error !== marker) throw error; }
      finally { clearTimeout(probeDeadlineTimer); }
      control.assertSettled();
      result.probes.push({ probe: n, connection: txLease.alias, startMs, endMs: control.offset(), settlement: control.transaction, unexpectedRows: 0 });
    }
    mainLease = await acquire(false);
    if (beforeSchema.slowQueryMetricsAvailable) {
      result.serverMetrics.available = true;
      const end = new Date(serverStart.getTime() + control.offset() + 5000);
      const rows = (await send(mainLease, 'metrics', [serverId, new Date(serverStart.getTime() - 1000), end]))[0];
      if (rows.length > 8) stop('DIAG_METRIC_BOUND');
      result.serverMetrics.rows = rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value === null ? null : Number(value)])));
    } else result.serverMetrics.reason = 'Required SLOW_QUERY columns unavailable; no observer or privilege/configuration changes.';
    result.status = 'PASS';
  } catch (error) {
    control.stop('DIAG_STOPPED');
    result.error = (error instanceof DiagnosticError || error instanceof FoundationError || error instanceof TestDbEnvError)
      ? { code: error.code }
      : driverDiagnostic(error);
  } finally {
    clearTimeout(probeDeadlineTimer);
    try {
      if (!control.pending && ['NONE', 'ROLLED_BACK'].includes(control.transaction)) {
        if (!mainLease && control.lease) mainLease = control.lease;
        if (!mainLease && beforeSchema && beforeData) mainLease = await acquire(true);
        if (mainLease && beforeSchema && beforeData) {
          assertUnused((await send(mainLease, 'scope_after'))[0]);
          const afterData = dataFingerprint((await send(mainLease, 'data_after'))[0]);
          const afterSchema = await schemaFingerprint((await send(mainLease, 'schema_after'))[0]);
          result.preservation = { afterSchema, afterData, unusedScope: true };
          result.fingerprintsVerified = beforeSchema.sha256 === afterSchema.sha256 && JSON.stringify(beforeData) === JSON.stringify(afterData);
          if (!result.fingerprintsVerified) stop('DIAG_FINGERPRINT_CHANGED');
        }
        if (mainLease) { control.release(mainLease); mainLease = null; }
      }
      control.assertSettled();
    } catch (error) { result.status = 'STOPPED'; result.settlementError = error instanceof DiagnosticError ? error.code : 'DIAG_SETTLEMENT_REQUIRED'; }
    if (control.lease || control.pending || control.acquiring) result.status = 'STOPPED';
    // Only close the pool after workers/leases have settled. Otherwise preserve
    // ownership instead of treating the attempt deadline as remote cancellation.
    if (!control.lease && !control.pending && !control.acquiring) await pool.end();
    clearTimeout(workloadTimer); clearTimeout(totalTimer);
    result.runtime = observeEnd(); result.diagnostic = control.diagnostics(); result.elapsedMs = control.offset();
    const errorCode = result.error?.code || null;
    if (result.fingerprintsVerified && !result.settlementError) {
      result.outcomeDisposition = result.status === 'PASS' ? 'PASS_VERIFIED' : 'STOPPED_VERIFIED_PRESERVATION';
      result.manifestDisposition = 'CLEARED_VERIFIED';
    } else if (!control.probeStarted && !result.settlementError && control.isSettled() && SAFE_PRE_LOCK_CODES.has(errorCode)) {
      result.outcomeDisposition = 'SAFE_PRE_LOCK_ABORT';
      result.manifestDisposition = 'ARCHIVED_SAFE_PRE_LOCK';
    } else {
      result.outcomeDisposition = 'UNCERTAIN_TRANSACTION_OR_STATE';
      result.manifestDisposition = 'RETAINED_ACTIVE_RECOVERY';
    }
    const evidencePath = path.join(directory, 'evidence.json');
    await fs.promises.writeFile(evidencePath, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
    await fs.promises.writeFile(path.join(directory, 'settlement.json'), JSON.stringify({
      status: result.status,
      outcomeDisposition: result.outcomeDisposition,
      manifestDisposition: result.manifestDisposition,
      settlementVerified: !result.settlementError && control.isSettled(),
      fingerprintsVerified: result.fingerprintsVerified,
      elapsedMs: result.elapsedMs,
      manifestRemovalAfterThisWrite: result.fingerprintsVerified && !result.settlementError
    }), { flag: 'wx', mode: 0o600 });
    if (result.fingerprintsVerified && !result.settlementError) {
      recovery.complete(control, true);
      result.manifestRemoved = true;
    } else if (result.outcomeDisposition === 'SAFE_PRE_LOCK_ABORT' && typeof recovery.archiveSafePreLock === 'function') {
      result.archivedManifestPath = recovery.archiveSafePreLock(control, { errorCode });
      result.manifestArchived = true;
    }
    result.evidencePath = evidencePath;
  }
  return result;
}

export async function runLatencyDiagnosticMain({
  argv = process.argv.slice(2),
  env = process.env,
  directoryRoot = os.tmpdir(),
  protectedFiles,
  configLoader = () => import('../../src/config.js'),
  mysqlLoader = () => import('mysql2/promise'),
  runDiagnostic = runControlledDiagnostic,
  assertNoRecovery = assertNoFixtureRecovery
} = {}) {
  let manifestCreated = false;
  try {
    if (env.CHATZY_LATENCY_DIAGNOSTIC !== '1') stop('DIAG_EXPLICIT_OPT_IN_REQUIRED');
    const isolated = resolveIsolatedTestDbConfig({ env, ...(protectedFiles ? { protectedFiles } : {}) });
    assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
    validateRequiredNonDbEnv(env);
    const directory = argv.length === 1 ? argv[0] : '';
    let realDir = '';
    try {
      realDir = directory ? fs.realpathSync(directory) : '';
    } catch {
      stop('DIAG_RECOVERY_PATH');
    }
    if (
      !realDir ||
      !fs.statSync(realDir).isDirectory() ||
      !realDir.startsWith(fs.realpathSync(directoryRoot) + path.sep) ||
      !path.basename(realDir).startsWith('chatzy-latency-diagnosis-')
    ) {
      stop('DIAG_RECOVERY_PATH');
    }
    assertNoRecovery(directoryRoot);
    applySanitizedProcessEnv(env, isolated, {
      CHATZY_DISABLE_DOTENV: '1',
      CHATZY_LATENCY_DIAGNOSTIC: '1',
      MATCHMAKING_ENABLED: 'false',
      SAFETY_ADMIN_USER_IDS: '',
      MATCHMAKING_DEPLOYMENT_ID: '',
      RESEND_API_KEY: '',
      EMAIL_FROM: ''
    });
    const { config } = await configLoader();
    validateConfiguration(config);
    if (config.db.host.trim().toLowerCase() !== isolated.db.host || config.db.user.trim() !== isolated.db.user) stop('DIAG_CONFIGURATION_INVALID');
    const scope = newScope(), plan = buildPlan(scope), recovery = createRecovery(directory, scope, plan);
    manifestCreated = true;
    const mysql = (await mysqlLoader()).default;
    const pool = mysql.createPool(toMysqlConnectionOptions(isolated.db, { connectionLimit: 8, connectTimeout: 30000, timezone: 'Z' }));
    const control = new DiagnosticControl(plan, { cleanupReserve: 3 });
    const result = await runDiagnostic({ pool, scope, plan, control, recovery, directory, targetProof: isolated.targetProof });
    console.info(JSON.stringify({
      status: result.status,
      outcomeDisposition: result.outcomeDisposition,
      manifestDisposition: result.manifestDisposition,
      sqlStatements: result.diagnostic.sqlStatements,
      physicalConnections: result.diagnostic.physicalConnections,
      probes: result.probes.length,
      fingerprintsVerified: result.fingerprintsVerified,
      manifestRemoved: result.manifestRemoved,
      manifestArchived: result.manifestArchived,
      evidencePath: result.evidencePath
    }));
    return result;
  } catch (error) {
    const code = (error instanceof DiagnosticError || error instanceof TestDbEnvError || error instanceof FoundationError)
      ? error.code
      : 'DIAG_OPERATION_FAILED';
    error.diagRecoveryRequired = manifestCreated || code === 'FIXTURE_RECOVERY_REQUIRED';
    throw error;
  }
}

async function main() {
  const result = await runLatencyDiagnosticMain();
  if (result.status !== 'PASS' || !result.manifestRemoved) process.exitCode = 1;
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(error => {
  const code = (error instanceof DiagnosticError || error instanceof TestDbEnvError || error instanceof FoundationError) ? error.code : 'DIAG_OPERATION_FAILED';
  console.error(JSON.stringify({ status: 'STOPPED', error: code, recoveryRequired: Boolean(error?.diagRecoveryRequired) }));
  process.exitCode = 1;
});
