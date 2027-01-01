import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BACKEND_DIR = path.resolve(SCRIPT_DIR, '..');
export const REPO_ROOT = path.resolve(BACKEND_DIR, '..');
export const DEFAULT_FLY_CONFIG = path.join(BACKEND_DIR, 'fly.toml');

const APP_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REGION_RE = /^[a-z]{3}$/;
const IMAGE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LOCK_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const DISALLOWED_READY_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
const PROCESS_LOCAL_LOCK_LIMITATION = 'Local os.tmpdir() locks do not synchronize across separate machines or CI runners; serialize cross-host runs externally.';
// `--build-only --push --local-only` builds with local/CI Docker (avoiding remote builder Machines/volumes),
// while `--push` still uploads image layers to `registry.fly.io/<app>` (verify registry storage/egress limits in Fly billing).

export const FLY_PARITY_ASSUMPTIONS = Object.freeze({
  machinePayloadFields: [
    'region',
    'image_ref',
    'config.image',
    'config.metadata.fly_process_group',
    'config.auto_destroy',
    'config.stop_config',
    'config.env',
    'config.services[].{internal_port,ports,force_https,autostop,autostart,min_machines_running,concurrency,checks}',
    'config.checks',
    'config.guest (optional VM size/memory check when reported)'
  ],
  flyTomlOnlyFields: ['[deploy].strategy', '[deploy].wait_timeout', '[build].dockerfile', 'top.primary_region'],
  providerDependentCaveats: [
    'Go superfly/fly-go structs use json:",omitempty" on MachineService pointer fields (autostop, autostart, min_machines_running) and MachinePort.force_https.',
    'Exact live serialization of autostop="off", min_machines_running=1, ports[], stop_config.timeout format, and check placement remains unverified offline until live fly machine list --json inspection.'
  ]
});

function failDeploy(code, message, details = null) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  if (details !== null) err.details = details;
  return err;
}

/**
 * Resolve a Fly TOML config path reliably across repo-root and `npm --prefix backend` invocations.
 */
export function resolveFlyConfigPath(rawConfigPath = '', cwd = process.cwd()) {
  const trimmed = typeof rawConfigPath === 'string' ? rawConfigPath.trim() : '';
  if (!trimmed) return DEFAULT_FLY_CONFIG;
  if (path.isAbsolute(trimmed)) return trimmed;
  const fromCwd = path.resolve(cwd, trimmed);
  if (fs.existsSync(fromCwd)) return fromCwd;
  const fromRoot = path.resolve(REPO_ROOT, trimmed);
  if (fs.existsSync(fromRoot)) return fromRoot;
  return fromCwd;
}

/**
 * Parse and validate CLI arguments fail-closed for single-instance Fly deploys and rollbacks.
 */
export function parseDeployArgs(argv = process.argv.slice(2), cwd = process.cwd()) {
  const opts = {
    app: '',
    config: '',
    region: 'sin',
    readyUrl: '',
    rollback: false,
    image: '',
    imageLabel: '',
    allowBootstrap: false,
    applyTomlConfig: false,
    breakStaleLock: false,
    confirmRemoteLockDead: '',
    recoverOpLock: '',
    flyBin: process.env.FLYCTL_BIN || 'flyctl',
    stopTimeoutSec: 30,
    waitTimeout: '90s',
    oldCheckAttempts: 4,
    oldCheckIntervalMs: 1000,
    readyPollTimeoutMs: 90000,
    readyPollIntervalMs: 1500,
    lockDir: os.tmpdir(),
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw failDeploy('DEPLOY_INVALID_ARGS', `Missing value for ${arg}.`);
      i += 1;
      return argv[i];
    };

    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--rollback') opts.rollback = true;
    else if (arg === '--allow-bootstrap') opts.allowBootstrap = true;
    else if (arg === '--apply-toml-config') opts.applyTomlConfig = true;
    else if (arg === '--break-stale-lock') opts.breakStaleLock = true;
    else if (arg === '--confirm-remote-lock-dead') opts.confirmRemoteLockDead = nextVal().trim();
    else if (arg === '--recover-op-lock') opts.recoverOpLock = nextVal().trim();
    else if (arg === '--app' || arg === '-a') opts.app = nextVal().trim();
    else if (arg === '--config' || arg === '-c') opts.config = nextVal().trim();
    else if (arg === '--region') opts.region = nextVal().trim();
    else if (arg === '--ready-url') opts.readyUrl = nextVal().trim();
    else if (arg === '--image') opts.image = nextVal().trim();
    else if (arg === '--image-label') opts.imageLabel = nextVal().trim();
    else if (arg === '--fly-bin') opts.flyBin = nextVal().trim();
    else if (arg === '--wait-timeout') opts.waitTimeout = nextVal().trim();
    else if (arg === '--stop-timeout-sec') opts.stopTimeoutSec = Number(nextVal());
    else if (arg === '--ready-timeout-ms') opts.readyPollTimeoutMs = Number(nextVal());
    else if (arg === '--lock-dir') opts.lockDir = nextVal().trim();
    else throw failDeploy('DEPLOY_INVALID_ARGS', `Unknown option: ${arg}`);
  }

  opts.config = resolveFlyConfigPath(opts.config, cwd);
  if (opts.help) return opts;

  if (!APP_NAME_RE.test(opts.app)) {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--app must be a valid lowercase Fly app name.');
  }
  if (!REGION_RE.test(opts.region)) {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--region must be a 3-letter Fly region code (e.g. sin).');
  }
  if (!opts.readyUrl) {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--ready-url is required (e.g. https://<host>/api/ready).');
  }

  let parsedReady;
  try {
    parsedReady = new URL(opts.readyUrl);
  } catch {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--ready-url must be a valid URL.');
  }
  const hostLower = parsedReady.hostname.toLowerCase().replace(/\.+$/, '');
  if (
    parsedReady.protocol !== 'https:'
    || parsedReady.username
    || parsedReady.password
    || !parsedReady.pathname.endsWith('/api/ready')
    || parsedReady.search
    || parsedReady.hash
    || DISALLOWED_READY_HOSTS.has(hostLower)
    || hostLower.endsWith('.localhost')
    || hostLower.endsWith('.local')
    || hostLower.startsWith('127.')
  ) {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--ready-url must be a bare public https://.../api/ready endpoint.');
  }
  if (!Number.isSafeInteger(opts.stopTimeoutSec) || opts.stopTimeoutSec < 5 || opts.stopTimeoutSec > 300) {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--stop-timeout-sec must be an integer from 5 to 300.');
  }
  if (!Number.isSafeInteger(opts.readyPollTimeoutMs) || opts.readyPollTimeoutMs < 1000 || opts.readyPollTimeoutMs > 600000) {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--ready-timeout-ms must be an integer from 1000 to 600000.');
  }
  if (!/^\d+[sm]$/.test(opts.waitTimeout)) {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--wait-timeout must use a positive integer with s or m suffix (e.g. 90s).');
  }

  if (opts.confirmRemoteLockDead) {
    if (!opts.breakStaleLock) {
      throw failDeploy('DEPLOY_INVALID_ARGS', '--confirm-remote-lock-dead requires --break-stale-lock.');
    }
    if (!LOCK_ID_RE.test(opts.confirmRemoteLockDead)) {
      throw failDeploy('DEPLOY_INVALID_ARGS', '--confirm-remote-lock-dead must provide a valid lockId token.');
    }
  }
  if (opts.recoverOpLock) {
    if (!opts.breakStaleLock) {
      throw failDeploy('DEPLOY_INVALID_ARGS', '--recover-op-lock requires --break-stale-lock.');
    }
    if (!LOCK_ID_RE.test(opts.recoverOpLock)) {
      throw failDeploy('DEPLOY_INVALID_ARGS', '--recover-op-lock must provide the exact opId from DEPLOY_LOCK_BREAK_CONTENTION.');
    }
  }

  if (opts.rollback) {
    if (opts.allowBootstrap || opts.applyTomlConfig) {
      throw failDeploy('DEPLOY_INVALID_ARGS', '--rollback cannot be combined with --allow-bootstrap or --apply-toml-config.');
    }
    validateRegistryImageRef(opts.image, opts.app);
  } else if (opts.imageLabel && !IMAGE_LABEL_RE.test(opts.imageLabel)) {
    throw failDeploy('DEPLOY_INVALID_ARGS', '--image-label contains invalid characters.');
  }

  return opts;
}

/**
 * Parse and validate an immutable Fly registry image reference (`registry.fly.io/<app>:<tag>` and/or `@sha256:...`).
 */
export function parseRegistryImageRef(imageRef, appName) {
  const ref = typeof imageRef === 'string' ? imageRef.trim() : '';
  const basePrefix = `registry.fly.io/${appName}`;
  if (!ref || !ref.startsWith(basePrefix) || /\s/.test(ref)) {
    throw failDeploy('DEPLOY_INVALID_IMAGE', `--image must belong to ${basePrefix}:<tag> or ${basePrefix}@sha256:...`);
  }

  const remainder = ref.slice(basePrefix.length);
  let tag = null;
  let digest = null;

  if (remainder.startsWith('@')) {
    digest = remainder.slice(1);
  } else if (remainder.startsWith(':')) {
    const tagAndDigest = remainder.slice(1);
    const atIdx = tagAndDigest.indexOf('@');
    if (atIdx !== -1) {
      tag = tagAndDigest.slice(0, atIdx);
      digest = tagAndDigest.slice(atIdx + 1);
    } else {
      tag = tagAndDigest;
    }
  } else {
    throw failDeploy('DEPLOY_INVALID_IMAGE', `--image must belong to ${basePrefix}.`);
  }

  if (tag !== null) {
    if (!tag || tag === 'latest' || !IMAGE_LABEL_RE.test(tag)) {
      throw failDeploy('DEPLOY_INVALID_IMAGE', 'Image tag must be non-empty, valid, and never :latest.');
    }
  }
  if (digest !== null && !DIGEST_RE.test(digest)) {
    throw failDeploy('DEPLOY_INVALID_IMAGE', 'Image digest must be sha256:<64-hex>.');
  }
  if (!tag && !digest) {
    throw failDeploy('DEPLOY_INVALID_IMAGE', 'Image reference must include an immutable tag or digest.');
  }

  return { raw: ref, registry: 'registry.fly.io', repository: appName, tag, digest: digest?.toLowerCase() ?? null };
}

