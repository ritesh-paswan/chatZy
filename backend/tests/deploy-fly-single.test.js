import './helpers/unit-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BACKEND_DIR,
  DEFAULT_FLY_CONFIG,
  FLY_PARITY_ASSUMPTIONS,
  REPO_ROOT,
  acquireDeployLock,
  assertBuildContextValid,
  assertMachineMatchesFlyToml,
  assertMachineMatchesImage,
  assertSafeFlyTomlConfig,
  inspectMachineInventory,
  parseDeployArgs,
  parseDurationSeconds,
  parseFlyTomlExpectations,
  parseStrictIsoTimestampMs,
  runSingleInstanceDeploy,
  validateRegistryImageRef
} from '../scripts/deploy-fly-single.mjs';

const FLY_TOML_PATH = path.join(REPO_ROOT, 'backend', 'fly.toml');
const SCRIPT_PATH = path.join(REPO_ROOT, 'backend', 'scripts', 'deploy-fly-single.mjs');
const WORKER_PATH = path.join(REPO_ROOT, 'backend', 'tests', 'helpers', 'fly-lock-worker.js');
const SAMPLE_DIGEST_V1 = 'sha256:' + '1'.repeat(64);
const SAMPLE_DIGEST_V2 = 'sha256:' + '2'.repeat(64);
const LAYER_DIGEST = 'sha256:' + 'a'.repeat(64);

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-fly-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function realisticFlyMachine({
  id = 'mach_01',
  region = 'sin',
  state = 'started',
  tag = 'step20a-v1',
  digest = SAMPLE_DIGEST_V1,
  checkPath = '/api/ready',
  envOverrides = {},
  serviceOverrides = {},
  stopConfig = { signal: 'SIGTERM', timeout: '15s' }
} = {}) {
  const tomlParsed = parseFlyTomlExpectations(fs.readFileSync(FLY_TOML_PATH, 'utf8'));
  return {
    id,
    region,
    state,
    image_ref: {
      registry: 'registry.fly.io',
      repository: 'chatzy-api-staging',
      tag,
      digest
    },
    config: {
      image: `registry.fly.io/chatzy-api-staging:${tag}`,
      metadata: { fly_process_group: 'app' },
      guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 512 },
      stop_config: stopConfig,
      env: { ...tomlParsed.env, ...envOverrides },
      services: [{
        internal_port: 8080,
        autostop: 'off',
        autostart: false,
        min_machines_running: 1,
        ports: [
          { port: 80, handlers: ['http'], force_https: true },
          { port: 443, handlers: ['tls', 'http'] }
        ],
        concurrency: { type: 'connections', soft_limit: 2000, hard_limit: 4000 },
        checks: [{ method: 'GET', path: checkPath, type: 'http' }],
        ...serviceOverrides
      }]
    }
  };
}

async function startReadinessProbeServer(t) {
  let state = { ready: true, availability: 'READY', active: true };
  const server = createServer((req, res) => {
    if (!state.active) {
      res.writeHead(502).end('Bad Gateway');
      return;
    }
    if (req.url === '/api/ready') {
      const code = state.ready ? 200 : 503;
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: state.ready, ready: state.ready, status: state.ready ? state.availability : 'RECOVERING' }));
      return;
    }
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'chatzy-api', availability: state.availability }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  return {
    readyUrl: `http://127.0.0.1:${port}/api/ready`,
    setState(next) { state = { ...state, ...next }; }
  };
}

test('F1 & F2: strict stop-old-before-start-new deploy handles realistic Fly object image_ref + digest and backend build context', async t => {
  const lockDir = makeTempDir(t);
  const probe = await startReadinessProbeServer(t);
  const newTag = 'step20a-v2';

  let current = realisticFlyMachine({ state: 'started', tag: 'step20a-v1', digest: SAMPLE_DIGEST_V1 });
  const invocations = [];

  const runCommand = (_bin, args, execOpts) => {
    invocations.push({ cmd: args.join(' '), cwd: execOpts?.cwd });
    const joined = args.join(' ');
    if (joined.startsWith('deploy . -c fly.toml ')) {
      assert.equal(execOpts?.cwd, BACKEND_DIR, 'fly deploy must run in backend build context');
      // Include base layer digest BEFORE final pushed digest to prove layer digests are ignored.
      return {
        status: 0,
        stdout: `Downloading layer ${LAYER_DIGEST}\n--> Pushing image done\nimage: registry.fly.io/chatzy-api-staging:${newTag}\ndigest: ${SAMPLE_DIGEST_V2}\n`,
        stderr: ''
      };
    }
    if (joined.startsWith('machine list ')) {
      return { status: 0, stdout: JSON.stringify([current]), stderr: '' };
    }
    if (joined.startsWith('machine stop mach_01 ')) {
      probe.setState({ active: false, ready: false, availability: 'DRAINING' });
      current = { ...current, state: 'stopped' };
      return { status: 0, stdout: 'stopped', stderr: '' };
    }
    if (joined.startsWith('machine wait mach_01 ') && joined.includes('--state stopped')) {
      assert.equal(current.state, 'stopped');
      return { status: 0, stdout: '', stderr: '' };
    }
    if (joined.startsWith('machine update mach_01 ')) {
      assert.equal(current.state, 'stopped');
      assert.match(joined, /--skip-start/);
      assert.match(joined, /--yes/);
      current = realisticFlyMachine({ state: 'stopped', tag: newTag, digest: SAMPLE_DIGEST_V2 });
      return { status: 0, stdout: '', stderr: '' };
    }
    if (joined.startsWith('machine start mach_01 ')) {
      assert.equal(current.state, 'stopped');
      current = { ...current, state: 'started' };
      probe.setState({ active: true, ready: false, availability: 'RECOVERING' });
      setTimeout(() => probe.setState({ active: true, ready: true, availability: 'READY' }), 35);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (joined.startsWith('machine wait mach_01 ') && joined.includes('--state started')) {
      assert.equal(current.state, 'started');
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`Unexpected command: ${joined}`);
  };

  const receipt = await runSingleInstanceDeploy({
    app: 'chatzy-api-staging',
    config: DEFAULT_FLY_CONFIG,
    region: 'sin',
    readyUrl: probe.readyUrl,
    rollback: false,
    imageLabel: newTag,
    flyBin: 'flyctl',
    stopTimeoutSec: 15,
    waitTimeout: '30s',
    oldCheckAttempts: 2,
    oldCheckIntervalMs: 10,
    readyPollTimeoutMs: 2000,
    readyPollIntervalMs: 15,
    lockDir
  }, { runCommand });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.machineCount, 1);
  assert.equal(receipt.verifiedImage.digest, SAMPLE_DIGEST_V2);
  assert.equal(receipt.verifiedImage.tag, newTag);
  assert.deepEqual(
    invocations.map(x => x.cmd),
    [
      'machine list -a chatzy-api-staging --json',
      'deploy . -c fly.toml -a chatzy-api-staging --build-only --push --local-only --image-label step20a-v2',
      'machine list -a chatzy-api-staging --json',
      'machine stop mach_01 -a chatzy-api-staging --wait-timeout 15s',
      'machine wait mach_01 -a chatzy-api-staging --state stopped --wait-timeout 30s',
      'machine list -a chatzy-api-staging --json',
      'machine update mach_01 -a chatzy-api-staging --image registry.fly.io/chatzy-api-staging:step20a-v2 --skip-start --yes',
      'machine list -a chatzy-api-staging --json',
      'machine start mach_01 -a chatzy-api-staging',
      'machine wait mach_01 -a chatzy-api-staging --state started --wait-timeout 30s',
      'machine list -a chatzy-api-staging --json'
    ]
  );

  // Verify F1 rejections for digest/tag/repo/type mismatches & malformed entries.
  assert.throws(
    () => assertMachineMatchesImage(current, `registry.fly.io/chatzy-api-staging:${newTag}`, 'chatzy-api-staging', 'sha256:' + '9'.repeat(64)),
    { code: 'IMAGE_MISMATCH' }
  );
  assert.throws(
    () => assertMachineMatchesImage({ id: 'm1', image_ref: { registry: 'docker.io', repository: 'chatzy-api-staging', tag: newTag } }, `registry.fly.io/chatzy-api-staging:${newTag}`, 'chatzy-api-staging'),
    { code: 'IMAGE_MISMATCH' }
  );
  assert.throws(
    () => assertMachineMatchesImage({ id: 'm1', image_ref: 123 }, `registry.fly.io/chatzy-api-staging:${newTag}`, 'chatzy-api-staging'),
    { code: 'IMAGE_MISMATCH' }
  );
  assert.throws(
    () => assertMachineMatchesImage({ id: 'm1', config: {} }, `registry.fly.io/chatzy-api-staging:${newTag}`, 'chatzy-api-staging'),
    { code: 'IMAGE_MISMATCH' }
  );
});

test('F2: config path resolves from repo root and npm --prefix backend CWD, and validates Dockerfile COPY paths', t => {
  const fromRoot = parseDeployArgs(['--app', 'chatzy-api-staging', '--ready-url', 'https://api-staging.example.com/api/ready'], REPO_ROOT);
  const fromBackend = parseDeployArgs(['--app', 'chatzy-api-staging', '--ready-url', 'https://api-staging.example.com/api/ready'], BACKEND_DIR);
  const relFromBackend = parseDeployArgs(['--app', 'chatzy-api-staging', '--config', 'backend/fly.toml', '--ready-url', 'https://api-staging.example.com/api/ready'], BACKEND_DIR);

  assert.equal(fromRoot.config, DEFAULT_FLY_CONFIG);
  assert.equal(fromBackend.config, DEFAULT_FLY_CONFIG);
  assert.equal(relFromBackend.config, DEFAULT_FLY_CONFIG);

  const tomlParsed = parseFlyTomlExpectations(fs.readFileSync(FLY_TOML_PATH, 'utf8'));
  assert.doesNotThrow(() => assertBuildContextValid(BACKEND_DIR, tomlParsed));

  const badCtx = makeTempDir(t);
  fs.writeFileSync(path.join(badCtx, 'Dockerfile'), 'FROM node:22-alpine\nCOPY missing-dir ./src\n');
  assert.throws(() => assertBuildContextValid(badCtx, { build: { dockerfile: 'Dockerfile' } }), { code: 'UNSAFE_BUILD_CONTEXT' });

  // Verify real subprocess invocation via backend/ CWD resolves backend/fly.toml cleanly without ENOENT.
  const cli = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--app', 'chatzy-api-staging', '--ready-url', 'https://localhost/api/ready'],
    { cwd: BACKEND_DIR, encoding: 'utf8', windowsHide: true }
  );
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /DEPLOY_INVALID_ARGS/);
});

