import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function child(script, overrides = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url), windowsHide: true, timeout: 15000, encoding: 'utf8',
    env: { ...process.env, MATCHMAKING_ENABLED: 'false', SAFETY_ADMIN_USER_IDS: '', MATCHMAKING_DEPLOYMENT_ID: '', ...overrides }
  });
}

test('MM-REG-009 foundation defaults off, empty admin allowlist, optional deployment; incomplete enable rejected', () => {
  const script = "const {config}=await import('./src/config.js');console.log(JSON.stringify(config.matchmaking));";
  const off = child(script); assert.equal(off.status, 0); assert.deepEqual(JSON.parse(off.stdout), { enabled: false, deploymentId: null, adminUserIds: [] });
  for (const value of ['true', 'TRUE', '1', '']) assert.notEqual(child(script, { MATCHMAKING_ENABLED: value }).status, 0);
  for (const key of ['SAFETY_ADMIN_USER_IDS', 'MATCHMAKING_DEPLOYMENT_ID']) assert.notEqual(child(script, { [key]: 'invalid' }).status, 0);
});

test('MM-DB-018 real Phase 0 startup/HTTP works with only legacy schema responses; no new routes or table queries', () => {
  const script = `
    import assert from 'node:assert/strict';
    import {Server,get} from 'node:http';
    const listen=Server.prototype.listen;let server;
    Server.prototype.listen=function(...args){server=this;return listen.apply(this,args);};
    const request=url=>new Promise((resolve,reject)=>get(url,{agent:false},res=>{let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));}).on('error',reject));
    const {pool}=await import('./src/db.js');
    const queries=[];
    pool.query=async sql=>{
      queries.push(sql);
      assert.ok(['SELECT 1 AS ok','SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0'].includes(sql));
      return [[{ok:1}]];
    };
    const original=console.info;
    console.info=async line=>{
      const prefix='chatZy API listening at ';
      if(!line.startsWith(prefix))return;
      const base=line.slice(prefix.length);
      try {
        assert.equal(new URL(base).hostname,'127.0.0.1');
        const health=await request(base+'/api/health');assert.equal(health.status,200);assert.deepEqual(health.body,{ok:true,service:'chatzy-api'});
        assert.equal((await request(base+'/api/admin/safety/reports')).status,404);
        assert.equal((await request(base+'/api/auth/me')).status,401);
        assert.equal(queries.length,2);
        original('DISABLED_SCHEMA_INDEPENDENCE_PASS');
      }catch{process.exitCode=1;}
      finally{await pool.end();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    };
    await import('./src/server.js');
  `;
  const result = child(script, { PORT: '0' }); assert.equal(result.status, 0, 'isolated disabled server must start and terminate successfully: ' + result.stderr);
  assert.ok(result.stdout.includes('DISABLED_SCHEMA_INDEPENDENCE_PASS'));
});