/**
 * Validate immutable Fly registry image reference string and return canonical raw string.
 */
export function validateRegistryImageRef(imageRef, appName) {
  return parseRegistryImageRef(imageRef, appName).raw;
}

function stripTomlComments(tomlText) {
  return String(tomlText || '')
    .split(/\r?\n/)
    .map(line => {
      let inQuote = null;
      let commentAt = -1;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuote) {
          if (ch === '\\' && inQuote === '"') i += 1;
          else if (ch === inQuote) inQuote = null;
        } else if (ch === '"' || ch === "'") inQuote = ch;
        else if (ch === '#') { commentAt = i; break; }
      }
      return (commentAt === -1 ? line : line.slice(0, commentAt)).trim();
    })
    .filter(Boolean);
}

export function parseDurationSeconds(rawValue) {
  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue) || rawValue <= 0) return null;
    return rawValue >= 1e6 ? rawValue / 1e9 : rawValue;
  }
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  const match = /^(\d+(?:\.\d+)?)(ns|us|ms|s|m|h)$/i.exec(trimmed);
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit === 'ns') return n / 1e9;
  if (unit === 'us') return n / 1e6;
  if (unit === 'ms') return n / 1000;
  if (unit === 's') return n;
  if (unit === 'm') return n * 60;
  if (unit === 'h') return n * 3600;
  return null;
}

function parseTomlStringArray(rawVal) {
  if (Array.isArray(rawVal)) return rawVal.map(String);
  const s = String(rawVal || '').trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items = inner.split(',').map(part => {
    const t = part.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  });
  return items.filter(Boolean);
}

/**
 * Extract required `[env]` and single-instance runtime settings from `fly.toml`.
 */
export function parseFlyTomlExpectations(tomlText) {
  const lines = stripTomlComments(tomlText);
  let section = '';
  const top = {};
  const deploy = {};
  const build = {};
  const env = {};
  const httpService = {};
  const httpServiceConcurrency = {};
  const checks = [];
  const vm = [];
  let currentCheck = null;
  let currentVm = null;

  for (const line of lines) {
    const arrSec = /^\[\[([a-zA-Z0-9_.-]+)\]\]$/.exec(line);
    if (arrSec) {
      section = arrSec[1];
      currentCheck = section === 'http_service.checks' ? {} : null;
      currentVm = section === 'vm' ? {} : null;
      if (currentCheck) checks.push(currentCheck);
      if (currentVm) vm.push(currentVm);
      continue;
    }
    const sec = /^\[([a-zA-Z0-9_.-]+)\]$/.exec(line);
    if (sec) {
      section = sec[1];
      currentCheck = null;
      currentVm = null;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!section) top[key] = val;
    else if (section === 'deploy') deploy[key] = val;
    else if (section === 'build') build[key] = val;
    else if (section === 'env') env[key] = val;
    else if (section === 'http_service') httpService[key] = val;
    else if (section === 'http_service.concurrency') httpServiceConcurrency[key] = val;
    else if (section === 'http_service.checks' && currentCheck) currentCheck[key] = val;
    else if (section === 'vm' && currentVm) currentVm[key] = val;
  }

  return { top, deploy, build, env, httpService, httpServiceConcurrency, checks, vm };
}

/**
 * Verify that `fly.toml` satisfies single-instance non-overlap, app binding, runtime bounds, and `/api/ready` prerequisites.
 */
