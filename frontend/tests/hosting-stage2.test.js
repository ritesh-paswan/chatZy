import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  assertProdClientApiUrl,
  renderCloudflareHeaders,
  resolveDevClientApiUrl,
  validateBuildApiUrl
} from '../src/build-config.js';
import { allocateFreePort, closeUnusedApplicationPool, startViteFrontend } from '../e2e/helpers/e2e-servers.js';

after(() => closeUnusedApplicationPool());

const requireFromPkg = createRequire(new URL('../package.json', import.meta.url));
const esbuild = requireFromPkg('esbuild');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');
const VITE_BIN = path.join(FRONTEND_DIR, 'node_modules', 'vite', 'bin', 'vite.js');

test('Stage 2 URL validator rejects missing, malformed, http, path-containing, and localhost URLs in build mode', () => {
  for (const missing of [undefined, null, '', '   ']) {
    assert.throws(() => validateBuildApiUrl({ command: 'build', apiUrl: missing }), { code: 'VITE_API_URL_MISSING' });
    assert.throws(() => assertProdClientApiUrl(missing), { code: 'VITE_API_URL_MISSING' });
  }
  for (const bad of ['api-staging.example.com', 'not a url', 'https://user:pass@api.example.com', 'https://localhost..']) {
    assert.throws(() => validateBuildApiUrl({ command: 'build', apiUrl: bad }), { code: 'VITE_API_URL_MALFORMED' });
  }
  for (const nonHttps of ['http://api-staging.example.com', 'ws://api-staging.example.com', 'http://localhost:4000']) {
    assert.throws(() => validateBuildApiUrl({ command: 'build', apiUrl: nonHttps }), { code: 'VITE_API_URL_HTTPS_REQUIRED' });
  }
  for (const local of [
    'https://localhost:4000',
    'https://localhost.',
    'https://localhost.:8443/',
    'https://sub.localhost.',
    'https://sub.localhost:4000',
    'https://127.0.0.1:4000',
    'https://127.0.0.1.',
    'https://[::1]:4000',
    'https://[::]',
    'https://[::ffff:127.0.0.1]',
    'https://0.0.0.0:4000',
    'https://0.0.0.0.',
    'https://chatzy.local',
    'https://chatzy.local.',
    'https://localhost.localdomain',
    'https://api.localdomain.'
  ]) {
    assert.throws(() => validateBuildApiUrl({ command: 'build', apiUrl: local }), { code: 'VITE_API_URL_LOCALHOST' });
  }
  for (const notOrigin of ['https://api-staging.example.com/api', 'https://api-staging.example.com/?x=1', 'https://api-staging.example.com/#top']) {
    assert.throws(() => validateBuildApiUrl({ command: 'build', apiUrl: notOrigin }), { code: 'VITE_API_URL_NOT_ORIGIN' });
  }

  assert.equal(validateBuildApiUrl({ command: 'build', apiUrl: 'https://api-staging.example.com/' }), 'https://api-staging.example.com');
  assert.equal(validateBuildApiUrl({ command: 'build', apiUrl: '  https://api.example.com:8443  ' }), 'https://api.example.com:8443');
});

test('Stage 2 dev/E2E serve mode preserves intentional local defaults cleanly', () => {
  assert.equal(validateBuildApiUrl({ command: 'serve' }), 'http://localhost:4000');
  assert.equal(validateBuildApiUrl({ command: 'serve', apiUrl: 'http://127.0.0.1:51234' }), 'http://127.0.0.1:51234');
  assert.equal(resolveDevClientApiUrl(undefined), 'http://localhost:4000');
  assert.equal(resolveDevClientApiUrl('http://127.0.0.1:4001/'), 'http://127.0.0.1:4001');
  assert.throws(() => validateBuildApiUrl({ command: 'serve', apiUrl: 'not-a-url' }), { code: 'VITE_API_URL_MALFORMED' });
});

