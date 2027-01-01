import './unit-env.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { config } from '../../src/config.js';
import { TABLES } from '../../src/matchmaking/schema.js';
import { createMatchmakingRuntime } from '../../src/matchmaking/runtime.js';
import { EngineClock, turn } from './engine-fixture.js';
import { foundationStore, fid } from './foundation-store.js';
import { tokenFor } from './session-fixture.js';

const frontendRequire = createRequire(new URL('../../../frontend/package.json', import.meta.url));
const clientIO = frontendRequire('socket.io-client').io;

export { EngineClock, turn, fid, tokenFor, TABLES, clientIO };

export const LEGACY_SCHEMA = Object.freeze({
  users: {
    columns: [
      ['id', 'char(36)', 'NO', 'PRI'],
      ['email', 'varchar(254)', 'NO', 'UNI'],
      ['display_name', 'varchar(60)', 'NO', ''],
      ['college_domain', 'varchar(253)', 'NO', 'MUL'],
      ['email_verified', 'tinyint(1)', 'NO', ''],
      ['adult_attested', 'tinyint(1)', 'NO', ''],
      ['status', 'varchar(20)', 'NO', ''],
      ['created_at', 'timestamp', 'NO', '']
    ],
    indexes: [
      { Key_name: 'PRIMARY', Column_name: 'id', Seq_in_index: 1, Non_unique: 0 },
      { Key_name: 'email', Column_name: 'email', Seq_in_index: 1, Non_unique: 0 },
      { Key_name: 'college_domain', Column_name: 'college_domain', Seq_in_index: 1, Non_unique: 1 }
    ]
  },
  verification_otps: {
    columns: [
      ['email', 'varchar(254)', 'NO', 'PRI'],
      ['display_name', 'varchar(60)', 'NO', ''],
      ['otp_hash', 'char(64)', 'NO', ''],
      ['expires_at', 'bigint', 'NO', 'MUL'],
      ['attempts', 'int', 'NO', ''],
      ['sent_count', 'int', 'NO', ''],
      ['sent_window_started_at', 'bigint', 'NO', ''],
      ['last_sent_at', 'bigint', 'NO', '']
    ],
    indexes: [
      { Key_name: 'PRIMARY', Column_name: 'email', Seq_in_index: 1, Non_unique: 0 },
      { Key_name: 'expires_at', Column_name: 'expires_at', Seq_in_index: 1, Non_unique: 1 }
    ]
  },
  auth_sessions: {
    columns: [
      ['id', 'char(36)', 'NO', 'PRI'],
      ['user_id', 'char(36)', 'NO', 'MUL'],
      ['created_at', 'bigint', 'NO', ''],
      ['expires_at', 'bigint', 'NO', 'MUL'],
      ['revoked_at', 'bigint', 'YES', '']
    ],
    indexes: [
      { Key_name: 'PRIMARY', Column_name: 'id', Seq_in_index: 1, Non_unique: 0 },
      { Key_name: 'user_id', Column_name: 'user_id', Seq_in_index: 1, Non_unique: 1 },
      { Key_name: 'expires_at', Column_name: 'expires_at', Seq_in_index: 1, Non_unique: 1 }
    ]
  }
});

export function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/**
 * Create an offline mock MySQL/TiDB pool backed by `foundationStore()` with
 * full schema preflight, fault/pause hooks, and strict connection accounting.
 */
