import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { pool as unusedPool } from '../src/db.js';
import { apiErrorHandler } from '../src/http-errors.js';
import { createProfileRouter } from '../src/profile-routes.js';
import { createIntegratedHarness, createIntegratedPool, assertZeroResidue, fid, tokenFor } from './helpers/integrated-runtime.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import {
  MAX_GRADUATION_YEAR,
  MIN_GRADUATION_YEAR,
  SUGGESTED_INTERESTS,
  parseStoredInterests,
  projectPublicProfile,
  projectSelfProfile
} from '../src/profile-service.js';

after(() => unusedPool.end());

function makeInMemoryProfileDb({ users = new Map(), profiles = new Map(), blocks = new Map(), missingProfileTable = false, missingBlocksTable = false, capturedQueries = [] } = {}) {
  const txState = { active: false };

  function matchUsers(sql, values = []) {
    capturedQueries.push({ sql, values: [...values] });
    if (sql.includes('FROM users') && sql.includes('WHERE id=?')) {
      const u = users.get(values[0]);
      return [u ? [{ ...structuredClone(u) }] : []];
    }
    if (sql.includes('FROM student_profiles') && sql.includes('WHERE user_id=?')) {
      if (missingProfileTable) {
        throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      }
      const p = profiles.get(values[0]);
      return [p ? [{ ...structuredClone(p) }] : []];
    }
    if (sql.includes('FROM student_profiles p') && sql.includes('JOIN users u ON u.id = p.user_id') && sql.includes('WHERE u.id = ?')) {
      if (missingProfileTable) {
        throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      }
      if (sql.includes('FROM user_blocks') && missingBlocksTable) {
        throw Object.assign(new Error("Table 'chatzy.user_blocks' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      }
      const targetId = values[0];
      const u = users.get(targetId);
      const p = profiles.get(targetId);
      if (!u || !p) return [[]];
      if (sql.includes('FROM user_blocks') && values.length >= 3) {
        const viewerId = values[1];
        if (blocks.has(`${viewerId}:${targetId}`) || blocks.has(`${targetId}:${viewerId}`)) {
          return [[]];
        }
      }
      return [[{ ...structuredClone(u), ...structuredClone(p) }]];
    }
    throw new Error(`Unexpected execute SQL in profile mock: ${sql}`);
  }

  function runDiscoverQuery(sql, values = []) {
    capturedQueries.push({ sql, values: [...values] });
    if (missingProfileTable) {
      throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
    }
    if (sql.includes('FROM user_blocks') && missingBlocksTable) {
      throw Object.assign(new Error("Table 'chatzy.user_blocks' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
    }
    const viewerId = values[0];
    const limitPlusOne = Number(values[values.length - 2]);
    const offset = Number(values[values.length - 1]);
    const viewer = users.get(viewerId);
    const viewerDomain = viewer?.college_domain?.toLowerCase() ?? '';
    const hasBlocks = sql.includes('FROM user_blocks');

    // Parse domain allowlist size and optional WHERE clauses cleanly.
    const rows = [];
    for (const [id, p] of profiles.entries()) {
      const u = users.get(id);
      if (!u || id === viewerId) continue;
      if (u.status !== 'active' || Number(u.email_verified) !== 1 || Number(u.adult_attested) !== 1) continue;
      if (hasBlocks && (blocks.has(`${viewerId}:${id}`) || blocks.has(`${id}:${viewerId}`))) continue;
      if (p.visibility !== 'all_colleges' && !(p.visibility === 'same_college' && u.college_domain.toLowerCase() === viewerDomain)) {
        continue;
      }
      if (sql.includes('LOWER(u.college_domain) = ?') && values.includes(u.college_domain.toLowerCase()) === false) {
        continue;
      }
      rows.push({ ...structuredClone(u), ...structuredClone(p) });
    }
    rows.sort((a, b) => (b.updated_at - a.updated_at) || a.id.localeCompare(b.id));
    return [rows.slice(offset, offset + limitPlusOne)];
  }

  return {
    execute: async (sql, values = []) => matchUsers(sql, values),
    query: async (sql, values = []) => {
      if (sql.includes('FROM student_profiles p') && sql.includes('LIMIT ? OFFSET ?')) {
        return runDiscoverQuery(sql, values);
      }
      throw new Error(`Unexpected query SQL in profile mock: ${sql}`);
    },
    getConnection: async () => {
      let rolledBack = false;
      let committed = false;
      let released = false;
      const pendingUsers = new Map(users);
      const pendingProfiles = new Map(profiles);
      return {
        beginTransaction: async () => { txState.active = true; },
        execute: async (sql, values = []) => {
          if (sql.startsWith('SELECT id, email, display_name')) {
            const u = pendingUsers.get(values[0]);
            return [u ? [{ ...structuredClone(u) }] : []];
          }
          if (sql.startsWith('UPDATE users SET display_name=?')) {
            const [displayName, userId, status] = values;
            const u = pendingUsers.get(userId);
            if (!u || u.status !== status) return [{ affectedRows: 0 }];
            pendingUsers.set(userId, { ...u, display_name: displayName });
            return [{ affectedRows: 1 }];
          }
          if (sql.startsWith('INSERT INTO student_profiles')) {
            if (missingProfileTable) {
              throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
            }
            const [user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at] = values;
            pendingProfiles.set(user_id, {
              user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at
            });
            return [{ affectedRows: 1 }];
          }
          throw new Error(`Unexpected tx SQL: ${sql}`);
        },
        commit: async () => {
          if (rolledBack) throw new Error('Already rolled back');
          committed = true;
          txState.active = false;
          users.clear();
          for (const [k, v] of pendingUsers) users.set(k, v);
          profiles.clear();
          for (const [k, v] of pendingProfiles) profiles.set(k, v);
        },
        rollback: async () => {
          rolledBack = true;
          txState.active = false;
        },
        release: () => {
          released = true;
          assert.equal(released, true);
        }
      };
    }
  };
}

async function mountIsolatedProfileServer(t, { users, profiles, blocks, domains = ['college.test', 'campus.edu'], includeBlocksFilter, missingProfileTable = false, missingBlocksTable = false, rateLimitEnabled = false, capturedQueries = [] } = {}) {
  let nowTs = 1_750_000_000_000;
  const database = makeInMemoryProfileDb({ users, profiles, blocks, missingProfileTable, missingBlocksTable, capturedQueries });
  const sessions = {
    requireAuth: (req, res, next) => {
      const uid = req.headers['x-test-user'];
      const u = uid ? users.get(uid) : null;
      if (!u) return res.status(401).json({ error: 'Unauthorized' });
      req.user = { id: u.id, email: u.email, displayName: u.display_name, collegeDomain: u.college_domain };
      req.sessionId = fid(9000);
      next();
    }
  };
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  app.use(cookieParser());
  app.use('/api/profile', createProfileRouter({
    database,
    sessions,
    collegeDomains: domains,
    ...(includeBlocksFilter !== undefined ? { includeBlocksFilter } : {}),
    rateLimitEnabled,
    now: () => { nowTs += 100; return nowTs; }
  }));
  app.use(apiErrorHandler);

  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function request(route, { method = 'GET', userId = null, body, rawBody } = {}) {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        ...(userId ? { 'x-test-user': userId } : {}),
        ...(body !== undefined || rawBody !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(3000)
    });
    return { status: res.status, body: await res.json() };
  }
  return { request, users, profiles };
}

function seedPopulation() {
  const users = new Map([
    [fid(1), { id: fid(1), email: 'alice@college.test', display_name: 'Alice One', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' }],
    [fid(2), { id: fid(2), email: 'bob@college.test', display_name: 'Bob Two', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' }],
    [fid(3), { id: fid(3), email: 'carol@campus.edu', display_name: 'Carol Three', college_domain: 'campus.edu', email_verified: 1, adult_attested: 1, status: 'active' }],
    [fid(4), { id: fid(4), email: 'dave@campus.edu', display_name: 'Dave Hidden', college_domain: 'campus.edu', email_verified: 1, adult_attested: 1, status: 'active' }],
    [fid(5), { id: fid(5), email: 'eve@college.test', display_name: 'Eve Banned', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'suspended' }],
    [fid(6), { id: fid(6), email: 'frank@campus.edu', display_name: 'Frank Blocked', college_domain: 'campus.edu', email_verified: 1, adult_attested: 1, status: 'active' }],
    [fid(7), { id: fid(7), email: 'grace@campus.edu', display_name: 'Grace Campus', college_domain: 'campus.edu', email_verified: 1, adult_attested: 1, status: 'active' }],
    [fid(8), { id: fid(8), email: 'helen@college.test', display_name: 'Helen ReverseBlocked', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' }]
  ]);
  const profiles = new Map([
    [fid(2), { user_id: fid(2), department: 'Robotics', graduation_year: 2027, bio: 'Building Autonomous Rovers', interests_json: JSON.stringify(['coding', 'ai']), visibility: 'all_colleges', show_graduation_year: 1, updated_at: 100 }],
    [fid(3), { user_id: fid(3), department: 'Design & Art', graduation_year: 2028, bio: 'Painting murals & UI design', interests_json: JSON.stringify(['painting', 'design']), visibility: 'all_colleges', show_graduation_year: 0, updated_at: 200 }],
    [fid(4), { user_id: fid(4), department: 'Hidden Dept', graduation_year: 2026, bio: 'Should never leak', interests_json: JSON.stringify(['ai']), visibility: 'hidden', show_graduation_year: 1, updated_at: 300 }],
    [fid(5), { user_id: fid(5), department: 'CS', graduation_year: 2026, bio: 'Suspended', interests_json: JSON.stringify(['ai']), visibility: 'all_colleges', show_graduation_year: 1, updated_at: 400 }],
    [fid(6), { user_id: fid(6), department: 'Music', graduation_year: 2027, bio: 'Blocked peer', interests_json: JSON.stringify(['music']), visibility: 'all_colleges', show_graduation_year: 1, updated_at: 500 }],
    [fid(7), { user_id: fid(7), department: 'Physics', graduation_year: 2029, bio: 'Campus-only student', interests_json: JSON.stringify(['physics', 'coding']), visibility: 'same_college', show_graduation_year: 1, updated_at: 600 }],
    [fid(8), { user_id: fid(8), department: 'Math', graduation_year: 2027, bio: 'Blocked viewer', interests_json: JSON.stringify(['coding']), visibility: 'all_colleges', show_graduation_year: 1, updated_at: 700 }]
  ]);
  const blocks = new Map([
    [`${fid(1)}:${fid(6)}`, { blocker_id: fid(1), blocked_id: fid(6) }],
    [`${fid(8)}:${fid(1)}`, { blocker_id: fid(8), blocked_id: fid(1) }]
  ]);
  return { users, profiles, blocks };
}

test('Unauthenticated callers cannot read, edit, or discover profiles', async t => {
  const { users, profiles, blocks } = seedPopulation();
  const h = await mountIsolatedProfileServer(t, { users, profiles, blocks });

  for (const [method, route, body] of [
    ['GET', '/api/profile', undefined],
    ['PUT', '/api/profile', { displayName: 'Nobody', visibility: 'hidden', interests: [] }],
    ['GET', '/api/profile/discover', undefined],
    ['GET', `/api/profile/${fid(2)}`, undefined],
    ['PUT', `/api/profile/${fid(2)}`, { displayName: 'Hijack' }]
  ]) {
    const res = await h.request(route, { method, body });
    assert.equal(res.status, 401, `${method} ${route} should require auth`);
  }
});

test('Self profile completion defaults to hidden privacy and saves valid edits cleanly', async t => {
  const { users, profiles, blocks } = seedPopulation();
  const h = await mountIsolatedProfileServer(t, { users, profiles, blocks });

  const initial = await h.request('/api/profile', { userId: fid(1) });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.schemaReady, true);
  assert.equal(initial.body.profile.visibility, 'hidden');
  assert.equal(initial.body.profile.email, 'alice@college.test');
  assert.equal(initial.body.profile.completion.completedCount, 1);
  assert.equal(initial.body.profile.completion.percent, 20);
  assert.equal(initial.body.profile.completion.isComplete, false);

  const saved = await h.request('/api/profile', {
    method: 'PUT',
    userId: fid(1),
    body: {
      displayName: '  Alice   Renamed ',
      department: '  Computer   Science ',
      graduationYear: 2027,
      bio: 'Hello\r\ncampus!  ',
      interests: ['AI', 'Coding', 'ai'],
      visibility: 'all_colleges',
      showGraduationYear: false
    }
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.profile.displayName, 'Alice Renamed');
  assert.equal(saved.body.profile.department, 'Computer Science');
  assert.equal(saved.body.profile.graduationYear, 2027);
  assert.equal(saved.body.profile.bio, 'Hello\ncampus!');
  assert.deepEqual(saved.body.profile.interests, ['ai', 'coding']);
  assert.equal(saved.body.profile.visibility, 'all_colleges');
  assert.equal(saved.body.profile.showGraduationYear, false);
  assert.equal(saved.body.profile.completion.percent, 100);
  assert.equal(saved.body.profile.completion.isComplete, true);
  assert.equal(h.users.get(fid(1)).display_name, 'Alice Renamed');
});

test('Input validation rejects bad values, HTML injection, prototype keys, and extra ownership fields', async t => {
  const { users, profiles, blocks } = seedPopulation();
  const h = await mountIsolatedProfileServer(t, { users, profiles, blocks });

  const base = {
    displayName: 'Alice One',
    department: 'CS',
    graduationYear: 2026,
    bio: 'Valid bio',
    interests: ['coding'],
    visibility: 'hidden',
    showGraduationYear: true
  };

  for (const patch of [
    { displayName: 'A' },
    { displayName: 'Alice <script>' },
    { department: 'CS <bad>' },
    { department: 'd'.repeat(81) },
    { graduationYear: 2015 },
    { graduationYear: 2040 },
    { graduationYear: 'twenty' },
    { bio: 'x'.repeat(281) },
    { bio: 'bad\u0000null' },
    { bio: '<img src=x>' },
    { interests: 'coding' },
    { interests: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] },
    { interests: ['bad<tag>'] },
    { visibility: 'public_everywhere' },
    { showGraduationYear: 'yes' },
    { userId: fid(2) },
    { id: fid(2) },
    { email: 'spoof@college.test' },
    { collegeDomain: 'campus.edu' }
  ]) {
    const res = await h.request('/api/profile', { method: 'PUT', userId: fid(1), body: { ...base, ...patch } });
    assert.equal(res.status, 400, `Expected 400 for patch ${JSON.stringify(patch)}`);
  }

  // Prototype-pollution JSON payload fails closed.
  const protoRes = await h.request('/api/profile', {
    method: 'PUT',
    userId: fid(1),
    rawBody: JSON.stringify(base).slice(0, -1) + ',"__proto__":{"polluted":true}}'
  });
  assert.equal(protoRes.status, 400);
  assert.equal(({}).polluted, undefined);

  // Query validation rejects HPP arrays, unknown parameters, unsupported college, invalid limits.
  for (const q of [
    '?unknown=1',
    '?scope=everywhere',
    '?college=evil.edu',
    '?college=college.test&college=campus.edu',
    '?limit=25',
    '?limit=abc',
    '?offset=501',
    '?q=' + encodeURIComponent('<script>'),
    '?interest=' + encodeURIComponent('bad<tag>')
  ]) {
    const res = await h.request(`/api/profile/discover${q}`, { userId: fid(1) });
    assert.equal(res.status, 400, `Expected 400 for discover query ${q}`);
  }
});

test('Discovery and single-profile views enforce privacy, college scoping, interest precision, anti-enumeration, and block filters', async t => {
  const { users, profiles, blocks } = seedPopulation();
  const h = await mountIsolatedProfileServer(t, { users, profiles, blocks });

  // Viewer Alice (college.test): sees Bob (all_colleges) and Carol (all_colleges, year hidden!),
  // NEVER Dave (hidden), Eve (suspended), Frank (blocked), or Grace (same_college on campus.edu).
  const aliceDiscover = await h.request('/api/profile/discover', { userId: fid(1) });
  assert.equal(aliceDiscover.status, 200);
  assert.deepEqual(aliceDiscover.body.profiles.map(p => p.id), [fid(3), fid(2)]);

  const carolCard = aliceDiscover.body.profiles.find(p => p.id === fid(3));
  assert.equal(carolCard.graduationYear, null, 'showGraduationYear=false must hide graduationYear');
  const aliceSerialized = JSON.stringify(aliceDiscover.body);
  for (const privateEmail of ['bob@college.test', 'carol@campus.edu', 'dave@campus.edu', 'eve@college.test', 'frank@campus.edu', 'grace@campus.edu']) {
    assert.equal(aliceSerialized.includes(privateEmail), false, `Must never expose ${privateEmail}`);
  }
  assert.equal(aliceSerialized.includes('Hidden Dept'), false);
  assert.equal(aliceSerialized.includes('Alice One'), false);

  // Interest filter 'ai' must NOT match Carol's 'painting' even though substring '%ai%' appears in SQL!
  const aiFiltered = await h.request('/api/profile/discover?interest=ai', { userId: fid(1) });
  assert.equal(aiFiltered.status, 200);
  assert.deepEqual(aiFiltered.body.profiles.map(p => p.id), [fid(2)]);

  // Viewer Carol (campus.edu) sees Grace (same_college campus.edu) in addition to Bob/Frank!
  const carolDiscover = await h.request('/api/profile/discover?scope=same_college', { userId: fid(3) });
  assert.equal(carolDiscover.status, 200);
  assert.ok(carolDiscover.body.profiles.some(p => p.id === fid(7)));
  assert.equal(carolDiscover.body.profiles.some(p => p.id === fid(4)), false, 'hidden never visible even on same college');

  // Direct /:id lookup returns uniform 404 for hidden, suspended, blocked (both directions), cross-college same_college, and nonexistent UUIDs.
  for (const forbiddenId of [fid(4), fid(5), fid(6), fid(7), fid(8), fid(999)]) {
    const res = await h.request(`/api/profile/${forbiddenId}`, { userId: fid(1) });
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'Profile not found.');
  }
  assert.equal((await h.request('/api/profile/not-a-uuid', { userId: fid(1) })).status, 400);

  // Reverse direction check: Frank (fid(6)) and Helen (fid(8)) also cannot discover or view Alice (fid(1)).
  await h.request('/api/profile', {
    method: 'PUT',
    userId: fid(1),
    body: { displayName: 'Alice Public', visibility: 'all_colleges', interests: ['coding'] }
  });
  for (const blockedViewer of [fid(6), fid(8)]) {
    const disc = await h.request('/api/profile/discover', { userId: blockedViewer });
    assert.equal(disc.status, 200);
    assert.equal(disc.body.profiles.some(p => p.id === fid(1)), false);
    assert.equal((await h.request(`/api/profile/${fid(1)}`, { userId: blockedViewer })).status, 404);
  }

  // Bob's public profile works and masks email; Alice's own /:id returns self profile cleanly.
  const bobView = await h.request(`/api/profile/${fid(2)}`, { userId: fid(1) });
  assert.equal(bobView.status, 200);
  assert.equal(bobView.body.isSelf, false);
  assert.equal(bobView.body.profile.email, undefined);
  assert.equal(bobView.body.profile.graduationYear, 2027);

  // Cross-user writes/deletes to /:id always fail closed with 403.
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await h.request(`/api/profile/${fid(2)}`, { method, userId: fid(1), body: { displayName: 'Override' } });
    assert.equal(res.status, 403);
  }
});

test('Missing student_profiles table (pre-003 migration) fails safely without crashing auth or /api/profile GET', async t => {
  const { users, profiles, blocks } = seedPopulation();
  const h = await mountIsolatedProfileServer(t, { users, profiles, blocks, missingProfileTable: true });

  const selfRes = await h.request('/api/profile', { userId: fid(1) });
  assert.equal(selfRes.status, 200);
  assert.equal(selfRes.body.schemaReady, false);
  assert.equal(selfRes.body.profile.visibility, 'hidden');

  const putRes = await h.request('/api/profile', {
    method: 'PUT',
    userId: fid(1),
    body: { displayName: 'Alice One', visibility: 'hidden', interests: [] }
  });
  assert.equal(putRes.status, 503);

  const discoverRes = await h.request('/api/profile/discover', { userId: fid(1) });
  assert.equal(discoverRes.status, 503);
});

test('PUT /api/profile enforces independent write rate limiting', async t => {
  const { users, profiles, blocks } = seedPopulation();
  const h = await mountIsolatedProfileServer(t, { users, profiles, blocks, rateLimitEnabled: true });

  const valid = { displayName: 'Alice Rate', visibility: 'hidden', interests: [] };
  for (let i = 0; i < 30; i++) {
    assert.equal((await h.request('/api/profile', { method: 'PUT', userId: fid(1), body: valid })).status, 200);
  }
  assert.equal((await h.request('/api/profile', { method: 'PUT', userId: fid(1), body: valid })).status, 429);
});

test('Integrated runtime wiring: /api/profile enforces JWT session fence, Origin 403, DatabaseAdmission, and clean shutdown', async t => {
  const h = createIntegratedHarness(t, {
    autoStartEngine: false,
    collegeDomains: ['college.test', 'campus.edu']
  });

  // Extend mock pool cleanly in-test to serve student_profiles + display_name updates without modifying shared harnesses.
  const profiles = new Map();
  const origGetConn = h.db.pool.getConnection.bind(h.db.pool);
  h.db.pool.getConnection = async () => {
    const raw = await origGetConn();
    const origExec = raw.execute.bind(raw);
    const origQuery = raw.query.bind(raw);
    raw.execute = async (input, values = []) => {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      if (sql.includes('FROM users') && sql.includes('FOR UPDATE') && sql.includes('WHERE id=?')) {
        const u = h.db.data.users.get(values[0]);
        return [[u ? structuredClone(u) : undefined].filter(Boolean), []];
      }
      if (sql.includes('FROM users WHERE id=?')) {
        const u = h.db.data.users.get(values[0]);
        return [[u ? structuredClone(u) : undefined].filter(Boolean), []];
      }
      if (sql.startsWith('UPDATE users SET display_name=? WHERE id=?')) {
        const u = h.db.data.users.get(values[1]);
        if (u && u.status === values[2]) u.display_name = values[0];
        return [{ affectedRows: u ? 1 : 0 }, []];
      }
      if (sql.includes('FROM student_profiles') && sql.includes('WHERE user_id=?')) {
        const p = profiles.get(values[0]);
        return [[p ? structuredClone(p) : undefined].filter(Boolean), []];
      }
      if (sql.startsWith('INSERT INTO student_profiles')) {
        const [user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at] = values;
        profiles.set(user_id, { user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at });
        return [{ affectedRows: 1 }, []];
      }
      return origExec(input, values);
    };
    raw.query = async (input, values = []) => {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      if (sql.includes('FROM student_profiles p') && sql.includes('LIMIT ? OFFSET ?')) {
        const viewerId = values[0];
        const rows = [];
        for (const [id, p] of profiles.entries()) {
          const u = h.db.data.users.get(id);
          if (!u || id === viewerId || p.visibility === 'hidden') continue;
          rows.push({ ...structuredClone(u), ...structuredClone(p) });
        }
        return [rows, []];
      }
      return origQuery(input, values);
    };
    return raw;
  };

  await h.runtime.start();
  h.db.addSession(1001, 1);
  h.db.addSession(1002, 2);
  const tokA = h.token(1, 1001);
  const tokB = h.token(2, 1002);

  // Disallowed Origin rejected with 403 on PUT /api/profile.
  const evilOrigin = await h.request('/api/profile', {
    method: 'PUT',
    token: tokA,
    origin: 'https://evil.example',
    body: { displayName: 'Evil', visibility: 'hidden', interests: [] }
  });
  assert.equal(evilOrigin.status, 403);

  // Valid update through DatabaseAdmission + SessionFences.
  const updatedA = await h.request('/api/profile', {
    method: 'PUT',
    token: tokA,
    body: {
      displayName: 'Verified One',
      department: 'Mathematics',
      graduationYear: 2027,
      bio: 'Linear algebra fan',
      interests: ['coding'],
      visibility: 'all_colleges',
      showGraduationYear: true
    }
  });
  assert.equal(updatedA.status, 200);
  assert.equal(updatedA.body.profile.completion.percent, 100);

  // Auth /api/auth/me reflects updated displayName while user 2 discovers user 1 without email leak.
  const meA = await h.request('/api/auth/me', { token: tokA });
  assert.equal(meA.status, 200);
  assert.equal(meA.body.user.displayName, 'Verified One');

  const discB = await h.request('/api/profile/discover', { token: tokB });
  assert.equal(discB.status, 200);
  assert.equal(discB.body.profiles.length, 1);
  assert.equal(discB.body.profiles[0].displayName, 'Verified One');
  assert.equal(JSON.stringify(discB.body).includes('synthetic-1@college.test'), false);

  // Revoking session immediately denies /api/profile with 401.
  await h.runtime.sessions.revokeSession(tokA);
  assert.equal((await h.request('/api/profile', { token: tokA })).status, 401);

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, h.db);
});

test('Step 1.38 Privacy & Blocking: matchmaking-disabled runtime still enforces bidirectional user_blocks and fails closed when user_blocks is missing', async t => {
  const db = createIntegratedPool({ users: [1, 2, 3, 4] });
  const profiles = new Map([
    [fid(1), { user_id: fid(1), department: 'CS', graduation_year: 2027, bio: 'Alice bio', interests_json: JSON.stringify(['coding']), visibility: 'all_colleges', show_graduation_year: 1, updated_at: 100 }],
    [fid(2), { user_id: fid(2), department: 'Math', graduation_year: 2027, bio: 'Bob bio', interests_json: JSON.stringify(['ai']), visibility: 'all_colleges', show_graduation_year: 1, updated_at: 200 }],
    [fid(3), { user_id: fid(3), department: 'Art', graduation_year: 2028, bio: 'Carol bio', interests_json: JSON.stringify(['design']), visibility: 'all_colleges', show_graduation_year: 1, updated_at: 300 }],
    [fid(4), { user_id: fid(4), department: 'Bio', graduation_year: 2028, bio: 'Dave hidden', interests_json: JSON.stringify(['research']), visibility: 'hidden', show_graduation_year: 1, updated_at: 400 }]
  ]);
  // Bidirectional blocks: user 1 blocked user 2, and user 3 blocked user 1.
  db.data.blocks.set(`${fid(1)}:${fid(2)}`, { blocker_id: fid(1), blocked_id: fid(2), created_at: 10 });
  db.data.blocks.set(`${fid(3)}:${fid(1)}`, { blocker_id: fid(3), blocked_id: fid(1), created_at: 20 });

  const pool = {
    ...db.pool,
    async getConnection() {
      const conn = await db.pool.getConnection();
      const origExec = conn.execute.bind(conn);
      const origQuery = conn.query.bind(conn);
      conn.execute = async (input, values = []) => {
        const clean = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        if (clean.startsWith('SELECT id, email, display_name') && clean.includes('FROM users WHERE id=?')) {
          const u = db.data.users.get(values[0]);
          return [u ? [structuredClone(u)] : [], []];
        }
        if (clean.includes('FROM student_profiles') && clean.includes('WHERE user_id=?')) {
          const p = profiles.get(values[0]);
          return [p ? [structuredClone(p)] : [], []];
        }
        if (clean.includes('FROM student_profiles p') && clean.includes('WHERE u.id = ?')) {
          assert.ok(clean.includes('FROM user_blocks'), 'Disabled runtime /:id must include user_blocks filter');
          const targetId = values[0];
          const viewerId = values[1];
          const u = db.data.users.get(targetId);
          const p = profiles.get(targetId);
          if (!u || !p) return [[], []];
          if (db.data.blocks.has(`${viewerId}:${targetId}`) || db.data.blocks.has(`${targetId}:${viewerId}`)) {
            return [[], []];
          }
          return [[{ ...structuredClone(u), ...structuredClone(p) }], []];
        }
        return origExec(input, values);
      };
      conn.query = async (input, values = []) => {
        const clean = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        if (clean.includes('FROM student_profiles p') && clean.includes('LIMIT ? OFFSET ?')) {
          assert.ok(clean.includes('FROM user_blocks'), 'Disabled runtime /discover must include user_blocks filter');
          const viewerId = values[0];
          const rows = [];
          for (const [id, p] of profiles.entries()) {
            const u = db.data.users.get(id);
            if (!u || id === viewerId || p.visibility === 'hidden') continue;
            if (db.data.blocks.has(`${viewerId}:${id}`) || db.data.blocks.has(`${id}:${viewerId}`)) continue;
            rows.push({ ...structuredClone(u), ...structuredClone(p) });
          }
          return [rows, []];
        }
        return origQuery(input, values);
      };
      return conn;
    }
  };

  const disabledRuntime = createMatchmakingRuntime({
    enabled: false,
    pool,
    deploymentId: null,
    collegeDomains: ['college.test'],
    webOrigins: ['http://localhost:5173'],
    port: 0,
    rateLimitEnabled: false
  });
  await disabledRuntime.start({ listen: true });
  t.after(async () => { await disabledRuntime.shutdown({ timeoutMs: 2000 }).catch(() => {}); });

  pool.execute = async () => {
    throw new Error('FORBIDDEN: disabled /api/profile* request bypassed DatabaseAdmission via pool.execute');
  };
  pool.query = async () => {
    throw new Error('FORBIDDEN: disabled /api/profile* request bypassed DatabaseAdmission via pool.query');
  };

  const port = disabledRuntime.httpServer.address().port;
  const tok1 = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });
  const tok2 = tokenFor(fid(2), { jwtid: fid(1002), expiresIn: '2h' });
  const tok3 = tokenFor(fid(3), { jwtid: fid(1003), expiresIn: '2h' });

  const disc1 = await (await fetch(`http://127.0.0.1:${port}/api/profile/discover`, {
    headers: { Cookie: `chatzy_session=${tok1}` }
  })).json();
  assert.deepEqual(disc1.profiles, [], 'Blocked targets in both directions must not appear even when matchmaking is disabled');

  const direct2 = await fetch(`http://127.0.0.1:${port}/api/profile/${fid(2)}`, {
    headers: { Cookie: `chatzy_session=${tok1}` }
  });
  assert.equal(direct2.status, 404);

  const direct3 = await fetch(`http://127.0.0.1:${port}/api/profile/${fid(3)}`, {
    headers: { Cookie: `chatzy_session=${tok1}` }
  });
  assert.equal(direct3.status, 404);

  // Reverse views for users 2 and 3 also exclude user 1 and hidden user 4, while seeing each other cleanly.
  const disc2 = await (await fetch(`http://127.0.0.1:${port}/api/profile/discover`, {
    headers: { Cookie: `chatzy_session=${tok2}` }
  })).json();
  assert.deepEqual(disc2.profiles.map(p => p.id), [fid(3)]);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/profile/${fid(1)}`, {
    headers: { Cookie: `chatzy_session=${tok3}` }
  })).status, 404);

  // Missing user_blocks table fails closed with 503 instead of misclassifying as missing student_profiles or 404.
  const { users, profiles: pMap, blocks: bMap } = seedPopulation();
  const hMissingBlocks = await mountIsolatedProfileServer(t, { users, profiles: pMap, blocks: bMap, missingBlocksTable: true });
  const selfOk = await hMissingBlocks.request('/api/profile', { userId: fid(1) });
  assert.equal(selfOk.status, 200);
  assert.equal(selfOk.body.schemaReady, true);
  assert.equal((await hMissingBlocks.request('/api/profile/discover', { userId: fid(1) })).status, 503);
  assert.equal((await hMissingBlocks.request(`/api/profile/${fid(2)}`, { userId: fid(1) })).status, 503);
});

test('Step 1.38 Interests & Legacy Data: aligns suggested defaults without gaming, preserves existing legacy tags, and filters SQL interest accurately', async t => {
  assert.deepEqual(SUGGESTED_INTERESTS, ['coding', 'ai', 'design', 'research', 'startups', 'music', 'photography', 'sports']);
  assert.equal(SUGGESTED_INTERESTS.includes('gaming'), false);

  // parseStoredInterests handles arrays and JSON strings uniformly while preserving valid legacy 'gaming' tags and dropping invalid entries.
  assert.deepEqual(parseStoredInterests(['Gaming', 'Invalid!', 'research', 'RESEARCH']), ['gaming', 'research']);
  assert.deepEqual(parseStoredInterests(JSON.stringify(['gaming', 'x', 'ai'])), ['gaming', 'ai']);

  // Out-of-bounds graduationYear values in storage never leak into projections.
  assert.equal(projectSelfProfile(
    { id: fid(1), email: 'a@college.test', display_name: 'Alice', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' },
    { graduation_year: MAX_GRADUATION_YEAR + 1, interests_json: '["gaming"]', visibility: 'hidden', show_graduation_year: 1 }
  ).graduationYear, null);
  assert.equal(projectPublicProfile({
    id: fid(2), display_name: 'Bob', college_domain: 'college.test', department: null, graduation_year: MIN_GRADUATION_YEAR - 1, bio: null, interests_json: '["gaming"]', visibility: 'all_colleges', show_graduation_year: 1
  }).graduationYear, null);

  const { users, profiles, blocks } = seedPopulation();
  profiles.set(fid(2), { ...profiles.get(fid(2)), interests_json: JSON.stringify(['gaming', 'ai']) });
  const capturedQueries = [];
  const h = await mountIsolatedProfileServer(t, { users, profiles, blocks, capturedQueries });

  // GET /api/profile returns aligned non-gaming defaults while preserving legacy stored 'gaming' tag on fid(2).
  const bobSelf = await h.request('/api/profile', { userId: fid(2) });
  assert.equal(bobSelf.status, 200);
  assert.deepEqual(bobSelf.body.suggestedInterests, SUGGESTED_INTERESTS);
  assert.deepEqual(bobSelf.body.profile.interests, ['gaming', 'ai']);

  // Existing student can save profile retaining legacy 'gaming' tag cleanly alongside 'research'.
  const saveLegacy = await h.request('/api/profile', {
    method: 'PUT',
    userId: fid(2),
    body: {
      displayName: 'Bob Two',
      department: 'Robotics',
      graduationYear: 2027,
      bio: 'Autonomous systems',
      interests: ['gaming', 'research'],
      visibility: 'all_colleges',
      showGraduationYear: true
    }
  });
  assert.equal(saveLegacy.status, 200);
  assert.deepEqual(saveLegacy.body.profile.interests, ['gaming', 'research']);

  // Invalid interest submissions still fail server-side with 400.
  for (const badInterests of [['x'], ['a'.repeat(25)], ['-bad'], ['bad-'], ['bad!tag'], ['bad<tag>']]) {
    const res = await h.request('/api/profile', {
      method: 'PUT',
      userId: fid(2),
      body: { displayName: 'Bob Two', visibility: 'all_colleges', interests: badInterests }
    });
    assert.equal(res.status, 400);
  }

  // Querying by interest emits JSON-quoted LIKE pattern (%"ai"%) to prevent substring collisions like 'painting' in SQL pagination.
  const discAi = await h.request('/api/profile/discover?interest=ai', { userId: fid(1) });
  assert.equal(discAi.status, 200);
  const lastDiscoverQuery = capturedQueries.filter(q => q.sql.includes('FROM student_profiles p') && q.sql.includes('LIMIT ? OFFSET ?')).at(-1);
  assert.ok(lastDiscoverQuery.values.includes('%"ai"%'));
});