test('F4 & F6: enforces config drift parity, explicit TOML sync, stale-lock safety, DRAINING rejection, and crashed state failure', async t => {
  const lockDir = makeTempDir(t);
  const probe = await startReadinessProbeServer(t);

  // 1. Existing Machine with drifted check path `/api/health` or wrong env fails closed BEFORE stopping unless --apply-toml-config.
  const driftedMachine = realisticFlyMachine({ state: 'started', checkPath: '/api/health', envOverrides: { TRUST_PROXY_HOPS: '2' } });
  assert.throws(
    () => assertMachineMatchesFlyToml(driftedMachine, parseFlyTomlExpectations(fs.readFileSync(FLY_TOML_PATH, 'utf8'))),
    { code: 'MACHINE_CONFIG_DRIFT' }
  );

  await assert.rejects(
    runSingleInstanceDeploy({
      app: 'chatzy-api-staging',
      config: DEFAULT_FLY_CONFIG,
      region: 'sin',
      readyUrl: probe.readyUrl,
      rollback: true,
      image: `registry.fly.io/chatzy-api-staging:step20a-v1@${SAMPLE_DIGEST_V1}`,
      flyBin: 'flyctl',
      stopTimeoutSec: 15,
      waitTimeout: '30s',
      oldCheckAttempts: 2,
      oldCheckIntervalMs: 5,
      readyPollTimeoutMs: 500,
      readyPollIntervalMs: 10,
      lockDir
    }, {
      runCommand: () => ({ status: 0, stdout: JSON.stringify([driftedMachine]), stderr: '' })
    }),
    { code: 'MACHINE_CONFIG_DRIFT' }
  );

  // 2. Step 6 refuses `/api/health` 200 even when availability === 'DRAINING'.
  probe.setState({ active: true, ready: false, availability: 'DRAINING' });
  let stopRan = false;
  await assert.rejects(
    runSingleInstanceDeploy({
      app: 'chatzy-api-staging',
      config: DEFAULT_FLY_CONFIG,
      region: 'sin',
      readyUrl: probe.readyUrl,
      rollback: false,
      imageLabel: 'tag-drain',
      flyBin: 'flyctl',
      stopTimeoutSec: 15,
      waitTimeout: '30s',
      oldCheckAttempts: 2,
      oldCheckIntervalMs: 5,
      readyPollTimeoutMs: 500,
      readyPollIntervalMs: 10,
      lockDir
    }, {
      runCommand: (_bin, args) => {
        if (args[0] === 'deploy') return { status: 0, stdout: `registry.fly.io/chatzy-api-staging:tag-drain\ndigest: ${SAMPLE_DIGEST_V2}`, stderr: '' };
        if (args[1] === 'stop') { stopRan = true; return { status: 0, stdout: '', stderr: '' }; }
        if (args[1] === 'list') {
          return {
            status: 0,
            stdout: JSON.stringify([realisticFlyMachine({ state: stopRan ? 'stopped' : 'started' })]),
            stderr: ''
          };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
    }),
    { code: 'OLD_INSTANCE_STILL_SERVING' }
  );

  // 3. Stale-lock safety: NEVER overrides remote lock by age; rejects missing/NaN timestamps; enforces local PID checks.
  const lockPath = path.join(lockDir, 'chatzy-fly-deploy-chatzy-api-staging.lock');
  const oldStartedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const staleLockId = 'stale-lock-uuid-0001';
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: staleLockId,
    app: 'chatzy-api-staging',
    pid: 999999,
    host: 'host-a',
    runner: 'local',
    platform: 'linux',
    pidNamespaceId: 'bootA:pid:[1]',
    inContainer: false,
    startedAt: oldStartedAt
  }));

  await assert.rejects(
    runSingleInstanceDeploy({
      app: 'chatzy-api-staging',
      config: DEFAULT_FLY_CONFIG,
      region: 'sin',
      readyUrl: probe.readyUrl,
      rollback: true,
      image: `registry.fly.io/chatzy-api-staging:step20a-v1`,
      lockDir
    }, {
      runCommand: () => ({ status: 0, stdout: '[]', stderr: '' }),
      hostname: 'host-a',
      runnerId: 'local',
      pidNamespaceId: 'bootA:pid:[1]',
      inContainer: false
    }),
    { code: 'DEPLOY_LOCK_HELD' }
  );

  // Breaking lock is refused when same-host PID is alive!
  await assert.rejects(
    runSingleInstanceDeploy({
      app: 'chatzy-api-staging',
      config: DEFAULT_FLY_CONFIG,
      region: 'sin',
      readyUrl: probe.readyUrl,
      rollback: true,
      image: `registry.fly.io/chatzy-api-staging:step20a-v1`,
      breakStaleLock: true,
      lockDir
    }, {
      runCommand: () => ({ status: 0, stdout: '[]', stderr: '' }),
      hostname: 'host-a',
      runnerId: 'local',
      pidNamespaceId: 'bootA:pid:[1]',
      inContainer: false,
      pidAlive: () => true
    }),
    { code: 'DEPLOY_LOCK_ACTIVE' }
  );

  // Remote lock EVEN OLDER THAN 2 HOURS refuses --break-stale-lock without explicit --confirm-remote-lock-dead!
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: 'remote-lock-uuid-0002',
    app: 'chatzy-api-staging',
    pid: 42,
    host: 'runner-1',
    runner: 'gh-101',
    platform: 'linux',
    pidNamespaceId: 'bootR1:pid:[1]',
    inContainer: false,
    startedAt: oldStartedAt
  }));
  await assert.rejects(
    runSingleInstanceDeploy({
      app: 'chatzy-api-staging',
      config: DEFAULT_FLY_CONFIG,
      region: 'sin',
      readyUrl: probe.readyUrl,
      rollback: true,
      image: `registry.fly.io/chatzy-api-staging:step20a-v1`,
      breakStaleLock: true,
      lockDir
    }, {
      runCommand: () => ({ status: 0, stdout: '[]', stderr: '' }),
      hostname: 'runner-2',
      runnerId: 'gh-102',
      pidNamespaceId: 'bootR2:pid:[2]',
      inContainer: false
    }),
    { code: 'DEPLOY_LOCK_REMOTE_UNVERIFIED' }
  );
  fs.unlinkSync(lockPath);

  // 4. Reject crashed/transitional/unexpected states and app mismatch in fly.toml.
  for (const badState of ['crashed', 'failed', 'replacing', 'stopping', 'destroying', 'created']) {
    assert.throws(
      () => inspectMachineInventory(JSON.stringify([{ id: 'm1', region: 'sin', state: badState }])),
      { code: 'AMBIGUOUS_MACHINE_STATE' }
    );
  }
  assert.throws(
    () => inspectMachineInventory(JSON.stringify([{ id: 'm1', region: 'sin', state: 'stopped' }]), { requiredState: 'started' }),
    { code: 'UNEXPECTED_MACHINE_STATE' }
  );
  assert.throws(
    () => assertSafeFlyTomlConfig(fs.readFileSync(FLY_TOML_PATH, 'utf8'), 'sin', 'wrong-app'),
    { code: 'UNSAFE_FLY_CONFIG' }
  );
  assert.throws(
    () => validateRegistryImageRef('registry.fly.io/chatzy-api-staging:bad$tag', 'chatzy-api-staging'),
    { code: 'DEPLOY_INVALID_IMAGE' }
  );
});