export function assertSafeFlyTomlConfig(tomlText, expectedRegion = 'sin', expectedApp = null) {
  const parsed = parseFlyTomlExpectations(tomlText);
  const { top, deploy, env, httpService, httpServiceConcurrency, checks } = parsed;

  if (!APP_NAME_RE.test(top.app || '')) {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml app (${top.app}) must be a valid Fly app name.`);
  }
  if (expectedApp && top.app !== expectedApp) {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml app (${top.app}) must match --app ${expectedApp}.`);
  }
  if (top.primary_region !== expectedRegion) {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml primary_region (${top.primary_region}) must match --region ${expectedRegion}.`);
  }
  if (deploy.strategy !== 'immediate') {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [deploy] strategy must be "immediate" (got ${deploy.strategy}).`);
  }
  if (Object.hasOwn(deploy, 'max_unavailable')) {
    throw failDeploy('UNSAFE_FLY_CONFIG', 'fly.toml must not rely on multi-machine max_unavailable rolling settings.');
  }
  if (top.kill_signal !== 'SIGTERM') {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml kill_signal must be SIGTERM (got ${top.kill_signal}).`);
  }

  const shutdownMs = Number(env.MATCHMAKING_SHUTDOWN_TIMEOUT_MS);
  if (!Number.isFinite(shutdownMs) || shutdownMs < 1000) {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [env] MATCHMAKING_SHUTDOWN_TIMEOUT_MS must be >= 1000 (got ${env.MATCHMAKING_SHUTDOWN_TIMEOUT_MS}).`);
  }
  const killTimeoutSec = parseDurationSeconds(top.kill_timeout);
  const minKillTimeoutSec = Math.max(10, Math.ceil(shutdownMs / 1000) + 5);
  if (killTimeoutSec === null || killTimeoutSec < minKillTimeoutSec) {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml kill_timeout (${top.kill_timeout}) must be >= ${minKillTimeoutSec}s to exceed graceful shutdown.`);
  }

  const internalPort = Number(httpService.internal_port);
  if (!Number.isSafeInteger(internalPort) || internalPort < 1 || internalPort > 65535) {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [http_service] internal_port must be a valid port (got ${httpService.internal_port}).`);
  }
  if (httpService.force_https !== 'true') {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [http_service] force_https must be true (got ${httpService.force_https}).`);
  }
  if (httpService.auto_stop_machines !== 'off' && httpService.auto_stop_machines !== 'false') {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [http_service] auto_stop_machines must be "off" (got ${httpService.auto_stop_machines}).`);
  }
  if (httpService.auto_start_machines !== 'false') {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [http_service] auto_start_machines must be false (got ${httpService.auto_start_machines}).`);
  }
  if (Number(httpService.min_machines_running) !== 1) {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [http_service] min_machines_running must be 1 (got ${httpService.min_machines_running}).`);
  }
  const processes = parseTomlStringArray(httpService.processes);
  if (!processes || processes.length !== 1 || processes[0] !== 'app') {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [http_service] processes must be ["app"] (got ${httpService.processes}).`);
  }

  const softLimit = Number(httpServiceConcurrency.soft_limit);
  const hardLimit = Number(httpServiceConcurrency.hard_limit);
  if (
    httpServiceConcurrency.type !== 'connections'
    || !Number.isSafeInteger(softLimit) || softLimit < 2000
    || !Number.isSafeInteger(hardLimit) || hardLimit < 4000
    || hardLimit < softLimit
  ) {
    throw failDeploy('UNSAFE_FLY_CONFIG', 'fly.toml [http_service.concurrency] must use type="connections" with soft_limit>=2000 and hard_limit>=4000.');
  }

  const hasReadyHttpCheck = checks.some(
    c => c?.path === '/api/ready'
      && String(c?.method || '').toUpperCase() === 'GET'
      && (!c?.protocol || String(c.protocol).toLowerCase() === 'http')
  );
  if (!hasReadyHttpCheck) {
    throw failDeploy('UNSAFE_FLY_CONFIG', `fly.toml [[http_service.checks]] must define an HTTP GET check targeting "/api/ready".`);
  }
  if (
    env.NODE_ENV !== 'production'
    || env.DEV_PRINT_OTP !== 'false'
    || env.DB_SSL !== 'true'
    || env.HOST !== '0.0.0.0'
    || Number(env.PORT) !== internalPort
    || env.DB_PORT !== '4000'
    || env.DB_NAME !== 'chatzy'
    || env.MATCHMAKING_ENABLED !== 'false'
  ) {
    throw failDeploy('UNSAFE_FLY_CONFIG', 'fly.toml [env] must preserve production runtime, MATCHMAKING_ENABLED="false", and TLS DB settings matching internal_port.');
  }

  return parsed;
}

/**
 * Verify Dockerfile and runtime COPY targets exist relative to the Docker build context directory.
 */
export function assertBuildContextValid(buildContextDir, tomlParsed, readText = p => fs.readFileSync(p, 'utf8')) {
  const dockerfileRel = tomlParsed?.build?.dockerfile || 'Dockerfile';
  if (path.isAbsolute(dockerfileRel) || dockerfileRel.includes('..')) {
    throw failDeploy('UNSAFE_BUILD_CONTEXT', `Dockerfile path "${dockerfileRel}" must stay inside build context.`);
  }
  const dockerfilePath = path.resolve(buildContextDir, dockerfileRel);
  if (!fs.existsSync(dockerfilePath)) {
    throw failDeploy('UNSAFE_BUILD_CONTEXT', `Missing Dockerfile at ${dockerfilePath}.`);
  }

  const dfText = readText(dockerfilePath);
  const copyLines = dfText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => /^COPY\s+/i.test(l));

  for (const line of copyLines) {
    const tokens = line
      .replace(/^COPY\s+/i, '')
      .split(/\s+/)
      .filter(tok => tok && !tok.startsWith('--from=') && !tok.startsWith('--chown='));
    if (tokens.length < 2) {
      throw failDeploy('UNSAFE_BUILD_CONTEXT', `Invalid COPY instruction in Dockerfile: ${line}`);
    }
    const sources = tokens.slice(0, -1);
    for (const src of sources) {
      if (src.startsWith('/') || src.includes('..')) {
        throw failDeploy('UNSAFE_BUILD_CONTEXT', `Dockerfile COPY source escapes build context: ${src}`);
      }
      const target = path.resolve(buildContextDir, src);
      if (!fs.existsSync(target)) {
        throw failDeploy('UNSAFE_BUILD_CONTEXT', `Dockerfile COPY source missing from build context ${buildContextDir}: ${src}`);
      }
    }
  }
  return dockerfilePath;
}

/**
 * Normalize and strictly verify Machine image information across object-shaped `image_ref` and `config.image`.
 */
export function assertMachineMatchesImage(machine, expectedImage, appName, expectedDigest = null) {
  if (!machine || typeof machine !== 'object') {
    throw failDeploy('IMAGE_MISMATCH', 'Machine record is missing image metadata.');
  }
  const expected = parseRegistryImageRef(expectedImage, appName);
  const wantDigest = expectedDigest?.toLowerCase() || expected.digest || null;

  const ref = machine.image_ref;
  const configImgRaw = typeof machine.config?.image === 'string' ? machine.config.image.trim() : '';

  if (ref === undefined || ref === null) {
    if (!configImgRaw) {
      throw failDeploy('IMAGE_MISMATCH', 'Machine record missing both image_ref and config.image.');
    }
    const actualStr = parseRegistryImageRef(configImgRaw, appName);
    if (wantDigest && actualStr.digest !== wantDigest) {
      throw failDeploy('IMAGE_MISMATCH', `config.image digest "${actualStr.digest}" !== expected "${wantDigest}".`);
    }
    if (expected.tag && actualStr.tag !== expected.tag) {
      throw failDeploy('IMAGE_MISMATCH', `config.image tag "${actualStr.tag}" !== expected "${expected.tag}".`);
    }
    return actualStr;
  }

  if (typeof ref === 'string') {
    const actualStr = parseRegistryImageRef(ref, appName);
    if (wantDigest && actualStr.digest !== wantDigest) {
      throw failDeploy('IMAGE_MISMATCH', `image_ref digest "${actualStr.digest}" !== expected "${wantDigest}".`);
    }
    if (expected.tag && actualStr.tag !== expected.tag) {
      throw failDeploy('IMAGE_MISMATCH', `image_ref tag "${actualStr.tag}" !== expected "${expected.tag}".`);
    }
    if (configImgRaw) {
      const parsedCfg = parseRegistryImageRef(configImgRaw, appName);
      if (wantDigest && parsedCfg.digest && parsedCfg.digest !== wantDigest) {
        throw failDeploy('IMAGE_MISMATCH', `config.image digest "${parsedCfg.digest}" conflicts with "${wantDigest}".`);
      }
      if (expected.tag && parsedCfg.tag !== expected.tag) {
        throw failDeploy('IMAGE_MISMATCH', `config.image tag "${parsedCfg.tag}" conflicts with "${expected.tag}".`);
      }
    }
    return actualStr;
  }

  if (typeof ref !== 'object' || Array.isArray(ref)) {
    throw failDeploy('IMAGE_MISMATCH', 'Machine image_ref has invalid non-object type.');
  }

  const registry = typeof ref.registry === 'string' ? ref.registry.trim() : '';
  const repository = typeof ref.repository === 'string' ? ref.repository.trim() : '';
  const tag = typeof ref.tag === 'string' ? ref.tag.trim() : '';
  const digest = typeof ref.digest === 'string' ? ref.digest.trim().toLowerCase() : '';

  if (!registry || !repository || (!tag && !digest)) {
    throw failDeploy('IMAGE_MISMATCH', 'Machine image_ref object missing registry, repository, or tag/digest.');
  }
  if (tag && (tag === 'latest' || !IMAGE_LABEL_RE.test(tag))) {
    throw failDeploy('IMAGE_MISMATCH', `Machine image_ref tag "${tag}" is invalid or :latest.`);
  }
  if (digest && !DIGEST_RE.test(digest)) {
    throw failDeploy('IMAGE_MISMATCH', `Machine image_ref digest is malformed: "${digest}".`);
  }
  if (registry !== expected.registry) {
    throw failDeploy('IMAGE_MISMATCH', `Machine registry "${registry}" !== expected "${expected.registry}".`);
  }
  if (repository !== expected.repository) {
    throw failDeploy('IMAGE_MISMATCH', `Machine repository "${repository}" !== expected "${expected.repository}".`);
  }

  if (wantDigest) {
    if (!digest || digest !== wantDigest) {
      throw failDeploy('IMAGE_MISMATCH', `Machine digest "${digest}" !== expected "${wantDigest}".`);
    }
  }
  if (expected.tag && tag && tag !== expected.tag) {
    throw failDeploy('IMAGE_MISMATCH', `Machine tag "${tag}" !== expected "${expected.tag}".`);
  }
  if (expected.tag && !wantDigest && tag !== expected.tag) {
    throw failDeploy('IMAGE_MISMATCH', `Machine tag "${tag}" !== expected "${expected.tag}".`);
  }

  if (configImgRaw) {
    const parsedCfg = parseRegistryImageRef(configImgRaw, appName);
    if (wantDigest && parsedCfg.digest && parsedCfg.digest !== wantDigest) {
      throw failDeploy('IMAGE_MISMATCH', `config.image digest "${parsedCfg.digest}" conflicts with "${wantDigest}".`);
    }
    if (expected.tag && parsedCfg.tag && parsedCfg.tag !== expected.tag) {
      throw failDeploy('IMAGE_MISMATCH', `config.image tag "${parsedCfg.tag}" conflicts with "${expected.tag}".`);
    }
  }

  return { registry, repository, tag: tag || null, digest: digest || null };
}

/**
 * Verify Machine runtime payload strictly matches critical `fly.toml` runtime, service, check, and env settings.
 * Rejects missing required sections instead of silently passing.
 */
export function assertMachineMatchesFlyToml(machine, tomlParsed, opts = {}) {
  if (!machine || typeof machine !== 'object') {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine record missing.');
  }
  const cfg = machine.config;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine config object is missing or invalid.');
  }

  const expectedRegion = opts.expectedRegion || tomlParsed.top?.primary_region || 'sin';
  if (machine.region !== expectedRegion) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', `Machine region "${machine.region}" differs from expected "${expectedRegion}".`);
  }

  const expectedGroup = opts.expectedGroup || parseTomlStringArray(tomlParsed.httpService?.processes)?.[0] || 'app';
  const actualGroup = cfg.metadata?.fly_process_group;
  if (actualGroup !== expectedGroup) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', `Machine process group "${actualGroup}" differs from expected "${expectedGroup}".`);
  }

  if (typeof cfg.image !== 'string' || !cfg.image.trim()) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine config.image is missing.');
  }
  if (opts.expectedImage && opts.appName) {
    assertMachineMatchesImage(machine, opts.expectedImage, opts.appName, opts.expectedDigest ?? null);
  }

  if (cfg.auto_destroy === true) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine auto_destroy=true conflicts with single-instance persistence.');
  }

  const expectedSignal = tomlParsed.top?.kill_signal || 'SIGTERM';
  const expectedKillSec = parseDurationSeconds(tomlParsed.top?.kill_timeout) ?? 15;
  const stopCfg = cfg.stop_config;
  if (!stopCfg || typeof stopCfg !== 'object' || Array.isArray(stopCfg)) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine stop_config (kill_signal/kill_timeout) is missing.');
  }
  if (stopCfg.signal !== expectedSignal) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', `Machine stop_config.signal "${stopCfg.signal}" !== "${expectedSignal}".`);
  }
  const actualKillSec = parseDurationSeconds(stopCfg.timeout);
  if (actualKillSec === null || actualKillSec < expectedKillSec) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', `Machine stop_config.timeout "${stopCfg.timeout}" is shorter than fly.toml ${expectedKillSec}s.`);
  }

  const expectedEnvEntries = Object.entries(tomlParsed.env || {});
  if (expectedEnvEntries.length === 0 || !cfg.env || typeof cfg.env !== 'object' || Array.isArray(cfg.env)) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine config.env is missing.');
  }
  if (cfg.env.MATCHMAKING_ENABLED !== 'false') {
    throw failDeploy(
      'MACHINE_CONFIG_DRIFT',
      `Machine config.env.MATCHMAKING_ENABLED="${cfg.env.MATCHMAKING_ENABLED}" must remain "false".`
    );
  }
  for (const [key, expectedVal] of expectedEnvEntries) {
    if (cfg.env[key] !== expectedVal) {
      throw failDeploy(
        'MACHINE_CONFIG_DRIFT',
        `Machine config.env.${key}="${cfg.env[key]}" differs from fly.toml "${expectedVal}". Re-apply TOML config cleanly before proceeding.`
      );
    }
  }

  const expectedPort = Number(tomlParsed.httpService?.internal_port || 8080);
  if (!Array.isArray(cfg.services) || cfg.services.length === 0) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine config.services is missing or empty.');
  }
  const httpSvc = cfg.services.find(s => Number(s?.internal_port) === expectedPort);
  if (!httpSvc || typeof httpSvc !== 'object') {
    throw failDeploy('MACHINE_CONFIG_DRIFT', `Machine config.services missing internal_port=${expectedPort} HTTP service.`);
  }

  if (httpSvc.force_https === false) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine service disables force_https.');
  }
  if (Array.isArray(httpSvc.ports)) {
    const port80 = httpSvc.ports.find(p => Number(p?.port) === 80);
    const port443 = httpSvc.ports.find(p => Number(p?.port) === 443);
    if (!port80 || port80.force_https !== true || !Array.isArray(port80.handlers) || !port80.handlers.includes('http')) {
      throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine HTTP port 80 missing force_https=true or http handler.');
    }
    if (!port443 || !Array.isArray(port443.handlers) || !port443.handlers.includes('tls') || !port443.handlers.includes('http')) {
      throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine HTTPS port 443 missing tls/http handlers.');
    }
  } else if (httpSvc.force_https !== true) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine HTTP service missing ports[] and force_https=true proof.');
  }

  if (httpSvc.autostop !== 'off' && httpSvc.autostop !== false) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', `Machine service autostop="${httpSvc.autostop}" must be "off" or false.`);
  }
  if (httpSvc.autostart !== false) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', `Machine service autostart="${httpSvc.autostart}" must be false.`);
  }
  const expectedMinRunning = Number(tomlParsed.httpService?.min_machines_running ?? 1);
  if (!Number.isSafeInteger(httpSvc.min_machines_running) || httpSvc.min_machines_running !== expectedMinRunning) {
    throw failDeploy(
      'MACHINE_CONFIG_DRIFT',
      `Machine service min_machines_running=${httpSvc.min_machines_running} !== ${expectedMinRunning}.`
    );
  }

  const tomlConc = tomlParsed.httpServiceConcurrency || {};
  const svcConc = httpSvc.concurrency;
  if (!svcConc || typeof svcConc !== 'object' || Array.isArray(svcConc)) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine service concurrency configuration is missing.');
  }
  const expType = tomlConc.type || 'connections';
  const expSoft = Number(tomlConc.soft_limit || 2000);
  const expHard = Number(tomlConc.hard_limit || 4000);
  if (svcConc.type !== expType || Number(svcConc.soft_limit) !== expSoft || Number(svcConc.hard_limit) !== expHard) {
    throw failDeploy(
      'MACHINE_CONFIG_DRIFT',
      `Machine service concurrency (${svcConc.type}:${svcConc.soft_limit}/${svcConc.hard_limit}) !== (${expType}:${expSoft}/${expHard}).`
    );
  }

  const svcChecks = Array.isArray(httpSvc.checks) ? httpSvc.checks : [];
  const topChecks = cfg.checks && typeof cfg.checks === 'object' && !Array.isArray(cfg.checks)
    ? Object.values(cfg.checks)
    : [];
  const allChecks = [...svcChecks, ...topChecks];
  const hasReadyGetCheck = allChecks.some(
    c => c?.path === '/api/ready'
      && String(c?.method || 'GET').toUpperCase() === 'GET'
      && (!c?.type || String(c.type).toLowerCase() === 'http')
  );
  if (!hasReadyGetCheck) {
    throw failDeploy('MACHINE_CONFIG_DRIFT', 'Machine configuration missing GET /api/ready HTTP check in services[].checks or config.checks.');
  }

  // Verify VM guest memory sizing if reported in Machine JSON alongside `[[vm]]`.
  const expectedMemMatch = /^(\d+)\s*mb$/i.exec(tomlParsed.vm?.[0]?.memory || '');
  if (expectedMemMatch && cfg.guest && typeof cfg.guest === 'object') {
    const minMemMb = Number(expectedMemMatch[1]);
    if (!Number.isFinite(cfg.guest.memory_mb) || cfg.guest.memory_mb < minMemMb) {
      throw failDeploy('MACHINE_CONFIG_DRIFT', `Machine guest.memory_mb (${cfg.guest.memory_mb}) < fly.toml ${minMemMb}mb.`);
    }
  }
}

/**
 * Parse `fly machine list --json` output strictly and validate regions, process groups, and states.
 */
export function inspectMachineInventory(rawJson, { expectedRegion = 'sin', expectedGroup = 'app', requiredState = null } = {}) {
  let list;
  try {
    list = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch {
    throw failDeploy('AMBIGUOUS_MACHINE_INVENTORY', 'Failed to parse fly machine list JSON.');
  }
  if (!Array.isArray(list)) {
    throw failDeploy('AMBIGUOUS_MACHINE_INVENTORY', 'Machine inventory output must be a JSON array.');
  }
  if (list.length > 1) {
    throw failDeploy(
      'MACHINE_COUNT_VIOLATION',
      `Refusing deploy/rollback: expected at most 1 Fly Machine, found ${list.length}.`
    );
  }

  for (const machine of list) {
    if (!machine || typeof machine !== 'object' || typeof machine.id !== 'string' || !machine.id.trim()) {
      throw failDeploy('AMBIGUOUS_MACHINE_INVENTORY', 'Machine record missing canonical string id.');
    }
    if (machine.region !== expectedRegion) {
      throw failDeploy(
        'UNEXPECTED_MACHINE_REGION',
        `Machine ${machine.id} is in region "${machine.region}", expected "${expectedRegion}".`
      );
    }
    const group = machine.config?.metadata?.fly_process_group ?? expectedGroup;
    if (group !== expectedGroup) {
      throw failDeploy(
        'UNEXPECTED_MACHINE_GROUP',
        `Machine ${machine.id} belongs to process group "${group}", expected "${expectedGroup}".`
      );
    }
    if (!['started', 'stopped'].includes(machine.state)) {
      throw failDeploy(
        'AMBIGUOUS_MACHINE_STATE',
        `Machine ${machine.id} is in crashed, failed, or transitional state "${machine.state}".`
      );
    }
    if (requiredState && machine.state !== requiredState) {
      throw failDeploy(
        'UNEXPECTED_MACHINE_STATE',
        `Machine ${machine.id} is in state "${machine.state}", required "${requiredState}".`
      );
    }
  }

  return list;
}

function defaultRunCommandAsync(bin, args, execOpts = {}) {
  return new Promise(resolve => {
    const child = spawn(bin, args, {
      cwd: execOpts.cwd || process.cwd(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      execOpts.signal?.removeEventListener?.('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch {}
    };
    if (execOpts.signal?.aborted) {
      onAbort();
    } else {
      execOpts.signal?.addEventListener?.('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish({ status: 1, signal: null, stdout, stderr, error }));
    child.on('close', (status, signal) => finish({
      status: status ?? 1,
      signal: signal || null,
      stdout,
      stderr,
      error: null
    }));
  });
}

function extractPublishedImageInfo(output, appName, expectedLabel = '') {
  const text = String(output || '');
  const escaped = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(registry\\.fly\\.io/${escaped}(?::[^\\s"'<>@]+)?(?:@sha256:[0-9a-f]{64})?)`, 'gi');
  const matches = [...text.matchAll(re)].map(m => m[1]);
  const digestMatches = [...text.matchAll(/\bdigest:\s*(sha256:[0-9a-f]{64})\b/gi)];
  const extractedDigest = digestMatches.length
    ? digestMatches[digestMatches.length - 1][1].toLowerCase()
    : null;

  if (matches.length > 0) {
    const parsed = parseRegistryImageRef(matches[matches.length - 1], appName);
    return { raw: parsed.raw, digest: parsed.digest || extractedDigest };
  }
  if (expectedLabel) {
    const raw = validateRegistryImageRef(`registry.fly.io/${appName}:${expectedLabel}`, appName);
    return { raw, digest: extractedDigest };
  }
  throw failDeploy('IMAGE_REF_MISSING', 'Build output did not report a verifiable Fly registry image reference.');
}

