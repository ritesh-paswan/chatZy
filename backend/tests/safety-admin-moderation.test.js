import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import { SafetyService } from '../src/safety/service.js';
import { createSafetyRouter, cookieActorReader } from '../src/safety/routes.js';
import { FoundationError } from '../src/matchmaking/validation.js';
import { foundationStore, fid } from './helpers/foundation-store.js';

function setupAdminHarness({
  adminUserIds = [fid(3), fid(4)],
  webOrigins = ['http://127.0.0.1:5173'],
  nowStart = null
} = {}) {
  const f = foundationStore({ adminUserIds });
  if (nowStart !== null) f.state.now = nowStart;
  // Seed sensitive internal fields on user rows to ensure zero leakage through admin projections.
  for (const [id, userRow] of f.data.users.entries()) {
    const suffix = id.slice(-4);
    userRow.email = `student-${suffix}@college.test`;
    userRow.display_name = `Student ${suffix}`;
  }

  const jwtSecret = randomBytes(32).toString('hex');
  const service = new SafetyService({
    repository: f.makeRepository({ adminUserIds }),
    cursorSecret: randomBytes(32),
    now: () => f.state.now
  });
  const readCookie = cookieActorReader({ jwtSecret });
  const authenticate = req => {
    const actor = readCookie(req);
    if (!actor) return null;
    const userRow = f.data.users.get(actor.userId);
    const sessRow = f.data.sessions.get(actor.sessionId);
    if (!sessRow || sessRow.revoked_at !== null || Number(sessRow.expires_at) <= f.state.now) {
      throw new FoundationError('UNAUTHORIZED_SESSION', 401);
    }
    if (!userRow || userRow.status !== 'active' || userRow.email_verified !== 1 || userRow.adult_attested !== 1) {
      throw new FoundationError('ACCOUNT_INELIGIBLE', 403);
    }
    return actor;
  };

  return { f, jwtSecret, service, authenticate, webOrigins };
}