test('Step 1.20A preserves multi-machine rejection, stop-before-start rollback without rebuild, and safe --apply-toml-config', async t => {
  // 1. Multi-Machine & standby rejections block before touching any Machine.
  for (const [expectedCode, stdout] of [
    ['MACHINE_COUNT_VIOLATION', JSON.stringify([realisticFlyMachine({ id: 'm1' }), realisticFlyMachine({ id: 'm2', state: 'stopped' })])],
    ['UNEXPECTED_MACHINE_REGION', JSON.stringify([realisticFlyMachine({ id: 'm1', region: 'iad' })])],
    ['NO_EXISTING_MACHINE', '[]'],
    ['AMBIGUOUS_MACHINE_INVENTORY', '{not-json']
  ]) {
    const lockDir = makeTempDir(t);
    const probe = await startReadinessProbeServer(t);
    const cmds = [];
    await assert.rejects(
      runSingleInstanceDeploy({
        app: 'chatzy-api-staging',
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: true,
        image: `registry.fly.io/chatzy-api-staging:step20a-v1@${SAMPLE_DIGEST_V1}`,
        lockDir
      }, {
        runCommand: (_b, a) => { cmds.push(a.join(' ')); return { status: 0, stdout, stderr: '' }; }
      }),
      { code: expectedCode }
    );
    assert.equal(cmds.some(c => /^machine (stop|update|start)/.test(c)), false);
  }

  // 2. Full stop-before-start rollback never invokes build deploy and verifies digest.
  {
    const lockDir = makeTempDir(t);
    const probe = await startReadinessProbeServer(t);
    let current = realisticFlyMachine({ state: 'started', tag: 'step20a-v2', digest: SAMPLE_DIGEST_V2 });
    const cmds = [];
    const res = await runSingleInstanceDeploy({
      app: 'chatzy-api-staging',
      config: DEFAULT_FLY_CONFIG,
      region: 'sin',
      readyUrl: probe.readyUrl,
      rollback: true,
      image: `registry.fly.io/chatzy-api-staging:step20a-v1@${SAMPLE_DIGEST_V1}`,
      oldCheckAttempts: 2,
      oldCheckIntervalMs: 5,
      readyPollTimeoutMs: 500,
      readyPollIntervalMs: 10,
      lockDir
    }, {
      runCommand: (_b, args) => {
        const joined = args.join(' ');
        cmds.push(joined);
        if (joined.startsWith('machine list ')) return { status: 0, stdout: JSON.stringify([current]), stderr: '' };
        if (joined.startsWith('machine stop ')) { probe.setState({ active: false }); current = { ...current, state: 'stopped' }; return { status: 0, stdout: '', stderr: '' }; }
        if (joined.startsWith('machine update ')) { current = realisticFlyMachine({ state: 'stopped', tag: 'step20a-v1', digest: SAMPLE_DIGEST_V1 }); return { status: 0, stdout: '', stderr: '' }; }
        if (joined.startsWith('machine start ')) { probe.setState({ active: true, ready: true }); current = { ...current, state: 'started' }; return { status: 0, stdout: '', stderr: '' }; }
        return { status: 0, stdout: '', stderr: '' };
      }
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'rollback');
    assert.equal(res.verifiedImage.digest, SAMPLE_DIGEST_V1);
    assert.equal(cmds.some(c => c.startsWith('deploy ')), false, 'Rollback must never rebuild');
  }

  // 3. Explicit --apply-toml-config stops drifted Machine BEFORE running immediate deploy and confirms parity.
  {
    const lockDir = makeTempDir(t);
    const probe = await startReadinessProbeServer(t);
    let current = realisticFlyMachine({ state: 'started', tag: 'step20a-v1', digest: SAMPLE_DIGEST_V1, checkPath: '/api/health' });
    const cmds = [];
    const res = await runSingleInstanceDeploy({
      app: 'chatzy-api-staging',
      config: DEFAULT_FLY_CONFIG,
      region: 'sin',
      readyUrl: probe.readyUrl,
      rollback: false,
      applyTomlConfig: true,
      imageLabel: 'step20a-v3',
      oldCheckAttempts: 2,
      oldCheckIntervalMs: 5,
      readyPollTimeoutMs: 500,
      readyPollIntervalMs: 10,
      lockDir
    }, {
      runCommand: (_b, args, execOpts) => {
        const joined = args.join(' ');
        cmds.push({ joined, cwd: execOpts?.cwd });
        if (joined.includes('--build-only')) return { status: 0, stdout: `registry.fly.io/chatzy-api-staging:step20a-v3\ndigest: ${SAMPLE_DIGEST_V2}`, stderr: '' };
        if (joined.startsWith('machine list ')) return { status: 0, stdout: JSON.stringify([current]), stderr: '' };
        if (joined.startsWith('machine stop ')) { probe.setState({ active: false }); current = { ...current, state: 'stopped' }; return { status: 0, stdout: '', stderr: '' }; }
        if (joined.startsWith('deploy . -c fly.toml ') && joined.includes('--ha=false')) {
          assert.equal(current.state, 'stopped');
          assert.equal(execOpts?.cwd, BACKEND_DIR);
          probe.setState({ active: true, ready: true });
          current = realisticFlyMachine({ state: 'started', tag: 'step20a-v3', digest: SAMPLE_DIGEST_V2, checkPath: '/api/ready' });
          return { status: 0, stdout: '', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
    });
    assert.equal(res.ok, true);
    assert.equal(res.verifiedImage.tag, 'step20a-v3');
  }
});

test('Step 1.20C Adversarial Lock Concurrency (Tests 1-7 & 11): timestamps, remote recovery, atomic break, release ownership, CI & container ambiguity, signals', async t => {
  const lockDir = makeTempDir(t);
  const app = 'chatzy-api-staging';
  const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);

  // CLI validation: --confirm-remote-lock-dead requires --break-stale-lock and valid token.
  assert.throws(
    () => parseDeployArgs(['--app', app, '--ready-url', 'https://api-staging.example.com/api/ready', '--confirm-remote-lock-dead', 'lock-12345678']),
    { code: 'DEPLOY_INVALID_ARGS' }
  );
  assert.throws(
    () => parseDeployArgs(['--app', app, '--ready-url', 'https://api-staging.example.com/api/ready', '--break-stale-lock', '--confirm-remote-lock-dead', 'bad']),
    { code: 'DEPLOY_INVALID_ARGS' }
  );

  // Test 1: Missing, malformed, or NaN startedAt + missing lockId MUST fail closed even with --break-stale-lock.
  assert.equal(parseStrictIsoTimestampMs('invalid-date'), null);
  assert.equal(parseStrictIsoTimestampMs('2026-12-22'), null);
  assert.equal(parseStrictIsoTimestampMs(undefined), null);
  for (const badPayload of [
    JSON.stringify({ lockId: 'lock-uuid-1111', app, pid: 100, host: 'host-a', runner: 'local' }),
    JSON.stringify({ lockId: 'lock-uuid-1111', app, pid: 100, host: 'host-a', runner: 'local', startedAt: '' }),
    JSON.stringify({ lockId: 'lock-uuid-1111', app, pid: 100, host: 'host-a', runner: 'local', startedAt: 'not-a-date' }),
    JSON.stringify({ lockId: 'lock-uuid-1111', app, pid: 100, host: 'host-a', runner: 'local', startedAt: 123456789 }),
    JSON.stringify({ app, pid: 100, host: 'host-a', runner: 'local', startedAt: new Date().toISOString() }),
    '{corrupt-json'
  ]) {
    fs.writeFileSync(lockPath, badPayload);
    assert.throws(
      () => acquireDeployLock(lockDir, app, {
        breakStaleLock: true,
        confirmRemoteLockDead: 'lock-uuid-1111',
        hostname: 'host-a',
        runnerId: '',
        pidNamespaceId: 'ns1',
        inContainer: false,
        pidAlive: () => false
      }),
      { code: 'DEPLOY_LOCK_INVALID_METADATA' }
    );
    assert.equal(fs.readFileSync(lockPath, 'utf8'), badPayload, 'Invalid/corrupt lockfile must never be unlinked automatically');
    fs.unlinkSync(lockPath);
  }

  // Test 2 (F-20D-2): Remote lock older than 15 minutes (10 hours old) MUST ALWAYS fail closed,
  // even when --confirm-remote-lock-dead matches exact lockId! Local live PID must also fail even with matching confirmation ID.
  const tenHoursAgo = new Date(Date.now() - 10 * 3600 * 1000).toISOString();
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: 'remote-owner-9999',
    app,
    pid: 404,
    host: 'ci-vm-1',
    runner: 'gh-run-1',
    platform: 'linux',
    pidNamespaceId: 'boot1:pid:[1]',
    inContainer: false,
    startedAt: tenHoursAgo
  }));
  for (const confirmId of ['', 'wrong-owner-id-0000', 'remote-owner-9999']) {
    assert.throws(
      () => acquireDeployLock(lockDir, app, {
        breakStaleLock: true,
        confirmRemoteLockDead: confirmId,
        hostname: 'ci-vm-2',
        runnerId: 'gh-run-2',
        pidNamespaceId: 'boot2:pid:[1]',
        pidAlive: () => false
      }),
      { code: 'DEPLOY_LOCK_REMOTE_UNVERIFIED' }
    );
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'remote-owner-9999', 'Remote lockfile must remain intact on disk');
  }
  assert.deepEqual(fs.readdirSync(lockDir).sort(), [`chatzy-fly-deploy-${app}.lock`]);
  fs.unlinkSync(lockPath);

  // Even when confirmation matches exact lockId on SAME host, live PID (`pidAlive: () => true`) MUST fail closed (`DEPLOY_LOCK_ACTIVE`).
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: 'local-live-owner-8888',
    app,
    pid: 55555,
    host: 'host-a',
    runner: 'local',
    platform: 'linux',
    pidNamespaceId: 'bootA:pid:[1]',
    inContainer: false,
    startedAt: tenHoursAgo
  }));
  assert.throws(
    () => acquireDeployLock(lockDir, app, {
      breakStaleLock: true,
      confirmRemoteLockDead: 'local-live-owner-8888',
      hostname: 'host-a',
      runnerId: '',
      platform: 'linux',
      pidNamespaceId: 'bootA:pid:[1]',
      inContainer: false,
      pidAlive: () => true
    }),
    { code: 'DEPLOY_LOCK_ACTIVE' }
  );
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'local-live-owner-8888');
  fs.unlinkSync(lockPath);

  // Test 3A: Two simultaneous lock-break attempts contend atomically via op.lock; second NEVER deletes winner's lock.
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: 'dead-local-1111',
    app,
    pid: 88888,
    host: 'host-a',
    runner: 'local',
    platform: 'linux',
    pidNamespaceId: 'bootA:pid:[1]',
    inContainer: false,
    startedAt: tenHoursAgo
  }));
  let breaker2Err = null;
  const breaker1 = acquireDeployLock(lockDir, app, {
    breakStaleLock: true,
    lockId: 'breaker-win-aaaa',
    hostname: 'host-a',
    runnerId: '',
    platform: 'linux',
    pidNamespaceId: 'bootA:pid:[1]',
    inContainer: false,
    pidAlive: () => false,
    hooks: {
      onBreakMutexAcquired() {
        try {
          acquireDeployLock(lockDir, app, {
            breakStaleLock: true,
            lockId: 'breaker-lose-bbbb',
            hostname: 'host-a',
            runnerId: '',
            platform: 'linux',
            pidNamespaceId: 'bootA:pid:[1]',
            inContainer: false,
            pidAlive: () => false
          });
        } catch (err) {
          breaker2Err = err;
        }
      }
    }
  });
  assert.equal(breaker2Err?.code, 'DEPLOY_LOCK_BREAK_CONTENTION');
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'breaker-win-aaaa');
  assert.deepEqual(breaker1.release(), { released: true, reason: 'released', lockPath, lockId: 'breaker-win-aaaa' });

  // Test 3B: Breaker B saw old lockId before Breaker A completed replacement; Breaker B MUST abort with DEPLOY_LOCK_CHANGED_DURING_BREAK.
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: 'stale-before-race',
    app,
    pid: 88887,
    host: 'host-a',
    runner: 'local',
    platform: 'linux',
    pidNamespaceId: 'bootA:pid:[1]',
    inContainer: false,
    startedAt: tenHoursAgo
  }));
  let winnerHandle = null;
  assert.throws(
    () => acquireDeployLock(lockDir, app, {
      breakStaleLock: true,
      lockId: 'late-breaker-bbbb',
      hostname: 'host-a',
      runnerId: '',
      platform: 'linux',
      pidNamespaceId: 'bootA:pid:[1]',
      inContainer: false,
      pidAlive: () => false,
      hooks: {
        onAfterInitialRead() {
          winnerHandle = acquireDeployLock(lockDir, app, {
            breakStaleLock: true,
            lockId: 'early-winner-aaaa',
            hostname: 'host-a',
            runnerId: '',
            platform: 'linux',
            pidNamespaceId: 'bootA:pid:[1]',
            inContainer: false,
            pidAlive: () => false
          });
        }
      }
    }),
    { code: 'DEPLOY_LOCK_CHANGED_DURING_BREAK' }
  );
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'early-winner-aaaa');
  winnerHandle.release();

  // Test 4 & 5 (F-20D-1): release() NEVER moves or vacates lockPath before verified ownership!
  // If lockPath was replaced before release (or opMutexPath is busy), release() refuses cleanly and leaves successor intact.
  {
    const probe = await startReadinessProbeServer(t);
    let current = realisticFlyMachine({ state: 'started', tag: 'v2', digest: SAMPLE_DIGEST_V2 });
    let startedDone = false;
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: true,
        image: `registry.fly.io/${app}:step20a-v1@${SAMPLE_DIGEST_V1}`,
        oldCheckAttempts: 2,
        oldCheckIntervalMs: 5,
        readyPollTimeoutMs: 500,
        readyPollIntervalMs: 10,
        lockDir
      }, {
        lockId: 'process-a-token-1',
        runCommand: (_b, args) => {
          const joined = args.join(' ');
          if (joined.startsWith('machine list ')) {
            if (startedDone) {
              // Simulate external replacement right before final release() executes in finally.
              queueMicrotask(() => {
                fs.writeFileSync(lockPath, JSON.stringify({ lockId: 'successor-during-deploy', app, pid: 44444, host: 'host-other', runner: 'local', startedAt: new Date().toISOString() }));
              });
            }
            return { status: 0, stdout: JSON.stringify([current]), stderr: '' };
          }
          if (joined.startsWith('machine stop ')) { probe.setState({ active: false }); current = { ...current, state: 'stopped' }; return { status: 0, stdout: '', stderr: '' }; }
          if (joined.startsWith('machine update ')) { current = realisticFlyMachine({ state: 'stopped', tag: 'step20a-v1', digest: SAMPLE_DIGEST_V1 }); return { status: 0, stdout: '', stderr: '' }; }
          if (joined.startsWith('machine start ')) { probe.setState({ active: true, ready: true }); current = { ...current, state: 'started' }; startedDone = true; return { status: 0, stdout: '', stderr: '' }; }
          return { status: 0, stdout: '', stderr: '' };
        }
      }),
      { code: 'DEPLOY_LOCK_OWNERSHIP_LOST' }
    );
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'successor-during-deploy');
    fs.unlinkSync(lockPath);
  }
  // Explicit deterministic Test 4B & 5: replacement before release & opMutex contention never vacates lockPath!
  {
    const handleA = acquireDeployLock(lockDir, app, { lockId: 'old-holder-token' });
    fs.writeFileSync(lockPath, JSON.stringify({
      lockId: 'successor-lock-2',
      app,
      pid: 33333,
      host: handleA.payload.host,
      runner: 'local',
      platform: handleA.payload.platform,
      pidNamespaceId: handleA.payload.pidNamespaceId,
      inContainer: handleA.payload.inContainer,
      startedAt: new Date().toISOString()
    }));
    assert.deepEqual(handleA.release(), {
      released: false,
      reason: 'ownership_mismatch',
      lockPath,
      lockId: 'old-holder-token',
      observedLockId: 'successor-lock-2'
    });
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'successor-lock-2');
    // release() while opMutexPath is held refuses cleanly without touching lockPath!
    const handleB = {
      lockId: 'successor-lock-2',
      release: acquireDeployLock(lockDir, app, {
        breakStaleLock: true,
        hostname: handleA.payload.host,
        runnerId: handleA.payload.runner === 'local' ? '' : handleA.payload.runner,
        pidNamespaceId: handleA.payload.pidNamespaceId,
        inContainer: handleA.payload.inContainer,
        pidAlive: () => false,
        lockId: 'direct-owner-b'
      }).release
    };
    const opMutexPath = `${lockPath}.op.lock`;
    fs.writeFileSync(opMutexPath, JSON.stringify({ opId: 'other-op-9999', app, pid: 99991, host: handleA.payload.host, startedAt: new Date().toISOString() }));
    const blockedRel = handleB.release();
    assert.equal(blockedRel.released, false);
    assert.equal(blockedRel.reason, 'op_mutex_held');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'direct-owner-b', 'lockPath must stay intact when opMutex is busy');
    fs.unlinkSync(opMutexPath);
    assert.deepEqual(handleB.release(), { released: true, reason: 'released', lockPath, lockId: 'direct-owner-b' });
    assert.deepEqual(fs.readdirSync(lockDir), []);
  }

  // Test 6: Shared hostname with different CI run IDs never skips PID check and refuses unverified cross-run break.
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: 'ci-shared-host-1',
    app,
    pid: 77777,
    host: 'shared-ci-box',
    runner: 'gh-run-100',
    platform: 'linux',
    pidNamespaceId: 'bootS:pid:[1]',
    inContainer: false,
    startedAt: tenHoursAgo
  }));
  assert.throws(
    () => acquireDeployLock(lockDir, app, {
      breakStaleLock: true,
      hostname: 'shared-ci-box',
      runnerId: 'gh-run-200',
      platform: 'linux',
      pidNamespaceId: 'bootS:pid:[1]',
      inContainer: false,
      pidAlive: () => true
    }),
    { code: 'DEPLOY_LOCK_ACTIVE' }
  );
  assert.throws(
    () => acquireDeployLock(lockDir, app, {
      breakStaleLock: true,
      hostname: 'shared-ci-box',
      runnerId: 'gh-run-200',
      platform: 'linux',
      pidNamespaceId: null,
      inContainer: false,
      pidAlive: () => false
    }),
    { code: 'DEPLOY_LOCK_REMOTE_UNVERIFIED' }
  );
  fs.unlinkSync(lockPath);

  // Test 7: PID reuse refuses (`DEPLOY_LOCK_ACTIVE`); container ambiguity across namespaces refuses (`DEPLOY_LOCK_REMOTE_UNVERIFIED`).
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: 'container-1-lock',
    app,
    pid: 42,
    host: 'app',
    runner: 'local',
    platform: 'linux',
    pidNamespaceId: 'bootHost:pid:[101]',
    inContainer: true,
    startedAt: tenHoursAgo
  }));
  assert.throws(
    () => acquireDeployLock(lockDir, app, {
      breakStaleLock: true,
      hostname: 'app',
      runnerId: '',
      platform: 'linux',
      pidNamespaceId: 'bootHost:pid:[202]',
      inContainer: true,
      pidAlive: () => false
    }),
    { code: 'DEPLOY_LOCK_REMOTE_UNVERIFIED' }
  );
  // Same container namespace + reused PID -> active refusal.
  assert.throws(
    () => acquireDeployLock(lockDir, app, {
      breakStaleLock: true,
      hostname: 'app',
      runnerId: '',
      platform: 'linux',
      pidNamespaceId: 'bootHost:pid:[101]',
      inContainer: true,
      pidAlive: () => true
    }),
    { code: 'DEPLOY_LOCK_ACTIVE' }
  );
  fs.unlinkSync(lockPath);

  // Test 11: Cleanup failure (`EACCES`) keeps lockPath INTACT preserving exclusion; zero .releasing leftovers; process interruption cleanly unwinds!
  {
    const probe = await startReadinessProbeServer(t);
    const sigTarget = new EventEmitter();
    let current = realisticFlyMachine({ state: 'started', tag: 'v1' });
    const failingFs = {
      unlinkSync: () => {
        const e = new Error('permission denied');
        e.code = 'EACCES';
        throw e;
      }
    };
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: true,
        image: `registry.fly.io/${app}:v1@${SAMPLE_DIGEST_V1}`,
        oldCheckAttempts: 2,
        oldCheckIntervalMs: 5,
        readyPollTimeoutMs: 500,
        readyPollIntervalMs: 10,
        lockDir
      }, {
        lockFsOps: failingFs,
        signalTarget: sigTarget,
        runCommand: (_b, args) => {
          const joined = args.join(' ');
          if (joined.startsWith('machine list ')) return { status: 0, stdout: JSON.stringify([current]), stderr: '' };
          if (joined.startsWith('machine stop ')) { probe.setState({ active: false }); current = { ...current, state: 'stopped' }; return { status: 0, stdout: '', stderr: '' }; }
          if (joined.startsWith('machine update ')) { current = realisticFlyMachine({ state: 'stopped', tag: 'v1' }); return { status: 0, stdout: '', stderr: '' }; }
          if (joined.startsWith('machine start ')) { probe.setState({ active: true, ready: true }); current = { ...current, state: 'started' }; return { status: 0, stdout: '', stderr: '' }; }
          return { status: 0, stdout: '', stderr: '' };
        }
      }),
      { code: 'DEPLOY_LOCK_CLEANUP_FAILED' }
    );
    // Verify lockPath remained intact (mutual exclusion preserved!) and zero .releasing.* files exist; opMutex removed cleanly or preserved.
    assert.equal(fs.existsSync(lockPath), true, 'Exclusion must keep lockPath intact when unlinkSync fails');
    assert.equal(fs.readdirSync(lockDir).some(n => n.includes('.releasing.')), false, 'No orphaned .releasing.* files permitted');
    for (const f of fs.readdirSync(lockDir)) fs.rmSync(path.join(lockDir, f), { force: true });

    // Interrupted via SIGINT while running an async spawned child subprocess: preserves abort signal, cleans child & releases owned lockfile!
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: true,
        image: `registry.fly.io/${app}:v1@${SAMPLE_DIGEST_V1}`,
        lockDir
      }, {
        signalTarget: sigTarget,
        runCommand: async (_b, _a, execOpts) => {
          const child = spawn(process.execPath, [WORKER_PATH, JSON.stringify({ mode: 'sleep', ms: 5000 })], { windowsHide: true });
          const killed = new Promise(resolve => {
            child.on('exit', (status, signal) => resolve({ status: status ?? 1, signal: signal || null, stdout: '', stderr: '', error: null }));
          });
          execOpts.signal.addEventListener('abort', () => { try { child.kill('SIGTERM'); } catch {} }, { once: true });
          setTimeout(() => sigTarget.emit('SIGINT'), 30);
          return killed;
        }
      }),
      { code: 'DEPLOY_INTERRUPTED' }
    );
    assert.deepEqual(fs.readdirSync(lockDir), []);
    assert.equal(sigTarget.listenerCount('SIGINT'), 0);
    assert.equal(sigTarget.listenerCount('SIGTERM'), 0);

    // Cleanup failure on already-failing deploy preserves primary error without masking it and leaves lockPath intact.
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: true,
        image: `registry.fly.io/${app}:v1@${SAMPLE_DIGEST_V1}`,
        lockDir
      }, {
        lockFsOps: failingFs,
        signalTarget: sigTarget,
        runCommand: () => ({ status: 1, stdout: '', stderr: 'fly failed' })
      }),
      err => err?.code === 'FLY_COMMAND_FAILED' && err?.lockRelease?.reason === 'cleanup_failed'
    );
    assert.equal(fs.existsSync(lockPath), true, 'lockPath must stay intact on cleanup failure after primary deploy failure');
    for (const f of fs.readdirSync(lockDir)) fs.rmSync(path.join(lockDir, f), { force: true });

    // Interrupted deploy when lock was taken over externally MUST NOT remove successor's lock.
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: true,
        image: `registry.fly.io/${app}:v1@${SAMPLE_DIGEST_V1}`,
        lockDir
      }, {
        signalTarget: sigTarget,
        runCommand: () => {
          fs.writeFileSync(lockPath, JSON.stringify({ lockId: 'external-successor', app, pid: 99911, host: 'host-a', runner: 'local', startedAt: new Date().toISOString() }));
          sigTarget.emit('SIGTERM');
          return { status: 0, stdout: JSON.stringify([realisticFlyMachine()]), stderr: '' };
        }
      }),
      err => err?.code === 'DEPLOY_INTERRUPTED' && err?.lockRelease?.reason === 'ownership_mismatch'
    );
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'external-successor');
    fs.unlinkSync(lockPath);

    // Bad programmatic image throws BEFORE acquiring lockfile.
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: true,
        image: `registry.fly.io/${app}:latest`,
        lockDir
      }, { runCommand: () => { throw new Error('must not run'); } }),
      { code: 'DEPLOY_INVALID_IMAGE' }
    );
    assert.equal(fs.existsSync(lockPath), false);
  }
});

