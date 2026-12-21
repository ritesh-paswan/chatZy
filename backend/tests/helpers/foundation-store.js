import { MatchmakingRepository } from '../../src/matchmaking/repository.js';
import { DAY } from '../../src/matchmaking/validation.js';
export const fid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const copy = row => row ? structuredClone(row) : null;
const key = (a, b) => a + ':' + b;

// Small SQL-boundary double. Real TiDB tests separately verify queries, locks and constraints.
export function foundationStore(options = {}) {
  const data = { users: new Map(), sessions: new Map(), matches: new Map(), blocks: new Map(), reports: new Map() };
  const state = { now: 200 * DAY, log: [], active: 0, fault: null, hook: null, next: 100, tail: Promise.resolve() };
  for (const n of [1, 2, 3, 4]) {
    data.users.set(fid(n), { id: fid(n), status: 'active', college_domain: 'college.test', email_verified: 1, adult_attested: 1 });
    data.sessions.set(fid(10 + n), { id: fid(10 + n), user_id: fid(n), expires_at: state.now + DAY, revoked_at: null });
  }
  const actor = n => ({ userId: fid(n), sessionId: fid(10 + n), tokenExpiresAt: state.now + DAY });
  function match({ id = fid(state.next++), status = 'ACTIVE', publication = 'PUBLISHED', endedAt = null, users = [fid(1), fid(2)], scope = fid(50), epoch = fid(51), createdAt = state.now - 10000 } = {}) {
    const ids = [...users].sort();
    const row = { id, creation_key: fid(state.next++), deployment_id: scope, server_epoch: epoch, user_a_id: ids[0], user_b_id: ids[1], status, publication_state: publication, created_at: createdAt, started_at: status === 'PENDING' ? null : createdAt + 1, ended_at: endedAt, end_reason: status === 'ENDED' ? 'left' : null };
    data.matches.set(id, row); return row;
  }
  const pool = { async getConnection() {
    let backup, done = true, unlock;
    const finish = () => { if (!done) { done = true; unlock(); } };
    const restore = () => { if (backup) for (const field of Object.keys(data)) data[field] = structuredClone(backup[field]); finish(); };
    const conn = {
      async query(input, values = []) {
        const sql = typeof input === 'string' ? input : input.sql;
        if (sql.startsWith('SELECT')) return conn.execute(input, values);
        state.log.push({ sql, values: [] });
        if (/^(BEGIN|START TRANSACTION)/.test(sql)) {
          const previous = state.tail; state.tail = new Promise(resolve => { unlock = resolve; }); await previous;
          backup = structuredClone(data); done = false;
        } else if (sql === 'ROLLBACK') {
          if (state.fault === 'rollback-before') { state.fault = null; throw Object.assign(new Error('private fixture'), { code: 'PROTOCOL_CONNECTION_LOST' }); }
          restore();
        }
        else if (sql === 'COMMIT') {
          if (state.fault === 'commit-before') { state.fault = null; throw Object.assign(new Error('private fixture'), { code: 'PROTOCOL_CONNECTION_LOST' }); }
          finish();
          if (state.fault === 'commit-after') { state.fault = null; throw Object.assign(new Error('private fixture'), { code: 'PROTOCOL_CONNECTION_LOST' }); }
        }
        return [[], []];
      },
      async execute(input, values = []) {
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        state.log.push({ sql, values: [...values] });
        if (state.hook) await state.hook(sql, values, data, state);
        let rows;
        if (sql.startsWith('SELECT id,status,college_domain')) rows = data.users.has(values[0]) ? [copy(data.users.get(values[0]))] : [];
        else if (sql.startsWith('SELECT id,user_id,expires_at')) rows = data.sessions.has(values[0]) ? [copy(data.sessions.get(values[0]))] : [];
        else if (sql.startsWith('SELECT * FROM matches WHERE id=')) rows = data.matches.get(values[0])?.deployment_id === values[1] ? [copy(data.matches.get(values[0]))] : [];
        else if (sql.startsWith('SELECT * FROM matches WHERE creation_key=')) rows = [...data.matches.values()].filter(row => row.creation_key === values[0] && (values.length === 1 || row.deployment_id === values[1])).map(copy);
        else if (sql.startsWith('SELECT id FROM matches WHERE deployment_id=') && sql.includes("status IN ('PENDING','ACTIVE')") && !sql.includes('server_epoch<>')) rows = [...data.matches.values()].filter(row => row.deployment_id === values[0] && ['PENDING','ACTIVE'].includes(row.status) && [row.user_a_id,row.user_b_id].some(id => values.slice(1).includes(id))).map(copy);
        else if (sql.startsWith('SELECT blocker_id FROM user_blocks')) rows = [...data.blocks.values()].filter(row => row.blocker_id === values[0] && row.blocked_id === values[1] || row.blocker_id === values[2] && row.blocked_id === values[3]).map(copy);
        else if (sql.startsWith('SELECT created_at FROM user_blocks')) rows = data.blocks.has(key(...values)) ? [copy(data.blocks.get(key(...values)))] : [];
        else if (sql.startsWith('SELECT COUNT(*) AS n FROM user_blocks')) rows = [{ n: [...data.blocks.values()].filter(row => row.blocker_id === values[0]).length }];
        else if (sql.startsWith('SELECT SUM(created_at>?)')) { const reports = [...data.reports.values()].filter(row => row.reporter_id === values[1] && row.created_at > values[2]); rows = [{ recent: reports.filter(row => row.created_at > values[0]).length, daily: reports.length }]; }
        else if (sql.startsWith('SELECT * FROM user_reports WHERE reporter_id=')) rows = [...data.reports.values()].filter(row => row.reporter_id === values[0] && row.match_id === values[1]).map(copy);
        else if (sql.startsWith('SELECT * FROM user_reports WHERE id=')) rows = data.reports.get(values[0])?.match_id === values[1] ? [copy(data.reports.get(values[0]))] : [];
        else if (sql.startsWith('SELECT id FROM auth_sessions WHERE user_id=')) rows = [...data.sessions.values()].filter(row => row.user_id === values[0]).sort((a,b) => a.id.localeCompare(b.id)).map(row => ({ id: row.id }));
        else if (sql.startsWith('SELECT id FROM user_reports WHERE match_id=')) rows = [...data.reports.values()].filter(row => row.match_id === values[0]).map(row => ({ id: row.id }));
        else if (sql.startsWith('SELECT r.*,m.')) { const report = data.reports.get(values[0]), m = report && data.matches.get(report.match_id); rows = m?.deployment_id === values[1] ? [{ ...copy(report), user_a_id: m.user_a_id, user_b_id: m.user_b_id, creation_key: m.creation_key, server_epoch: m.server_epoch }] : []; }
        else if (sql.startsWith('SELECT r.* FROM user_reports')) {
          rows = [...data.reports.values()].filter(row => data.matches.get(row.match_id)?.deployment_id === values[0]); let index = 1;
          if (sql.includes("r.status IN ('OPEN','REVIEWING')")) { const cutoff = values[index++]; rows = rows.filter(row => ['OPEN','REVIEWING'].includes(row.status) && row.created_at <= cutoff); }
          else if (sql.includes('r.status=?')) { const status = values[index++]; rows = rows.filter(row => row.status === status); }
          if (sql.includes('(r.created_at>?')) { const createdAt = values[index], id = values[index + 2]; rows = rows.filter(row => row.created_at > createdAt || row.created_at === createdAt && row.id > id); }
          rows = rows.sort((a,b) => a.created_at - b.created_at || a.id.localeCompare(b.id)).slice(0, values.at(-1)).map(copy);
        } else if (sql.startsWith('SELECT r.id FROM user_reports')) rows = [...data.reports.values()].filter(row => data.matches.get(row.match_id)?.deployment_id === values[0] && ['RESOLVED','DISMISSED'].includes(row.status) && row.created_at <= values[1]).sort((a,b) => a.id.localeCompare(b.id)).slice(0,values[2]).map(row => ({ id: row.id }));
        else if (sql.startsWith('SELECT m.id FROM matches')) rows = [...data.matches.values()].filter(row => row.deployment_id === values[0] && row.status === 'ENDED' && row.publication_state !== 'UNPUBLISHED' && row.ended_at <= values[1] && ![...data.reports.values()].some(report => report.match_id === row.id)).sort((a,b) => a.id.localeCompare(b.id)).slice(0,values[2]).map(row => ({ id: row.id }));
        else if (sql.startsWith('SELECT id FROM matches WHERE deployment_id=') && sql.includes('server_epoch<>')) rows = [...data.matches.values()].filter(row => row.deployment_id === values[0] && row.server_epoch !== values[1] && (['PENDING','ACTIVE'].includes(row.status) || row.status === 'ENDED' && row.publication_state === 'UNPUBLISHED')).sort((a,b) => a.id.localeCompare(b.id)).slice(0,values[2]).map(row => ({ id: row.id }));
        else if (sql.startsWith('INSERT INTO matches')) {
          const [id,creation_key,deployment_id,server_epoch,user_a_id,user_b_id,created_at] = values;
          if (data.matches.has(id) || [...data.matches.values()].some(row => row.creation_key === creation_key)) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
          data.matches.set(id,{ id,creation_key,deployment_id,server_epoch,user_a_id,user_b_id,created_at,status:'PENDING',publication_state:'UNPUBLISHED',started_at:null,ended_at:null,end_reason:null }); rows={affectedRows:1};
        } else if (sql.startsWith('INSERT INTO user_blocks')) { data.blocks.set(key(values[0],values[1]), { blocker_id:values[0],blocked_id:values[1],created_at:values[2] }); rows={affectedRows:1}; }
        else if (sql.startsWith('INSERT INTO user_reports')) { const [id,match_id,reporter_id,subject_id,category,created_at]=values; data.reports.set(id,{id,match_id,reporter_id,subject_id,category,created_at,status:'OPEN',reviewed_at:null,reviewed_by:null,resolution:null,review_version:0,last_review_key:null});rows={affectedRows:1}; }
        else if (sql.startsWith("UPDATE matches SET status='ACTIVE'")) { const row=data.matches.get(values[1]);Object.assign(row,{status:'ACTIVE',started_at:values[0]});rows={affectedRows:1}; }
        else if (sql.startsWith("UPDATE matches SET publication_state='PUBLISHED'")) { data.matches.get(values[0]).publication_state='PUBLISHED';rows={affectedRows:1}; }
        else if (sql.startsWith('UPDATE matches SET publication_state=?')) { data.matches.get(values[1]).publication_state=values[0];rows={affectedRows:1}; }
        else if (sql.startsWith("UPDATE matches SET status='ENDED',ended_at=")) { const row=data.matches.get(values[3]);Object.assign(row,{status:'ENDED',ended_at:values[0],end_reason:values[1],publication_state:values[2]});rows={affectedRows:1}; }
        else if (sql.startsWith("UPDATE matches SET status='ENDED',publication_state=")) { const row=data.matches.get(values[3]);Object.assign(row,{status:'ENDED',publication_state:values[0],ended_at:row.ended_at??values[1],end_reason:row.end_reason??values[2]});rows={affectedRows:1}; }
        else if (sql.startsWith("UPDATE users SET status='disabled'")) { data.users.get(values[0]).status='disabled';rows={affectedRows:1}; }
        else if (sql.startsWith('UPDATE auth_sessions SET revoked_at=')) { for(const row of data.sessions.values()) if(row.user_id===values[1])row.revoked_at??=values[0];rows={affectedRows:1}; }
        else if (sql.startsWith('UPDATE user_reports SET status=')) {
          const [status,reviewed_at,reviewed_by,resolution,last_review_key,id,version]=values;
          if([...data.reports.values()].some(row=>row.id!==id&&row.last_review_key===last_review_key))throw Object.assign(new Error('duplicate'),{code:'ER_DUP_ENTRY'});
          const row=data.reports.get(id);if(row.review_version!==version)rows={affectedRows:0};else{Object.assign(row,{status,reviewed_at,reviewed_by,resolution,last_review_key,review_version:version+1});rows={affectedRows:1};}
        } else if (sql.startsWith('DELETE FROM user_reports')) { const row=data.reports.get(values[0]);const eligible=row&&row.match_id===values[1]&&['RESOLVED','DISMISSED'].includes(row.status)&&row.created_at<=values[2];if(eligible)data.reports.delete(row.id);rows={affectedRows:eligible?1:0}; }
        else if (sql.startsWith('DELETE FROM matches')) { const row=data.matches.get(values[0]);const eligible=row?.deployment_id===values[1]&&row.status==='ENDED'&&row.ended_at<=values[2]&&![...data.reports.values()].some(report=>report.match_id===row.id);if(eligible)data.matches.delete(row.id);rows={affectedRows:eligible?1:0}; }
        else throw new Error('Unsupported synthetic SQL operation');
        return [rows, []];
      },
      release() { state.active--; if (!done) throw new Error('Unsettled fixture transaction released'); },
      destroy() { if (!done) restore();state.active--; }
    };
    state.active++;return conn;
  } };
  const makeRepository = extra => new MatchmakingRepository({ pool, deploymentId:fid(50),serverEpoch:fid(51),collegeDomains:['college.test'],adminUserIds:[fid(3)],now:()=>state.now,...options,...extra });
  return { data,state,pool,actor,match,repository:makeRepository(),makeRepository };
}