export function createIntegratedPool({
  includeMatchmakingTables = true,
  corruptTableColumn = null,
  users = [1, 2, 3, 4, 5, 6]
} = {}) {
  const f = foundationStore();
  f.state.now = Date.now();
  f.data.otps = new Map();

  for (const n of users) {
    const id = fid(n);
    if (!f.data.users.has(id)) {
      f.data.users.set(id, {
        id,
        email: `synthetic-${n}@college.test`,
        display_name: `Synthetic ${n}`,
        college_domain: 'college.test',
        email_verified: 1,
        adult_attested: 1,
        status: 'active'
      });
    } else {
      Object.assign(f.data.users.get(id), {
        email: `synthetic-${n}@college.test`,
        display_name: `Synthetic ${n}`,
        college_domain: 'college.test'
      });
    }
    const sessionId = fid(1000 + n);
    f.data.sessions.set(sessionId, {
      id: sessionId,
      user_id: id,
      expires_at: f.state.now + 7200_000,
      revoked_at: null
    });
  }

  const hooks = new Map();
  const stats = {
    directQueries: [],
    admittedQueries: [],
    operations: new Map(),
    held: 0,
    peak: 0,
    endCalls: 0,
    ended: false
  };

  const countOp = label => {
    stats.operations.set(label, (stats.operations.get(label) ?? 0) + 1);
  };

  const schemaSqlResponse = (sql, values = []) => {
    const clean = sql.replace(/\s+/g, ' ').trim();
    if (clean === 'SELECT 1 AS ok') return [[{ ok: 1 }], []];
    if (clean === 'SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0') return [[], []];
    if (clean === 'SHOW TABLES') {
      const list = ['users', 'verification_otps', 'auth_sessions', ...(includeMatchmakingTables ? Object.keys(TABLES) : [])];
      return [list.map(name => ({ Tables_in_chatzy: name })), []];
    }
    const colMatch = /^SHOW COLUMNS FROM `([^`]+)`$/.exec(clean);
    if (colMatch) {
      const cols = LEGACY_SCHEMA[colMatch[1]].columns.map(([Field, Type, Null, Key]) => ({ Field, Type, Null, Key }));
      return [cols, []];
    }
    const idxMatch = /^SHOW INDEX FROM `([^`]+)`$/.exec(clean);
    if (idxMatch) {
      const name = idxMatch[1];
      if (LEGACY_SCHEMA[name]) return [structuredClone(LEGACY_SCHEMA[name].indexes), []];
      if (TABLES[name]) {
        const rows = Object.entries(TABLES[name].indexes).flatMap(([key, [unique, ...fields]]) =>
          fields.map((field, index) => ({ Key_name: key, Column_name: field, Seq_in_index: index + 1, Non_unique: unique ? 0 : 1, Sub_part: null })));
        return [rows, []];
      }
    }
    const ddlMatch = /^SHOW CREATE TABLE `([^`]+)`$/.exec(clean);
    if (ddlMatch) return [[{ Table: ddlMatch[1], 'Create Table': `CREATE TABLE \`${ddlMatch[1]}\`` }], []];
    const cntMatch = /^SELECT COUNT\(\*\) AS n FROM `([^`]+)`$/.exec(clean);
    if (cntMatch) {
      const mapName = cntMatch[1] === 'verification_otps' ? 'otps' : cntMatch[1] === 'auth_sessions' ? 'sessions' : 'users';
      return [[{ n: f.data[mapName].size }], []];
    }
    const existsMatch = /^SELECT EXISTS\(SELECT 1 FROM `([^`]+)` LIMIT 1\) AS has_rows$/.exec(clean);
    if (existsMatch) {
      const mapName = existsMatch[1] === 'verification_otps' ? 'otps' : existsMatch[1] === 'auth_sessions' ? 'sessions' : 'users';
      return [[{ has_rows: f.data[mapName].size > 0 ? 1 : 0 }], []];
    }
    if (clean.includes('FROM INFORMATION_SCHEMA.COLUMNS')) {
      const table = values[0];
      const expected = TABLES[table];
      const rows = expected.columns.map(([field, type, size, nullable]) => ({
        name: field,
        type: corruptTableColumn === table && field === expected.columns[0][0] ? 'varchar' : type,
        column_type: type,
        extra: '',
        size,
        nullable: nullable ? 'YES' : 'NO',
        default_value: field === 'review_version' ? '0' : null,
        collation: type === 'char' ? 'ascii_bin' : null
      }));
      return [rows, []];
    }
    if (clean.includes('FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS')) {
      return [[{ type: 'PRIMARY KEY' }], []];
    }
    return null;
  };

  const runCustomOrFoundation = async (baseExec, method, input, values = [], onAdmitted = true) => {
    const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
    if (onAdmitted) stats.admittedQueries.push(sql);

    const schemaResult = schemaSqlResponse(sql, values);
    if (schemaResult) {
      countOp('schema');
      await hooks.get('schema')?.(sql, values);
      return schemaResult;
    }

    if (sql.includes('FROM auth_sessions s JOIN users u') && sql.includes('WHERE s.id=? AND s.user_id=?')) {
      countOp('session:read');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('session:read')?.(sql, values);
      const s = f.data.sessions.get(values[0]);
      const u = s && f.data.users.get(s.user_id);
      return [u && s.user_id === values[1] ? [{ ...structuredClone(u), session_id: s.id, expires_at: s.expires_at, revoked_at: s.revoked_at }] : [], []];
    }
    if (sql.includes('FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.id IN')) {
      countOp('candidate:eligibility');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('candidate:eligibility')?.(sql, values);
      const rows = [];
      for (const sid of values) {
        const s = f.data.sessions.get(sid);
        const u = s && f.data.users.get(s.user_id);
        if (u) {
          rows.push({
            user_id: u.id, status: u.status, college_domain: u.college_domain,
            email_verified: u.email_verified, adult_attested: u.adult_attested,
            session_id: s.id, expires_at: s.expires_at, revoked_at: s.revoked_at
          });
        }
      }
      return [rows, []];
    }
    if (sql.startsWith('SELECT blocker_id,blocked_id FROM user_blocks WHERE')) {
      countOp('candidate:blocks');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('candidate:blocks')?.(sql, values);
      const anchor = values[0];
      const targets = new Set(values.slice(1, values.length / 2));
      const rows = [];
      for (const row of f.data.blocks.values()) {
        if (row.blocker_id === anchor && targets.has(row.blocked_id) || row.blocked_id === anchor && targets.has(row.blocker_id)) {
          rows.push({ blocker_id: row.blocker_id, blocked_id: row.blocked_id });
        }
      }
      return [rows, []];
    }
    if (sql.startsWith('UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, ?) WHERE id=? AND user_id=?')) {
      countOp('session:write');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('session:write')?.(sql, values);
      const s = f.data.sessions.get(values[1]);
      if (s?.user_id === values[2]) s.revoked_at ??= values[0];
      return [{ affectedRows: s?.user_id === values[2] ? 1 : 0 }, []];
    }
    if (sql.startsWith('SELECT email,expires_at,sent_window_started_at,last_sent_at FROM verification_otps WHERE email=? FOR UPDATE')) {
      countOp('otp:retention_lock');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('otp:retention_lock')?.(sql, values);
      const row = f.data.otps.get(values[0]);
      return [row ? [structuredClone(row)] : [], []];
    }
    if (sql.includes('FROM verification_otps WHERE email=? FOR UPDATE')) {
      countOp('otp:read');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('otp:read')?.(sql, values);
      const row = f.data.otps.get(values[0]);
      return [row ? [structuredClone(row)] : [], []];
    }
    if (sql.startsWith('SELECT sent_count, sent_window_started_at, last_sent_at FROM verification_otps')) {
      countOp('otp:rate_read');
      f.state.log.push({ sql, values: [...values] });
      const row = f.data.otps.get(values[0]);
      return [row ? [structuredClone(row)] : [], []];
    }
    if (sql.startsWith('INSERT INTO verification_otps')) {
      countOp('otp:write');
      f.state.log.push({ sql, values: [...values] });
      const [email, display_name, otp_hash, expires_at, sent_window_started_at, last_sent_at] = values;
      f.data.otps.set(email, { email, display_name, otp_hash, expires_at, attempts: 0, sent_count: 1, sent_window_started_at, last_sent_at });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('UPDATE verification_otps SET display_name=')) {
      countOp('otp:write');
      f.state.log.push({ sql, values: [...values] });
      const [display_name, otp_hash, expires_at, sent_count, sent_window_started_at, last_sent_at, email] = values;
      Object.assign(f.data.otps.get(email), { display_name, otp_hash, expires_at, attempts: 0, sent_count, sent_window_started_at, last_sent_at });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('UPDATE verification_otps SET attempts=attempts+1 WHERE email=?')) {
      countOp('otp:write');
      f.state.log.push({ sql, values: [...values] });
      const row = f.data.otps.get(values[0]);
      if (row) row.attempts = Number(row.attempts ?? 0) + 1;
      return [{ affectedRows: row ? 1 : 0 }, []];
    }
    if (sql.startsWith('SELECT id, status') && sql.includes('FROM users WHERE email=? FOR UPDATE')) {
      countOp('auth:user_read');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('auth:user_read')?.(sql, values);
      const list = [...f.data.users.values()].filter(u => u.email === values[0]).map(u => ({
        id: u.id, status: u.status, college_domain: u.college_domain, email_verified: u.email_verified, adult_attested: u.adult_attested
      }));
      return [list, []];
    }
    if (sql.startsWith('SELECT display_name, adult_attested, status FROM users WHERE email=? FOR UPDATE')) {
      countOp('auth:user_read');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('auth:user_read')?.(sql, values);
      const list = [...f.data.users.values()]
        .filter(u => u.email === values[0])
        .map(u => ({ display_name: u.display_name, adult_attested: u.adult_attested, status: u.status }));
      return [list, []];
    }
    if (sql.startsWith('INSERT INTO users')) {
      countOp('auth:user_insert');
      f.state.log.push({ sql, values: [...values] });
      const [id, email, display_name, college_domain] = values;
      f.data.users.set(id, { id, email, display_name, college_domain, email_verified: 1, adult_attested: 1, status: 'active' });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('INSERT INTO auth_sessions')) {
      countOp('auth:session_insert');
      f.state.log.push({ sql, values: [...values] });
      const [id, user_id, created_at, expires_at] = values;
      f.data.sessions.set(id, { id, user_id, created_at, expires_at, revoked_at: null });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('SELECT email FROM verification_otps WHERE expires_at<=')) {
      countOp('otp:retention_read');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('otp:retention_read')?.(sql, values);
      const [cutoff, windowCutoff, cooldownCutoff, limit] = values;
      const rows = [...f.data.otps.values()]
        .filter(row => {
          if (Number(row.expires_at) > cutoff) return false;
          if (values.length >= 4) {
            return Number(row.sent_window_started_at) <= windowCutoff
              && Number(row.last_sent_at) <= cooldownCutoff;
          }
          return true;
        })
        .sort((a, b) => Number(a.expires_at) - Number(b.expires_at) || a.email.localeCompare(b.email))
        .slice(0, limit)
        .map(row => ({ email: row.email }));
      return [rows, []];
    }
    if (sql.startsWith('DELETE FROM verification_otps WHERE email=? AND expires_at<=')) {
      countOp('otp:retention_delete');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('otp:retention_delete')?.(sql, values);
      const [email, cutoff, windowCutoff, cooldownCutoff] = values;
      const row = f.data.otps.get(email);
      const eligible = Boolean(row)
        && Number(row.expires_at) <= cutoff
        && Number(row.sent_window_started_at) <= windowCutoff
        && Number(row.last_sent_at) <= cooldownCutoff;
      if (eligible) f.data.otps.delete(email);
      return [{ affectedRows: eligible ? 1 : 0 }, []];
    }
    if (sql.startsWith('SELECT id FROM auth_sessions WHERE expires_at<=')) {
      countOp('session:retention_read');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('session:retention_read')?.(sql, values);
      const [cutoff, limit] = values;
      const rows = [...f.data.sessions.values()]
        .filter(row => Number(row.expires_at) <= cutoff)
        .sort((a, b) => Number(a.expires_at) - Number(b.expires_at) || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(row => ({ id: row.id }));
      return [rows, []];
    }
    if (sql.startsWith('SELECT id,user_id,expires_at FROM auth_sessions WHERE id=?')) {
      countOp('session:retention_context');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('session:retention_context')?.(sql, values);
      const row = f.data.sessions.get(values[0]);
      return [row ? [{ id: row.id, user_id: row.user_id, expires_at: row.expires_at }] : [], []];
    }
    if (sql.startsWith('DELETE FROM auth_sessions WHERE id=? AND user_id=? AND expires_at<=')) {
      countOp('session:retention_delete');
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('session:retention_delete')?.(sql, values);
      const [id, userId, cutoff] = values;
      const row = f.data.sessions.get(id);
      const eligible = Boolean(row) && row.user_id === userId && Number(row.expires_at) <= cutoff;
      if (eligible) f.data.sessions.delete(id);
      return [{ affectedRows: eligible ? 1 : 0 }, []];
    }
    if (sql.startsWith('DELETE FROM verification_otps WHERE email=?')) {
      countOp('otp:delete');
      f.state.log.push({ sql, values: [...values] });
      return [{ affectedRows: f.data.otps.delete(values[0]) ? 1 : 0 }, []];
    }

    if (sql.startsWith('INSERT INTO matches')) {
      countOp('match:create');
      await hooks.get('match:create')?.(sql, values);
    } else if (sql.startsWith("UPDATE matches SET status='ACTIVE'")) {
      countOp('match:activate');
      await hooks.get('match:activate')?.(sql, values);
    } else if (sql.startsWith("UPDATE matches SET publication_state='PUBLISHED'")) {
      countOp('match:marker');
      await hooks.get('match:marker')?.(sql, values);
    } else if (sql.startsWith("UPDATE matches SET status='ENDED'")) {
      countOp('match:end');
      await hooks.get('match:end')?.(sql, values);
    } else if (sql.startsWith('SELECT id FROM matches WHERE deployment_id=') && sql.includes('server_epoch<>')) {
      countOp('recovery:candidates');
      await hooks.get('recovery:candidates')?.(sql, values);
    } else if (sql.startsWith('SELECT * FROM matches WHERE id=')) {
      if (f.state.log.some(entry => entry.sql.includes('server_epoch<>')) && hooks.has('recovery:match')) {
        countOp('recovery:match');
        await hooks.get('recovery:match')?.(sql, values);
      } else if (!sql.includes('FOR UPDATE')) {
        countOp('match:read');
        await hooks.get('match:read')?.(sql, values);
      }
    } else if (sql.startsWith('INSERT INTO user_blocks')) {
      countOp('block:write');
      await hooks.get('block:write')?.(sql, values);
    } else if (sql.startsWith('INSERT INTO user_reports')) {
      countOp('report:write');
      await hooks.get('report:write')?.(sql, values);
    } else if (sql.startsWith('UPDATE user_reports SET status=')) {
      countOp('review:write');
      await hooks.get('review:write')?.(sql, values);
    } else if (sql.startsWith("UPDATE users SET status='disabled'")) {
      countOp('user:suspend');
      await hooks.get('user:suspend')?.(sql, values);
    } else if (sql.startsWith('SELECT r.id FROM user_reports r JOIN matches m')) {
      countOp('retention:read');
      await hooks.get('retention:read')?.(sql, values);
    }

    return baseExec(input, values);
  };

  const baseGetConn = f.pool.getConnection.bind(f.pool);
  const pool = {
    async getConnection() {
      await hooks.get('pool:getConnection')?.();
      stats.held++;
      stats.peak = Math.max(stats.peak, stats.held);
      const raw = await baseGetConn();
      const baseExec = raw.execute.bind(raw);
      const baseQuery = raw.query.bind(raw);
      const baseRelease = raw.release.bind(raw);
      const baseDestroy = raw.destroy.bind(raw);
      let released = false;

      raw.beginTransaction = () => raw.query('START TRANSACTION');
      raw.commit = () => raw.query('COMMIT');
      raw.rollback = () => raw.query('ROLLBACK');
      raw.execute = (input, values = []) => runCustomOrFoundation(baseExec, 'execute', input, values, true);
      raw.query = async (input, values = []) => {
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        if (sql.startsWith('SELECT') || sql.startsWith('SHOW')) {
          return runCustomOrFoundation(baseQuery, 'query', input, values, true);
        }
        const res = await baseQuery(input, values);
        if (sql === 'COMMIT') await hooks.get('commit:response')?.(sql, values);
        return res;
      };
      raw.release = () => {
        if (!released) { released = true; stats.held--; }
        return baseRelease();
      };
      raw.destroy = () => {
        if (!released) { released = true; stats.held--; }
        return baseDestroy();
      };
      return raw;
    },
    async query(input, values = []) {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      stats.directQueries.push(sql);
      if (/\b(?:matches|user_blocks|user_reports)\b/i.test(sql)) {
        throw new Error(`Direct query unexpectedly touched matchmaking table: ${sql}`);
      }
      return runCustomOrFoundation(async () => { throw new Error(`Unsupported direct query: ${sql}`); }, 'query', input, values, false);
    },
    async execute(input, values = []) {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      stats.directQueries.push(sql);
      return runCustomOrFoundation(async () => { throw new Error(`Unsupported direct execute: ${sql}`); }, 'execute', input, values, false);
    },
    async end() {
      stats.endCalls++;
      await hooks.get('pool:end')?.();
      stats.ended = true;
    }
  };

  const addSession = (sessionNum, userNum, extra = {}) => {
    const row = {
      id: fid(sessionNum),
      user_id: fid(userNum),
      expires_at: f.state.now + 7200_000,
      revoked_at: null,
      ...extra
    };
    f.data.sessions.set(row.id, row);
    return row;
  };

  const actor = n => ({
    userId: fid(n),
    sessionId: fid(1000 + n),
    tokenExpiresAt: f.state.now + 7200_000
  });

  return { ...f, actor, pool, hooks, stats, addSession };
}