export function parseStrictIsoTimestampMs(value) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_RE.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function getDefaultLockEnvironment() {
  let pidNamespaceId = null;
  try {
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const pidNs = fs.readlinkSync('/proc/self/ns/pid');
    if (bootId && pidNs) pidNamespaceId = `${bootId}:${pidNs}`;
  } catch {}

  let inContainer = Boolean(process.env.container || fs.existsSync('/.dockerenv'));
  if (!inContainer && process.platform === 'linux') {
    try {
      const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
      if (/(?:docker|containerd|kubepods|lxc)/i.test(cgroup)) inContainer = true;
    } catch {}
  }

  return {
    hostname: os.hostname(),
    runnerId: process.env.GITHUB_RUN_ID || '',
    pid: process.pid,
    platform: process.platform,
    pidNamespaceId,
    inContainer
  };
}

function normalizeLockFs(fsOps = fs) {
  return {
    writeFileSync: (...a) => (fsOps.writeFileSync ?? fs.writeFileSync)(...a),
    readFileSync: (...a) => (fsOps.readFileSync ?? fs.readFileSync)(...a),
    unlinkSync: (...a) => (fsOps.unlinkSync ?? fs.unlinkSync)(...a),
    lstatSync: (...a) => (fsOps.lstatSync ?? fs.lstatSync)(...a),
    renameSync: (...a) => (fsOps.renameSync ?? fs.renameSync)(...a),
    existsSync: (...a) => (fsOps.existsSync ?? fs.existsSync)(...a)
  };
}

function inspectLockRecord(rawText, expectedApp, { idKey = 'lockId', filePath = 'lockfile', codeOnInvalid = 'DEPLOY_LOCK_INVALID_METADATA' } = {}) {
  let holder;
  try {
    holder = JSON.parse(rawText);
  } catch {
    throw failDeploy(codeOnInvalid, `Existing lockfile ${filePath} contains corrupted or unparseable JSON; refusing automatic override.`);
  }
  if (!holder || typeof holder !== 'object' || Array.isArray(holder)) {
    throw failDeploy(codeOnInvalid, `Existing lockfile ${filePath} metadata must be a JSON object.`);
  }
  if (typeof holder[idKey] !== 'string' || !LOCK_ID_RE.test(holder[idKey])) {
    throw failDeploy(codeOnInvalid, `Existing lockfile ${filePath} is missing a valid ${idKey} ownership token.`);
  }
  if (!Number.isSafeInteger(holder.pid) || holder.pid <= 0) {
    throw failDeploy(codeOnInvalid, `Existing lockfile ${filePath} has invalid process PID metadata.`);
  }
  if (typeof holder.host !== 'string' || !holder.host.trim()) {
    throw failDeploy(codeOnInvalid, `Existing lockfile ${filePath} is missing host identity metadata.`);
  }
  if (holder.app !== expectedApp) {
    throw failDeploy(codeOnInvalid, `Existing lockfile ${filePath} belongs to app "${holder.app}", expected "${expectedApp}".`);
  }
  const startedAtMs = parseStrictIsoTimestampMs(holder.startedAt);
  if (startedAtMs === null) {
    throw failDeploy(
      codeOnInvalid,
      `Existing lockfile ${filePath} has missing or unparseable startedAt ("${holder.startedAt}"); refusing override.`
    );
  }
  return { holder, startedAtMs };
}

