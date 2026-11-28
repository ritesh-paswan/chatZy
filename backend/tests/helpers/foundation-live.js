import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { config } from '../../src/config.js';
import { verifiedConnection, inspectDatabase, assertNoFixtureRecovery } from '../../src/matchmaking/database-preflight.js';
import { MatchmakingRepository } from '../../src/matchmaking/repository.js';
import { FoundationTracker, ObservedAdmission, safeTestError } from './foundation-tracker.js';
import { FoundationError } from '../../src/matchmaking/validation.js';

// Read-only, server-side row hashes; no ordinary row values enter test evidence.
async function databaseFingerprint(connection) {
  const result = {};
  for (const table of ['users', 'verification_otps', 'auth_sessions', 'matches', 'user_blocks', 'user_reports']) {
    const [columns] = await connection.query({ sql: 'SHOW COLUMNS FROM ' + table, timeout: 15000 });
    if (columns.some(c => !/^[a-z_]+$/.test(c.Field))) throw new FoundationError('FIXTURE_SCHEMA_INVALID', 500);
    const fields = columns.map(c => '`' + c.Field + '`').join(',');
    const [rows] = await connection.query({ sql: 'SELECT SHA2(CAST(JSON_ARRAY(' + fields + ') AS CHAR),256) AS digest FROM ' + table + ' LIMIT 10001', timeout: 15000 });
    if (rows.length > 10000) throw new FoundationError('FIXTURE_SNAPSHOT_TOO_LARGE', 503);
    const [[ddl]] = await connection.query({ sql: 'SHOW CREATE TABLE ' + table, timeout: 15000 });
    const hash = value => createHash('sha256').update(value).digest('hex');
    result[table] = { count: rows.length, rowsHash: hash(JSON.stringify(rows.map(r => r.digest).sort())), ddlHash: hash(ddl['Create Table']) };
  }
  return result;
}