/** Assert live architecture invariants I1–I18 against an integrated runtime. */
export function assertRuntimeInvariants(runtime, db) {
  assert.equal(runtime.engine.assertInvariants(), true);
  assert.ok(db.stats.peak <= 8, `Database connections peaked above 8: ${db.stats.peak}`);

  const eg = runtime.engine.gauges();
  assert.ok(eg.reservationWorkers <= runtime.engine.state.limits.reservationWorkers);
  assert.ok(eg.commands <= runtime.engine.state.limits.commands);
  assert.ok(eg.allocated <= runtime.engine.state.limits.capacity);

  // I2: No active match between blocked accounts; private adapter room has at most 2 owners.
  const activeRooms = [...runtime.io.of('/').adapter.rooms]
    .filter(([name]) => name.startsWith(`match:${runtime.epoch}:`));
  for (const [, members] of activeRooms) {
    assert.ok(members.size <= 2, `Private match room exceeded 2 sockets: ${members.size}`);
  }
  for (const match of db.data.matches.values()) {
    if (match.deployment_id !== runtime.deploymentId || !['PENDING', 'ACTIVE'].includes(match.status)) continue;
    assert.notEqual(match.user_a_id, match.user_b_id);
    const k1 = `${match.user_a_id}:${match.user_b_id}`;
    const k2 = `${match.user_b_id}:${match.user_a_id}`;
    assert.equal(db.data.blocks.has(k1) || db.data.blocks.has(k2), false, `Blocked pair has active/pending match ${match.id}`);
  }
}