function assertNotSymlinkAndRead(filePath, normalizedFs, symlinkCode, readErrorCode) {
  let stat;
  try {
    stat = normalizedFs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (readErrorCode) {
      throw failDeploy(readErrorCode, `Unable to stat ${filePath} safely (${err?.code || 'lstat_error'}).`);
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw failDeploy(symlinkCode, `Refusing symlink lock/mutex file at ${filePath}.`);
  }
  try {
    return normalizedFs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (readErrorCode) {
      throw failDeploy(readErrorCode, `Unable to read ${filePath} safely (${err?.code || 'read_error'}).`);
    }
    throw err;
  }
}

function removeOwnedFile(filePath, tokenKey, expectedToken, normalizedFs) {
  try {
    const raw = assertNotSymlinkAndRead(filePath, normalizedFs, 'DEPLOY_LOCK_OP_MUTEX_INVALID', null);
    if (raw === null) return { released: false, reason: 'missing' };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed[tokenKey] !== expectedToken) {
      return { released: false, reason: 'ownership_mismatch', observedToken: parsed?.[tokenKey] ?? null };
    }
    normalizedFs.unlinkSync(filePath);
    return { released: true, reason: 'released' };
  } catch (err) {
    if (err?.code === 'ENOENT') return { released: false, reason: 'missing' };
    return { released: false, reason: 'cleanup_failed', errorCode: err?.code || 'UNKNOWN', error: err?.message || 'unlink_error' };
  }
}

function isLocalPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function assertBreakAuthorized(holder, expectedApp, envCtx, confirmToken = '') {
  const { hostname, currentRunner, platform, pidNamespaceId, inContainer, pidAlive } = envCtx;
  const holderRunner = holder.runner || 'local';
  const hostMatches = holder.host === hostname;
  const bothHavePidNs = typeof holder.pidNamespaceId === 'string' && holder.pidNamespaceId.length > 0
    && typeof pidNamespaceId === 'string' && pidNamespaceId.length > 0;
  const samePidNs = bothHavePidNs && holder.pidNamespaceId === pidNamespaceId;

  // Never allow different CI run IDs sharing a host or PID namespace to skip live-PID checks.
  if ((hostMatches || samePidNs) && pidAlive(Number(holder.pid))) {
    throw failDeploy(
      'DEPLOY_LOCK_ACTIVE',
      `Refusing override: process PID ${holder.pid} is still alive (host=${hostname}, holderRunner=${holderRunner}, currentRunner=${currentRunner}).`
    );
  }

  const verifiedSameLocalOs = Boolean(
    hostMatches
    && holderRunner === currentRunner
    && (
      samePidNs
      || (!bothHavePidNs && !holder.pidNamespaceId && !pidNamespaceId && !holder.inContainer && !inContainer && holder.platform === platform)
    )
  );

  // Remote / ambiguous container / different CI run locks NEVER break automatically (even if an ID was confirmed).
  if (!verifiedSameLocalOs) {
    const token = holder.lockId || holder.opId;
    throw failDeploy(
      'DEPLOY_LOCK_REMOTE_UNVERIFIED',
      `Refusing automatic break of remote/unverified lock (app=${expectedApp}, token=${token}, host=${holder.host}, pid=${holder.pid}, runner=${holderRunner}, startedAt=${holder.startedAt}). Remote liveness cannot be independently established from local filesystem metadata even with an ID confirmation. Manually verify the remote workflow/host stopped and Fly Machine status is idle before manually removing the stale file on that host. ${PROCESS_LOCAL_LOCK_LIMITATION}`,
      { holder }
    );
  }

  const token = holder.lockId || holder.opId;
  if (confirmToken && confirmToken !== token) {
    throw failDeploy(
      'DEPLOY_LOCK_ID_MISMATCH',
      `Confirmation token "${confirmToken}" does not match held token "${token}".`
    );
  }
}

/**
 * Acquire an atomic process lockfile with UUID ownership tracking, strict metadata checks,
 * mutex-serialized dead local recovery, and strictly serialized ownership-verified release.
 * Note: local `os.tmpdir()` locks do not synchronize across separate machines or CI runners.
 */