test('Step 1.20C Fly Config & Image Parity (Tests 8-10 + string image_ref): missing fields and runtime mismatches fail closed', () => {
  const baseToml = fs.readFileSync(FLY_TOML_PATH, 'utf8');
  const parsed = parseFlyTomlExpectations(baseToml);

  // Duration normalization check.
  assert.equal(parseDurationSeconds('15s'), 15);
  assert.equal(parseDurationSeconds(15_000_000_000), 15);
  assert.equal(parseDurationSeconds('bad'), null);

  // Test 8: Missing or invalid machine.config must throw MACHINE_CONFIG_DRIFT.
  for (const m of [
    null,
    { id: 'm1', region: 'sin', image_ref: {} },
    { id: 'm1', region: 'sin', config: null },
    { id: 'm1', region: 'sin', config: [] }
  ]) {
    assert.throws(() => assertMachineMatchesFlyToml(m, parsed), { code: 'MACHINE_CONFIG_DRIFT' });
  }

  // Test 9: Missing config.env, config.services, stop_config, metadata, config.image, or health checks must fail closed.
  const baseMachine = realisticFlyMachine();
  assert.doesNotThrow(() => assertMachineMatchesFlyToml(baseMachine, parsed, {
    expectedRegion: 'sin',
    appName: 'chatzy-api-staging',
    expectedImage: 'registry.fly.io/chatzy-api-staging:step20a-v1',
    expectedDigest: SAMPLE_DIGEST_V1
  }));

  const mutate = fn => {
    const clone = structuredClone(baseMachine);
    fn(clone);
    return clone;
  };
  for (const broken of [
    mutate(m => delete m.config.env),
    mutate(m => { m.config.env = {}; }),
    mutate(m => delete m.config.services),
    mutate(m => { m.config.services = []; }),
    mutate(m => delete m.config.services[0].checks),
    mutate(m => delete m.config.stop_config),
    mutate(m => delete m.config.metadata.fly_process_group),
    mutate(m => delete m.config.image)
  ]) {
    assert.throws(() => assertMachineMatchesFlyToml(broken, parsed), { code: 'MACHINE_CONFIG_DRIFT' });
  }

  // Test 10: Mismatched region, process group, kill_timeout, autostop, autostart, min_machines_running, force_https, concurrency.
  for (const drifted of [
    mutate(m => { m.region = 'iad'; }),
    mutate(m => { m.config.metadata.fly_process_group = 'worker'; }),
    mutate(m => { m.config.stop_config.timeout = '5s'; }),
    mutate(m => { m.config.stop_config.timeout = 5_000_000_000; }),
    mutate(m => { m.config.stop_config.signal = 'SIGKILL'; }),
    mutate(m => { m.config.services[0].autostop = 'stop'; }),
    mutate(m => { delete m.config.services[0].autostop; }),
    mutate(m => { m.config.services[0].autostart = true; }),
    mutate(m => { m.config.services[0].min_machines_running = 0; }),
    mutate(m => { m.config.services[0].min_machines_running = 2; }),
    mutate(m => { m.config.services[0].ports[0].force_https = false; }),
    mutate(m => { delete m.config.services[0].ports; }),
    mutate(m => { m.config.services[0].concurrency.soft_limit = 20; }),
    mutate(m => { delete m.config.services[0].concurrency; }),
    mutate(m => { m.config.services[0].checks[0].path = '/api/health'; }),
    mutate(m => { m.config.guest.memory_mb = 256; })
  ]) {
    assert.throws(() => assertMachineMatchesFlyToml(drifted, parsed), { code: 'MACHINE_CONFIG_DRIFT' });
  }
  assert.ok(Array.isArray(FLY_PARITY_ASSUMPTIONS.providerDependentCaveats) && FLY_PARITY_ASSUMPTIONS.providerDependentCaveats.length >= 2);

  // fly.toml safety bounds: kill_timeout, auto_stop_machines, min_machines_running, force_https, concurrency, processes.
  for (const [target, repl] of [
    ['kill_timeout = "15s"', 'kill_timeout = "5s"'],
    ['auto_stop_machines = "off"', 'auto_stop_machines = "stop"'],
    ['min_machines_running = 1', 'min_machines_running = 0'],
    ['force_https = true', 'force_https = false'],
    ['soft_limit = 2000', 'soft_limit = 20'],
    ['processes = ["app"]', 'processes = ["app", "worker"]']
  ]) {
    assert.throws(() => assertSafeFlyTomlConfig(baseToml.replaceAll(target, repl), 'sin', 'chatzy-api-staging'), { code: 'UNSAFE_FLY_CONFIG' });
  }

  // String image_ref branch must reject conflicting config.image tags, and object image_ref must reject nested other-org repos or :latest.
  assert.throws(
    () => assertMachineMatchesImage({
      id: 'm1',
      image_ref: `registry.fly.io/chatzy-api-staging:v2@${SAMPLE_DIGEST_V2}`,
      config: { image: 'registry.fly.io/chatzy-api-staging:wrong-tag' }
    }, 'registry.fly.io/chatzy-api-staging:v2', 'chatzy-api-staging', SAMPLE_DIGEST_V2),
    { code: 'IMAGE_MISMATCH' }
  );
  assert.throws(
    () => assertMachineMatchesImage({
      id: 'm1',
      image_ref: { registry: 'registry.fly.io', repository: 'other-org/chatzy-api-staging', tag: 'v2', digest: SAMPLE_DIGEST_V2 }
    }, 'registry.fly.io/chatzy-api-staging:v2', 'chatzy-api-staging', SAMPLE_DIGEST_V2),
    { code: 'IMAGE_MISMATCH' }
  );
  assert.throws(
    () => assertMachineMatchesImage({
      id: 'm1',
      image_ref: { registry: 'registry.fly.io', repository: 'chatzy-api-staging', tag: 'latest', digest: SAMPLE_DIGEST_V2 }
    }, `registry.fly.io/chatzy-api-staging@${SAMPLE_DIGEST_V2}`, 'chatzy-api-staging', SAMPLE_DIGEST_V2),
    { code: 'IMAGE_MISMATCH' }
  );
});