/** Assert complete zero-residue teardown invariants across engine, rooms, safety, fences, gateway, and DB admission. */
export function assertZeroResidue(runtime, db, { expectPoolClosed = true } = {}) {
  const receipt = runtime.gauges();
  assert.equal(receipt.drained, true);
  assert.equal(receipt.ioDrained, true);
  assert.equal(receipt.httpClosed, true);
  assert.equal(receipt.poolClosed, expectPoolClosed);
  assert.equal(receipt.components.engineDrained, true);
  assert.equal(receipt.components.roomsDrained, true);
  assert.equal(receipt.components.coordinatorDrained, true);
  assert.equal(receipt.components.sessionsDrained, true);
  assert.equal(receipt.components.gatewayDrained, true);
  assert.equal(receipt.components.databaseDrained, true);
  assert.equal(receipt.engine.matches, 0);
  assert.equal(receipt.engine.reservations, 0);
  assert.equal(receipt.engine.allocated, 0);
  assert.equal(receipt.engine.queued, 0);
  assert.equal(receipt.engine.schedulerTimers, 0);
  assert.equal(receipt.rooms.rooms, 0);
  assert.equal(receipt.rooms.cleanupPending, 0);
  assert.equal(receipt.coordinator.pendingOps, 0);
  assert.equal(receipt.coordinator.workerActive, 0);
  assert.equal(receipt.sessions.contexts, 0);
  assert.equal(receipt.sessions.unknown, 0);
  assert.equal(receipt.gateway.connections, 0);
  assert.equal(receipt.gateway.pending, 0);
  assert.equal(runtime.admissionDrained(), true);
  assert.equal(db.stats.held, 0);
  assert.equal(db.state.active, 0);
  const leftoverRooms = [...runtime.io.of('/').adapter.rooms]
    .filter(([name]) => name.startsWith('match:'));
  assert.equal(leftoverRooms.length, 0);
}

