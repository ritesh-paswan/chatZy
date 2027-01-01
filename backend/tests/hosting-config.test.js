import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const backendDir = path.join(repoRoot, 'backend');
const frontendDir = path.join(repoRoot, 'frontend');

/**
 * Minimal strict TOML subset validator verifying valid headers, balanced quotes,
 * key=value assignments, and no duplicate section/key definitions.
 */
function parseSimpleToml(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const root = {};
  let cursor = root;
  const seenSections = new Set();

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    // Strip trailing comments outside quotes.
    let inQuote = null;
    let commentAt = -1;
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      if (inQuote) {
        if (ch === '\\' && inQuote === '"') { j++; continue; }
        if (ch === inQuote) inQuote = null;
      } else {
        if (ch === '"' || ch === "'") inQuote = ch;
        else if (ch === '#') { commentAt = j; break; }
      }
    }
    assert.equal(inQuote, null, `Unterminated quote in TOML line ${i + 1}: ${raw}`);
    const line = (commentAt === -1 ? raw : raw.slice(0, commentAt)).trim();
    if (!line) continue;

    const arraySection = /^\[\[([a-zA-Z0-9_.-]+)\]\]$/.exec(line);
    if (arraySection) {
      const parts = arraySection[1].split('.');
      let parent = root;
      for (let p = 0; p < parts.length - 1; p++) {
        parent[parts[p]] = parent[parts[p]] || {};
        parent = parent[parts[p]];
      }
      const key = parts[parts.length - 1];
      if (!Array.isArray(parent[key])) parent[key] = [];
      const item = {};
      parent[key].push(item);
      cursor = item;
      continue;
    }

    const section = /^\[([a-zA-Z0-9_.-]+)\]$/.exec(line);
    if (section) {
      assert.equal(seenSections.has(section[1]), false, `Duplicate TOML section [${section[1]}]`);
      seenSections.add(section[1]);
      let node = root;
      for (const part of section[1].split('.')) {
        node[part] = node[part] || {};
        node = node[part];
      }
      cursor = node;
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    assert.ok(kv, `Invalid TOML line ${i + 1}: ${line}`);
    const [, key, rawVal] = kv;
    assert.equal(Object.hasOwn(cursor, key), false, `Duplicate TOML key ${key}`);
    if (rawVal === 'true' || rawVal === 'false') {
      cursor[key] = rawVal === 'true';
    } else if (/^\d+$/.test(rawVal)) {
      cursor[key] = Number(rawVal);
    } else if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
      cursor[key] = rawVal.slice(1, -1);
    } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      cursor[key] = rawVal;
    } else {
      assert.fail(`Unsupported TOML value syntax at line ${i + 1}: ${rawVal}`);
    }
  }
  return root;
}

function walkFiles(dir, prefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkFiles(path.join(dir, entry.name), rel));
    } else {
      results.push(rel);
    }
  }
  return results;
}

function collectServerRuntimeImports(startRel = 'src/server.js') {
  const seen = new Set();
  const queue = [startRel];
  const importRe = /(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while (queue.length > 0) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const full = path.join(backendDir, rel);
    const code = fs.readFileSync(full, 'utf8');
    let match;
    while ((match = importRe.exec(code)) !== null) {
      const spec = match[1] || match[2];
      if (!spec || spec.startsWith('node:') || !spec.startsWith('.')) continue;
      const resolved = path.relative(backendDir, path.resolve(path.dirname(full), spec)).replace(/\\/g, '/');
      queue.push(resolved);
    }
  }
  return seen;
}