export function acquireDeployLock(lockDir, appName, opts = {}) {
  const defaults = getDefaultLockEnvironment();
  const normalizedFs = normalizeLockFs(opts.fsOps);
  const breakStaleLock = Boolean(opts.breakStaleLock);
  const confirmRemoteLockDead = typeof opts.confirmRemoteLockDead === 'string' ? opts.confirmRemoteLockDead.trim() : '';
  const recoverOpLock = typeof opts.recoverOpLock === 'string' ? opts.recoverOpLock.trim() : '';
  const hostname = opts.hostname ?? defaults.hostname;
  const runnerId = opts.runnerId ?? defaults.runnerId;
  const pid = opts.pid ?? defaults.pid;
  const platform = opts.platform ?? defaults.platform;
  const pidNamespaceId = opts.pidNamespaceId !== undefined ? opts.pidNamespaceId : defaults.pidNamespaceId;
  const inContainer = opts.inContainer !== undefined ? Boolean(opts.inContainer) : defaults.inContainer;
  const now = opts.now ?? (() => Date.now());
  const pidAlive = opts.pidAlive ?? isLocalPidAlive;
  const lockId = opts.lockId || crypto.randomUUID();
  const hooks = opts.hooks || null;

  const startedMs = now();
  if (!Number.isFinite(startedMs) || startedMs <= 0) {
    throw failDeploy('DEPLOY_LOCK_INVALID_TIME', 'System clock returned invalid timestamp for lock acquisition.');
  }

  const lockPath = path.join(lockDir, `chatzy-fly-deploy-${appName}.lock`);
  const opMutexPath = `${lockPath}.op.lock`;
  const opRecoverPath = `${lockPath}.op-recover.lock`;
  const currentRunner = runnerId || 'local';
  const envCtx = { hostname, currentRunner, platform, pidNamespaceId, inContainer, pidAlive };
  const payloadObj = {
    lockId,
    app: appName,
    pid,
    host: hostname,
    runner: currentRunner,
    platform,
    pidNamespaceId: pidNamespaceId ?? null,
    inContainer,
    startedAt: new Date(startedMs).toISOString()
  };
  const payload = JSON.stringify(payloadObj);

  const tryCreate = () => {
    try {
      normalizedFs.writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err?.code === 'EEXIST') {
        throw failDeploy('DEPLOY_LOCK_HELD', `Lock ${lockPath} was already acquired by another deployment.`);
      }
      throw err;
    }
  };

  const acquireOpMutex = (operation, allowRecoverOpId = '') => {
    const opNowMs = now();
    const opStartedAt = new Date(Number.isFinite(opNowMs) && opNowMs > 0 ? opNowMs : startedMs).toISOString();
    const opToken = `${operation}-${lockId}`;
    const opPayload = JSON.stringify({
      opId: opToken,
      app: appName,
      pid,
      host: hostname,
      runner: currentRunner,
      platform,
      pidNamespaceId: pidNamespaceId ?? null,
      inContainer,
      operation,
      startedAt: opStartedAt
    });

    try {
      normalizedFs.writeFileSync(opMutexPath, opPayload, { flag: 'wx', mode: 0o600 });
    } catch (mutexErr) {
      if (mutexErr?.code !== 'EEXIST') throw mutexErr;

      const rawMutex = assertNotSymlinkAndRead(
        opMutexPath,
        normalizedFs,
        'DEPLOY_LOCK_OP_MUTEX_INVALID',
        'DEPLOY_LOCK_BREAK_CONTENTION'
      );
      if (rawMutex === null) {
        try {
          normalizedFs.writeFileSync(opMutexPath, opPayload, { flag: 'wx', mode: 0o600 });
        } catch (retryErr) {
          if (retryErr?.code === 'EEXIST') {
            throw failDeploy('DEPLOY_LOCK_BREAK_CONTENTION', `Operation mutex ${opMutexPath} is currently held by another process.`);
          }
          throw retryErr;
        }
        return () => removeOwnedFile(opMutexPath, 'opId', opToken, normalizedFs);
      }

      const { holder: opHolder } = inspectLockRecord(rawMutex, appName, {
        idKey: 'opId',
        filePath: opMutexPath,
        codeOnInvalid: 'DEPLOY_LOCK_OP_MUTEX_INVALID'
      });

      if (!allowRecoverOpId) {
        throw failDeploy(
          'DEPLOY_LOCK_BREAK_CONTENTION',
          `Operation mutex ${opMutexPath} is held (opId=${opHolder.opId}, pid=${opHolder.pid}, host=${opHolder.host}, operation=${opHolder.operation || 'unknown'}, startedAt=${opHolder.startedAt}). Wait for active operation or, after verifying PID ${opHolder.pid} is dead locally, recover via --break-stale-lock --recover-op-lock ${opHolder.opId} (or inspect/remove ${opMutexPath} manually if remote).`,
          { opMutexPath, holder: opHolder }
        );
      }

      assertBreakAuthorized(opHolder, appName, envCtx, allowRecoverOpId);

      // Serialize stale op-mutex removal via a dedicated recovery mutex.
      try {
        normalizedFs.writeFileSync(opRecoverPath, opPayload, { flag: 'wx', mode: 0o600 });
      } catch (recErr) {
        if (recErr?.code === 'EEXIST') {
          throw failDeploy('DEPLOY_LOCK_BREAK_CONTENTION', `Recovery mutex ${opRecoverPath} is concurrently active for ${opMutexPath}.`);
        }
        throw recErr;
      }

      let recoverCleanup = null;
      let recoverErr = null;
      try {
        const recheckRaw = assertNotSymlinkAndRead(
          opMutexPath,
          normalizedFs,
          'DEPLOY_LOCK_OP_MUTEX_INVALID',
          'DEPLOY_LOCK_BREAK_CONTENTION'
        );
        if (recheckRaw !== null) {
          const { holder: curOpHolder } = inspectLockRecord(recheckRaw, appName, {
            idKey: 'opId',
            filePath: opMutexPath,
            codeOnInvalid: 'DEPLOY_LOCK_OP_MUTEX_INVALID'
          });
          if (curOpHolder.opId !== opHolder.opId) {
            throw failDeploy('DEPLOY_LOCK_CHANGED_DURING_BREAK', `Operation mutex ${opMutexPath} changed from "${opHolder.opId}" to "${curOpHolder.opId}".`);
          }
          assertBreakAuthorized(curOpHolder, appName, envCtx, allowRecoverOpId);
          try {
            normalizedFs.unlinkSync(opMutexPath);
          } catch (unlinkErr) {
            if (unlinkErr?.code !== 'ENOENT') {
              throw failDeploy('DEPLOY_LOCK_TAKEOVER_FAILED', `Failed to remove dead operation mutex ${opMutexPath}: ${unlinkErr?.code || unlinkErr?.message}`);
            }
          }
        }
        try {
          normalizedFs.writeFileSync(opMutexPath, opPayload, { flag: 'wx', mode: 0o600 });
        } catch (retryMutexErr) {
          if (retryMutexErr?.code === 'EEXIST') {
            throw failDeploy('DEPLOY_LOCK_BREAK_CONTENTION', `Operation mutex ${opMutexPath} was re-acquired concurrently.`);
          }
          throw retryMutexErr;
        }
      } catch (err) {
        recoverErr = err;
      } finally {
        recoverCleanup = removeOwnedFile(opRecoverPath, 'opId', opToken, normalizedFs);
      }

      if (recoverErr) throw recoverErr;
      if (!recoverCleanup.released && recoverCleanup.reason !== 'missing') {
        removeOwnedFile(opMutexPath, 'opId', opToken, normalizedFs);
        throw failDeploy('DEPLOY_LOCK_CLEANUP_FAILED', `Failed cleaning recovery mutex ${opRecoverPath}: ${recoverCleanup.error || recoverCleanup.reason}`);
      }
    }

    return () => removeOwnedFile(opMutexPath, 'opId', opToken, normalizedFs);
  };

  try {
    normalizedFs.writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;

    const initialRaw = assertNotSymlinkAndRead(
      lockPath,
      normalizedFs,
      'DEPLOY_LOCK_INVALID_METADATA',
      'DEPLOY_LOCK_HELD'
    );
    if (initialRaw === null) {
      // Lock disappeared concurrently between initial EEXIST and read; attempt single atomic acquire.
      tryCreate();
    } else {
      const initialParsed = inspectLockRecord(initialRaw, appName, {
        idKey: 'lockId',
        filePath: lockPath,
        codeOnInvalid: 'DEPLOY_LOCK_INVALID_METADATA'
      });

      if (!breakStaleLock) {
        throw failDeploy(
          'DEPLOY_LOCK_HELD',
          `Another deploy/rollback holds lock ${lockPath} (lockId=${initialParsed.holder.lockId}, host=${initialParsed.holder.host}, pid=${initialParsed.holder.pid}, runner=${initialParsed.holder.runner}, startedAt=${initialParsed.holder.startedAt}). ${PROCESS_LOCAL_LOCK_LIMITATION}`,
          { lockPath, holder: initialParsed.holder }
        );
      }

      assertBreakAuthorized(initialParsed.holder, appName, envCtx, confirmRemoteLockDead);
      hooks?.onAfterInitialRead?.(initialParsed.holder, { lockPath, opMutexPath });

      const releaseOpMutex = acquireOpMutex('break', recoverOpLock);
      let breakErr = null;
      let opCleanup = null;

      try {
        hooks?.onBreakMutexAcquired?.({ lockPath, opMutexPath, expectedLockId: initialParsed.holder.lockId });

        const currentRaw = assertNotSymlinkAndRead(lockPath, normalizedFs, 'DEPLOY_LOCK_INVALID_METADATA', null);
        if (currentRaw === null) {
          tryCreate();
        } else {
          const currentParsed = inspectLockRecord(currentRaw, appName, {
            idKey: 'lockId',
            filePath: lockPath,
            codeOnInvalid: 'DEPLOY_LOCK_INVALID_METADATA'
          });
          if (currentParsed.holder.lockId !== initialParsed.holder.lockId) {
            throw failDeploy(
              'DEPLOY_LOCK_CHANGED_DURING_BREAK',
              `Lock ${lockPath} changed from "${initialParsed.holder.lockId}" to "${currentParsed.holder.lockId}" during break; refusing to delete successor lock.`
            );
          }
          assertBreakAuthorized(currentParsed.holder, appName, envCtx, confirmRemoteLockDead);

          try {
            normalizedFs.unlinkSync(lockPath);
          } catch (unlinkErr) {
            if (unlinkErr?.code !== 'ENOENT') {
              throw failDeploy(
                'DEPLOY_LOCK_TAKEOVER_FAILED',
                `Failed removing dead lock ${lockPath}: ${unlinkErr?.code || unlinkErr?.message}`
              );
            }
          }

          tryCreate();
        }

        // Verify ownership token matches ours after creation.
        const verifyRaw = assertNotSymlinkAndRead(lockPath, normalizedFs, 'DEPLOY_LOCK_INVALID_METADATA', 'DEPLOY_LOCK_OWNERSHIP_LOST');
        const verifyCreated = inspectLockRecord(verifyRaw, appName, {
          idKey: 'lockId',
          filePath: lockPath,
          codeOnInvalid: 'DEPLOY_LOCK_OWNERSHIP_LOST'
        });
        if (verifyCreated.holder.lockId !== lockId) {
          throw failDeploy('DEPLOY_LOCK_OWNERSHIP_LOST', `Lock ${lockPath} ownership check failed after takeover.`);
        }
      } catch (e) {
        breakErr = e;
      } finally {
        opCleanup = releaseOpMutex();
      }

      if (breakErr) {
        throw breakErr;
      }
      if (!opCleanup.released && opCleanup.reason !== 'missing') {
        throw failDeploy(
          'DEPLOY_LOCK_CLEANUP_FAILED',
          `Acquired lock ${lockPath}, but failed cleaning operation mutex ${opMutexPath}: ${opCleanup.error || opCleanup.reason}`
        );
      }
    }
  }

  let released = false;
  const release = () => {
    if (released) return { released: false, reason: 'already_released', lockPath, lockId };

    let releaseOpMutex;
    try {
      releaseOpMutex = acquireOpMutex('release');
    } catch (mutexErr) {
      return {
        released: false,
        reason: 'op_mutex_held',
        errorCode: mutexErr?.code || 'DEPLOY_LOCK_BREAK_CONTENTION',
        lockPath,
        opMutexPath,
        lockId,
        error: mutexErr?.message || 'Operation mutex busy during release.'
      };
    }

    let opCleanup = null;
    try {
      let raw;
      try {
        const stat = normalizedFs.lstatSync(lockPath);
        if (stat.isSymbolicLink()) {
          return { released: false, reason: 'symlink_refused', lockPath, lockId };
        }
        raw = normalizedFs.readFileSync(lockPath, 'utf8');
      } catch (readErr) {
        if (readErr?.code === 'ENOENT') {
          released = true;
          return { released: false, reason: 'missing', lockPath, lockId };
        }
        return { released: false, reason: 'cleanup_failed', lockPath, lockId, error: readErr?.code || readErr?.message || 'read_error' };
      }

      let current;
      try {
        current = JSON.parse(raw);
      } catch {
        return { released: false, reason: 'corrupt_preserved', lockPath, lockId };
      }
      if (!current || typeof current !== 'object' || current.lockId !== lockId || current.pid !== pid || current.host !== hostname) {
        return {
          released: false,
          reason: 'ownership_mismatch',
          lockPath,
          lockId,
          observedLockId: current?.lockId ?? null
        };
      }

      hooks?.onBeforeReleaseUnlink?.({ lockPath, opMutexPath, lockId });

      // Direct unlink while holding opMutexPath after confirmed exact ownership;
      // if unlink fails (EACCES), lockPath remains untouched preserving exclusion.
      try {
        normalizedFs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code === 'ENOENT') {
          released = true;
          return { released: false, reason: 'missing', lockPath, lockId };
        }
        return {
          released: false,
          reason: 'cleanup_failed',
          lockPath,
          lockId,
          error: unlinkErr?.code || unlinkErr?.message || 'unlink_error'
        };
      }

      released = true;
      return { released: true, reason: 'released', lockPath, lockId };
    } finally {
      opCleanup = releaseOpMutex();
      if (opCleanup && !opCleanup.released && opCleanup.reason !== 'missing') {
        // Surfacing opMutex cleanup failures below if release otherwise succeeded.
        release.lastOpCleanupError = opCleanup;
      }
    }
  };

  const checkedRelease = () => {
    const out = release();
    if (out.released && release.lastOpCleanupError) {
      const errInfo = release.lastOpCleanupError;
      delete release.lastOpCleanupError;
      return {
        released: false,
        reason: 'op_mutex_cleanup_failed',
        lockPath,
        opMutexPath,
        lockId,
        error: errInfo.error || errInfo.reason
      };
    }
    return out;
  };

  return { lockPath, opMutexPath, lockId, payload: payloadObj, release: checkedRelease };
}