async function spawnLockWorker(t, workerCfg) {
  const child = spawn(process.execPath, [WORKER_PATH, JSON.stringify(workerCfg)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });

  const events = [];
  const waiters = [];
  let outBuf = '';
  let stderr = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    outBuf += chunk;
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      const idx = waiters.findIndex(w => !w.match || w.match(obj));
      if (idx !== -1) {
        const [w] = waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(obj);
      } else {
        events.push(obj);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', c => { stderr += c; });

  const exitPromise = new Promise(resolve => {
    child.on('exit', (code, signal) => resolve({ code, signal, stderr }));
  });

  return {
    child,
    pid: child.pid,
    waitForEvent(match, timeoutMs = 5000) {
      const existingIdx = events.findIndex(e => !match || match(e));
      if (existingIdx !== -1) return Promise.resolve(events.splice(existingIdx, 1)[0]);
      return new Promise((resolve, reject) => {
        const entry = {
          match,
          resolve,
          timer: setTimeout(() => reject(new Error(`Timed out waiting for worker event (stderr=${stderr})`)), timeoutMs)
        };
        waiters.push(entry);
      });
    },
    send(cmd) {
      child.stdin.write(`${cmd}\n`);
    },
    waitForExit() {
      return exitPromise;
    }
  };
}

test('Step 1.20E Real Multi-Process Concurrency, Crash Recovery, Symlink & FS Failures (Scenarios 1-10)', async t => {
  const app = 'chatzy-api-staging';

  // Scenario 1: Two simultaneous normal acquisitions across separate OS Node processes.
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const goFile = path.join(lockDir, 'go-1.flag');

    const w1 = await spawnLockWorker(t, { mode: 'acquire-and-hold', lockDir, app, lockId: 'proc-1-lock', goFile });
    const w2 = await spawnLockWorker(t, { mode: 'acquire-and-hold', lockDir, app, lockId: 'proc-2-lock', goFile });
    await new Promise(r => setTimeout(r, 60));
    fs.writeFileSync(goFile, '1');

    const [e1, e2] = await Promise.all([w1.waitForEvent(), w2.waitForEvent()]);
    const acquired = [
      { w: w1, e: e1 },
      { w: w2, e: e2 }
    ].filter(x => x.e.event === 'acquired');
    const rejected = [
      { w: w1, e: e1 },
      { w: w2, e: e2 }
    ].filter(x => x.e.event === 'error');

    assert.equal(acquired.length, 1, 'Strictly one spawned process may acquire the lock');
    assert.equal(rejected.length, 1, 'Competing spawned process must fail closed');
    assert.equal(rejected[0].e.code, 'DEPLOY_LOCK_HELD');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, acquired[0].e.lockId);

    const loserExit = await rejected[0].w.waitForExit();
    assert.notEqual(loserExit.code, 0);

    acquired[0].w.send('RELEASE');
    const relEvt = await acquired[0].w.waitForEvent(e => e.event === 'released');
    assert.equal(relEvt.release.released, true);
    assert.equal((await acquired[0].w.waitForExit()).code, 0);

    fs.unlinkSync(goFile);
    assert.deepEqual(fs.readdirSync(lockDir), []);
  }

  // Scenario 2: Two simultaneous stale break attempts against a genuinely dead OS PID lock + duplicate release.
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const goFile = path.join(lockDir, 'go-2.flag');

    const deadOwner = await spawnLockWorker(t, { mode: 'acquire-and-hold', lockDir, app, lockId: 'dead-owner-0' });
    await deadOwner.waitForEvent(e => e.event === 'acquired');
    deadOwner.child.kill('SIGKILL');
    await deadOwner.waitForExit();
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'dead-owner-0');

    const b1 = await spawnLockWorker(t, { mode: 'break-and-hold', lockDir, app, lockId: 'breaker-proc-1', goFile });
    const b2 = await spawnLockWorker(t, { mode: 'break-and-hold', lockDir, app, lockId: 'breaker-proc-2', goFile });
    await new Promise(r => setTimeout(r, 60));
    fs.writeFileSync(goFile, '1');

    const [be1, be2] = await Promise.all([b1.waitForEvent(), b2.waitForEvent()]);
    const winners = [{ w: b1, e: be1 }, { w: b2, e: be2 }].filter(x => x.e.event === 'acquired');
    const losers = [{ w: b1, e: be1 }, { w: b2, e: be2 }].filter(x => x.e.event === 'error');
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.ok(
      ['DEPLOY_LOCK_BREAK_CONTENTION', 'DEPLOY_LOCK_CHANGED_DURING_BREAK', 'DEPLOY_LOCK_HELD', 'DEPLOY_LOCK_ACTIVE'].includes(losers[0].e.code),
      `Unexpected loser error code: ${losers[0].e.code}`
    );
    await losers[0].w.waitForExit();

    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, winners[0].e.lockId);
    winners[0].w.send('RELEASE');
    await winners[0].w.waitForEvent(e => e.event === 'released');
    await winners[0].w.waitForExit();
    fs.unlinkSync(goFile);
    assert.deepEqual(fs.readdirSync(lockDir), []);

    // Duplicate release calls return already_released without error.
    const dupHandle = acquireDeployLock(lockDir, app, { lockId: 'dup-rel-token' });
    assert.equal(dupHandle.release().released, true);
    assert.deepEqual(dupHandle.release(), { released: false, reason: 'already_released', lockPath, lockId: 'dup-rel-token' });
    assert.deepEqual(fs.readdirSync(lockDir), []);
  }

  // Scenario 3: Release racing with lock breaking while Worker A holds opMutex inside release.
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const releaseGoFile = path.join(lockDir, 'release-3.flag');
    const workerA = await spawnLockWorker(t, {
      mode: 'acquire-and-hold',
      lockDir,
      app,
      lockId: 'rel-owner-a',
      pauseBeforeReleaseUnlink: true,
      releaseGoFile,
      pauseMs: 15000
    });
    t.after(() => { try { fs.writeFileSync(releaseGoFile, '1'); } catch {} });
    await workerA.waitForEvent(e => e.event === 'acquired');
    workerA.send('RELEASE');
    await workerA.waitForEvent(e => e.event === 'in-release-unlink');

    const workerB = await spawnLockWorker(t, { mode: 'break-and-hold', lockDir, app, lockId: 'race-breaker-b' });
    const evtB = await workerB.waitForEvent();
    assert.equal(evtB.event, 'error');
    assert.ok(['DEPLOY_LOCK_ACTIVE', 'DEPLOY_LOCK_BREAK_CONTENTION'].includes(evtB.code));
    assert.notEqual((await workerB.waitForExit()).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'rel-owner-a', 'Breaker must never delete active holder lock during release');

    fs.writeFileSync(releaseGoFile, '1');
    await workerA.waitForEvent(e => e.event === 'released');
    assert.equal((await workerA.waitForExit()).code, 0);
    fs.unlinkSync(releaseGoFile);
    assert.deepEqual(fs.readdirSync(lockDir), []);
  }

  // Scenario 4: Three-process successor-lock contention (dead Worker 0 -> Worker 1 active -> Workers 2 & 3 refused cleanly).
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const w0 = await spawnLockWorker(t, { mode: 'acquire-and-hold', lockDir, app, lockId: 'dead-w0-token' });
    await w0.waitForEvent(e => e.event === 'acquired');
    w0.child.kill('SIGKILL');
    await w0.waitForExit();

    const w1 = await spawnLockWorker(t, { mode: 'break-and-hold', lockDir, app, lockId: 'succ-w1-token' });
    const e1 = await w1.waitForEvent();
    assert.equal(e1.event, 'acquired');

    const w2 = await spawnLockWorker(t, { mode: 'break-and-hold', lockDir, app, lockId: 'attacker-w2' });
    const w3 = await spawnLockWorker(t, { mode: 'acquire-and-hold', lockDir, app, lockId: 'normal-w3' });
    const [e2, e3] = await Promise.all([w2.waitForEvent(), w3.waitForEvent()]);
    assert.equal(e2.event, 'error');
    assert.equal(e2.code, 'DEPLOY_LOCK_ACTIVE');
    assert.equal(e3.event, 'error');
    assert.equal(e3.code, 'DEPLOY_LOCK_HELD');
    await Promise.all([w2.waitForExit(), w3.waitForExit()]);

    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'succ-w1-token');
    w1.send('RELEASE');
    await w1.waitForEvent(e => e.event === 'released');
    assert.equal((await w1.waitForExit()).code, 0);
    assert.deepEqual(fs.readdirSync(lockDir), []);
  }

  // Scenario 5: Process killed (SIGKILL) DURING release preserves exclusion on lockPath + opMutexPath.
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const opMutexPath = `${lockPath}.op.lock`;
    const wRel = await spawnLockWorker(t, {
      mode: 'acquire-and-hold',
      lockDir,
      app,
      lockId: 'kill-in-release-1',
      pauseBeforeReleaseUnlink: true,
      pauseMs: 20000
    });
    await wRel.waitForEvent(e => e.event === 'acquired');
    wRel.send('RELEASE');
    await wRel.waitForEvent(e => e.event === 'in-release-unlink');
    wRel.child.kill('SIGKILL');
    await wRel.waitForExit();

    assert.equal(fs.existsSync(lockPath), true, 'SIGKILL before unlink must leave lockPath intact');
    assert.equal(fs.existsSync(opMutexPath), true, 'SIGKILL during release leaves opMutexPath for safe explicit recovery');
    assert.throws(() => acquireDeployLock(lockDir, app), { code: 'DEPLOY_LOCK_HELD' });
    assert.throws(
      () => acquireDeployLock(lockDir, app, { breakStaleLock: true }),
      err => err?.code === 'DEPLOY_LOCK_BREAK_CONTENTION' && err.message.includes(opMutexPath)
    );
    fs.rmSync(opMutexPath);
    fs.rmSync(lockPath);
  }

  // Scenario 6 & 8: Process killed (SIGKILL) DURING lock takeover (holding .op.lock), explicit --recover-op-lock, remote/corrupt op.lock checks.
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const opMutexPath = `${lockPath}.op.lock`;

    const deadW0 = await spawnLockWorker(t, { mode: 'acquire-and-hold', lockDir, app, lockId: 'dead-host-lock-0' });
    await deadW0.waitForEvent(e => e.event === 'acquired');
    deadW0.child.kill('SIGKILL');
    await deadW0.waitForExit();

    const crashedBreaker = await spawnLockWorker(t, {
      mode: 'break-and-hold',
      lockDir,
      app,
      lockId: 'crashed-breaker-1',
      pauseInOpMutex: true,
      pauseMs: 20000
    });
    const opEvt = await crashedBreaker.waitForEvent(e => e.event === 'in-op-mutex');
    crashedBreaker.child.kill('SIGKILL');
    await crashedBreaker.waitForExit();

    assert.equal(fs.existsSync(opMutexPath), true);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'dead-host-lock-0');

    // Break without --recover-op-lock refuses cleanly and names opMutexPath!
    assert.throws(
      () => acquireDeployLock(lockDir, app, { breakStaleLock: true }),
      err => err?.code === 'DEPLOY_LOCK_BREAK_CONTENTION' && err.message.includes(opMutexPath)
    );
    assert.throws(
      () => acquireDeployLock(lockDir, app, { breakStaleLock: true, recoverOpLock: 'wrong-op-id-9999' }),
      { code: 'DEPLOY_LOCK_ID_MISMATCH' }
    );
    assert.equal(fs.existsSync(opMutexPath), true);

    // Explicit --recover-op-lock with dead local breaker opId recovers atomically and cleans all files on release!
    const recovered = acquireDeployLock(lockDir, app, {
      breakStaleLock: true,
      recoverOpLock: opEvt.opId,
      lockId: 'clean-recovery-final'
    });
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'clean-recovery-final');
    assert.equal(fs.existsSync(opMutexPath), false);
    assert.equal(recovered.release().released, true);
    assert.deepEqual(fs.readdirSync(lockDir), []);

    // Scenario 8 adversarial invalid/remote/live .op.lock: NEVER broken automatically!
    fs.writeFileSync(lockPath, JSON.stringify({ lockId: 'dead-host-lock-0', app, pid: 999991, host: recovered.payload.host, runner: 'local', platform: recovered.payload.platform, pidNamespaceId: recovered.payload.pidNamespaceId, inContainer: recovered.payload.inContainer, startedAt: new Date(Date.now() - 86400_000).toISOString() }));
    for (const badOp of ['{corrupt-op', JSON.stringify({ opId: 'break-bad-time', app, pid: 999992, host: recovered.payload.host, startedAt: 'bad-date' })]) {
      fs.writeFileSync(opMutexPath, badOp);
      assert.throws(() => acquireDeployLock(lockDir, app, { breakStaleLock: true, recoverOpLock: 'break-bad-time', pidAlive: () => false }), { code: 'DEPLOY_LOCK_OP_MUTEX_INVALID' });
      assert.equal(fs.readFileSync(opMutexPath, 'utf8'), badOp);
      fs.unlinkSync(opMutexPath);
    }
    fs.writeFileSync(opMutexPath, JSON.stringify({ opId: 'remote-op-1234', app, pid: 444, host: 'other-vm', runner: 'gh-99', startedAt: new Date(Date.now() - 86400_000).toISOString() }));
    assert.throws(
      () => acquireDeployLock(lockDir, app, { breakStaleLock: true, recoverOpLock: 'remote-op-1234', hostname: 'vm-2', pidNamespaceId: 'ns2', pidAlive: () => false }),
      { code: 'DEPLOY_LOCK_REMOTE_UNVERIFIED' }
    );
    fs.unlinkSync(opMutexPath);
    fs.writeFileSync(opMutexPath, JSON.stringify({ opId: 'live-op-1234', app, pid: process.pid, host: recovered.payload.host, runner: 'local', platform: recovered.payload.platform, pidNamespaceId: recovered.payload.pidNamespaceId, inContainer: recovered.payload.inContainer, startedAt: new Date().toISOString() }));
    assert.throws(
      () => acquireDeployLock(lockDir, app, { breakStaleLock: true, recoverOpLock: 'live-op-1234' }),
      { code: 'DEPLOY_LOCK_ACTIVE' }
    );
    fs.unlinkSync(opMutexPath);
    fs.unlinkSync(lockPath);
  }

  // Scenario 7: Real live owner in separate process + exact confirmation ID MUST refuse (`DEPLOY_LOCK_ACTIVE`).
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const liveWorker = await spawnLockWorker(t, { mode: 'acquire-and-hold', lockDir, app, lockId: 'real-live-lock-7' });
    await liveWorker.waitForEvent(e => e.event === 'acquired');

    const breaker = await spawnLockWorker(t, {
      mode: 'break-and-hold',
      lockDir,
      app,
      lockId: 'attacker-confirm-7',
      confirmRemoteLockDead: 'real-live-lock-7'
    });
    const bEvt = await breaker.waitForEvent();
    assert.equal(bEvt.event, 'error');
    assert.equal(bEvt.code, 'DEPLOY_LOCK_ACTIVE');
    assert.notEqual((await breaker.waitForExit()).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'real-live-lock-7');

    liveWorker.send('RELEASE');
    await liveWorker.waitForEvent(e => e.event === 'released');
    await liveWorker.waitForExit();
    assert.deepEqual(fs.readdirSync(lockDir), []);
  }

  // Scenario 9: Symlink substitution rejected for both lockPath and opMutexPath without modifying symlink target.
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const opMutexPath = `${lockPath}.op.lock`;
    const decoyTarget = path.join(lockDir, 'decoy.txt');
    fs.writeFileSync(decoyTarget, 'protected');

    let createdRealSymlink = false;
    try {
      fs.symlinkSync(decoyTarget, lockPath, 'file');
      createdRealSymlink = true;
    } catch {
      createdRealSymlink = false;
    }

    if (createdRealSymlink) {
      assert.throws(() => acquireDeployLock(lockDir, app, { breakStaleLock: true }), { code: 'DEPLOY_LOCK_INVALID_METADATA' });
      assert.equal(fs.readFileSync(decoyTarget, 'utf8'), 'protected');
      fs.unlinkSync(lockPath);
    }
    const symlinkFs = { lstatSync: p => (p === lockPath ? { isSymbolicLink: () => true } : fs.lstatSync(p)) };
    fs.writeFileSync(lockPath, JSON.stringify({
      lockId: 'unused-token-1',
      app,
      pid: 1,
      host: 'h',
      runner: 'local',
      platform: 'linux',
      pidNamespaceId: 'ns-sym-1',
      inContainer: false,
      startedAt: new Date().toISOString()
    }));
    assert.throws(() => acquireDeployLock(lockDir, app, { fsOps: symlinkFs, breakStaleLock: true }), { code: 'DEPLOY_LOCK_INVALID_METADATA' });
    const symlinkOpFs = { lstatSync: p => (p === opMutexPath ? { isSymbolicLink: () => true } : fs.lstatSync(p)) };
    fs.writeFileSync(opMutexPath, 'unused');
    assert.throws(
      () => acquireDeployLock(lockDir, app, {
        fsOps: symlinkOpFs,
        breakStaleLock: true,
        hostname: 'h',
        runnerId: '',
        platform: 'linux',
        pidNamespaceId: 'ns-sym-1',
        inContainer: false,
        pidAlive: () => false
      }),
      { code: 'DEPLOY_LOCK_OP_MUTEX_INVALID' }
    );
    fs.unlinkSync(opMutexPath);
    fs.unlinkSync(lockPath);
    fs.unlinkSync(decoyTarget);
  }

  // Scenario 10: Filesystem permission failures during stale takeover unlink & opMutex cleanup never silently succeed or sacrifice exclusion.
  {
    const lockDir = makeTempDir(t);
    const lockPath = path.join(lockDir, `chatzy-fly-deploy-${app}.lock`);
    const baseEnv = acquireDeployLock(lockDir, app, { lockId: 'seed-env-1234' });
    const payload = baseEnv.payload;
    baseEnv.release();

    fs.writeFileSync(lockPath, JSON.stringify({ ...payload, lockId: 'dead-takeover-1', pid: 999993 }));
    const eaccesOnLock = {
      unlinkSync: p => {
        if (p === lockPath) {
          const e = new Error('denied');
          e.code = 'EACCES';
          throw e;
        }
        return fs.unlinkSync(p);
      }
    };
    assert.throws(
      () => acquireDeployLock(lockDir, app, {
        fsOps: eaccesOnLock,
        breakStaleLock: true,
        hostname: payload.host,
        runnerId: payload.runner === 'local' ? '' : payload.runner,
        platform: payload.platform,
        pidNamespaceId: payload.pidNamespaceId,
        inContainer: payload.inContainer,
        pidAlive: () => false
      }),
      { code: 'DEPLOY_LOCK_TAKEOVER_FAILED' }
    );
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, 'dead-takeover-1');
    assert.equal(fs.existsSync(`${lockPath}.op.lock`), false);
    fs.unlinkSync(lockPath);

    // opMutex cleanup failure on release surfaces reason: 'op_mutex_cleanup_failed'.
    const eaccesOnOp = {
      unlinkSync: p => {
        if (p.endsWith('.op.lock')) {
          const e = new Error('denied op unlink');
          e.code = 'EACCES';
          throw e;
        }
        return fs.unlinkSync(p);
      }
    };
    const h = acquireDeployLock(lockDir, app, { fsOps: eaccesOnOp, lockId: 'op-fail-rel-1' });
    const rel = h.release();
    assert.equal(rel.released, false);
    assert.equal(rel.reason, 'op_mutex_cleanup_failed');
    fs.unlinkSync(`${lockPath}.op.lock`);
    assert.deepEqual(fs.readdirSync(lockDir), []);
  }
});

