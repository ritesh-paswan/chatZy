import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool as unusedPool } from '../src/db.js';
import { config } from '../src/config.js';
import { createAdmittedDatabase } from '../src/auth-database.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import {
  EngineClock,
  clientIO,
  createIntegratedPool,
  deferred,
  fid,
  tokenFor,
  turn
} from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

function wrapPoolWithProfiles(db, profiles, blocks = db.data.blocks, { missingProfileTable = false, onQueryHook = null } = {}) {
  const stats = { destroyed: 0 };
  const baseGetConn = db.pool.getConnection.bind(db.pool);
  const pool = {
    async getConnection() {
      const conn = await baseGetConn();
      const origExec = conn.execute.bind(conn);
      const origQuery = conn.query.bind(conn);
      const origDestroy = conn.destroy.bind(conn);
      conn.destroy = () => {
        stats.destroyed++;
        return origDestroy();
      };
      conn.execute = async (input, values = []) => {
        const clean = (typeof input === 'string' ? input : input?.sql || '').replace(/\s+/g, ' ').trim();
        await onQueryHook?.('execute', clean, values);
        if (clean.startsWith('SELECT id, email, display_name') && clean.includes('FROM users WHERE id=?')) {
          db.stats.admittedQueries.push(clean);
          const u = db.data.users.get(values[0]);
          return [u ? [structuredClone(u)] : [], []];
        }
        if (clean.startsWith('UPDATE users SET display_name=? WHERE id=? AND status=?')) {
          db.stats.admittedQueries.push(clean);
          const u = db.data.users.get(values[1]);
          if (!u || u.status !== values[2]) return [{ affectedRows: 0 }, []];
          u.display_name = values[0];
          return [{ affectedRows: 1 }, []];
        }
        if (clean.includes('FROM student_profiles') && clean.includes('WHERE user_id=?')) {
          db.stats.admittedQueries.push(clean);
          if (missingProfileTable) {
            throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
          }
          const p = profiles.get(values[0]);
          return [p ? [structuredClone(p)] : [], []];
        }
        if (clean.startsWith('INSERT INTO student_profiles')) {
          db.stats.admittedQueries.push(clean);
          if (missingProfileTable) {
            throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
          }
          const [user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at] = values;
          profiles.set(user_id, { user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at });
          return [{ affectedRows: 1 }, []];
        }
        if (clean.includes('FROM student_profiles p') && clean.includes('WHERE u.id = ?')) {
          db.stats.admittedQueries.push(clean);
          if (missingProfileTable) {
            throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
          }
          const targetId = values[0];
          const viewerId = values[1];
          const u = db.data.users.get(targetId);
          const p = profiles.get(targetId);
          if (!u || !p) return [[], []];
          if (blocks.has(`${viewerId}:${targetId}`) || blocks.has(`${targetId}:${viewerId}`)) return [[], []];
          return [[{ ...structuredClone(u), ...structuredClone(p) }], []];
        }
        return origExec(input, values);
      };
      conn.query = async (input, values = []) => {
        const clean = (typeof input === 'string' ? input : input?.sql || '').replace(/\s+/g, ' ').trim();
        await onQueryHook?.('query', clean, values);
        if (clean.includes('FROM student_profiles p') && clean.includes('LIMIT ? OFFSET ?')) {
          db.stats.admittedQueries.push(clean);
          if (missingProfileTable) {
            throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
          }
          const viewerId = values[0];
          const rows = [];
          for (const [id, p] of profiles.entries()) {
            const u = db.data.users.get(id);
            if (!u || id === viewerId || p.visibility === 'hidden') continue;
            if (blocks.has(`${viewerId}:${id}`) || blocks.has(`${id}:${viewerId}`)) continue;
            rows.push({ ...structuredClone(u), ...structuredClone(p) });
          }
          return [rows, []];
        }
        return origQuery(input, values);
      };
      return conn;
    },
    query: (sql, values) => db.pool.query(sql, values),
    execute: (sql, values) => db.pool.execute(sql, values),
    end: () => db.pool.end()
  };
  return { pool, stats };
}