async function probeEndpoint(url, fetchImpl, timeoutMs = 4000, interruptSignal = null) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = interruptSignal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([timeoutSignal, interruptSignal])
    : timeoutSignal;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal
    });
    const body = await res.json().catch(() => null);
    return { reachable: true, status: res.status, body };
  } catch (err) {
    return { reachable: false, status: null, body: null, error: err?.message || 'network_error' };
  }
}

function abortableSleep(ms, signal, baseSleep) {
  if (!signal) return baseSleep(ms);
  if (signal.aborted) return Promise.reject(failDeploy('DEPLOY_INTERRUPTED', `Deployment interrupted by ${signal.reason || 'signal'}.`));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(failDeploy('DEPLOY_INTERRUPTED', `Deployment interrupted by ${signal.reason || 'signal'}.`));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(baseSleep(ms)).then(() => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) reject(failDeploy('DEPLOY_INTERRUPTED', `Deployment interrupted by ${signal.reason || 'signal'}.`));
      else resolve();
    }, err => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
  });
}

/**
 * Execute the strict 10-step stop-old-before-start-new Fly deployment (or rollback) workflow.
 */
export async function runSingleInstanceDeploy(options, deps = {}) {
  const opts = { ...options };
  opts.config = resolveFlyConfigPath(opts.config);
  const runCommand = deps.runCommand ?? defaultRunCommandAsync;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const rawSleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  const readFileSync = deps.readFileSync ?? (p => fs.readFileSync(p, 'utf8'));
  const now = deps.now ?? (() => Date.now());
  const signalTarget = deps.signalTarget === undefined ? process : deps.signalTarget;

  if (typeof fetchImpl !== 'function') {
    throw failDeploy('DEPLOY_ENV_INVALID', 'fetch implementation is required.');
  }

  // Validate target image BEFORE acquiring lockfile so bad inputs never acquire/leak locks.
  let targetImage = opts.rollback ? validateRegistryImageRef(opts.image, opts.app) : '';
  let expectedDigest = opts.rollback ? parseRegistryImageRef(targetImage, opts.app).digest : null;

  const buildContextDir = path.dirname(opts.config);
  const configBasename = path.basename(opts.config);
  const tomlParsed = assertSafeFlyTomlConfig(readFileSync(opts.config), opts.region, opts.app);
  if (!opts.rollback) {
    assertBuildContextValid(buildContextDir, tomlParsed, readFileSync);
  }

  const lockHandle = acquireDeployLock(opts.lockDir || os.tmpdir(), opts.app, {
    breakStaleLock: Boolean(opts.breakStaleLock),
    confirmRemoteLockDead: opts.confirmRemoteLockDead || '',
    recoverOpLock: opts.recoverOpLock || '',
    hostname: deps.hostname,
    runnerId: deps.runnerId,
    pid: deps.pid,
    platform: deps.platform,
    pidNamespaceId: deps.pidNamespaceId,
    inContainer: deps.inContainer,
    now,
    pidAlive: deps.pidAlive ?? isLocalPidAlive,
    lockId: deps.lockId,
    fsOps: deps.lockFsOps ?? fs,
    hooks: deps.lockHooks ?? null
  });
  const auditTrail = [];

  const interruptController = new AbortController();
  let interruptedSignal = null;
  const onInterrupt = sig => {
    if (!interruptedSignal) {
      interruptedSignal = sig;
      interruptController.abort(sig);
    }
  };
  const sigintHandler = () => onInterrupt('SIGINT');
  const sigtermHandler = () => onInterrupt('SIGTERM');
  if (signalTarget && typeof signalTarget.on === 'function' && typeof signalTarget.off === 'function') {
    signalTarget.on('SIGINT', sigintHandler);
    signalTarget.on('SIGTERM', sigtermHandler);
  }

  const assertNotInterrupted = () => {
    if (interruptedSignal) {
      throw failDeploy('DEPLOY_INTERRUPTED', `Deployment interrupted by ${interruptedSignal}.`, { signal: interruptedSignal });
    }
  };

  const execFly = async (stepName, args, cwd = buildContextDir) => {
    assertNotInterrupted();
    auditTrail.push({ step: stepName, cwd, args: [...args] });
    const res = await runCommand(opts.flyBin, args, { cwd, signal: interruptController.signal });
    if (res?.signal && ['SIGINT', 'SIGTERM'].includes(res.signal) && !interruptedSignal) {
      onInterrupt(res.signal);
    }
    assertNotInterrupted();
    if (res?.error || res?.status !== 0 || res?.signal) {
      throw failDeploy(
        'FLY_COMMAND_FAILED',
        `Command failed at ${stepName}: ${opts.flyBin} ${args.join(' ')} (exit ${res?.status ?? 'null'}, signal ${res?.signal || 'none'})`,
        { step: stepName, status: res?.status ?? 1, signal: res?.signal || null, stderr: String(res?.stderr || '').slice(0, 400) }
      );
    }
    return res;
  };

  let targetMachineId = null;
  let primaryError = null;
  let receipt = null;
  let releaseReceipt = null;

  try {
    // Steps 1 & 2: Inspect existing app & Machine inventory BEFORE building or pushing images so missing apps,
    // unapproved 0-Machine bootstraps, >1 Machine states, or drifted configs abort with zero registry writes.
    const initialListRes = await execFly('inspect-inventory-before', ['machine', 'list', '-a', opts.app, '--json']);
    const initialMachines = inspectMachineInventory(initialListRes.stdout, { expectedRegion: opts.region });
    const healthUrl = opts.readyUrl.replace(/\/api\/ready$/, '/api/health');

    if (initialMachines.length === 0) {
      if (!opts.allowBootstrap) {
        throw failDeploy(
          'NO_EXISTING_MACHINE',
          `App ${opts.app} has 0 Machines; pass --allow-bootstrap only for intentional initial provisioning (never auto-creates apps).`
        );
      }
      // Confirm zero active/draining instance answers on target URL before building or bootstrapping.
      const preBootReady = await probeEndpoint(opts.readyUrl, fetchImpl, 3000, interruptController.signal);
      const preBootHealth = await probeEndpoint(healthUrl, fetchImpl, 3000, interruptController.signal);
      if (preBootReady.status === 200 || preBootHealth.status === 200) {
        throw failDeploy('OLD_INSTANCE_STILL_SERVING', `Target ${opts.readyUrl} still returned 200 despite 0 Machines.`);
      }
    } else {
      targetMachineId = initialMachines[0].id;
      // Check existing Machine config parity before building/stopping unless operator explicitly requests TOML config sync.
      if (!opts.applyTomlConfig) {
        assertMachineMatchesFlyToml(initialMachines[0], tomlParsed, { expectedRegion: opts.region, appName: opts.app });
      }
    }

    // Step 3: Build locally (--local-only avoids remote builder Machines/volumes) and push immutable image.
    // Remaining cost note: `--push` uploads compressed OCI layers to `registry.fly.io/<app>`.
    if (!opts.rollback) {
      const label = opts.imageLabel || `step20a-${Date.now()}`;
      const buildRes = await execFly('build-only-push', [
        'deploy',
        '.',
        '-c', configBasename,
        '-a', opts.app,
        '--build-only',
        '--push',
        '--local-only',
        '--image-label', label
      ], buildContextDir);
      const published = extractPublishedImageInfo(`${buildRes.stdout}\n${buildRes.stderr}`, opts.app, label);
      targetImage = published.raw;
      expectedDigest = published.digest;

      // Re-verify single-Machine inventory did not drift externally during the local Docker build.
      const postBuildListRes = await execFly('verify-inventory-after-build', ['machine', 'list', '-a', opts.app, '--json']);
      const postBuildMachines = inspectMachineInventory(postBuildListRes.stdout, { expectedRegion: opts.region });
      if (initialMachines.length === 0) {
        if (postBuildMachines.length !== 0) {
          throw failDeploy(
            'MACHINE_COUNT_VIOLATION',
            `Inventory changed during build: expected 0 Machines for bootstrap, found ${postBuildMachines.length}.`
          );
        }
      } else if (postBuildMachines.length !== 1 || postBuildMachines[0].id !== targetMachineId) {
        throw failDeploy(
          'MACHINE_COUNT_VIOLATION',
          `Inventory changed during build: expected single Machine ${targetMachineId}, found ${postBuildMachines.length}.`
        );
      }
    } else {
      auditTrail.push({ step: 'rollback-image-validated', image: targetImage, digest: expectedDigest });
    }

    if (initialMachines.length === 1) {
      const current = initialMachines[0];

      // Step 4: Gracefully stop existing Machine if running using explicit duration string (e.g. "30s").
      if (current.state !== 'stopped') {
        await execFly('stop-old-machine', [
          'machine', 'stop', targetMachineId,
          '-a', opts.app,
          '--wait-timeout', `${opts.stopTimeoutSec}s`
        ]);
      }

      // Step 5: Wait until Machine reaches `stopped` and re-verify via fresh `machine list`.
      await execFly('wait-old-stopped', [
        'machine', 'wait', targetMachineId,
        '-a', opts.app,
        '--state', 'stopped',
        '--wait-timeout', opts.waitTimeout
      ]);
      const afterStopListRes = await execFly('verify-stopped-inventory', ['machine', 'list', '-a', opts.app, '--json']);
      const afterStop = inspectMachineInventory(afterStopListRes.stdout, {
        expectedRegion: opts.region,
        requiredState: 'stopped'
      });
      if (afterStop.length !== 1 || afterStop[0].id !== targetMachineId) {
        throw failDeploy('STOP_VERIFICATION_FAILED', `Expected single stopped Machine ${targetMachineId}.`);
      }

      // Step 6: Verify no old backend instance still answers 200 on /api/ready or /api/health (even DRAINING).
      let oldInactiveConfirmed = false;
      for (let attempt = 0; attempt < opts.oldCheckAttempts; attempt++) {
        assertNotInterrupted();
        const readyProbe = await probeEndpoint(opts.readyUrl, fetchImpl, 3000, interruptController.signal);
        const healthProbe = await probeEndpoint(healthUrl, fetchImpl, 3000, interruptController.signal);
        assertNotInterrupted();
        auditTrail.push({
          step: 'verify-old-not-serving',
          attempt: attempt + 1,
          readyStatus: readyProbe.status,
          healthStatus: healthProbe.status
        });
        if (readyProbe.status !== 200 && healthProbe.status !== 200) {
          oldInactiveConfirmed = true;
          break;
        }
        if (attempt + 1 < opts.oldCheckAttempts) {
          await abortableSleep(opts.oldCheckIntervalMs, interruptController.signal, rawSleep);
        }
      }
      if (!oldInactiveConfirmed) {
        throw failDeploy(
          'OLD_INSTANCE_STILL_SERVING',
          `An active/draining instance on ${opts.readyUrl} still returned HTTP 200 after stopping ${targetMachineId}. Refusing replacement start.`
        );
      }

      // Step 7: Apply updated image (and optional TOML config while stopped and verified 0 running), then start.
      if (opts.applyTomlConfig) {
        await execFly('apply-toml-config-single-machine', [
          'deploy',
          '.',
          '-c', configBasename,
          '-a', opts.app,
          '--image', targetImage,
          '--ha=false',
          '--strategy', 'immediate',
          '--yes'
        ], buildContextDir);
        // Immediately verify single-Machine inventory before waiting/polling readiness.
        const postApplyListRes = await execFly('verify-post-apply-inventory', ['machine', 'list', '-a', opts.app, '--json']);
        const postApply = inspectMachineInventory(postApplyListRes.stdout, { expectedRegion: opts.region });
        if (postApply.length !== 1 || postApply[0].id !== targetMachineId) {
          throw failDeploy(
            'MACHINE_COUNT_VIOLATION',
            `Expected single Machine ${targetMachineId} after TOML sync, found ${postApply.length}.`
          );
        }
      } else {
        await execFly('update-stopped-machine', [
          'machine', 'update', targetMachineId,
          '-a', opts.app,
          '--image', targetImage,
          '--skip-start',
          '--yes'
        ]);
        const preStartListRes = await execFly('verify-prestart-inventory', ['machine', 'list', '-a', opts.app, '--json']);
        const preStart = inspectMachineInventory(preStartListRes.stdout, {
          expectedRegion: opts.region,
          requiredState: 'stopped'
        });
        if (preStart.length !== 1 || preStart[0].id !== targetMachineId) {
          throw failDeploy('PRESTART_INVENTORY_FAILED', 'Single Machine state unexpectedly changed before start.');
        }
        await execFly('start-replacement-machine', ['machine', 'start', targetMachineId, '-a', opts.app]);
      }
    } else {
      // Re-verify no active/draining instance answers on target URL immediately before bootstrapping.
      const preBootReady = await probeEndpoint(opts.readyUrl, fetchImpl, 3000, interruptController.signal);
      const preBootHealth = await probeEndpoint(healthUrl, fetchImpl, 3000, interruptController.signal);
      if (preBootReady.status === 200 || preBootHealth.status === 200) {
        throw failDeploy('OLD_INSTANCE_STILL_SERVING', `Target ${opts.readyUrl} still returned 200 despite 0 Machines.`);
      }
      // Explicit initial bootstrap (`count === 0` + pre-existing app + `--allow-bootstrap` only).
      await execFly('bootstrap-single-machine', [
        'deploy',
        '.',
        '-c', configBasename,
        '-a', opts.app,
        '--image', targetImage,
        '--ha=false',
        '--strategy', 'immediate',
        '--yes'
      ], buildContextDir);
      const bootListRes = await execFly('inspect-bootstrapped-inventory', ['machine', 'list', '-a', opts.app, '--json']);
      const booted = inspectMachineInventory(bootListRes.stdout, { expectedRegion: opts.region });
      if (booted.length !== 1) {
        throw failDeploy('MACHINE_COUNT_VIOLATION', `Bootstrap resulted in ${booted.length} Machines; expected 1.`);
      }
      targetMachineId = booted[0].id;
    }

    // Step 8: Require Machine to reach `started` explicitly (fails fast if container immediately stops/crashes).
    await execFly('wait-replacement-started', [
      'machine', 'wait', targetMachineId,
      '-a', opts.app,
      '--state', 'started',
      '--wait-timeout', opts.waitTimeout
    ]);

    // Step 9: Independently poll `/api/ready` until HTTP 200 `{ ok: true, ready: true }`.
    const deadline = now() + opts.readyPollTimeoutMs;
    let readyConfirmed = false;
    let lastReadyProbe = null;
    while (true) {
      assertNotInterrupted();
      lastReadyProbe = await probeEndpoint(opts.readyUrl, fetchImpl, 4000, interruptController.signal);
      assertNotInterrupted();
      auditTrail.push({
        step: 'poll-api-ready',
        status: lastReadyProbe.status,
        readyStatus: lastReadyProbe.body?.status ?? null
      });
      if (
        lastReadyProbe.status === 200
        && lastReadyProbe.body?.ok === true
        && lastReadyProbe.body?.ready === true
        && ['READY', 'DISABLED'].includes(lastReadyProbe.body?.status)
      ) {
        readyConfirmed = true;
        break;
      }
      if (now() >= deadline) break;
      await abortableSleep(opts.readyPollIntervalMs, interruptController.signal, rawSleep);
    }
    if (!readyConfirmed) {
      throw failDeploy(
        'REPLACEMENT_NOT_READY',
        `Replacement Machine ${targetMachineId} did not pass GET ${opts.readyUrl} within ${opts.readyPollTimeoutMs}ms.`,
        { lastReadyProbe, rollbackHint: `node backend/scripts/deploy-fly-single.mjs --rollback --app ${opts.app} --image <PREV_IMAGE_REF> --ready-url ${opts.readyUrl}` }
      );
    }

    // Step 10: Verify strictly 1 `started` Machine matching region, image/digest, and fly.toml config.
    const finalListRes = await execFly('verify-final-inventory', ['machine', 'list', '-a', opts.app, '--json']);
    const finalMachines = inspectMachineInventory(finalListRes.stdout, {
      expectedRegion: opts.region,
      requiredState: 'started'
    });
    if (finalMachines.length !== 1 || finalMachines[0].id !== targetMachineId) {
      throw failDeploy('FINAL_INVENTORY_INVALID', 'Final verification failed: expected strictly 1 started Machine.');
    }
    const verifiedImage = assertMachineMatchesImage(finalMachines[0], targetImage, opts.app, expectedDigest);
    assertMachineMatchesFlyToml(finalMachines[0], tomlParsed, {
      expectedRegion: opts.region,
      appName: opts.app,
      expectedImage: targetImage,
      expectedDigest
    });

    receipt = {
      ok: true,
      mode: opts.rollback ? 'rollback' : 'deploy',
      app: opts.app,
      region: opts.region,
      machineId: targetMachineId,
      image: targetImage,
      verifiedImage,
      readyStatus: lastReadyProbe.body.status,
      machineCount: 1,
      auditTrail
    };
  } catch (err) {
    primaryError = err;
  } finally {
    if (signalTarget && typeof signalTarget.off === 'function') {
      signalTarget.off('SIGINT', sigintHandler);
      signalTarget.off('SIGTERM', sigtermHandler);
    }
    releaseReceipt = lockHandle.release();
  }

  if (primaryError) {
    if (releaseReceipt && !releaseReceipt.released && releaseReceipt.reason !== 'already_released') {
      primaryError.lockRelease = releaseReceipt;
    }
    throw primaryError;
  }

  if (!releaseReceipt?.released) {
    if (releaseReceipt?.reason === 'ownership_mismatch' || releaseReceipt?.reason === 'corrupt_preserved' || releaseReceipt?.reason === 'symlink_refused') {
      throw failDeploy(
        'DEPLOY_LOCK_OWNERSHIP_LOST',
        `Deployment finished, but lockfile ${lockHandle.lockPath} ownership was lost (${releaseReceipt.reason}); foreign lock left untouched.`,
        { lockRelease: releaseReceipt }
      );
    }
    if (releaseReceipt?.reason !== 'already_released') {
      throw failDeploy(
        'DEPLOY_LOCK_CLEANUP_FAILED',
        `Deployment finished, but releasing lockfile ${lockHandle.lockPath} failed (${releaseReceipt?.reason}: ${releaseReceipt?.error || 'unknown'}).`,
        { lockRelease: releaseReceipt }
      );
    }
  }

  return receipt;
}

const isDirectExecution = process.argv[1]
  && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectExecution) {
  try {
    const parsed = parseDeployArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(`Usage: node backend/scripts/deploy-fly-single.mjs --app <app> --ready-url https://<host>/api/ready [--config <fly.toml>] [--region sin] [--rollback --image <ref>] [--apply-toml-config] [--allow-bootstrap] [--break-stale-lock [--recover-op-lock <opId>]]\nNote: ${PROCESS_LOCAL_LOCK_LIMITATION}`);
      process.exit(0);
    }
    const receipt = await runSingleInstanceDeploy(parsed);
    console.log(JSON.stringify(receipt, null, 2));
  } catch (err) {
    console.error(JSON.stringify({
      ok: false,
      errorCode: err?.code || 'DEPLOY_FAILED',
      message: err?.message || 'Deployment failed.'
    }));
    process.exit(1);
  }
}