test('Backend Dockerfile enforces Node LTS, production-only deps, tini signal forwarding, /api/ready healthcheck, non-root user, and zero secrets', () => {
  const dockerfilePath = path.join(backendDir, 'Dockerfile');
  const content = fs.readFileSync(dockerfilePath, 'utf8');
  const activeLines = content
    .split(/\r?\n/)
    .filter(line => line.trim() && !line.trim().startsWith('#'))
    .join('\n');

  assert.match(activeLines, /^FROM node:(?:22|24)-alpine$/m);
  assert.match(activeLines, /apk add --no-cache tini ca-certificates/);
  assert.match(activeLines, /NODE_ENV=production/);
  assert.match(activeLines, /DEV_PRINT_OTP=false/);
  assert.match(activeLines, /CHATZY_DISABLE_DOTENV=1/);
  assert.match(activeLines, /COPY --chown=root:node package\.json package-lock\.json \.\//);
  assert.match(activeLines, /npm ci --omit=dev --ignore-scripts/);
  assert.match(activeLines, /COPY --chown=root:node src \.\/src/);
  assert.match(activeLines, /rm -f \/app\/src\/staging-migrator\.js \/app\/src\/staging-migration-env\.js \/app\/src\/staging-migration-sql\.js/);
  assert.match(activeLines, /chmod -R u=rwX,go=rX \/app/);
  assert.match(activeLines, /\bUSER node\b/);
  assert.match(activeLines, /ENTRYPOINT \["\/sbin\/tini", "--"\]/);
  assert.match(activeLines, /CMD \["node", "src\/server\.js"\]/);
  assert.match(activeLines, /HEALTHCHECK[\s\S]*\/api\/ready[\s\S]*AbortSignal\.timeout\(4000\)/);
  assert.equal(activeLines.includes('/api/health'), false, 'Docker HEALTHCHECK must target /api/ready rather than /api/health');

  assert.equal(/(?:^|[\s"'/\\])\.env(?:\.|$|[\s"'])/m.test(activeLines), false, 'Dockerfile instructions must not reference or bake .env files');
  for (const forbidden of ['tests/', 'scripts/', 'migrations/', 'DB_PASSWORD', 'JWT_SECRET', 'OTP_HMAC_KEY', 'RESEND_API_KEY']) {
    assert.equal(activeLines.includes(forbidden), false, `Dockerfile instructions must not reference or bake ${forbidden}`);
  }
});

test('Backend .dockerignore + runtime dependency graph preserve required modules while excluding secrets and non-runtime files cleanly', () => {
  const dockerignore = fs.readFileSync(path.join(backendDir, '.dockerignore'), 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));

  for (const expectedIgnore of [
    '**/node_modules',
    '**/.env',
    '**/.env.*',
    '**/*.cfg',
    '**/*.pem',
    '**/*.key',
    '**/*.p12',
    '**/*.pfx',
    '**/*.log',
    '**/*.md',
    '**/*.patch',
    '**/*.sql',
    '**/tests',
    '**/scripts',
    '**/migrations',
    '**/docs',
    '**/coverage',
    'src/staging-migrator.js',
    'src/staging-migration-env.js',
    'src/staging-migration-sql.js'
  ]) {
    assert.ok(dockerignore.includes(expectedIgnore), `.dockerignore must exclude ${expectedIgnore}`);
  }

  // Verify every static import reachable from src/server.js remains in simulated image /app/src.
  const excludedSrcModules = new Set([
    'src/staging-migrator.js',
    'src/staging-migration-env.js',
    'src/staging-migration-sql.js'
  ]);
  const srcFiles = walkFiles(path.join(backendDir, 'src'), 'src')
    .filter(rel => !excludedSrcModules.has(rel));
  const requiredGraph = collectServerRuntimeImports('src/server.js');
  for (const reqFile of requiredGraph) {
    assert.ok(srcFiles.includes(reqFile), `Runtime dependency required by src/server.js missing from Docker src scope: ${reqFile}`);
  }
  for (const unused of excludedSrcModules) {
    assert.equal(requiredGraph.has(unused), false, `Excluded module must not be reachable from src/server.js: ${unused}`);
  }

  // Simulate exact files included in image root and confirm zero dev/secret/migration artifacts enter.
  const bundledFiles = ['package.json', 'package-lock.json', ...srcFiles];
  for (const rel of bundledFiles) {
    assert.equal(/^\.env/i.test(path.basename(rel)), false, `Secret env file would be bundled: ${rel}`);
    assert.equal(/\.(?:cfg|pem|key|p12|pfx|log|md|patch|sql)$/i.test(rel), false, `Credential/doc/dev/sql file would be bundled: ${rel}`);
    assert.equal(/^(?:tests|scripts|migrations)\//.test(rel), false, `Non-runtime dir would be bundled: ${rel}`);
  }
  assert.equal(bundledFiles.includes('src/server.js'), true);

  // Confirm script helpers (including deploy-fly-single.mjs) are excluded from Docker runtime bundles.
  assert.equal(srcFiles.some(f => f.includes('deploy-fly-single')), false);
});

test('Fly.io configuration targets Singapore immediate strategy, /api/ready, WebSocket limits, and external single-instance deploy workflow', () => {
  const flyTomlText = fs.readFileSync(path.join(backendDir, 'fly.toml'), 'utf8');
  const parsed = parseSimpleToml(flyTomlText);

  assert.equal(parsed.primary_region, 'sin');
  assert.equal(parsed.kill_signal, 'SIGTERM');
  assert.equal(parsed.kill_timeout, '15s');
  assert.equal(parsed.deploy.strategy, 'immediate');
  assert.equal(Object.hasOwn(parsed.deploy, 'max_unavailable'), false, 'fly.toml must not rely on multi-machine max_unavailable');
  assert.notEqual(parsed.deploy.strategy, 'rolling');
  assert.notEqual(parsed.deploy.strategy, 'bluegreen');
  assert.notEqual(parsed.deploy.strategy, 'canary');

  assert.equal(parsed.env.NODE_ENV, 'production');
  assert.equal(parsed.env.HOST, '0.0.0.0');
  assert.equal(parsed.env.DEV_PRINT_OTP, 'false');
  assert.equal(parsed.env.DB_SSL, 'true');
  assert.equal(parsed.env.DB_NAME, 'chatzy');
  assert.equal(parsed.env.COOKIE_SAMESITE, 'lax');
  assert.equal(parsed.env.MATCHMAKING_ENABLED, 'false');
  assert.equal(parsed.env.MATCHMAKING_SHUTDOWN_TIMEOUT_MS, '5000');

  assert.equal(parsed.http_service.internal_port, 8080);
  assert.equal(parsed.http_service.force_https, true);
  assert.equal(parsed.http_service.auto_stop_machines, 'off');
  assert.equal(parsed.http_service.auto_start_machines, false);
  assert.equal(parsed.http_service.min_machines_running, 1);
  assert.equal(parsed.http_service.concurrency.type, 'connections');
  assert.equal(parsed.http_service.concurrency.soft_limit, 2000);
  assert.equal(parsed.http_service.concurrency.hard_limit, 4000);

  assert.equal(parsed.http_service.checks[0].path, '/api/ready');
  assert.equal(parsed.http_service.checks[0].method, 'GET');
  assert.equal(parsed.vm[0].memory, '512mb');

  const activeToml = flyTomlText
    .split(/\r?\n/)
    .filter(line => line.trim() && !line.trim().startsWith('#'))
    .join('\n');
  for (const forbidden of ['DB_PASSWORD', 'JWT_SECRET', 'OTP_HMAC_KEY', 'RESEND_API_KEY', 'tidbcloud.com', 'step17b']) {
    assert.equal(activeToml.includes(forbidden), false, `fly.toml active config must not embed ${forbidden}`);
  }

  // Verify automated CI deploy workflow uses manual dispatch, pinned SHAs, env bindings, cancel-in-progress: false, and deploy-fly-single.mjs.
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'deploy-backend-single.yml');
  const workflowText = fs.readFileSync(workflowPath, 'utf8');
  assert.match(workflowText, /workflow_dispatch:/);
  assert.equal(/^\s*push:/m.test(workflowText), false, 'Fly single-instance deploy workflow must not auto-trigger on push');
  assert.match(workflowText, /environment:\s*staging/);
  assert.match(workflowText, /group:\s*fly-backend-staging/);
  assert.match(workflowText, /cancel-in-progress:\s*false/);
  assert.match(workflowText, /MATCHMAKING_ENABLED/);
  assert.equal(workflowText.includes('--allow-bootstrap'), false, 'CI deploy workflow must not auto-bootstrap Fly Machines');
  assert.match(workflowText, /backend\/scripts\/deploy-fly-single\.mjs/);
  assert.match(workflowText, /--rollback/);

  // Every third-party `uses:` step must pin a full 40-character commit SHA (never @master or mutable version tags).
  const usesMatches = [...workflowText.matchAll(/uses:\s*([^\s#]+)/g)].map(m => m[1]);
  assert.ok(usesMatches.length >= 3);
  for (const ref of usesMatches) {
    assert.match(ref, /@[0-9a-f]{40}$/i, `GitHub Action must pin immutable 40-hex commit SHA: ${ref}`);
  }

  // Zero `${{ inputs.` interpolations may appear inside `run:` shell commands.
  const runSections = workflowText.split(/run:\s*\|?/);
  for (let i = 1; i < runSections.length; i++) {
    const nextStepBoundary = runSections[i].search(/^\s*-\s+name:/m);
    const body = nextStepBoundary === -1 ? runSections[i] : runSections[i].slice(0, nextStepBoundary);
    assert.equal(/\$\{\{\s*inputs\./.test(body), false, 'Workflow run commands must read validated env vars, never raw ${{ inputs.* }}');
  }
  // Verify deploy-fly-single.mjs contains zero age-based remote break thresholds, zero rename-vacate release,
  // zero remote lock override on ID confirmation alone, explicit --local-only build isolation, and duration unit formatting.
  const deployScriptText = fs.readFileSync(path.join(backendDir, 'scripts', 'deploy-fly-single.mjs'), 'utf8');
  assert.equal(/STALE_LOCK_MIN_AGE_MS/.test(deployScriptText), false, 'deploy-fly-single.mjs must not infer remote death from elapsed lock age');
  assert.equal(/\.releasing\./.test(deployScriptText), false, 'release() must never rename-vacate lockPath into a temporary .releasing file');
  assert.match(deployScriptText, /'--local-only'/);
  assert.match(deployScriptText, /`\$\{opts\.stopTimeoutSec\}s`/);
  assert.match(deployScriptText, /if \(!verifiedSameLocalOs\)/);
  assert.match(deployScriptText, /--recover-op-lock/);
  assert.match(deployScriptText, /FLY_PARITY_ASSUMPTIONS/);
  assert.match(flyTomlText, /os\.tmpdir\(\)/);
});

test('Cloudflare Pages configuration sets ./dist output cleanly, security headers, and native SPA fallback', () => {
  const wranglerText = fs.readFileSync(path.join(frontendDir, 'wrangler.toml'), 'utf8');
  const parsed = parseSimpleToml(wranglerText);
  assert.equal(parsed.pages_build_output_dir, './dist');
  assert.equal(Object.hasOwn(parsed, 'env'), false, 'Separate staging/prod API URLs belong in Pages build env vars, not hardcoded wrangler [env]');
  assert.equal(fs.existsSync(path.join(frontendDir, 'public', '404.html')), false, 'No 404.html so Cloudflare Pages serves automatic SPA fallback');

  const headers = fs.readFileSync(path.join(frontendDir, 'public', '_headers'), 'utf8');
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headers, /X-Frame-Options:\s*DENY/);
  assert.match(headers, /\/assets\/\*/);
  assert.match(headers, /immutable/);
});
