import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import express from 'express';
import { withDeadline, currentDeadline, sqlCall } from '../src/matchmaking/deadline.js';
import { DatabaseAdmission } from '../src/db-admission.js';
import { createSafetyRouter } from '../src/safety/routes.js';
import { foundationStore, fid } from './helpers/foundation-store.js';

const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
class Clock {
  time = 0; next = 0; jobs = new Map();
  now = () => this.time;
  setTimeout = (fn, delay) => { const id = ++this.next; this.jobs.set(id, { at: this.time + delay, fn }); return id; };
  clearTimeout = id => this.jobs.delete(id);
  advance(ms) { this.time += ms; for (;;) { const job = [...this.jobs].filter(([,v]) => v.at <= this.time).sort((a,b) => a[1].at-b[1].at)[0]; if (!job) break; this.jobs.delete(job[0]); job[1].fn(); } }
}
function sqlHarness(clock, driver) {
  const stats = { release: 0, destroy: 0 };
  const gate = new DatabaseAdmission({ async getConnection() { return { execute: driver, release() { stats.release++; }, destroy() { stats.destroy++; } }; } });
  const run = () => withDeadline({ now: clock.now, timers: clock }, () => gate.run('foreground', (conn, control) => sqlCall({ control, run: timeout => conn.execute({ sql: 'SELECT 1', timeout }) })));
  return { gate, stats, run };
}

test('deadline: a SQL call completing below 3s succeeds and releases its lease', async () => {
  const clock = new Clock(), reply = deferred(), h = sqlHarness(clock, () => reply.promise);
  const job = h.run(); await turn(); clock.advance(2999); reply.resolve([[{ ok:1 }]]);
  assert.deepEqual(await job, [[{ ok:1 }]]); assert.equal(h.stats.release,1); assert.equal(h.stats.destroy,0); clock.advance(1);
});

for (const phase of ['driver queue', 'statement preparation', 'execution']) test('deadline: 3s includes '+phase+' and pending work retains the permit until disposal', async () => {
  const clock = new Clock(), reply = deferred(), h = sqlHarness(clock, () => reply.promise); let returned = false;
  const job = h.run().finally(() => { returned = true; }); const rejected = assert.rejects(job, { code:'DB_OPERATION_TIMEOUT' });
  await turn(); clock.advance(3000); await turn();
  assert.equal(returned,false); assert.equal(h.gate.snapshot().foreground.active,1); assert.equal(h.stats.release,0); assert.equal(h.stats.destroy,0);
  reply.resolve([[{ ok:1 }]]); await rejected;
  assert.equal(h.stats.destroy,1); assert.equal(h.gate.snapshot().foreground.active,0);
});

test('deadline: multiple individually timely SQL calls can exceed 3s total inside the original 8s parent', async () => {
  const clock = new Clock(), f = foundationStore({ monotonicNow:clock.now, timers:clock }), m=f.match();
  f.state.hook = () => clock.advance(500);
  const result = await f.repository.report(f.actor(1),m.id,'spam',{reportId:fid(900)});
  assert.equal(result.created,true); assert.ok(clock.time>3000 && clock.time<8000); assert.equal(f.data.reports.size,1); assert.equal(f.state.active,0);
});

test('deadline: sequential nested transactions never reset the absolute 8s parent', async () => {
  const clock = new Clock(), f=foundationStore({ monotonicNow:clock.now,timers:clock }); const deadlines=[];
  await assert.rejects(f.repository.withDeadline({}, async parent => {
    for (const cost of [2500,2500]) await f.repository.transaction('foreground',{kind:'clock'},async()=>{deadlines.push(currentDeadline().deadline);clock.advance(cost);});
    assert.equal(parent.deadline,8000);
    await assert.rejects(f.repository.transaction('foreground',{kind:'clock'},async()=>{deadlines.push(currentDeadline().deadline);clock.advance(3000);}),{code:'DB_OPERATION_TIMEOUT'});
  }), { code:'DB_OPERATION_TIMEOUT' });
  assert.deepEqual(deadlines,[8000,8000,8000]); assert.equal(f.state.log.filter(r=>r.sql==='COMMIT').length,2); assert.equal(f.state.log.at(-1).sql,'ROLLBACK');
});

