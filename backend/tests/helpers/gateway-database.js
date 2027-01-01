import './unit-env.js';
import { foundationStore, fid } from './foundation-store.js';
import { createSessionRuntime } from '../../src/session-runtime.js';
import { createAuthDatabase } from '../../src/auth-database.js';
import { SessionFences } from '../../src/session-fence.js';

// Extend only the SQL-boundary double, leaving all 392 existing assertions and
// their fixture semantics untouched. This helper never opens a real connection.
export function gatewayDatabase({ clock, fences = new SessionFences() } = {}) {
  const f = foundationStore(clock ? { monotonicNow: clock.now, timers: clock } : {}), hooks = new Map(); f.state.now = Date.now();
  f.data.otps = new Map();
  for (const u of f.data.users.values()) Object.assign(u, { email: 'synthetic-' + u.id.slice(-2) + '@college.test', display_name: 'Synthetic Gateway' });
  for (const s of f.data.sessions.values()) s.expires_at = f.state.now + 600000;
  const getConnection = f.pool.getConnection.bind(f.pool);
  f.pool.getConnection = async () => {
    const c = await getConnection(), execute = c.execute.bind(c), query = c.query.bind(c);
    c.execute = async (input, values = []) => {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      if (sql.includes('FROM auth_sessions s JOIN users u')) {
        f.state.log.push({ sql, values: [...values] }); await hooks.get('session:read')?.();
        const s = f.data.sessions.get(values[0]), u = s && f.data.users.get(s.user_id);
        return [u && s.user_id === values[1] ? [{ ...structuredClone(u), session_id: s.id, expires_at: s.expires_at, revoked_at: s.revoked_at }] : [], []];
      }
      if (sql.startsWith('UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, ?) WHERE id=? AND user_id=?')) {
        f.state.log.push({ sql, values: [...values] }); await hooks.get('session:write')?.();
        const s = f.data.sessions.get(values[1]); if (s?.user_id === values[2]) s.revoked_at ??= values[0];
        return [{ affectedRows: s?.user_id === values[2] ? 1 : 0 }, []];
      }
      if (sql.includes('FROM verification_otps WHERE email=? FOR UPDATE')) {
        f.state.log.push({ sql, values: [...values] }); const row = f.data.otps.get(values[0]); return [row ? [structuredClone(row)] : [], []];
      }
      if (sql.startsWith('SELECT id, status') && sql.includes('FROM users WHERE email=? FOR UPDATE')) {
        f.state.log.push({ sql, values: [...values] }); return [[...f.data.users.values()].filter(u => u.email === values[0]).map(u => ({ id: u.id, status: u.status, college_domain: u.college_domain, email_verified: u.email_verified, adult_attested: u.adult_attested })), []];
      }
      if (sql.startsWith('INSERT INTO auth_sessions')) {
        f.state.log.push({ sql, values: [...values] }); const [id, user_id, created_at, expires_at] = values;
        f.data.sessions.set(id, { id, user_id, created_at, expires_at, revoked_at: null }); return [{ affectedRows: 1 }, []];
      }
      if (sql.startsWith('DELETE FROM verification_otps WHERE email=?')) {
        f.state.log.push({ sql, values: [...values] }); return [{ affectedRows: f.data.otps.delete(values[0]) ? 1 : 0 }, []];
      }
      return execute(input, values);
    };
    c.query = async (input, values) => {
      const sql = typeof input === 'string' ? input : input.sql;
      const result = await query(input, values); if (sql === 'COMMIT') await hooks.get('commit:response')?.();
      return result;
    };
    return c;
  };
  const repository = f.makeRepository(), sessions = createSessionRuntime({ repository, fences }), database = createAuthDatabase(repository);
  const addSession = (n, user = 1) => { const row = { id: fid(n), user_id: fid(user), expires_at: f.state.now + 600000, revoked_at: null }; f.data.sessions.set(row.id, row); return row; };
  return { ...f, repository, sessions, database, hooks, fences, addSession };
}
