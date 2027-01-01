import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pool as unusedPool } from '../src/db.js';

after(() => unusedPool.end());

const backendRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(backendRoot, '..');
const renderYamlPath = path.join(repoRoot, 'render.yaml');

/**
 * Strip unquoted `#` comments and parse simple scalar YAML values cleanly.
 */
function parseYamlScalar(raw) {
  let inSingle = false;
  let inDouble = false;
  let commentAt = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (raw[i - 1] !== '\\') inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      commentAt = i;
      break;
    }
  }
  const text = (commentAt === -1 ? raw : raw.slice(0, commentAt)).trim();
  if (!text) return '';
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^\d+$/.test(text)) return Number(text);
  return text;
}

/**
 * Strict deterministic parser for the render.yaml Blueprint subset (`services`, service scalars, `envVars`).
 */
function parseRenderBlueprint(yamlText) {
  assert.equal(yamlText.includes('\t'), false, 'render.yaml must not contain tab characters');
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const root = {};
  let topKey = null;
  let currentService = null;
  let inEnvVars = false;
  let currentEnv = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    const clean = parseYamlScalar(raw);
    if (clean === '') continue;

    const indent = raw.match(/^ */)[0].length;
    const trimmed = raw.slice(indent);
    if (trimmed.startsWith('#')) continue;

    if (indent === 0) {
      const m = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
      assert.ok(m, `Invalid top-level YAML line ${idx + 1}: ${raw}`);
      topKey = m[1];
      assert.equal(Object.hasOwn(root, topKey), false, `Duplicate top-level YAML key: ${topKey}`);
      const rest = parseYamlScalar(m[2]);
      root[topKey] = rest === '' ? [] : rest;
      currentService = null;
      inEnvVars = false;
      currentEnv = null;
      continue;
    }

    assert.equal(topKey, 'services', `Unsupported nested YAML section under ${topKey} at line ${idx + 1}`);
    if (indent === 2 && trimmed.startsWith('- ')) {
      currentService = {};
      root.services.push(currentService);
      inEnvVars = false;
      currentEnv = null;
      const m = /^-\s+([A-Za-z0-9_]+):\s*(.+)$/.exec(trimmed);
      if (m) currentService[m[1]] = parseYamlScalar(m[2]);
      continue;
    }

    assert.ok(currentService, `Orphaned YAML indentation at line ${idx + 1}: ${raw}`);
    if (indent === 4) {
      inEnvVars = false;
      currentEnv = null;
      const m = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
      assert.ok(m, `Invalid service property at line ${idx + 1}: ${raw}`);
      const [, k, vRaw] = m;
      assert.equal(Object.hasOwn(currentService, k), false, `Duplicate service key ${k}`);
      if (k === 'envVars') {
        currentService.envVars = [];
        inEnvVars = true;
      } else {
        currentService[k] = parseYamlScalar(vRaw);
      }
      continue;
    }

    assert.ok(inEnvVars, `Unexpected nested key outside envVars at line ${idx + 1}: ${raw}`);
    if (indent === 6 && trimmed.startsWith('- ')) {
      currentEnv = {};
      currentService.envVars.push(currentEnv);
      const m = /^-\s+([A-Za-z0-9_]+):\s*(.+)$/.exec(trimmed);
      assert.ok(m, `Invalid envVar list item at line ${idx + 1}: ${raw}`);
      currentEnv[m[1]] = parseYamlScalar(m[2]);
      continue;
    }

    if (indent === 8 && currentEnv) {
      const m = /^([A-Za-z0-9_]+):\s*(.+)$/.exec(trimmed);
      assert.ok(m, `Invalid envVar attribute at line ${idx + 1}: ${raw}`);
      assert.equal(Object.hasOwn(currentEnv, m[1]), false, `Duplicate envVar attribute ${m[1]}`);
      currentEnv[m[1]] = parseYamlScalar(m[2]);
      continue;
    }

    assert.fail(`Unsupported indentation (${indent}) at line ${idx + 1}: ${raw}`);
  }
  return root;
}