test('Step 1.64 Req 1,2,6,7,8,12: disabled runtime routes auth, OTP, sessions, profiles, discovery, and WS through DatabaseAdmission without 002/matchmaking', async t => {
  const db = createIntegratedPool({ includeMatchmakingTables: false });
  const profiles = new Map([
    [fid(2), { user_id: fid(2), department: 'CS', graduation_year: 2027, bio: 'Peer bio', interests_json: '["ai"]', visibility: 'all_colleges', show_graduation_year: 1, updated_at: 100 }]
  ]);
  const { pool } = wrapPoolWithProfiles(db, profiles);

  const rt = createMatchmakingRuntime({
    enabled: false,
    deploymentId: null,
    adminUserIds: [],
    pool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    port: 0,
    rateLimitEnabled: false
  });
  t.after(() => rt.shutdown({ timeoutMs: 2000 }).catch(() => {}));

  // Protected admission defaults untouched on disabled runtime.
  assert.deepEqual(
    [...rt.admission.lanes.entries()].map(([k, v]) => [k, { slots: v.slots, queue: v.queue, wait: v.wait }]),
    [
      ['authentication', { slots: 2, queue: 32, wait: 250 }],
      ['foreground', { slots: 2, queue: 32, wait: 250 }],
      ['background', { slots: 2, queue: 16, wait: 250 }],
      ['critical-interactive', { slots: 1, queue: 32, wait: 1000 }],
      ['critical-maintenance', { slots: 1, queue: 32, wait: 1000 }]
    ]
  );
  assert.equal(rt.admission.connectionTimeoutMs, 3000);
  assert.equal(rt.authDatabase.readLane, 'authentication');
  assert.equal(rt.profileDatabase.readLane, 'foreground');
  assert.equal(rt.criticalSessionDatabase.readLane, 'critical-interactive');
  assert.equal(rt.retention, null);

  await rt.start({ listen: true });
  const baseUrl = `http://127.0.0.1:${rt.httpServer.address().port}`;
  assert.equal(db.stats.directQueries.length, 2, 'Only infrastructure health & schema probes run on raw pool at boot');

  // Guard strictly against any post-boot raw pool call from ordinary request handling.
  pool.query = async () => { throw new Error('FORBIDDEN: ordinary request bypassed DatabaseAdmission via pool.query'); };
  pool.execute = async () => { throw new Error('FORBIDDEN: ordinary request bypassed DatabaseAdmission via pool.execute'); };

  // Option C / safety admin remains unmounted (404).
  assert.equal((await fetch(`${baseUrl}/api/admin/safety/reports`)).status, 404);

  // Capture OTP without leaving logs polluted and run full signup -> verify -> me -> WS -> profile -> discover -> logout.
  let capturedOtp = null;
  t.mock.method(console, 'info', line => {
    const m = /\[DEVELOPMENT OTP\].* (\d{6})$/.exec(String(line));
    if (m) capturedOtp = m[1];
  });

  const targetEmail = 'phase0.admitted@college.test';
  const reqOtp = await fetch(`${baseUrl}/api/auth/request-otp`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: targetEmail, displayName: 'Phase Zero Student', adultAttested: true, mode: 'register' })
  });
  assert.equal(reqOtp.status, 200);
  assert.match(String(capturedOtp), /^\d{6}$/);

  const verify = await fetch(`${baseUrl}/api/auth/verify-otp`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: targetEmail, code: capturedOtp })
  });
  assert.equal(verify.status, 200);
  const cookie = verify.headers.get('set-cookie').split(';')[0];

  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).status, 200);

  // WebSocket connects via phase0Sessions on DatabaseAdmission without matchmaking.
  const sock = clientIO(baseUrl, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    extraHeaders: { Origin: 'http://localhost:5173', Cookie: cookie }
  });
  t.after(() => sock.disconnect());
  await new Promise((resolve, reject) => {
    sock.once('authenticated', resolve);
    sock.once('connect_error', reject);
  });

  // Profile GET, PUT, /discover, and /:id all route through DatabaseAdmission foreground lane.
  const admBeforeProfile = db.stats.admittedQueries.length;
  const selfProf = await fetch(`${baseUrl}/api/profile`, { headers: { Cookie: cookie } });
  assert.equal(selfProf.status, 200);
  const putProf = await fetch(`${baseUrl}/api/profile`, {
    method: 'PUT',
    headers: { Origin: 'http://localhost:5173', Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      displayName: 'Admitted Student',
      department: 'Computer Science',
      graduationYear: 2027,
      bio: 'Testing admitted discovery',
      interests: ['coding', 'ai'],
      visibility: 'all_colleges',
      showGraduationYear: true
    })
  });
  assert.equal(putProf.status, 200);
  const disc = await fetch(`${baseUrl}/api/profile/discover`, { headers: { Cookie: cookie } });
  assert.equal(disc.status, 200);
  assert.deepEqual((await disc.json()).profiles.map(p => p.id), [fid(2)]);
  const single = await fetch(`${baseUrl}/api/profile/${fid(2)}`, { headers: { Cookie: cookie } });
  assert.equal(single.status, 200);
  assert.ok(db.stats.admittedQueries.length > admBeforeProfile + 4);

  // Sign-out revokes session through critical-interactive lane & disconnects WS.
  const disconnected = new Promise(resolve => sock.once('disconnect', resolve));
  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', Cookie: cookie }
  });
  assert.equal(logout.status, 200);
  await disconnected;
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).status, 401);
  assert.equal(db.stats.directQueries.length, 2, 'Zero direct raw-pool queries may ever run after boot');
  assert.equal(rt.admissionDrained(), true);
});