export async function foundationLive() {
  if (process.env.CHATZY_FOUNDATION_INTEGRATION !== '1') throw new Error('Explicit foundation fixture opt-in required.');
  assertNoFixtureRecovery();
  const verified = await verifiedConnection(config.db);
  const before = await inspectDatabase(verified.connection);
  if (before.existing.length !== 3) { verified.connection.destroy(); throw new Error('Apply guarded foundation migration first.'); }
  let beforeFingerprint;
  try { beforeFingerprint = await databaseFingerprint(verified.connection); }
  catch (error) { verified.connection.destroy(); throw safeTestError(error); }
  const tlsProtocol = verified.tlsProtocol; verified.connection.destroy();
  const runId = randomUUID(), domain = `foundation-${runId}.test`, scope = randomUUID(), epoch = randomUUID();
  const manifestPath = path.join(os.tmpdir(), `chatzy-foundation-fixtures-${runId}.json`);
  const users = Array.from({ length: 4 }, (_, index) => ({ id: randomUUID(), email: `student${index}@${domain}`, sessionId: randomUUID() }));
  const manifest = { version: 2, database: 'chatzy', runId, domain, deploymentId: scope, users, sessions: users.map(row => ({ id: row.sessionId, userId: row.id })), matches: [], reports: [], blocks: [], reviews: [], operations: [] };
  const save = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  const rawPool = mysql.createPool({ ...config.db, connectionLimit: 8, connectTimeout: 30000 });
  const state = { now: Date.now(), queries: 0, loseCommitReply: false, cleanup: false, started: Date.now() };
  // Conservative intents/fixture ownership remain durable before execution. Phase
  // history is deliberately absent from this recovery file and never saved per SQL.
  const tracker = new FoundationTracker({ observeEventLoop: true, register: intent => { manifest.operations.push(intent); save(); } });
  function budget() {
    state.queries++;
    if (!state.cleanup && (state.queries > 600 || Date.now() - state.started > 600000)) throw new Error('Foundation live workload budget reached; cleanup required.');
    if (state.cleanup && state.queries > 800) throw new Error('Cleanup query budget reached; retain exact recovery manifest.');
  }
  const tlsPool = { async getConnection() {
    const conn = await rawPool.getConnection();
    if (!conn.connection.stream.encrypted || !conn.connection.stream.authorized) { conn.destroy(); throw new Error('Pool TLS verification failed.'); }
    return conn;
  } };
  const pool = tracker.wrapPool(tlsPool, { beforeQuery: budget, afterQuery: sql => {
    if (sql === 'COMMIT' && state.loseCommitReply) { state.loseCommitReply = false; throw Object.assign(new Error('Synthetic lost commit reply.'), { code: 'PROTOCOL_CONNECTION_LOST' }); }
  } });
  async function sql(statement, values = []) {
    const name = state.cleanup ? 'fixture_cleanup' : /^(INSERT|UPDATE|DELETE)/.test(statement) ? 'fixture_write' : 'fixture_read';
    return tracker.run(name, { kind: 'fixture', sequence: manifest.operations.length }, async () => {
      const conn = await pool.getConnection(); let destroyed = false;
      try { return (await conn.execute({ sql: statement, timeout: 15000 }, values))[0]; }
      catch (error) { conn.destroy(); destroyed = true; throw safeTestError(error); }
      finally { if (!destroyed) conn.release(); }
    }, { maintenance: state.cleanup });
  }
  const actor = n => ({ userId: users[n].id, sessionId: users[n].sessionId, tokenExpiresAt: state.now + 86400000 });
  function operationKey(name, args) {
    if (name === 'createPending') return { kind: 'create', creationKey: args[0].creationKey, userIds: args[0].actors.map(a => a.userId).sort() };
    if (name === 'block' || name === 'report') {
      const [actor, matchId] = args, match = manifest.matches.find(m => m.id === matchId);
      const counterpart = match?.userIds.find(id => id !== actor.userId);
      return name === 'report' ? { kind: 'report', reportId: args[3]?.reportId, matchId, reporterId: actor.userId, subjectId: counterpart, actorId: actor.userId, actorSessionId: actor.sessionId }
        : { kind: 'block', matchId, blockerId: actor.userId, blockedId: counterpart, actorId: actor.userId, actorSessionId: actor.sessionId };
    }
    if (name === 'review') return { kind: 'review', reportId: args[1], operationId: args[2].operationId, expectedReviewVersion: args[2].expectedReviewVersion, actorId: args[0].userId, actorSessionId: args[0].sessionId };
    return { kind: 'unsupported', operation: name, sequence: manifest.operations.length };
  }
  const makeRepository = extra => {
    const target = tracker.observeRepository(new MatchmakingRepository({ pool, admission: new ObservedAdmission(pool, tracker), deploymentId: scope, serverEpoch: epoch, collegeDomains: [domain], adminUserIds: [users[2].id, users[3].id], now: () => state.now, monotonicNow: () => tracker.budgetNow(), timers: tracker.timers, ...extra }));
    return new Proxy(target, { get(object, name) {
      const value = object[name];
      if (name === 'withDeadline') return value.bind(object);
      if (typeof value !== 'function' || name === 'constructor') return value;
      return (...args) => tracker.run(name, operationKey(name, args), () => value.apply(object, args), { maintenance: ['reconcileCreation', 'reconcileSafety'].includes(name) });
    } });
  };
  const repository = makeRepository();
  const ownMatch = (userIds = [users[0].id, users[1].id]) => {
    if (userIds.length !== 2 || userIds[0] === userIds[1] || userIds.some(id => !users.some(user => user.id === id))) throw new Error('Only distinct owned synthetic participants may be manifested.');
    const row = { id: randomUUID(), creationKey: randomUUID(), userIds: [...userIds].sort() };
    manifest.matches.push(row); save(); return row;
  };
  const create = async () => { const row = ownMatch(); return repository.createPending({ id: row.id, creationKey: row.creationKey, actors: [actor(0), actor(1)] }); };
  const report = async (matchId, category = 'spam', who = 0, repo = repository) => {
    const reportId = randomUUID(); manifest.reports.push({ id: reportId, matchId, reporterId: users[who].id }); save();
    return repo.report(actor(who), matchId, category, { reportId });
  };
  const block = async (matchId, who = 0) => {
    const pair = { blockerId: users[who].id, blockedId: users[who === 0 ? 1 : 0].id };
    if (!manifest.blocks.some(row => row.blockerId === pair.blockerId && row.blockedId === pair.blockedId)) { manifest.blocks.push(pair); save(); }
    return repository.block(actor(who), matchId);
  };
  const reviewRequest = (version = 0, status = 'RESOLVED', resolution = 'no_action') => {
    const operationId = randomUUID(); manifest.reviews.push(operationId); save(); return { operationId, expectedReviewVersion: version, status, resolution };
  };
  async function cleanup() {
    try { return await cleanupOwned(); } finally { tracker.stopObservation(); }
  }
  async function cleanupOwned() {
    if (!await tracker.drain({ closeAdmission: true })) { save(); throw new Error('Unsettled foundation workers; exact manifest retained: ' + manifestPath); }
    try {
      for (const operation of tracker.uncertain()) {
        const key = operation.key;
        const result = key.kind === 'create' ? await repository.reconcileCreation(key)
          : ['block', 'report', 'review'].includes(key.kind) ? await repository.reconcileSafety(key) : null;
        if (!result) throw new FoundationError('FIXTURE_SETTLEMENT_REQUIRED', 503);
        tracker.reconcile(key, key.kind === 'report' && result.outcome === 'PRESENT' && result.report.reportId !== key.reportId ? 'NO_MUTATION' : result.outcome);
      }
      tracker.assertCleanupReady();
    } catch {
      save(); console.info(JSON.stringify({ foundationDiagnostics: tracker.diagnostics() }));
      // All workers/acquisitions have drained; only idle/local connections are closed.
      await rawPool.end(); throw new Error('Unresolved foundation database outcome; exact manifest retained: ' + manifestPath);
    }
    state.cleanup = true;
    try {
      for (const row of manifest.reports) await sql('DELETE FROM user_reports WHERE id=? AND match_id=? AND reporter_id=?', [row.id, row.matchId, row.reporterId]);
      for (const row of manifest.blocks) await sql('DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?', [row.blockerId, row.blockedId]);
      for (const row of manifest.matches) await sql('DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?', [row.id, row.creationKey, scope]);
      for (const row of manifest.sessions) await sql('DELETE FROM auth_sessions WHERE id=? AND user_id=?', [row.id, row.userId]);
      for (const row of users) {
        await sql('DELETE FROM verification_otps WHERE email=?', [row.email]);
        await sql('DELETE FROM users WHERE id=? AND email=? AND college_domain=?', [row.id, row.email, domain]);
      }
      let remaining = 0;
      for (const row of manifest.reports) remaining += Number((await sql('SELECT COUNT(*) AS n FROM user_reports WHERE id=?', [row.id]))[0].n);
      for (const row of manifest.blocks) remaining += Number((await sql('SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=? AND blocked_id=?', [row.blockerId, row.blockedId]))[0].n);
      for (const row of manifest.matches) remaining += Number((await sql('SELECT COUNT(*) AS n FROM matches WHERE id=? OR creation_key=?', [row.id, row.creationKey]))[0].n);
      for (const row of manifest.sessions) remaining += Number((await sql('SELECT COUNT(*) AS n FROM auth_sessions WHERE id=?', [row.id]))[0].n);
      for (const row of users) {
        remaining += Number((await sql('SELECT COUNT(*) AS n FROM users WHERE id=? OR email=?', [row.id, row.email]))[0].n);
        remaining += Number((await sql('SELECT COUNT(*) AS n FROM verification_otps WHERE email=?', [row.email]))[0].n);
      }
      if (remaining) throw new Error('Exact fixture cleanup incomplete.');
      const conn = await rawPool.getConnection();
      let after, afterFingerprint;
      try { after = await inspectDatabase(conn); afterFingerprint = await databaseFingerprint(conn); } finally { conn.release(); }
      if (JSON.stringify(after.legacy) !== JSON.stringify(before.legacy)) throw new Error('Legacy schema/count changed during isolated foundation run.');
      if (JSON.stringify(afterFingerprint) !== JSON.stringify(beforeFingerprint)) throw new Error('Schema or nonfixture data fingerprint changed during isolated foundation run.');
      const evidencePath = path.join(os.tmpdir(), `chatzy-foundation-evidence-${runId}.json`);
      const flush = await tracker.flush(evidence => fs.promises.writeFile(evidencePath, JSON.stringify(evidence), { flag: 'wx', mode: 0o600 }), { remainingFixtures: remaining, queries: state.queries, legacyPreserved: true, beforeFingerprint, afterFingerprint, tlsProtocol, sqlOperationBudgetMs: 3000, transactionBudgetMs: 8000, poolLimit: 8, pureLockWait: 'UNKNOWN' });
      // The terminal receipt measures the completed full evidence write. It is a
      // small, awaited sidecar, rather than a second serialization of the history.
      const flushReceiptPath = evidencePath.replace(/\.json$/, '-flush.json');
      await fs.promises.writeFile(flushReceiptPath, JSON.stringify(flush), { flag: 'wx', mode: 0o600 });
      fs.unlinkSync(manifestPath);
      console.info(JSON.stringify({ foundationDiagnostics: tracker.diagnostics().filter(r => r.logicalOperation === 'report' || r.leases.some(l => l.errors.length)), evidencePath, flushReceiptPath, flush }));
      console.info(JSON.stringify({ foundationCleanup: 'PASS', remainingFixtures: remaining, queries: state.queries, legacyPreserved: true, tlsProtocol }));
    } catch { throw new Error('Foundation cleanup or diagnostic flush failed; retain exact manifest: ' + manifestPath); }
    finally { await rawPool.end(); }
  }
  try {
    for (const row of users) {
      await sql("INSERT INTO users (id,email,display_name,college_domain,email_verified,adult_attested,status) VALUES (?,?,?, ?,TRUE,TRUE,'active')", [row.id, row.email, 'Synthetic Foundation', domain]);
      await sql('INSERT INTO auth_sessions (id,user_id,created_at,expires_at,revoked_at) VALUES (?,?,?,?,NULL)', [row.sessionId, row.id, state.now, state.now + 86400000]);
    }
    // Warm two TLS connections; the suite never runs more than two writers concurrently.
    const warm = await Promise.allSettled([0, 1].map(() => tracker.run('warm_connection', { kind: 'read' }, async () => { const conn = await pool.getConnection(); conn.release(); })));
    if (warm.some(r => r.status === 'rejected')) throw new FoundationError('FIXTURE_WARMUP_FAILED', 503);
    tracker.assertCleanupReady();
    return { pool, sql, state, tracker, actor, users, scope, epoch, domain, repository, makeRepository, ownMatch, create, report, block, reviewRequest, cleanup, manifestPath };
  } catch (error) { await cleanup(); throw error; }
}