test('render.yaml defines single staging Docker web service targeting backend/Dockerfile and /api/ready safely', () => {
  assert.equal(fs.existsSync(renderYamlPath), true, 'Root render.yaml must exist');
  const rawYaml = fs.readFileSync(renderYamlPath, 'utf8');
  const blueprint = parseRenderBlueprint(rawYaml);

  assert.equal(Object.hasOwn(blueprint, 'databases'), false, 'Render Postgres must not be provisioned (TiDB is external)');
  assert.equal(blueprint.services.length, 1, 'render.yaml must define strictly one backend web service');

  const svc = blueprint.services[0];
  assert.equal(svc.type, 'web');
  assert.equal(svc.name, 'chatzy-api-staging');
  assert.equal(svc.runtime, 'docker');
  assert.equal(svc.repo, 'https://github.com/ritesh-paswan/chatZy.git');
  assert.equal(svc.branch, 'feature/phase1-step1.6');
  assert.equal(svc.rootDir, 'backend');
  assert.equal(svc.dockerfilePath, 'Dockerfile');
  assert.equal(svc.dockerContext, '.');
  assert.equal(svc.region, 'singapore');
  assert.equal(svc.plan, 'free');
  assert.equal(svc.healthCheckPath, '/api/ready');
  assert.equal(svc.autoDeployTrigger, 'off');

  for (const forbiddenServiceKey of ['dockerCommand', 'startCommand', 'buildCommand', 'preDeployCommand', 'autoDeploy', 'disk', 'disks', 'numInstances']) {
    assert.equal(Object.hasOwn(svc, forbiddenServiceKey), false, `render.yaml must preserve default or omit ${forbiddenServiceKey}`);
  }

  // Verify Docker build paths resolved relative to rootDir exist cleanly and preserve startup command.
  const serviceRoot = path.join(repoRoot, svc.rootDir);
  const resolvedDockerfile = path.join(serviceRoot, svc.dockerfilePath);
  const resolvedContext = path.resolve(serviceRoot, svc.dockerContext);
  assert.equal(fs.existsSync(resolvedDockerfile), true);
  assert.equal(fs.existsSync(path.join(resolvedContext, '.dockerignore')), true);

  const dockerfileText = fs.readFileSync(resolvedDockerfile, 'utf8');
  assert.match(dockerfileText, /COPY --chown=root:node package\.json package-lock\.json \.\//);
  assert.match(dockerfileText, /COPY --chown=root:node src \.\/src/);
  assert.match(dockerfileText, /ENTRYPOINT \["\/sbin\/tini", "--"\]/);
  assert.match(dockerfileText, /CMD \["node", "src\/server\.js"\]/);
});

test('render.yaml preserves security defaults, disables matchmaking/auto-OTP, and never stores secret values', () => {
  const rawYaml = fs.readFileSync(renderYamlPath, 'utf8');
  const svc = parseRenderBlueprint(rawYaml).services[0];
  const envMap = new Map();

  for (const item of svc.envVars) {
    assert.ok(typeof item.key === 'string' && item.key.length > 0);
    assert.equal(envMap.has(item.key), false, `Duplicate envVar key in render.yaml: ${item.key}`);
    envMap.set(item.key, item);
  }

  // Render dynamically injects PORT cleanly; never hardcode an immutable override.
  assert.equal(envMap.has('PORT'), false, 'Do not override Render-injected PORT in render.yaml');

  const expectedStatic = {
    NODE_ENV: 'production',
    HOST: '0.0.0.0',
    DEV_PRINT_OTP: 'false',
    CHATZY_DISABLE_DOTENV: '1',
    DB_PORT: '4000',
    DB_NAME: 'chatzy',
    DB_SSL: 'true',
    COOKIE_SAMESITE: 'lax',
    MATCHMAKING_ENABLED: 'false',
    MATCHMAKING_SHUTDOWN_TIMEOUT_MS: '5000',
    HTTP_KEEP_ALIVE_TIMEOUT_MS: '65000',
    HTTP_HEADERS_TIMEOUT_MS: '66000',
    HTTP_REQUEST_TIMEOUT_MS: '300000',
    EMAIL_REQUIRED: 'false'
  };

  for (const [k, expected] of Object.entries(expectedStatic)) {
    const entry = envMap.get(k);
    assert.ok(entry, `Missing fixed Blueprint envVar: ${k}`);
    assert.equal(String(entry.value), expected, `Unexpected value for ${k}`);
    assert.notEqual(entry.sync, false);
  }

  const expectedPrompted = [
    'DB_HOST',
    'DB_USER',
    'DB_PASSWORD',
    'JWT_SECRET',
    'OTP_HMAC_KEY',
    'WEB_ORIGINS',
    'ALLOWED_COLLEGE_DOMAINS',
    'TRUST_PROXY_HOPS',
    'RESEND_API_KEY',
    'EMAIL_FROM'
  ];

  for (const k of expectedPrompted) {
    const entry = envMap.get(k);
    assert.ok(entry, `Missing prompted envVar: ${k}`);
    assert.equal(entry.sync, false, `Sensitive/environment variable ${k} must declare sync: false`);
    assert.equal(Object.hasOwn(entry, 'value'), false, `Sensitive/environment variable ${k} must not specify a value`);
  }

  assert.equal(envMap.has('MATCHMAKING_DEPLOYMENT_ID'), false);
  assert.equal(envMap.has('MATCHMAKING_CURSOR_SECRET'), false);

  const activeYaml = rawYaml
    .split(/\r?\n/)
    .filter(line => line.trim() && !line.trim().startsWith('#'))
    .join('\n');
  for (const forbidden of ['re_', 'tidbcloud.com', '.pages.dev', '.onrender.com', 'step17b', 'your-verified-domain']) {
    assert.equal(activeYaml.includes(forbidden), false, `Active YAML must not embed ${forbidden}`);
  }
});

test('Render Blueprint envVars + injected PORT boot disabled runtime cleanly with secure cookies and /api/ready', () => {
  const svc = parseRenderBlueprint(fs.readFileSync(renderYamlPath, 'utf8')).services[0];
  const blueprintStaticEnv = Object.fromEntries(
    svc.envVars.filter(e => Object.hasOwn(e, 'value')).map(e => [e.key, String(e.value)])
  );

  const jwtSecret = randomBytes(32).toString('hex');
  const otpHmacKey = randomBytes(32).toString('hex');
  const syntheticStagingEnv = {
    ...process.env,
    ...blueprintStaticEnv,
    PORT: '10000',
    DB_HOST: 'staging-db.example.invalid',
    DB_USER: 'staging_app_user',
    DB_PASSWORD: 'synthetic-password-not-live',
    WEB_ORIGINS: 'https://app-staging.example.test',
    ALLOWED_COLLEGE_DOMAINS: 'iitb.ac.in',
    TRUST_PROXY_HOPS: '1',
    JWT_SECRET: jwtSecret,
    OTP_HMAC_KEY: otpHmacKey
  };

  const script = `
    import assert from 'node:assert/strict';
    import { config } from './src/config.js';
    import { cookieOptions } from './src/session.js';
    import { createServerLifecycle } from './src/server-lifecycle.js';
    import { pool as dbPool } from './src/db.js';

    assert.equal(config.nodeEnv, 'production');
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.port, 10000);
    assert.equal(config.devPrintOtp, false);
    assert.equal(config.matchmaking.enabled, false);
    assert.equal(config.cookieSameSite, 'lax');
    assert.equal(config.emailRequired, false);
    assert.equal(config.db.ssl.minVersion, 'TLSv1.2');
    assert.equal(config.db.ssl.rejectUnauthorized, true);
    assert.equal(config.db.ssl.verifyIdentity, true);
    assert.deepEqual(cookieOptions, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    const mockPool = {
      query: async (sql) => {
        if (String(sql).includes('SELECT 1')) return [[{ ok: 1 }]];
        return [[]];
      },
      execute: async () => [[]],
      end: async () => {}
    };

    // Exercise actual startup/ready/drain lifecycle safely on loopback ephemeral port.
    const lifecycle = createServerLifecycle({
      config: { ...config, host: '127.0.0.1', port: 0 },
      pool: mockPool,
      runtimeOptions: { host: '127.0.0.1', port: 0, closePool: false },
      logger: { info() {}, warn() {}, error() {} },
      signals: []
    });

    try {
      await lifecycle.start();
      const rt = lifecycle.runtime();
      assert.equal(rt.retention, null);
      assert.equal(rt.httpServer.keepAliveTimeout, 65000);
      assert.equal(rt.httpServer.headersTimeout, 66000);

      const addr = rt.httpServer.address();
      const readyRes = await fetch(\`http://127.0.0.1:\${addr.port}/api/ready\`);
      assert.equal(readyRes.status, 200);
      assert.equal(readyRes.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await readyRes.json(), { ok: true, ready: true, status: 'DISABLED' });

      const adminRes = await fetch(\`http://127.0.0.1:\${addr.port}/api/admin/safety/reports\`);
      assert.equal(adminRes.status, 404);

      const receipt = await lifecycle.shutdown({ reason: 'SIGTERM' });
      assert.equal(receipt.drained, true);
      assert.equal(receipt.timedOut, false);
      console.log('RENDER_BLUEPRINT_RUNTIME_OK');
    } finally {
      await dbPool.end();
    }
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: backendRoot,
    env: syntheticStagingEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  assert.equal(res.status, 0, `Subprocess failed:\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  assert.match(res.stdout, /RENDER_BLUEPRINT_RUNTIME_OK/);
});

test('Render Blueprint does not alter Fly.io single-instance safeguards or Cloudflare Pages settings', () => {
  const flyToml = fs.readFileSync(path.join(backendRoot, 'fly.toml'), 'utf8');
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'deploy-backend-single.yml'), 'utf8');
  const wrangler = fs.readFileSync(path.join(repoRoot, 'frontend', 'wrangler.toml'), 'utf8');

  assert.match(flyToml, /app = "chatzy-api-staging"/);
  assert.match(flyToml, /primary_region = "sin"/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.equal(/^\s*push:/m.test(workflow), false);
  assert.match(wrangler, /pages_build_output_dir = "\.\/dist"/);
});