/**
 * Create a complete isolated Phase 1 runtime harness with real HTTP/Socket.IO
 * loopback, deterministic clock control, and automatic teardown cleanup.
 */
export function createIntegratedHarness(t, runtimeOptions = {}) {
  const useRealClock = Boolean(runtimeOptions.useRealClock);
  const clock = runtimeOptions.clock ?? new EngineClock();
  const db = runtimeOptions.db ?? createIntegratedPool(runtimeOptions.dbOptions);
  const startWall = db.state.now;
  const wall = () => startWall + (useRealClock ? Math.floor(performance.now()) : clock.now());
  db.state.now = startWall;

  const runtime = createMatchmakingRuntime({
    enabled: runtimeOptions.enabled ?? true,
    pool: db.pool,
    deploymentId: runtimeOptions.deploymentId === undefined ? fid(50) : runtimeOptions.deploymentId,
    serverEpoch: runtimeOptions.serverEpoch ?? fid(51),
    collegeDomains: runtimeOptions.collegeDomains ?? ['college.test'],
    adminUserIds: runtimeOptions.adminUserIds === undefined ? [fid(3)] : runtimeOptions.adminUserIds,
    webOrigins: runtimeOptions.webOrigins ?? ['http://localhost:5173'],
    jwtSecret: runtimeOptions.jwtSecret ?? config.jwtSecret,
    ...(runtimeOptions.otpHmacKey !== undefined ? { otpHmacKey: runtimeOptions.otpHmacKey } : {}),
    cursorSecret: runtimeOptions.cursorSecret ?? randomBytes(32),
    port: runtimeOptions.port ?? 0,
    limits: runtimeOptions.limits ?? {},
    admissionOptions: runtimeOptions.admissionOptions ?? {},
    repositoryOptions: runtimeOptions.repositoryOptions ?? {},
    safetyOptions: runtimeOptions.safetyOptions ?? {},
    roomOptions: runtimeOptions.roomOptions ?? {},
    retentionOptions: runtimeOptions.retentionOptions ?? {},
    ledger: runtimeOptions.ledger,
    rates: runtimeOptions.rates,
    now: runtimeOptions.now ?? (useRealClock ? () => performance.now() : clock.now),
    wall,
    timers: runtimeOptions.timers ?? (useRealClock ? { setTimeout, clearTimeout } : clock),
    autoStartEngine: runtimeOptions.autoStartEngine ?? false,
    closePool: runtimeOptions.closePool ?? true,
    requireReadyOnStart: runtimeOptions.requireReadyOnStart ?? false,
    ...(runtimeOptions.recoveryBatchLimit !== undefined ? { recoveryBatchLimit: runtimeOptions.recoveryBatchLimit } : {}),
    ...(runtimeOptions.maxRecoveryBatches !== undefined ? { maxRecoveryBatches: runtimeOptions.maxRecoveryBatches } : {}),
    shutdownTimeoutMs: runtimeOptions.shutdownTimeoutMs ?? 5000,
    rateLimitEnabled: runtimeOptions.rateLimitEnabled ?? false,
    ...(runtimeOptions.verifySchema !== undefined ? { verifySchema: runtimeOptions.verifySchema } : {}),
    ...(runtimeOptions.randomIndex !== undefined ? { randomIndex: runtimeOptions.randomIndex } : {})
  });

  if (runtime.repository) {
    runtime.repository.now = wall;
  }

  const clients = [];
  const controls = [];

  const defer = () => {
    const d = deferred();
    controls.push(() => d.resolve());
    return d;
  };

  const advance = ms => {
    clock.advance(ms);
    db.state.now = wall();
  };

  const drive = async (steps = 8) => {
    for (let i = 0; i < steps; i++) {
      await runtime.engine.step();
      await turn();
    }
  };

  const port = () => runtime.httpServer.address()?.port;
  const baseUrl = () => `http://127.0.0.1:${port()}`;
  const token = (user = 1, session = 1000 + user, opts = {}) => tokenFor(fid(user), { jwtid: fid(session), expiresIn: '2h', ...opts });

  async function request(route, { method = 'GET', token: tok, body, origin = 'http://localhost:5173', headers: extraHeaders = {} } = {}) {
    const headers = {
      ...(origin !== undefined && origin !== null ? { Origin: origin } : {}),
      ...(tok ? { Cookie: `chatzy_session=${tok}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...extraHeaders
    };
    const res = await fetch(`${baseUrl()}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(3000)
    });
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return {
      status: res.status,
      body: parsed,
      headers: res.headers,
      cookie: res.headers.get('set-cookie')
    };
  }

  async function connect({
    user = 1,
    session = 1000 + user,
    tok = token(user, session),
    origin = 'http://localhost:5173',
    transport = 'websocket',
    waitState = Boolean(runtime.enabled && origin),
    extraHeaders = {}
  } = {}) {
    if (typeof tok === 'string' && !db.data.sessions.has(fid(session))) {
      db.addSession(session, user);
    }
    const client = clientIO(baseUrl(), {
      transports: [transport],
      forceNew: true,
      reconnection: false,
      autoConnect: false,
      timeout: 3000,
      extraHeaders: {
        ...(origin ? { Origin: origin } : {}),
        ...(tok ? { Cookie: `chatzy_session=${tok}` } : {}),
        ...extraHeaders
      }
    });
    clients.push(client);
    const packets = [];
    client.onAny((event, payload) => packets.push({ event, payload }));
    const result = await new Promise(resolve => {
      const timer = setTimeout(() => { client.disconnect(); resolve({ ok: false, error: 'timeout' }); }, 3000);
      const finish = value => { clearTimeout(timer); resolve(value); };
      client.once(waitState ? 'match:state' : 'authenticated', payload => finish({ ok: true, initial: payload }));
      client.once('connect_error', err => finish({ ok: false, error: err.message }));
      client.connect();
    });
    return { client, user, session, token: tok, userId: fid(user), sessionId: fid(session), packets, ...result };
  }

  const reqPayload = (conn, event, extra = {}) => {
    if (event === 'match:status') return { requestId: randomUUID(), epoch: null, ...extra };
    const serverSocket = runtime.io.of('/').sockets.get(conn.client.id);
    const snap = serverSocket && runtime.engine?.state.connection(serverSocket.id)
      ? runtime.engine.state.snapshot(serverSocket.id)
      : { epoch: runtime.epoch, revision: 0 };
    return { requestId: randomUUID(), epoch: snap.epoch, knownRevision: snap.revision, ...extra };
  };

  const emitAck = (conn, event, extra = {}) => conn.client.timeout(3000).emitWithAck(event, reqPayload(conn, event, extra));

  t.after(async () => {
    db.hooks.clear();
    db.state.hook = null;
    for (const c of controls) c();
    for (const c of clients) c.disconnect();
    await runtime.shutdown({ timeoutMs: 2000 }).catch(() => {});
  });

  return { clock, db, wall, runtime, defer, advance, drive, token, request, connect, emitAck, reqPayload };
}
