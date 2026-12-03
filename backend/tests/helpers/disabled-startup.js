import './unit-env.js';
process.env.PORT = '0'; process.env.MATCHMAKING_ENABLED = 'false'; process.env.DEV_PRINT_OTP = 'false';
process.env.CHATZY_INTEGRATION = '0'; process.env.CHATZY_FOUNDATION_INTEGRATION = '0'; process.env.CHATZY_LATENCY_DIAGNOSTIC = '0';
process.env.SAFETY_ADMIN_USER_IDS = ''; process.env.MATCHMAKING_DEPLOYMENT_ID = '';
const { pool } = await import('../../src/db.js');
const { tokenFor, sessionRow } = await import('./session-fixture.js');
const { fid } = await import('./foundation-store.js');
const queries = [], user = { id: fid(1), email: 'synthetic@college.test', display_name: 'Synthetic', college_domain: 'college.test', status: 'active', email_verified: 1, adult_attested: 1 };
let lookups = 0;
pool.getConnection = async () => { throw new Error('Real database acquisition is forbidden in startup fixture.'); };
pool.query = async sql => {
  if (sql === 'SELECT 1 AS ok') { queries.push('health'); return [[{ ok: 1 }]]; }
  if (sql === 'SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0') { queries.push('session-schema'); return [[]]; }
  throw new Error('Unapproved startup query refused by isolated fixture.');
};
pool.execute = async (sql, values) => {
  if (!sql.includes('FROM auth_sessions s JOIN users u') || values[0] !== fid(11) || values[1] !== fid(1)) throw new Error('Unapproved session query refused by isolated fixture.');
  lookups++; return [[sessionRow(user, { session_id: fid(11) })]];
};
process.on('message', async message => {
  if (message === 'evidence') process.send?.({ type: 'evidence', queries, lookups, token: tokenFor(fid(1), { jwtid: fid(11) }) });
  if (message === 'shutdown') { await pool.end(); process.exit(0); }
});