test('Step 1.64 Req 3,4,5,10: disabled mode enforces admission bounds, preserves critical logout under saturation, and enforces 3s/8s deadlines', async t => {
  const errLogs = [];
  t.mock.method(console, 'error', (...args) => errLogs.push(args.map(String).join(' ')));

  // Part A: Lane saturation (BUSY / DB_ADMISSION_TIMEOUT) + critical logout lane isolation.
  const dbSat = createIntegratedPool({ includeMatchmakingTables: false });
  const profilesSat = new Map([
    [fid(1), { user_id: fid(1), department: 'CS', graduation_year: 2027, bio: 'Bio', interests_json: '["ai"]', visibility: 'all_colleges', show_graduation_year: 1, updated_at: 100 }]
  ]);
  const holdAuthGate = deferred();
  const holdFgGate = deferred();
  let holdAuth = false;
  let holdFg = false;
  const fgWaitBlocker = deferred();
  let activeFgGate = fgWaitBlocker;

  const { pool: satPool } = wrapPoolWithProfiles(dbSat, profilesSat, dbSat.data.blocks, {
    async onQueryHook(_kind, clean) {
      if (holdFg && clean.includes('FROM student_profiles') && clean.includes('WHERE user_id=?')) {
        await activeFgGate.promise;
      }
      if (holdAuth && clean.includes('FROM auth_sessions s JOIN users u')) {
        await holdAuthGate.promise;
      }
    }
  });

  const rtSat = createMatchmakingRuntime({
    enabled: false,
    pool: satPool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    port: 0,
    rateLimitEnabled: false
  });
  await rtSat.start({ listen: true });
  t.after(async () => {
    fgWaitBlocker.resolve();
    holdAuthGate.resolve();
    holdFgGate.resolve();
    await rtSat.shutdown({ timeoutMs: 2000 }).catch(() => {});
  });

  const baseUrl = `http://127.0.0.1:${rtSat.httpServer.address().port}`;
  const tok1 = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });
  const sock = clientIO(baseUrl, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    extraHeaders: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tok1}` }
  });
  t.after(() => sock.disconnect());
  await new Promise((resolve, reject) => {
    sock.once('authenticated', resolve);
    sock.once('connect_error', reject);
  });

  // Occupy both foreground slots (2/2), enqueue all 32 waiters, and verify 35th caller + HTTP /api/profile reject immediately with BUSY
  // while authentication lane remains free; queued waiters then expire cleanly at 250ms DB_ADMISSION_TIMEOUT.
  holdFg = true;
  const heldFg1 = [
    rtSat.profileDatabase.execute('SELECT user_id FROM student_profiles WHERE user_id=?', [fid(1)]),
    rtSat.profileDatabase.execute('SELECT user_id FROM student_profiles WHERE user_id=?', [fid(2)])
  ];
  heldFg1.forEach(p => p.catch(() => {}));
  while (rtSat.admission.snapshot().foreground.active < 2) {
    await turn();
  }

  const fgWaiters = Array.from({ length: 32 }, () => rtSat.profileDatabase.execute('SELECT user_id FROM student_profiles WHERE user_id=?', [fid(1)]));
  const settledFgP = Promise.allSettled(fgWaiters);
  assert.equal(rtSat.admission.snapshot().foreground.waiting, 32);
  await assert.rejects(rtSat.profileDatabase.execute('SELECT user_id FROM student_profiles WHERE user_id=?', [fid(1)]), { code: 'BUSY', status: 503 });

  const httpBusyProfile = await fetch(`${baseUrl}/api/profile`, {
    headers: { Cookie: `chatzy_session=${tok1}` }
  });
  assert.equal(httpBusyProfile.status, 503);
  const busyBody = await httpBusyProfile.json();
  assert.equal(busyBody.code, 'BUSY');
  assert.equal(busyBody.error.toLowerCase().includes('sql'), false);

  const settledFg = await settledFgP;
  assert.ok(settledFg.every(x => x.status === 'rejected' && x.reason?.code === 'DB_ADMISSION_TIMEOUT'));
  assert.equal(errLogs.some(l => l.includes('BUSY')), true);

  fgWaitBlocker.resolve();
  await Promise.allSettled(heldFg1);

  // Now saturate BOTH authentication (2/2) AND foreground (2/2); critical-interactive logout MUST still succeed promptly!
  activeFgGate = holdFgGate;
  holdAuth = true;
  const heldAuthPromises = [
    rtSat.authDatabase.execute('SELECT id FROM auth_sessions s JOIN users u WHERE s.id=? AND s.user_id=?', [fid(1002), fid(2)]),
    rtSat.authDatabase.execute('SELECT id FROM auth_sessions s JOIN users u WHERE s.id=? AND s.user_id=?', [fid(1003), fid(3)])
  ];
  const heldFgPromises = [
    rtSat.profileDatabase.execute('SELECT user_id FROM student_profiles WHERE user_id=?', [fid(1)]),
    rtSat.profileDatabase.execute('SELECT user_id FROM student_profiles WHERE user_id=?', [fid(2)])
  ];
  [...heldAuthPromises, ...heldFgPromises].forEach(p => p.catch(() => {}));
  while (rtSat.admission.snapshot().authentication.active < 2 || rtSat.admission.snapshot().foreground.active < 2) {
    await turn();
  }

  const disconnected = new Promise(resolve => sock.once('disconnect', resolve));
  const criticalLogout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tok1}` }
  });
  assert.equal(criticalLogout.status, 200);
  await disconnected;

  holdAuthGate.resolve();
  holdFgGate.resolve();
  await Promise.allSettled([...heldAuthPromises, ...heldFgPromises]);
  assert.equal(rtSat.admissionDrained(), true);

  // Part B: 3s SQL timeout & 8s cumulative transaction deadline enforcement via deterministic EngineClock.
  const clock = new EngineClock();
  const dbTime = createIntegratedPool({ includeMatchmakingTables: false });
  let hangQuery = true;
  let rejectHungDriver = null;
  const enteredHungSql = deferred();
  const { pool: baseTimePool, stats: timeStats } = wrapPoolWithProfiles(dbTime, new Map(), dbTime.data.blocks, {
    async onQueryHook(_kind, clean) {
      if (hangQuery && clean.includes('FROM student_profiles')) {
        enteredHungSql.resolve();
        await new Promise((_resolve, reject) => { rejectHungDriver = reject; });
      }
    }
  });
  const timePool = {
    ...baseTimePool,
    async getConnection() {
      const conn = await baseTimePool.getConnection();
      const streamListeners = new Map();
      conn.connection = {
        stream: {
          closed: false,
          once(ev, cb) {
            const list = streamListeners.get(ev) || [];
            list.push(cb);
            streamListeners.set(ev, list);
          },
          destroy(err) {
            this.closed = true;
            rejectHungDriver?.(err || Object.assign(new Error('Database operation disposed.'), { code: 'PROTOCOL_CONNECTION_LOST' }));
            rejectHungDriver = null;
            for (const cb of streamListeners.get('close') || []) cb();
          }
        }
      };
      return conn;
    }
  };
  const rtClock = createMatchmakingRuntime({
    enabled: false,
    pool: timePool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    now: clock.now,
    timers: clock,
    port: 0,
    rateLimitEnabled: false
  });
  t.after(() => {
    hangQuery = false;
    rejectHungDriver?.(Object.assign(new Error('Test teardown'), { code: 'PROTOCOL_CONNECTION_LOST' }));
    return rtClock.shutdown({ timeoutMs: 2000 }).catch(() => {});
  });

  // 3s single-SQL timeout destroys timed-out connection and releases admission permit cleanly.
  const sqlTimeoutP = rtClock.profileDatabase.execute('SELECT user_id FROM student_profiles WHERE user_id=?', [fid(1)]);
  const sqlRejected = assert.rejects(sqlTimeoutP, { code: 'DB_OPERATION_TIMEOUT', status: 503 });
  await enteredHungSql.promise;
  await turn();
  clock.advance(3000);
  await sqlRejected;
  assert.ok(timeStats.destroyed >= 1);
  assert.equal(rtClock.admission.snapshot().foreground.active, 0);

  // 8s cumulative operation budget spanning multiple fast steps (<3s each) fails cleanly at 8000ms.
  hangQuery = false;
  const conn = await rtClock.authDatabase.getConnection();
  await conn.beginTransaction();
  clock.advance(2900);
  await conn.execute('SELECT 1 AS ok', []);
  clock.advance(2900);
  await conn.execute('SELECT 1 AS ok', []);
  clock.advance(2200);
  await assert.rejects(conn.execute('SELECT 1 AS ok', []), { code: 'DB_OPERATION_TIMEOUT', status: 503 });
  conn.release();
  await turn();
  assert.equal(rtClock.admission.snapshot().authentication.active, 0);
});