async function startAdminServer(t, harness) {
  const app = express();
  app.use('/api/admin/safety', createSafetyRouter({
    service: harness.service,
    authenticate: harness.authenticate,
    webOrigins: harness.webOrigins
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const port = server.address().port;

  function signCookie(userId, sessionId, overrides = {}) {
    return jwt.sign(
      {},
      harness.jwtSecret,
      {
        subject: userId,
        jwtid: sessionId,
        issuer: 'chatzy-api',
        audience: 'chatzy-web',
        expiresIn: '15m',
        ...overrides
      }
    );
  }

  async function request(path = '/reports', { method = 'GET', token = null, body = undefined, origin = 'http://127.0.0.1:5173', rawBody = undefined } = {}) {
    const headers = {};
    if (origin !== null) headers.Origin = origin;
    if (token !== null) headers.Cookie = `chatzy_session=${encodeURIComponent(token)}`;
    if (body !== undefined || rawBody !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/safety${path}`, {
      method,
      headers,
      body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined)
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  }

  return { signCookie, request };
}

test('Admin moderation API enforces fail-closed authentication, admin allowlist, eligibility, and origin checks', async t => {
  const harness = setupAdminHarness({ adminUserIds: [fid(3)] });
  const { f } = harness;
  const { signCookie, request } = await startAdminServer(t, harness);

  const m1 = f.match({ users: [fid(1), fid(2)] });
  const created = await f.repository.report(f.actor(1), m1.id, 'harassment');
  const reportId = created.report.reportId;

  const adminToken = signCookie(fid(3), fid(13));
  const nonAdminToken = signCookie(fid(1), fid(11));

  // Unauthenticated
  const noAuthList = await request('/reports');
  assert.equal(noAuthList.status, 401);
  assert.equal(noAuthList.body.code, 'UNAUTHORIZED_SESSION');
  const noAuthReview = await request(`/reports/${reportId}/review`, {
    method: 'POST',
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(noAuthReview.status, 401);

  // Authenticated non-admin blocked on both list and review
  const nonAdminList = await request('/reports', { token: nonAdminToken });
  assert.equal(nonAdminList.status, 403);
  assert.equal(nonAdminList.body.code, 'ADMIN_FORBIDDEN');
  assert.equal(nonAdminList.body.reports, undefined);

  const nonAdminReview = await request(`/reports/${reportId}/review`, {
    method: 'POST',
    token: nonAdminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(nonAdminReview.status, 403);
  assert.equal(nonAdminReview.body.code, 'ADMIN_FORBIDDEN');

  // Spoofed origin rejected even with valid admin token
  const badOrigin = await request('/reports', { token: adminToken, origin: 'https://attacker.example' });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.body.code, 'ORIGIN_NOT_ALLOWED');

  // Spoofed role/identity query or body fields rejected cleanly
  for (const q of ['?role=admin', '?isAdmin=true', '?limit=0', '?limit=26', '?status=UNKNOWN']) {
    const badQuery = await request(`/reports${q}`, { token: adminToken });
    assert.equal(badQuery.status, 400);
    assert.equal(badQuery.body.code, 'INVALID_PAYLOAD');
  }
  for (const extra of [
    { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null, isAdmin: true },
    { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null, reviewedBy: fid(1) },
    { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: null },
    { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: 'no_action' },
    { operationId: randomUUID(), expectedReviewVersion: -1, status: 'DISMISSED', resolution: 'dismissed' }
  ]) {
    const badBody = await request(`/reports/${reportId}/review`, { method: 'POST', token: adminToken, body: extra });
    assert.equal(badBody.status, 400);
    assert.equal(badBody.body.code, 'INVALID_PAYLOAD');
  }

  // Disabled or unverified admin is rejected cleanly
  f.data.users.get(fid(3)).email_verified = 0;
  const ineligibleRes = await request('/reports', { token: adminToken });
  assert.equal(ineligibleRes.status, 403);
  assert.equal(ineligibleRes.body.code, 'ACCOUNT_INELIGIBLE');
  f.data.users.get(fid(3)).email_verified = 1;

  // Revoked admin session rejected with 401
  f.data.sessions.get(fid(13)).revoked_at = f.state.now;
  const revokedRes = await request('/reports', { token: adminToken });
  assert.equal(revokedRes.status, 401);
  assert.equal(revokedRes.body.code, 'UNAUTHORIZED_SESSION');
});

test('Admin moderation fail-closed default denies all users when admin allowlist is empty', async t => {
  const harness = setupAdminHarness({ adminUserIds: [] });
  const { signCookie, request } = await startAdminServer(t, harness);
  const res = await request('/reports', { token: signCookie(fid(3), fid(13)) });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'ADMIN_FORBIDDEN');
});

test('Admin moderation workflow supports status filtering, bounded cursor pagination, actions, conflicts, and zero PII leakage', async t => {
  const harness = setupAdminHarness({ adminUserIds: [fid(3), fid(4)] });
  const { f } = harness;
  const { signCookie, request } = await startAdminServer(t, harness);
  const adminToken = signCookie(fid(3), fid(13));
  const secondAdminToken = signCookie(fid(4), fid(14));

  // Create 4 reports on separate matches at distinct timestamps
  const r1 = (await f.repository.report(f.actor(1), f.match({ users: [fid(1), fid(2)] }).id, 'spam')).report;
  f.state.now += 1000;
  const r2 = (await f.repository.report(f.actor(1), f.match({ users: [fid(1), fid(2)] }).id, 'harassment')).report;
  f.state.now += 1000;
  const r3 = (await f.repository.report(f.actor(2), f.match({ users: [fid(2), fid(3)] }).id, 'threat_or_safety')).report;
  f.state.now += 1000;
  const r4 = (await f.repository.report(f.actor(1), f.match({ users: [fid(1), fid(2)] }).id, 'other')).report;

  // Paginate page 1 & page 2 with limit=2
  const page1 = await request('/reports?limit=2', { token: adminToken });
  assert.equal(page1.status, 200);
  assert.equal(page1.body.reports.length, 2);
  assert.ok(page1.body.nextCursor);

  const page2 = await request(`/reports?limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`, { token: adminToken });
  assert.equal(page2.status, 200);
  assert.equal(page2.body.reports.length, 2);
  assert.equal(page2.body.nextCursor, null);
  assert.equal(new Set([...page1.body.reports, ...page2.body.reports].map(r => r.reportId)).size, 4);

  // Cursor bound to filter/actor: using page1's unfiltered cursor with status=OPEN or another admin fails cleanly
  const badFilterCursor = await request(`/reports?limit=2&status=OPEN&cursor=${encodeURIComponent(page1.body.nextCursor)}`, { token: adminToken });
  assert.equal(badFilterCursor.status, 400);
  assert.equal(badFilterCursor.body.code, 'INVALID_CURSOR');
  const badActorCursor = await request(`/reports?limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`, { token: secondAdminToken });
  assert.equal(badActorCursor.status, 400);
  assert.equal(badActorCursor.body.code, 'INVALID_CURSOR');

  // Verify zero emails or user IDs in responses
  for (const text of [page1.text, page2.text]) {
    assert.equal(text.includes('@college.test'), false);
    for (const userId of [fid(1), fid(2), fid(3), fid(4)]) {
      assert.equal(text.includes(userId), false);
    }
  }

  // Transition r1: OPEN -> REVIEWING -> RESOLVED (no_action)
  const opStart = randomUUID();
  const startRes = await request(`/reports/${r1.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: opStart, expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.body.report.status, 'REVIEWING');
  assert.equal(startRes.body.report.reviewVersion, 1);

  // Stale version conflict rejected cleanly
  const staleRes = await request(`/reports/${r1.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'no_action' }
  });
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.body.code, 'REVIEW_CONFLICT');

  // Duplicate REVIEWING rejected cleanly
  const dupReviewing = await request(`/reports/${r1.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 1, status: 'REVIEWING', resolution: null }
  });
  assert.equal(dupReviewing.status, 409);
  assert.equal(dupReviewing.body.code, 'INVALID_STATE');

  // Resolve no_action + idempotent replay + operationId reuse protection
  const opResolve = randomUUID();
  const resolveRes = await request(`/reports/${r1.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: opResolve, expectedReviewVersion: 1, status: 'RESOLVED', resolution: 'no_action' }
  });
  assert.equal(resolveRes.status, 200);
  assert.equal(resolveRes.body.code, 'REVIEW_APPLIED');
  assert.equal(resolveRes.body.report.status, 'RESOLVED');
  assert.equal(resolveRes.body.report.resolution, 'no_action');
  assert.equal(resolveRes.body.report.reviewVersion, 2);

  const replayRes = await request(`/reports/${r1.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: opResolve, expectedReviewVersion: 1, status: 'RESOLVED', resolution: 'no_action' }
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.body.code, 'REVIEW_ALREADY_APPLIED');

  const reusedOp = await request(`/reports/${r1.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: opResolve, expectedReviewVersion: 1, status: 'DISMISSED', resolution: 'dismissed' }
  });
  assert.equal(reusedOp.status, 409);
  assert.equal(reusedOp.body.code, 'OPERATION_ID_REUSED');

  // Dismiss r4
  const dismissRes = await request(`/reports/${r4.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'DISMISSED', resolution: 'dismissed' }
  });
  assert.equal(dismissRes.status, 200);
  assert.equal(dismissRes.body.report.status, 'DISMISSED');

  // Self-suspension blocked when admin 3 tries to suspend report against fid(3), allowed by second admin fid(4)
  const selfSuspendRes = await request(`/reports/${r3.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
  });
  assert.equal(selfSuspendRes.status, 409);
  assert.equal(selfSuspendRes.body.code, 'SELF_SUSPENSION_NOT_ALLOWED');
  assert.equal(f.data.users.get(fid(3)).status, 'active');

  // Suspend fid(2) via r2 and confirm user disabled + sessions revoked + status filtering matches
  const suspendRes = await request(`/reports/${r2.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
  });
  assert.equal(suspendRes.status, 200);
  assert.equal(suspendRes.body.report.resolution, 'account_suspended');
  assert.equal(f.data.users.get(fid(2)).status, 'disabled');
  assert.ok(f.data.sessions.get(fid(12)).revoked_at !== null);

  const openOnly = await request('/reports?limit=10&status=OPEN', { token: adminToken });
  assert.equal(openOnly.status, 200);
  assert.deepEqual(openOnly.body.reports.map(r => r.reportId), [r3.reportId]);

  const resolvedOnly = await request('/reports?limit=10&status=RESOLVED', { token: adminToken });
  assert.equal(resolvedOnly.status, 200);
  assert.equal(resolvedOnly.body.reports.length, 2);
});
