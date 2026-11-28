// Explicit, single-attempt test diagnostic. Never imported by application startup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MatchmakingRepository } from '../../src/matchmaking/repository.js';
import { FoundationError } from '../../src/matchmaking/validation.js';
import { assertNoFixtureRecovery } from '../../src/matchmaking/database-preflight.js';
import { driverDiagnostic } from '../helpers/foundation-tracker.js';
import { DiagnosticError, DiagnosticControl, newScope, buildPlan, createRecovery, schemaFingerprint, dataFingerprint, assertUnused, safePlan, boundedBlockPlan, startRuntimeObservation } from '../helpers/latency-diagnostic.js';

const stop = code => { throw new DiagnosticError(code); };
export function validateConfiguration(config) {
  if (config.nodeEnv !== 'development' || config.matchmaking.enabled || config.db.database !== 'chatzy' || !config.db.ssl?.rejectUnauthorized || !config.db.ssl?.verifyIdentity || !config.db.ssl?.minVersion || !config.db.host || !config.db.user || !config.db.password) stop('DIAG_CONFIGURATION_INVALID');
}

export async function runControlledDiagnostic({ pool, scope, plan, control, recovery, directory }) {
  control.claimAttempt();
  const result = { status: 'STOPPED', poolLimit: 8, applicationBudgetMs: 3000, limits: { statements: 30, workloadMs: 60000, totalMs: 90000, workers: 1, observers: 0 }, estimatedPlans: {}, probes: [], serverMetrics: { available: false, rows: [] }, fingerprintsVerified: false, manifestRemoved: false };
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
    mainLease = await acquire(false);
    const [[identity]] = await send(mainLease, 'identity');
    if (identity.database_name !== 'chatzy' || !/TiDB/i.test(identity.engine_version || '')) stop('DIAG_TARGET_INVALID');
    serverId = identity.connection_id; serverStart = new Date(identity.server_time);
    result.database = 'chatzy'; result.engineVersion = /^[0-9A-Za-z._-]{1,100}$/.test(identity.engine_version) ? identity.engine_version : 'TiDB';
    const [mode] = await send(mainLease, 'mode');
    if (mode[0]?.Value !== 'pessimistic') stop('DIAG_MODE_INVALID');
    beforeSchema = await schemaFingerprint((await send(mainLease, 'schema_before'))[0]);
    beforeData = dataFingerprint((await send(mainLease, 'data_before'))[0]);
    assertUnused((await send(mainLease, 'scope_before'))[0]);
    result.preflight = { schema: 'PASS', unusedScope: true, recoveryRegisteredBeforeExecution: true, beforeSchema, beforeData };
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
    result.error = error instanceof DiagnosticError ? { code: error.code } : error instanceof FoundationError ? { code: error.code } : driverDiagnostic(error);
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
    const evidencePath = path.join(directory, 'evidence.json');
    await fs.promises.writeFile(evidencePath, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
    await fs.promises.writeFile(path.join(directory, 'settlement.json'), JSON.stringify({ status: result.status, settlementVerified: !result.settlementError && !control.lease && !control.pending && !control.acquiring, fingerprintsVerified: result.fingerprintsVerified, elapsedMs: result.elapsedMs, manifestRemovalAfterThisWrite: result.fingerprintsVerified && !result.settlementError }), { flag: 'wx', mode: 0o600 });
    if (result.fingerprintsVerified && !result.settlementError) { recovery.complete(control, true); result.manifestRemoved = true; }
    result.evidencePath = evidencePath;
  }
  return result;
}

async function main() {
  if (process.env.CHATZY_LATENCY_DIAGNOSTIC !== '1') stop('DIAG_EXPLICIT_OPT_IN_REQUIRED');
  const { config } = await import('../../src/config.js'); validateConfiguration(config); assertNoFixtureRecovery();
  const directory = process.argv[2];
  if (!directory || !fs.realpathSync(directory).startsWith(fs.realpathSync(os.tmpdir()) + path.sep)) stop('DIAG_RECOVERY_PATH');
  const scope = newScope(), plan = buildPlan(scope), recovery = createRecovery(directory, scope, plan);
  const mysql = (await import('mysql2/promise')).default;
  const pool = mysql.createPool({ ...config.db, connectionLimit: 8, connectTimeout: 30000, timezone: 'Z' });
  const control = new DiagnosticControl(plan);
  const result = await runControlledDiagnostic({ pool, scope, plan, control, recovery, directory });
  console.info(JSON.stringify({ status: result.status, sqlStatements: result.diagnostic.sqlStatements, physicalConnections: result.diagnostic.physicalConnections, probes: result.probes.length, fingerprintsVerified: result.fingerprintsVerified, manifestRemoved: result.manifestRemoved, evidencePath: result.evidencePath }));
  if (result.status !== 'PASS' || !result.manifestRemoved) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(error => {
  console.error(JSON.stringify({ status: 'STOPPED', error: error instanceof DiagnosticError ? error.code : 'DIAG_OPERATION_FAILED', recoveryRequired: true })); process.exitCode = 1;
});