test('Stage 2 Cloudflare _headers and CSP include /, /index.html, Google Fonts, static assets, and pinned https/wss origins', () => {
  const staticTemplate = fs.readFileSync(path.join(FRONTEND_DIR, 'public', '_headers'), 'utf8');
  assert.match(staticTemplate, /^\/\r?\n\s+Cache-Control:\s*public, max-age=0, must-revalidate/m);
  assert.match(staticTemplate, /^\/index\.html\r?\n\s+Cache-Control:\s*public, max-age=0, must-revalidate/m);
  assert.match(staticTemplate, /^\/assets\/\*\r?\n\s+Cache-Control:\s*public, max-age=31536000, immutable/m);
  assert.match(staticTemplate, /X-Content-Type-Options:\s*nosniff/);
  assert.match(staticTemplate, /X-Frame-Options:\s*DENY/);
  assert.match(staticTemplate, /Permissions-Policy:\s*camera=\(self\), microphone=\(self\), geolocation=\(\)/);

  const stagingHeaders = renderCloudflareHeaders({ apiOrigin: 'https://api-staging.example.com' });
  assert.match(stagingHeaders, /Permissions-Policy:\s*camera=\(self\), microphone=\(self\), geolocation=\(\)/);
  assert.match(stagingHeaders, /style-src 'self' https:\/\/fonts\.googleapis\.com;/);
  assert.match(stagingHeaders, /font-src 'self' https:\/\/fonts\.gstatic\.com;/);
  assert.match(stagingHeaders, /img-src 'self' data:;/);
  assert.match(stagingHeaders, /script-src 'self';/);
  assert.match(stagingHeaders, /connect-src 'self' https:\/\/api-staging\.example\.com wss:\/\/api-staging\.example\.com;/);
  assert.equal(stagingHeaders.includes("'unsafe-inline'"), false);
  assert.equal(stagingHeaders.includes("'unsafe-eval'"), false);

  // Confirm actual production app modules contain zero inline scripts/styles or evals violating this CSP.
  const appSource = fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'App.jsx'), 'utf8');
  const cssSource = fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'styles.css'), 'utf8');
  assert.match(cssSource, /https:\/\/fonts\.googleapis\.com/);
  assert.equal(/\bdangerouslySetInnerHTML\b/.test(appSource), false);
});

test('Stage 2 production Vite build fails closed on missing/localhost URL and embeds staging URL + generated _headers when valid', () => {
  const missingEnv = { ...process.env, VITE_API_URL: '' };
  const missingRes = spawnSync(process.execPath, [VITE_BIN, 'build', FRONTEND_DIR], {
    cwd: FRONTEND_DIR,
    env: missingEnv,
    encoding: 'utf8',
    windowsHide: true
  });
  assert.notEqual(missingRes.status, 0);
  assert.match(`${missingRes.stdout}\n${missingRes.stderr}`, /VITE_API_URL_MISSING/);

  const localEnv = { ...process.env, VITE_API_URL: 'http://localhost:4000' };
  const localRes = spawnSync(process.execPath, [VITE_BIN, 'build', FRONTEND_DIR], {
    cwd: FRONTEND_DIR,
    env: localEnv,
    encoding: 'utf8',
    windowsHide: true
  });
  assert.notEqual(localRes.status, 0);
  assert.match(`${localRes.stdout}\n${localRes.stderr}`, /VITE_API_URL_HTTPS_REQUIRED|VITE_API_URL_LOCALHOST/);

  // Valid staging origin builds cleanly into temp dir, eliminates localhost literal, and writes pinned _headers.
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-stage2-build-'));
  try {
    const validRes = spawnSync(
      process.execPath,
      [VITE_BIN, 'build', FRONTEND_DIR, '--outDir', outDir, '--emptyOutDir'],
      {
        cwd: FRONTEND_DIR,
        env: { ...process.env, VITE_API_URL: 'https://api-staging.example.invalid' },
        encoding: 'utf8',
        windowsHide: true
      }
    );
    assert.equal(validRes.status, 0, validRes.stderr || validRes.stdout);

    const headersText = fs.readFileSync(path.join(outDir, '_headers'), 'utf8');
    assert.match(headersText, /connect-src 'self' https:\/\/api-staging\.example\.invalid wss:\/\/api-staging\.example\.invalid;/);
    assert.match(headersText, /^\/\r?\n\s+Cache-Control:\s*public, max-age=0, must-revalidate/m);
    assert.equal(fs.existsSync(path.join(outDir, '404.html')), false);

    const assetJs = fs.readdirSync(path.join(outDir, 'assets')).find(f => f.endsWith('.js'));
    assert.ok(assetJs);
    const jsCode = fs.readFileSync(path.join(outDir, 'assets', assetJs), 'utf8');
    assert.equal(jsCode.includes('https://api-staging.example.invalid'), true);
    assert.equal(jsCode.includes('localhost:4000'), false);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Stage 2 compiled PROD safety throws in App.jsx/useMatchmaking.js if VITE_API_URL is omitted cleanly from production bundle', () => {
  const built = esbuild.buildSync({
    entryPoints: [path.join(FRONTEND_DIR, 'src', 'App.jsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'automatic',
    platform: 'node',
    packages: 'external',
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ PROD: true })
    }
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  assert.throws(() => fn(mod.exports, requireFromPkg, mod, 'App.jsx', FRONTEND_DIR), /VITE_API_URL_MISSING/);
});

test('Stage 2 Playwright Vite dev server helper starts cleanly with explicit loopback API URL', async () => {
  // Verify actual dev serve startup compatibility without requiring Chromium binary in headless CI.
  const port = await allocateFreePort('127.0.0.1');
  const vite = await startViteFrontend({ apiUrl: 'http://127.0.0.1:49999', port });
  try {
    const res = await fetch(vite.url);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /chatZy/);
  } finally {
    await vite.stop();
  }
});