test('Step 1.22C.1 Safety Corrections: stop duration, --local-only, pre-build bootstrap/app guards, matchmaking lock, and post-apply inventory', async t => {
  const baseToml = fs.readFileSync(FLY_TOML_PATH, 'utf8');
  const parsed = parseFlyTomlExpectations(baseToml);
  const app = 'chatzy-api-staging';

  // 1. Default stopTimeoutSec uses explicit `30s` duration string consistent with flyctl v0.5.39.
  {
    const lockDir = makeTempDir(t);
    const probe = await startReadinessProbeServer(t);
    const defaultParsed = parseDeployArgs([
      '--app', app,
      '--ready-url', 'https://api-staging.example.com/api/ready'
    ], REPO_ROOT);
    assert.equal(defaultParsed.stopTimeoutSec, 30);

    let current = realisticFlyMachine({ state: 'started', tag: 'v1', digest: SAMPLE_DIGEST_V1 });
    const cmds = [];
    const res = await runSingleInstanceDeploy({
      ...defaultParsed,
      readyUrl: probe.readyUrl,
      imageLabel: 'v2-local',
      oldCheckAttempts: 2,
      oldCheckIntervalMs: 5,
      readyPollTimeoutMs: 500,
      readyPollIntervalMs: 10,
      lockDir
    }, {
      runCommand: (_b, args) => {
        const joined = args.join(' ');
        cmds.push(joined);
        if (joined.startsWith('machine list ')) return { status: 0, stdout: JSON.stringify([current]), stderr: '' };
        if (joined.startsWith('deploy . ') && joined.includes('--build-only')) {
          return { status: 0, stdout: `registry.fly.io/${app}:v2-local\ndigest: ${SAMPLE_DIGEST_V2}`, stderr: '' };
        }
        if (joined.startsWith('machine stop ')) {
          probe.setState({ active: false });
          current = { ...current, state: 'stopped' };
          return { status: 0, stdout: '', stderr: '' };
        }
        if (joined.startsWith('machine update ')) {
          current = realisticFlyMachine({ state: 'stopped', tag: 'v2-local', digest: SAMPLE_DIGEST_V2 });
          return { status: 0, stdout: '', stderr: '' };
        }
        if (joined.startsWith('machine start ')) {
          probe.setState({ active: true, ready: true });
          current = { ...current, state: 'started' };
          return { status: 0, stdout: '', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
    });
    assert.equal(res.ok, true);
    assert.ok(cmds.some(c => c.includes('--build-only --push --local-only')), 'build-only deploy must force --local-only');
    assert.ok(cmds.some(c => c.startsWith(`machine stop mach_01 -a ${app} --wait-timeout 30s`)), 'machine stop must pass explicit 30s duration');
  }

  // 2. When no Fly app exists, 0 Machines exist without --allow-bootstrap, >1 Machines exist, or config drifted,
  // build-only --push MUST NOT run (zero image builds/registry pushes, zero auto-app bootstrap).
  for (const [expectedCode, listResult] of [
    ['FLY_COMMAND_FAILED', { status: 1, stdout: '', stderr: 'Error: Could not find App "chatzy-api-staging"' }],
    ['NO_EXISTING_MACHINE', { status: 0, stdout: '[]', stderr: '' }],
    ['MACHINE_COUNT_VIOLATION', { status: 0, stdout: JSON.stringify([realisticFlyMachine({ id: 'm1' }), realisticFlyMachine({ id: 'm2' })]), stderr: '' }],
    ['MACHINE_CONFIG_DRIFT', { status: 0, stdout: JSON.stringify([realisticFlyMachine({ id: 'm1', envOverrides: { MATCHMAKING_ENABLED: 'true' } })]), stderr: '' }]
  ]) {
    const lockDir = makeTempDir(t);
    const probe = await startReadinessProbeServer(t);
    const cmds = [];
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: false,
        imageLabel: 'should-never-build',
        lockDir
      }, {
        runCommand: (_b, args) => {
          const joined = args.join(' ');
          cmds.push(joined);
          if (joined.startsWith('machine list ')) return listResult;
          throw new Error(`Must not run command after failed pre-build inventory check: ${joined}`);
        }
      }),
      { code: expectedCode }
    );
    assert.equal(cmds.some(c => c.startsWith('deploy ')), false, `Must never build/push before passing pre-build check (${expectedCode})`);
    assert.equal(cmds.some(c => c.includes('apps create') || c.includes('launch')), false);
  }

  // 3. External inventory drift during local build (1 -> 2 Machines) aborts BEFORE stopping or mutating Machines.
  {
    const lockDir = makeTempDir(t);
    const probe = await startReadinessProbeServer(t);
    let listCalls = 0;
    const cmds = [];
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        rollback: false,
        imageLabel: 'v2-drift',
        lockDir
      }, {
        runCommand: (_b, args) => {
          const joined = args.join(' ');
          cmds.push(joined);
          if (joined.startsWith('machine list ')) {
            listCalls += 1;
            const list = listCalls === 1
              ? [realisticFlyMachine({ id: 'mach_01' })]
              : [realisticFlyMachine({ id: 'mach_01' }), realisticFlyMachine({ id: 'mach_02' })];
            return { status: 0, stdout: JSON.stringify(list), stderr: '' };
          }
          if (joined.includes('--build-only')) {
            return { status: 0, stdout: `registry.fly.io/${app}:v2-drift\ndigest: ${SAMPLE_DIGEST_V2}`, stderr: '' };
          }
          throw new Error(`Must not execute ${joined} after post-build drift`);
        }
      }),
      { code: 'MACHINE_COUNT_VIOLATION' }
    );
    assert.equal(cmds.some(c => /^machine (stop|update|start)/.test(c)), false);
  }

  // 4. Explicit --allow-bootstrap refuses live 200 endpoint BEFORE building/pushing, and rejects 2 booted Machines cleanly.
  {
    const lockDir = makeTempDir(t);
    const probe = await startReadinessProbeServer(t);
    const cmds = [];
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        allowBootstrap: true,
        imageLabel: 'boot-blocked',
        lockDir
      }, {
        runCommand: (_b, args) => {
          const joined = args.join(' ');
          cmds.push(joined);
          if (joined.startsWith('machine list ')) return { status: 0, stdout: '[]', stderr: '' };
          throw new Error(`Must not build/bootstrap while endpoint answers 200: ${joined}`);
        }
      }),
      { code: 'OLD_INSTANCE_STILL_SERVING' }
    );
    assert.equal(cmds.some(c => c.startsWith('deploy ')), false);

    probe.setState({ active: false });
    let bootLists = 0;
    const cmds2 = [];
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        allowBootstrap: true,
        imageLabel: 'boot-two-err',
        lockDir
      }, {
        runCommand: (_b, args) => {
          const joined = args.join(' ');
          cmds2.push(joined);
          if (joined.startsWith('machine list ')) {
            bootLists += 1;
            const list = bootLists <= 2 ? [] : [realisticFlyMachine({ id: 'b1' }), realisticFlyMachine({ id: 'b2' })];
            return { status: 0, stdout: JSON.stringify(list), stderr: '' };
          }
          if (joined.includes('--build-only')) return { status: 0, stdout: `registry.fly.io/${app}:boot-two-err\ndigest: ${SAMPLE_DIGEST_V2}`, stderr: '' };
          if (joined.startsWith('deploy . ') && joined.includes('--ha=false')) return { status: 0, stdout: '', stderr: '' };
          throw new Error(`Unexpected command after multi-machine bootstrap: ${joined}`);
        }
      }),
      { code: 'MACHINE_COUNT_VIOLATION' }
    );
    assert.equal(cmds2.some(c => c.includes('machine wait')), false);
  }

  // 5. --apply-toml-config verifies single-Machine inventory immediately after deploy BEFORE waiting/polling readiness.
  {
    const lockDir = makeTempDir(t);
    const probe = await startReadinessProbeServer(t);
    let current = realisticFlyMachine({ state: 'started', tag: 'v1', checkPath: '/api/health' });
    let applyRan = false;
    const cmds = [];
    await assert.rejects(
      runSingleInstanceDeploy({
        app,
        config: DEFAULT_FLY_CONFIG,
        region: 'sin',
        readyUrl: probe.readyUrl,
        applyTomlConfig: true,
        imageLabel: 'apply-two-err',
        oldCheckAttempts: 2,
        oldCheckIntervalMs: 5,
        lockDir
      }, {
        runCommand: (_b, args) => {
          const joined = args.join(' ');
          cmds.push(joined);
          if (joined.startsWith('machine list ')) {
            const list = applyRan
              ? [realisticFlyMachine({ id: 'mach_01', tag: 'apply-two-err', digest: SAMPLE_DIGEST_V2 }), realisticFlyMachine({ id: 'mach_extra', tag: 'apply-two-err', digest: SAMPLE_DIGEST_V2 })]
              : [current];
            return { status: 0, stdout: JSON.stringify(list), stderr: '' };
          }
          if (joined.includes('--build-only')) return { status: 0, stdout: `registry.fly.io/${app}:apply-two-err\ndigest: ${SAMPLE_DIGEST_V2}`, stderr: '' };
          if (joined.startsWith('machine stop ')) { probe.setState({ active: false }); current = { ...current, state: 'stopped' }; return { status: 0, stdout: '', stderr: '' }; }
          if (joined.startsWith('deploy . ') && joined.includes('--ha=false')) { applyRan = true; return { status: 0, stdout: '', stderr: '' }; }
          if (joined.startsWith('machine wait ') && joined.includes('--state stopped')) return { status: 0, stdout: '', stderr: '' };
          throw new Error(`Must check single-machine inventory before calling ${joined}`);
        }
      }),
      { code: 'MACHINE_COUNT_VIOLATION' }
    );
    assert.equal(cmds.some(c => c.includes('--state started')), false, 'Must fail before waiting started on extra Machine');
  }

  // 6. Matchmaking disabled guard rejects MATCHMAKING_ENABLED="true" or missing key in fly.toml and Machine config.
  assert.throws(
    () => assertSafeFlyTomlConfig(baseToml.replace('MATCHMAKING_ENABLED = "false"', 'MATCHMAKING_ENABLED = "true"'), 'sin', app),
    { code: 'UNSAFE_FLY_CONFIG' }
  );
  assert.throws(
    () => assertSafeFlyTomlConfig(baseToml.replace('MATCHMAKING_ENABLED = "false"\n', '').replace('MATCHMAKING_ENABLED = "false"\r\n', ''), 'sin', app),
    { code: 'UNSAFE_FLY_CONFIG' }
  );
  assert.throws(
    () => assertMachineMatchesFlyToml(realisticFlyMachine({ envOverrides: { MATCHMAKING_ENABLED: 'true' } }), parsed),
    { code: 'MACHINE_CONFIG_DRIFT' }
  );
});