test('Step 1.64 Req 9,10,11,13: adapter independence, pre-003 error preservation, OTP concurrency errors, and hung-query shutdown drain', async t => {
  // Req 13: Standalone createAdmittedDatabase operates with zero MatchmakingRepository or deploymentId.
  const dbAdp = createIntegratedPool({ includeMatchmakingTables: false });
  assert.throws(() => createAdmittedDatabase({}), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
  assert.throws(() => createAdmittedDatabase({ pool: dbAdp.pool, readLane: 'invalid-lane' }), { code: 'INVALID_DB_LANE' });
  assert.throws(() => createAdmittedDatabase({ pool: dbAdp.pool, sqlOperationTimeoutMs: 3001 }), { code: 'INVALID_DEADLINE' });
  assert.throws(() => createAdmittedDatabase({ pool: dbAdp.pool, operationDeadlineMs: 8001 }), { code: 'INVALID_DEADLINE' });
  const standaloneDb = createAdmittedDatabase({ pool: dbAdp.pool, readLane: 'foreground' });
  const [rows] = await standaloneDb.query('SELECT 1 AS ok', []);
  assert.deepEqual(rows, [{ ok: 1 }]);

  // Pre-003 ER_NO_SUCH_TABLE error propagates cleanly without destroying healthy connection; OTP TX ER_DUP_ENTRY normalized safely.
  const dbErr = createIntegratedPool({ includeMatchmakingTables: false });
  const { pool: pre003Pool, stats: pre003Stats } = wrapPoolWithProfiles(dbErr, new Map(), dbErr.data.blocks, {
    missingProfileTable: true
  });
  let injectInsertDup = false;
  let injectCommitDup = false;
  const origGetConn = pre003Pool.getConnection.bind(pre003Pool);
  const patchedPool = {
    ...pre003Pool,
    async getConnection() {
      const conn = await origGetConn();
      const baseExec = conn.execute.bind(conn);
      const baseQuery = conn.query.bind(conn);
      conn.execute = async (input, values = []) => {
        const clean = typeof input === 'string' ? input : input?.sql || '';
        if (injectInsertDup && clean.startsWith('INSERT INTO verification_otps')) {
          injectInsertDup = false;
          throw Object.assign(new Error('Duplicate key'), { code: 'ER_DUP_ENTRY', errno: 1062 });
        }
        return baseExec(input, values);
      };
      conn.query = async (input, values = []) => {
        const clean = typeof input === 'string' ? input : input?.sql || '';
        if (injectCommitDup && clean === 'COMMIT') {
          injectCommitDup = false;
          throw Object.assign(new Error('Commit conflict'), { code: 'ER_DUP_ENTRY', errno: 1062 });
        }
        return baseQuery(input, values);
      };
      return conn;
    }
  };

  const rtErr = createMatchmakingRuntime({
    enabled: false,
    pool: patchedPool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    port: 0,
    rateLimitEnabled: false
  });
  await rtErr.start({ listen: true });
  t.after(() => rtErr.shutdown({ timeoutMs: 2000 }).catch(() => {}));
  const baseUrl = `http://127.0.0.1:${rtErr.httpServer.address().port}`;
  const tok1 = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });

  // Pre-003 responses stay identical without destroying pooled connections.
  const profSelf = await fetch(`${baseUrl}/api/profile`, { headers: { Cookie: `chatzy_session=${tok1}` } });
  assert.equal(profSelf.status, 200);
  assert.equal((await profSelf.json()).schemaReady, false);
  const profDisc = await fetch(`${baseUrl}/api/profile/discover`, { headers: { Cookie: `chatzy_session=${tok1}` } });
  assert.equal(profDisc.status, 503);
  assert.equal(pre003Stats.destroyed, 0, 'Benign ER_NO_SUCH_TABLE must leave connection reusable');

  // Insert-phase ER_DUP_ENTRY -> 429; commit-phase ER_DUP_ENTRY -> 500 with clean rollback and release.
  injectInsertDup = true;
  const dupInsertRes = await fetch(`${baseUrl}/api/auth/request-otp`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'race@college.test', displayName: 'Race Student', adultAttested: true, mode: 'register' })
  });
  assert.equal(dupInsertRes.status, 429);

  injectCommitDup = true;
  const dupCommitRes = await fetch(`${baseUrl}/api/auth/request-otp`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'commit.fail@college.test', displayName: 'Commit Fail', adultAttested: true, mode: 'register' })
  });
  assert.equal(dupCommitRes.status, 500);
  assert.equal(rtErr.admissionDrained(), true);

  // Req 11: Hung in-flight disabled DB read prevents premature poolCloser.close() until settled.
  const dbShut = createIntegratedPool({ includeMatchmakingTables: false });
  const holdQuery = deferred();
  const enteredQuery = deferred();
  const { pool: shutPool } = wrapPoolWithProfiles(dbShut, new Map(), dbShut.data.blocks, {
    async onQueryHook(_kind, clean) {
      if (clean.includes('FROM student_profiles') && clean.includes('WHERE user_id=?')) {
        enteredQuery.resolve();
        await holdQuery.promise;
      }
    }
  });
  const rtShut = createMatchmakingRuntime({
    enabled: false,
    pool: shutPool,
    closePool: true,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    port: 0,
    rateLimitEnabled: false
  });
  await rtShut.start({ listen: false });
  const activeQueryP = rtShut.profileDatabase.execute('SELECT user_id FROM student_profiles WHERE user_id=?', [fid(1)]);
  await enteredQuery.promise;

  const shutHung = await rtShut.shutdown({ timeoutMs: 35 });
  assert.equal(shutHung.drained, false);
  assert.equal(shutHung.timedOut, true);
  assert.equal(shutHung.databaseDrained, false);
  assert.equal(shutHung.poolClosed, false, 'Shutdown must not close shared pool while disabled admission query is active');

  holdQuery.resolve();
  await activeQueryP;
  const shutClean = await rtShut.shutdown({ timeoutMs: 500 });
  assert.equal(shutClean.drained, true);
  assert.equal(shutClean.timedOut, false);
  assert.equal(shutClean.databaseDrained, true);
  assert.equal(shutClean.poolClosed, true);
  assert.equal(rtShut.admissionDrained(), true);
});