test('deadline: parent expiry before dispatch performs no SQL or connection acquisition', async () => {
  const clock = new Clock(), f=foundationStore({monotonicNow:clock.now,timers:clock}),m=f.match();
  await assert.rejects(f.repository.withDeadline({}, async()=>{clock.advance(8000);await assert.rejects(f.repository.report(f.actor(1),m.id,'spam'),{code:'DB_OPERATION_TIMEOUT'});}),{code:'DB_OPERATION_TIMEOUT'});
  assert.equal(f.state.log.length,0); assert.equal(f.state.active,0);
});

test('deadline: an earlier reservation lease clips children and expires an in-flight call without a late write', async () => {
  const clock = new Clock(), f=foundationStore({monotonicNow:clock.now,timers:clock}),m=f.match(),entered=deferred(),reply=deferred();
  f.state.hook=async sql=>{if(sql.startsWith('SELECT id,status')){entered.resolve();await reply.promise;}};
  const job=f.repository.withDeadline({reservationDeadline:5000},async()=>{clock.advance(4000);return f.repository.withDeadline({timeoutMs:8000},()=>f.repository.report(f.actor(1),m.id,'spam'));});
  const rejected=assert.rejects(job,{code:'DB_OPERATION_TIMEOUT'});await entered.promise;clock.advance(1000);await turn();assert.equal(f.state.active,1);
  reply.resolve();await rejected;assert.equal(f.data.reports.size,0);assert.equal(f.state.log.some(r=>r.sql.startsWith('INSERT INTO user_reports')),false);assert.equal(f.state.active,0);
});

test('deadline: an original search deadline wins over reservation and child allowances', async () => {
  const clock = new Clock(),f=foundationStore({monotonicNow:clock.now,timers:clock});
  await assert.rejects(f.repository.withDeadline({reservationDeadline:5000,searchDeadline:2000},async parent=>{
    assert.equal(parent.deadline,2000);
    await f.repository.withDeadline({timeoutMs:8000},async child=>{assert.equal(child.deadline,2000);clock.advance(2000);await assert.rejects(f.repository.currentEligibility([f.actor(1)]),{code:'DB_OPERATION_TIMEOUT'});});
  }),{code:'DB_OPERATION_TIMEOUT'});assert.equal(f.state.log.length,0);
});

test('deadline: a supplied reservation cannot exceed 5s or be restarted by a nested reservation', async () => {
  const clock=new Clock();
  await withDeadline({now:clock.now,timers:clock,reservationDeadline:12000},async parent=>{
    assert.equal(parent.deadline,5000);clock.advance(4000);
    await withDeadline({reservationDeadline:9000,timeoutMs:8000},async child=>{assert.equal(child.deadline,5000);assert.equal(child.reservationDeadline,5000);});
  });
});

test('deadline: transport disposal must be confirmed before an unresolved driver lease is returned', async () => {
  const clock=new Clock(),reply=deferred(),stream=new EventEmitter();let requested=0,destroyed=0;
  stream.closed=false;stream.destroy=()=>{requested++;};
  const gate=new DatabaseAdmission({async getConnection(){return {connection:{stream},execute:()=>reply.promise,release(){assert.fail('timed out transport cannot be reused');},destroy(){assert.equal(stream.closed,true);destroyed++;}};}});
  const job=withDeadline({now:clock.now,timers:clock},()=>gate.run('foreground',(conn,control)=>sqlCall({control,run:timeout=>conn.execute({sql:'SELECT 1',timeout})})));
  const rejected=assert.rejects(job,{code:'DB_OPERATION_TIMEOUT'});await turn();clock.advance(3000);await turn();
  assert.equal(requested,1);assert.equal(destroyed,0);assert.equal(gate.snapshot().foreground.active,1);
  stream.closed=true;stream.emit('close');await rejected;assert.equal(destroyed,1);assert.equal(gate.snapshot().foreground.active,0);
  reply.resolve([[{ok:1}]]);await turn();
});

test('deadline: cancellation during SQL await retains ownership and prevents later DML', async () => {
  const clock=new Clock(),abort=new AbortController(),f=foundationStore({monotonicNow:clock.now,timers:clock}),m=f.match(),entered=deferred(),reply=deferred();
  f.state.hook=async sql=>{if(sql.startsWith('SELECT id,status')){entered.resolve();await reply.promise;}};
  const job=f.repository.withDeadline({signal:abort.signal},()=>f.repository.report(f.actor(1),m.id,'spam'));const rejected=assert.rejects(job,{code:'DB_OPERATION_TIMEOUT'});
  await entered.promise;abort.abort();await turn();assert.equal(f.state.active,1);reply.resolve();await rejected;assert.equal(f.data.reports.size,0);assert.equal(f.state.active,0);
});

