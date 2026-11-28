import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MatchmakingRepository } from '../../src/matchmaking/repository.js';
import { FoundationTracker, ObservedAdmission } from './foundation-tracker.js';
// Deterministic logical-time model: real repository/admission, per-user exclusion.
// Models SQL wall time, not TiDB plans, wire latency or native timer races.
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};


export async function controlledReporting(options={}){
 const context=new AsyncLocalStorage(),events=[],waiterSeen=deferred(),ownerReady=deferred();
 let time=0,heldOnce=false,heldExtra=false,serverCommitted=false,connectionSequence=0,postDuplicateStall=false;
 const connectionsByRole={A:0,B:0,R:0}; const reports=new Map(),locks=new Map(),budgets=new Map(),quotaCalls={A:0,B:0,R:0},dml={A:0,B:0,R:0};
 const actor={userId:id(1),sessionId:id(11),tokenExpiresAt:864000000};
 const match={id:id(100),creation_key:id(101),deployment_id:id(50),server_epoch:id(51),user_a_id:id(1),user_b_id:id(2),status:'ACTIVE',publication_state:'PUBLISHED',created_at:10,started_at:20,ended_at:null,end_reason:null};
 const role=()=>context.getStore()||'R';
 const event=(phase,extra={})=>events.push({request:role(),atMs:time,phase,...extra});
 const cost=phase=>{const start=time;time+=options.sqlMs??100;event(phase+'.end',{durationMs:time-start});};
 const releaseLocks=conn=>{for(const [key,lock]of locks)if(lock.owner===conn){lock.owner=null;lock.released.resolve();}};
 const rawPool={async getConnection(){
  event('connection.request');connectionsByRole[role()]++;if(role()==='A'&&connectionsByRole.A===2)time+=options.connectionMs||0;
  const conn={sequence:++connectionSequence,role:role(),pending:null,begun:false,released:false};
  event('connection.granted');
  const q=async(input)=>{
   const sql=typeof input==='string'?input:input.sql;
   if(sql.startsWith('BEGIN')){conn.begun=true;event('begin.start');cost('begin');return [[]];}
   if(sql==='COMMIT'){
    event('commit.start');cost('commit');if(conn.pending){reports.set(conn.pending.id,structuredClone(conn.pending));serverCommitted=true;}conn.begun=false;releaseLocks(conn);
    if(options.loseCommitA&&conn.role==='A')throw Object.assign(new Error('synthetic lost reply'),{code:'PROTOCOL_CONNECTION_LOST'});
    return [[]];
   }
   if(sql==='ROLLBACK'){event('rollback.start');conn.pending=null;cost('rollback');conn.begun=false;releaseLocks(conn);return [[]];}
   throw new Error('unsupported model query');
  };
  const execute=async(input,values=[])=>{
   const sql=typeof input==='string'?input:input.sql;let rows;
   if(sql.startsWith('SELECT id,status,college_domain')){
    const key=values[0]===id(1)?'U_low':'U_high';event('lock.'+key+'.start');
    let lock=locks.get(key);if(!lock){lock={owner:null,released:deferred()};locks.set(key,lock);}
    if(lock.owner&&lock.owner!==conn){const start=time;event('lock.'+key+'.wait.start');waiterSeen.resolve();await lock.released.promise;event('lock.'+key+'.wait.end',{durationMs:time-start});}
    if(options.driverTimeoutB&&conn.role==='B')throw Object.assign(new Error('synthetic driver timeout'),{code:'PROTOCOL_SEQUENCE_TIMEOUT'});
    lock.owner=conn;lock.released=deferred();event('lock.'+key+'.acquired');
    if(conn.role==='A'&&key==='U_low'&&!heldOnce){heldOnce=true;ownerReady.resolve();await waiterSeen.promise;if(options.holdMs&&!heldExtra){heldExtra=true;const start=time;time+=options.holdMs;event('controlled.lock.hold',{durationMs:time-start});}}
    cost('lock.'+key);rows=[{id:values[0],status:'active',college_domain:'college.test',email_verified:1,adult_attested:1}];
   }else if(sql.startsWith('SELECT id,user_id,expires_at')){
    event('lock.S_actor.start');cost('lock.S_actor');rows=[{id:id(11),user_id:id(1),expires_at:864000000,revoked_at:null}];
   }else if(sql.startsWith('SELECT * FROM matches')){
    const phase=sql.includes('FOR UPDATE')?'match.locked':'match.initial';event(phase+'.start');cost(phase);rows=[structuredClone(match)];
   }else if(sql.startsWith('SELECT * FROM user_reports')){
    event('report.existing.start');cost('report.existing');rows=[...reports.values()].filter(r=>sql.includes('WHERE reporter_id=')?r.reporter_id===values[0]&&r.match_id===values[1]:r.id===values[0]&&r.match_id===values[1]).map(r=>structuredClone(r));
   if(options.expireAfterDuplicate&&conn.role==='B'&&rows.length===1)postDuplicateStall=true; }else if(sql.startsWith('SELECT SUM')){
    quotaCalls[conn.role]++;event('quota.start');cost('quota');rows=[{recent:reports.size,daily:reports.size}];
   }else if(sql.startsWith('INSERT INTO user_reports')){
    dml[conn.role]++;event('insert.start');cost('insert');const [rid,mid,reporter,subject,category,created]=values;
    assert.equal(reports.size,0);conn.pending={id:rid,match_id:mid,reporter_id:reporter,subject_id:subject,category,status:'OPEN',created_at:created,reviewed_at:null,reviewed_by:null,resolution:null,review_version:0,last_review_key:null};rows={affectedRows:1};
   }else throw new Error('unsupported model execute');
   return [rows];
  };
  return {query:q,execute,release(){assert.equal(conn.released,false);conn.released=true;event('lease.release');},destroy(){conn.pending=null;releaseLocks(conn);conn.released=true;event('lease.destroy');}};
 }};

 const writes=[];
 const tracker=new FoundationTracker({now:()=>time,register:intent=>{
  assert.equal(role()==='R'?0:connectionsByRole[role()],0, 'recovery intent precedes acquisition/dispatch');
  writes.push({kind:'intent',operation:intent.operation,atMs:time});
 }});
 const pool=tracker.wrapPool(rawPool);
 const gate=new ObservedAdmission(pool,tracker);
 const admission={run(lane,work){event('admission.request',{lane});return gate.run(lane,async(conn,control)=>{
  event('lease.granted',{lane});return work(conn,control);
 });}};
 const repo=tracker.observeRepository(new MatchmakingRepository({pool,admission,deploymentId:id(50),serverEpoch:id(51),collegeDomains:['college.test'],now:()=>100000,monotonicNow:()=>{
  const r=role();if(!budgets.has(r)){budgets.set(r,time);event('budget.start');}
  else if(time>=budgets.get(r)+(r==='B'&&options.waiterBudgetMs||8000))event('budget.expired');return tracker.budgetNow();
 }}));
 const authorize=repo.authorize.bind(repo),eligible=repo.eligibleContext.bind(repo);repo.authorize=(...args)=>{if(postDuplicateStall&&role()==='B'){postDuplicateStall=false;time=budgets.get('B')+8000;}event('authorization.check');return authorize(...args);};repo.eligibleContext=(...args)=>{event('publication.check');return eligible(...args);}; const run=(r,n,category)=>context.run(r,async()=>{event('request.start');try{return await tracker.run('report',{kind:'report',reportId:id(900+n)},()=>repo.withDeadline(r==='B'&&options.waiterBudgetMs?{timeoutMs:options.waiterBudgetMs}:{},()=>repo.report(actor,match.id,category,{reportId:id(900+n)})));}finally{event('request.settled');}});
 const first=run('A',1,'spam');await ownerReady.promise;const second=run('B',2,'other');
 const outcomes=await Promise.allSettled([first,second]); if(outcomes.every(r=>r.status==='fulfilled'))assert.deepEqual(outcomes[0].value.report,outcomes[1].value.report);
 assert.equal(await tracker.drain(),true);assert.equal(dml.B,0);assert.equal(quotaCalls.B,0);assert.equal(reports.size,1);
 const summary={options,outcomes:outcomes.map(r=>r.status==='fulfilled'?{status:r.status,created:r.value.created}: {status:r.status,code:r.reason.code}),durableReports:reports.size,quotaCalls,dml,requestBudgets:Object.fromEntries(budgets),phaseTimelines:events,diagnostics:tracker.diagnostics()};
 if(options.loseCommitA){
  assert.equal(outcomes[0].reason.code,'WRITE_OUTCOME_UNKNOWN');assert.equal(serverCommitted,true);assert.throws(()=>tracker.assertCleanupReady());
  const result=await context.run('R',()=>tracker.run('reconcileSafety',{kind:'read'},()=>repo.reconcileSafety({kind:'report',matchId:match.id,reporterId:id(1),subjectId:id(2),actorId:id(1),actorSessionId:id(11)})));
  assert.equal(result.outcome,'PRESENT');tracker.reconcile({kind:'report',reportId:id(901)},result.outcome);summary.reconciliation='PRESENT';
 }
 tracker.assertCleanupReady();
 summary.flush=await tracker.flush(async data=>{
  assert.equal([...locks.values()].some(l=>l.owner),false);
  assert.ok(data.diagnostics.every(r=>r.workerSettled&&r.leases.every(l=>l.leaseSafelyReleased)));
  writes.push({kind:'diagnostic',atMs:time});time+=options.flushMs||0;
 });
 summary.writes=writes;summary.finalDiagnostics=tracker.diagnostics();return summary;
}