test('Step 1.66 AUD-65-01: disabled startup probes enforce 3s/8s deadlines, block pool.end() while hung, and reject new probes during shutdown', async t => {
  // 1. Concurrent shutdown while Probe 1 (SELECT 1 AS ok) is pending must NOT call pool.end() and must block Probe 2.
  {
    const probe1Gate = deferred();
    const probe1Entered = deferred();
    const queries = [];
    let endCalls = 0;
    let probe1Resolved = false;

    const pool = {
      async query(sql) {
        queries.push(sql);
        if (sql === 'SELECT 1 AS ok') {
          probe1Entered.resolve();
          await probe1Gate.promise;
          probe1Resolved = true;
          return [[{ ok: 1 }]];
        }
        return [[]];
      },
      async execute() { return [[], []]; },
      async getConnection() { return { execute: async () => [[], []], query: async () => [[], []], release() {}, destroy() {} }; },
      async end() {
        assert.equal(probe1Resolved, true, 'pool.end() must never run while startup Probe 1 is still active');
        endCalls++;
      }
    };

    const rt = createMatchmakingRuntime({
      enabled: false,
      pool,
      closePool: true,
      shutdownTimeoutMs: 50,
      webOrigins: ['http://localhost:5173'],
      collegeDomains: ['college.test'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      port: 0
    });

    const startP = rt.start({ listen: false });
    await probe1Entered.promise;

    const shut1 = await rt.shutdown({ timeoutMs: 30 });
    assert.equal(shut1.drained, false);
    assert.equal(shut1.timedOut, true);
    assert.equal(shut1.databaseDrained, false);
    assert.equal(shut1.poolClosed, false);
    assert.equal(endCalls, 0);

    probe1Gate.resolve();
    await assert.rejects(startP, { code: 'SERVICE_UNAVAILABLE', status: 503 });
    assert.deepEqual(queries, ['SELECT 1 AS ok'], 'Probe 2 must never launch once shutdown begins');

    const shut2 = await rt.shutdown({ timeoutMs: 200 });
    const shut3 = await rt.shutdown({ timeoutMs: 200 });
    assert.equal(shut2.drained, true);
    assert.equal(shut2.poolClosed, true);
    assert.deepEqual(shut3, shut2);
    assert.equal(endCalls, 1);
  }

  // 2. Concurrent shutdown while Probe 2 (auth_sessions LIMIT 0) is pending must NOT call pool.end() until Probe 2 settles.
  {
    const probe2Gate = deferred();
    const probe2Entered = deferred();
    let endCalls = 0;
    let probe2Resolved = false;

    const pool = {
      async query(sql) {
        if (sql === 'SELECT 1 AS ok') return [[{ ok: 1 }]];
        if (sql === 'SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0') {
          probe2Entered.resolve();
          await probe2Gate.promise;
          probe2Resolved = true;
          return [[]];
        }
        return [[]];
      },
      async execute() { return [[], []]; },
      async getConnection() { return { execute: async () => [[], []], query: async () => [[], []], release() {}, destroy() {} }; },
      async end() {
        assert.equal(probe2Resolved, true, 'pool.end() must never run while startup Probe 2 is still active');
        endCalls++;
      }
    };

    const rt = createMatchmakingRuntime({
      enabled: false,
      pool,
      closePool: true,
      shutdownTimeoutMs: 50,
      webOrigins: ['http://localhost:5173'],
      collegeDomains: ['college.test'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      port: 0
    });

    const startP = rt.start({ listen: false });
    await probe2Entered.promise;

    const shut1 = await rt.shutdown({ timeoutMs: 30 });
    assert.equal(shut1.drained, false);
    assert.equal(shut1.timedOut, true);
    assert.equal(shut1.databaseDrained, false);
    assert.equal(shut1.poolClosed, false);
    assert.equal(endCalls, 0);

    probe2Gate.resolve();
    await assert.rejects(startP, { code: 'SERVICE_UNAVAILABLE', status: 503 });
    assert.equal(rt.status().databaseDrained, true);
    assert.equal(rt.status().poolClosed, true);
    assert.equal(endCalls, 1);
  }

  // 3. Deterministic 3000ms startup probe timeout fails startup safely without falsely claiming cancellation or premature pool.end().
  for (const hungSql of ['SELECT 1 AS ok', 'SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0']) {
    const clock = new EngineClock();
    const probeGate = deferred();
    const probeEntered = deferred();
    let settled = false;
    let endCalls = 0;

    const pool = {
      async query(sql) {
        if (sql === hungSql) {
          probeEntered.resolve();
          await probeGate.promise;
          settled = true;
          return [[{ ok: 1 }]];
        }
        return [[{ ok: 1 }]];
      },
      async execute() { return [[], []]; },
      async getConnection() { return { execute: async () => [[], []], query: async () => [[], []], release() {}, destroy() {} }; },
      async end() {
        assert.equal(settled, true, `pool.end() must wait until timed-out probe "${hungSql}" finishes`);
        endCalls++;
      }
    };

    const rt = createMatchmakingRuntime({
      enabled: false,
      pool,
      closePool: true,
      shutdownTimeoutMs: 50,
      now: clock.now,
      timers: clock,
      webOrigins: ['http://localhost:5173'],
      collegeDomains: ['college.test'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      port: 0
    });

    const startP = rt.start({ listen: false });
    let capturedErr = null;
    const handledStart = startP.catch(err => { capturedErr = err; });
    await probeEntered.promise;
    await turn();

    clock.advance(3000);
    await turn();
    assert.equal(endCalls, 0);
    clock.advance(60);
    await handledStart;
    assert.equal(capturedErr?.code, 'DB_OPERATION_TIMEOUT');
    assert.equal(capturedErr?.status, 503);
    assert.equal(capturedErr?.message.toLowerCase().includes('cancel'), false);
    assert.equal(endCalls, 0, 'pool.end() still withheld after start() catch cleanup while probe remains unresolved');

    probeGate.resolve();
    await turn();
    const finalShut = await rt.shutdown({ timeoutMs: 200 });
    assert.equal(finalShut.drained, true);
    assert.equal(finalShut.poolClosed, true);
    assert.equal(endCalls, 1);
  }
});

test('Step 1.66 AUD-65-02 & AUD-65-03: owned statement tracking, draining guards, HTTP 503 error mapping, and disabled logout timeout', async t => {
  // 1. execute() and query() track gauges().owned and await completion in settle() without dropping admissionDrained().
  const gateExec = deferred();
  const gateQuery = deferred();
  const enteredExec = deferred();
  const enteredQuery = deferred();
  const dbOwned = createIntegratedPool({ includeMatchmakingTables: false });
  const baseGet = dbOwned.pool.getConnection.bind(dbOwned.pool);
  const ownedPool = {
    ...dbOwned.pool,
    async getConnection() {
      const c = await baseGet();
      const origE = c.execute.bind(c);
      const origQ = c.query.bind(c);
      c.execute = async (input, vals) => {
        const s = typeof input === 'string' ? input : input?.sql || '';
        if (s.includes('OWNED_EXEC')) { enteredExec.resolve(); await gateExec.promise; return [[{ ok: 1 }], []]; }
        return origE(input, vals);
      };
      c.query = async (input, vals) => {
        const s = typeof input === 'string' ? input : input?.sql || '';
        if (s.includes('OWNED_QUERY')) { enteredQuery.resolve(); await gateQuery.promise; return [[{ ok: 2 }], []]; }
        return origQ(input, vals);
      };
      return c;
    }
  };
  let drainingFlag = false;
  const adapter = createAdmittedDatabase({
    pool: ownedPool,
    readLane: 'foreground',
    isDraining: () => drainingFlag
  });
  const pExec = adapter.execute('SELECT 1 AS OWNED_EXEC', []);
  const pQuery = adapter.query('SELECT 2 AS OWNED_QUERY', []);
  await Promise.all([enteredExec.promise, enteredQuery.promise]);
  assert.equal(adapter.gauges().owned, 2);

  let settledResolved = false;
  const settleP = adapter.settle().then(() => { settledResolved = true; });
  await turn();
  assert.equal(settledResolved, false);

  gateExec.resolve();
  assert.deepEqual((await pExec)[0], [{ ok: 1 }]);
  await turn();
  assert.equal(adapter.gauges().owned, 1);
  assert.equal(settledResolved, false);

  // Draining guard refuses NEW execute/query/getConnection while allowing active query to finish.
  drainingFlag = true;
  await assert.rejects(adapter.execute('SELECT 1', []), { code: 'SERVICE_UNAVAILABLE', status: 503 });
  await assert.rejects(adapter.query('SELECT 1', []), { code: 'SERVICE_UNAVAILABLE', status: 503 });
  await assert.rejects(adapter.getConnection(), { code: 'SERVICE_UNAVAILABLE', status: 503 });

  gateQuery.resolve();
  assert.deepEqual((await pQuery)[0], [{ ok: 2 }]);
  await settleP;
  assert.equal(adapter.gauges().owned, 0);

  // 2. Real disabled HTTP runtime returns 503 DB_OPERATION_TIMEOUT on timed-out query & logout timeout preserves cookie/WS.
  const clock = new EngineClock();
  const dbHttp = createIntegratedPool({ includeMatchmakingTables: false });
  let hangProfileRead = false;
  let hangLogout = false;
  let rejectHung = null;
  const enteredHttpHang = deferred();
  const enteredLogoutHang = deferred();
  const { pool: baseHttpPool } = wrapPoolWithProfiles(dbHttp, new Map(), dbHttp.data.blocks, {
    async onQueryHook(_kind, clean) {
      if (hangProfileRead && clean.includes('FROM student_profiles')) {
        enteredHttpHang.resolve();
        await new Promise((_resolve, reject) => { rejectHung = reject; });
      }
      if (hangLogout && clean.startsWith('UPDATE auth_sessions SET revoked_at')) {
        enteredLogoutHang.resolve();
        await new Promise((_resolve, reject) => { rejectHung = reject; });
      }
    }
  });
  const httpPool = {
    ...baseHttpPool,
    async getConnection() {
      const conn = await baseHttpPool.getConnection();
      const listeners = new Map();
      conn.connection = {
        stream: {
          closed: false,
          once(ev, cb) { const list = listeners.get(ev) || []; list.push(cb); listeners.set(ev, list); },
          destroy(err) {
            this.closed = true;
            rejectHung?.(err || Object.assign(new Error('Disposed'), { code: 'PROTOCOL_CONNECTION_LOST' }));
            rejectHung = null;
            for (const cb of listeners.get('close') || []) cb();
          }
        }
      };
      return conn;
    }
  };
  const rt = createMatchmakingRuntime({
    enabled: false,
    pool: httpPool,
    closePool: true,
    now: clock.now,
    timers: clock,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    port: 0,
    rateLimitEnabled: false
  });
  await rt.start({ listen: true });
  t.after(async () => {
    hangProfileRead = false;
    hangLogout = false;
    rejectHung?.(Object.assign(new Error('Teardown'), { code: 'PROTOCOL_CONNECTION_LOST' }));
    await rt.shutdown({ timeoutMs: 200 }).catch(() => {});
  });

  const baseUrl = `http://127.0.0.1:${rt.httpServer.address().port}`;
  const tok1 = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });
  const sock = clientIO(baseUrl, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    extraHeaders: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tok1}` }
  });
  t.after(() => sock.disconnect());
  await new Promise((resolve, reject) => {
    sock.once('authenticated', resolve);
    sock.once('connect_error', reject);
  });

  // Unauthenticated /api/profile remains 401 cleanly.
  assert.equal((await fetch(`${baseUrl}/api/profile`)).status, 401);

  // Hung foreground profile query -> HTTP 503 with code DB_OPERATION_TIMEOUT and zero raw DB leaks.
  hangProfileRead = true;
  const profileReqP = fetch(`${baseUrl}/api/profile`, { headers: { Cookie: `chatzy_session=${tok1}` } });
  await enteredHttpHang.promise;
  await turn();
  clock.advance(3000);
  const profileRes = await profileReqP;
  assert.equal(profileRes.status, 503);
  const profileBody = await profileRes.json();
  assert.equal(profileBody.code, 'DB_OPERATION_TIMEOUT');
  assert.equal(profileBody.error.toLowerCase().includes('select'), false);
  hangProfileRead = false;

  // Hung critical logout -> HTTP 503 DB_OPERATION_TIMEOUT, preserves cookie & WS; subsequent logout succeeds cleanly.
  hangLogout = true;
  const logoutFailP = fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tok1}` }
  });
  await enteredLogoutHang.promise;
  await turn();
  clock.advance(3000);
  const logoutFailRes = await logoutFailP;
  assert.equal(logoutFailRes.status, 503);
  assert.equal((await logoutFailRes.json()).code, 'DB_OPERATION_TIMEOUT');
  assert.equal(logoutFailRes.headers.get('set-cookie'), null);
  assert.equal(sock.connected, true);

  hangLogout = false;
  const disconnected = new Promise(resolve => sock.once('disconnect', resolve));
  const logoutOk = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tok1}` }
  });
  assert.equal(logoutOk.status, 200);
  assert.ok(logoutOk.headers.get('set-cookie')?.startsWith('chatzy_session=;'));
  await disconnected;

  // Once shutdown starts, new disabled adapter operations are rejected immediately cleanly.
  await rt.shutdown({ timeoutMs: 200 });
  await assert.rejects(rt.authDatabase.execute('SELECT 1', []), { code: 'SERVICE_UNAVAILABLE', status: 503 });
  await assert.rejects(rt.profileDatabase.query('SELECT 1', []), { code: 'SERVICE_UNAVAILABLE', status: 503 });
  await assert.rejects(rt.criticalSessionDatabase.getConnection(), { code: 'SERVICE_UNAVAILABLE', status: 503 });
});