test('deadline: revocation guard changes during a database await are freshly rejected before mutation', async () => {
  let allowed=true;const f=foundationStore({actorGuard:()=>allowed}),m=f.match(),entered=deferred(),reply=deferred();
  f.state.hook=async sql=>{if(sql.startsWith('SELECT id,user_id')){entered.resolve();await reply.promise;}};
  const job=f.repository.report(f.actor(1),m.id,'spam');const rejected=assert.rejects(job,{code:'SERVICE_UNAVAILABLE'});await entered.promise;allowed=false;reply.resolve();await rejected;
  assert.equal(f.data.reports.size,0);assert.equal(f.state.log.at(-1).sql,'ROLLBACK');assert.equal(f.state.active,0);
});

test('deadline: known rollback and lost COMMIT retain distinct outcomes and stable report identity', async () => {
  const clock=new Clock(),f=foundationStore({monotonicNow:clock.now,timers:clock,operationDeadlineMs:1000}),m=f.match();
  f.state.hook=sql=>{if(sql.startsWith('INSERT INTO user_reports'))clock.time=1000;};
  await assert.rejects(f.repository.report(f.actor(1),m.id,'spam',{reportId:fid(900)}),{code:'DB_OPERATION_TIMEOUT'});assert.equal(f.state.log.at(-1).sql,'ROLLBACK');assert.equal(f.data.reports.size,0);
  const g=foundationStore(),n=g.match();g.state.fault='commit-after';
  await assert.rejects(g.repository.report(g.actor(1),n.id,'spam',{reportId:fid(901)}),e=>e.code==='WRITE_OUTCOME_UNKNOWN'&&e.details.operation.reportId===fid(901));
  assert.equal(g.data.reports.size,1);const outcome=await g.repository.reconcileSafety({kind:'report',matchId:n.id,reporterId:fid(1),subjectId:fid(2),actorId:fid(1),actorSessionId:fid(11)});assert.equal(outcome.outcome,'PRESENT');assert.equal(outcome.report.reportId,fid(901));
});

test('deadline: a confirmed late COMMIT is preserved as committed rather than rolled back', async () => {
  const clock=new Clock(),f=foundationStore({monotonicNow:clock.now,timers:clock}),m=f.match();
  const pool={async getConnection(){const conn=await f.pool.getConnection();const query=conn.query.bind(conn);conn.query=async(...args)=>{const result=await query(...args);if(args[0].sql==='COMMIT')clock.time=8000;return result;};return conn;}};
  const repository=f.makeRepository({pool});
  await assert.rejects(repository.report(f.actor(1),m.id,'spam',{reportId:fid(902)}),e=>e.code==='WRITE_OUTCOME_UNKNOWN'&&e.details.outcome==='COMMITTED');
  assert.equal(f.data.reports.size,1);assert.equal(f.state.log.some(r=>r.sql==='ROLLBACK'),false);assert.equal(f.state.active,0);
});

test('deadline: concurrent reports keep one quota insertion and the same original receipt', async () => {
  const f=foundationStore(),m=f.match();const results=await Promise.all([f.repository.report(f.actor(1),m.id,'spam',{reportId:fid(900)}),f.repository.report(f.actor(1),m.id,'other',{reportId:fid(901)})]);
  assert.equal(results.filter(r=>r.created).length,1);assert.deepEqual(results[0].report,results[1].report);assert.equal(f.data.reports.size,1);
  assert.equal(f.state.log.filter(r=>r.sql.startsWith('SELECT SUM')).length,1);assert.equal(f.state.log.filter(r=>r.sql.startsWith('INSERT INTO user_reports')).length,1);
});

test('deadline: the handler budget includes authentication and never dispatches work after it expires', async t => {
  const auth=deferred();let calls=0;const app=express();app.use('/admin',createSafetyRouter({authenticate:()=>auth.promise,service:{list:async()=>{calls++;return {ok:true};}},handlerDeadlineMs:15}));
  const server=createServer(app);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/admin/reports');assert.equal(response.status,503);assert.equal((await response.json()).code,'WRITE_OUTCOME_UNKNOWN');
  auth.resolve({userId:fid(3)});await turn();assert.equal(calls,0);
});
