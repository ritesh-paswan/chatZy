import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const DEFAULT_BACKEND_DIRECTORY = fileURLToPath(new URL('..', import.meta.url));
const DB_KEYS = Object.freeze(['HOST', 'PORT', 'USER', 'PASSWORD', 'NAME', 'SSL']);
const REQUIRED_DB_KEYS = Object.freeze(['HOST', 'USER', 'PASSWORD', 'NAME', 'SSL']);
const PLACEHOLDER_PATTERN = /^(?:your-|replace-|changeme|placeholder|<)/i;
const FORBIDDEN_HOST_NAMES = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);
const APPROVED_TARGET_PROOFS = new WeakMap();
const SHARED_STARTER_GATEWAY_HOST_PATTERN =
  /^gateway\d+\.[a-z0-9-]+\.prod\.(?:aws|gcp|alicloud)\.tidbcloud\.com$/i;
const TENANT_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{6,30}[A-Za-z0-9]$/;
const TENANT_ACCOUNT_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
const PROTECTED_FILE_NAMES = Object.freeze([
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
  '.env.staging',
  '.env.test'
]);

/**
 * Error raised when isolated test database configuration is missing, conflicting,
 * unverified, or overlaps with protected development/production configuration.
 * Never embeds credentials, hosts, passwords, or raw env contents.
 */
export class TestDbEnvError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TestDbEnvError';
    this.code = code;
    this.status = 500;
  }
}

function fail(code, message) {
  throw new TestDbEnvError(code, message);
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeHost(value) {
  return trimmed(value).toLowerCase().replace(/\.$/, '');
}

function normalizeTarget(value) {
  return trimmed(value).toLowerCase().replace(/\/+$/, '');
}

function isPlaceholder(value) {
  return PLACEHOLDER_PATTERN.test(trimmed(value));
}

function parseTenantQualifiedUser(value) {
  const raw = trimmed(value);
  if (!raw || /\s/.test(raw) || isPlaceholder(raw)) return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [prefix, account] = parts;
  if (!TENANT_PREFIX_PATTERN.test(prefix) || !TENANT_ACCOUNT_PATTERN.test(account)) {
    return null;
  }
  return { prefix, account };
}

function hasPathLikeDotenvName(filePath) {
  return /^\.env(?:\.|$)/i.test(path.basename(filePath));
}

function normalizeComparablePath(targetPath, realpathSync) {
  const resolved = path.resolve(targetPath);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isInsideDirectory(candidatePath, directoryPath, realpathSync) {
  const candidate = normalizeComparablePath(candidatePath, realpathSync);
  const root = normalizeComparablePath(directoryPath, realpathSync);
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function collectProtectedEnvData({ backendDirectory, existsSync, readFileSync, protectedFiles }) {
  const hosts = new Set();
  const users = new Set();
  const passwords = new Set();
  const hostTenantPrefixes = new Map();
  let protectedFileCount = 0;

  const inspectParsed = parsed => {
    const host = normalizeHost(parsed.DB_HOST);
    const user = trimmed(parsed.DB_USER);
    const parsedUser = parseTenantQualifiedUser(user);
    if (host && !isPlaceholder(host) && !FORBIDDEN_HOST_NAMES.has(host) && !host.endsWith('.invalid')) {
      hosts.add(host);
      if (!hostTenantPrefixes.has(host)) hostTenantPrefixes.set(host, []);
      hostTenantPrefixes.get(host).push(parsedUser?.prefix ?? null);
    }
    if (user && !isPlaceholder(user)) {
      users.add(user);
    }
    const password = trimmed(parsed.DB_PASSWORD);
    if (password && !isPlaceholder(password)) {
      passwords.add(password);
    }
  };

  if (Array.isArray(protectedFiles)) {
    for (const entry of protectedFiles) {
      if (!entry?.content) continue;
      protectedFileCount++;
      inspectParsed(dotenv.parse(entry.content));
    }
    return { hosts, users, passwords, hostTenantPrefixes, protectedFileCount };
  }

  const repoRoot = path.dirname(backendDirectory);
  const dirs = [backendDirectory, repoRoot];
  const seen = new Set();
  for (const dir of dirs) {
    for (const fileName of PROTECTED_FILE_NAMES) {
      const candidate = path.resolve(dir, fileName);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (!existsSync(candidate)) continue;
      protectedFileCount++;
      inspectParsed(dotenv.parse(readFileSync(candidate, 'utf8')));
    }
  }
  return { hosts, users, passwords, hostTenantPrefixes, protectedFileCount };
}

function validateSafetyFlags(sourceEnv, allowProductionHttpServer, compareEnv = null) {
  const mmValue = trimmed(sourceEnv.MATCHMAKING_ENABLED);
  if (mmValue === 'true') {
    fail('TEST_DB_MATCHMAKING_ENABLED_FORBIDDEN', 'MATCHMAKING_ENABLED=true is not permitted during configuration validation.');
  }
  if (mmValue && mmValue !== 'false') {
    fail('TEST_DB_MATCHMAKING_ENABLED_FORBIDDEN', 'Invalid MATCHMAKING_ENABLED value in test configuration.');
  }
  if (compareEnv) {
    const outerMm = trimmed(compareEnv.MATCHMAKING_ENABLED);
    if (mmValue && outerMm && mmValue !== outerMm) {
      fail('TEST_DB_CONFIG_CONFLICT', 'Conflicting MATCHMAKING_ENABLED settings in test environment and env file.');
    }
  }

  const rawNodeEnv = trimmed(sourceEnv.NODE_ENV);
  if (rawNodeEnv) {
    if (!['development', 'test', 'production'].includes(rawNodeEnv)) {
      fail('TEST_DB_NODE_ENV_INVALID', 'Unsupported NODE_ENV.');
    }
    if (rawNodeEnv === 'production' && !allowProductionHttpServer) {
      fail('TEST_DB_PRODUCTION_FORBIDDEN', 'Live database tests and preflights must not execute under NODE_ENV=production.');
    }
    if (compareEnv) {
      const outerNodeEnv = trimmed(compareEnv.NODE_ENV);
      if (outerNodeEnv && outerNodeEnv !== rawNodeEnv) {
        fail('TEST_DB_CONFIG_CONFLICT', 'Conflicting NODE_ENV settings in test environment and env file.');
      }
    }
  }
}

function resolveEnvFileConfig(env, { backendDirectory, existsSync, readFileSync, realpathSync }) {
  const testEnvFile = trimmed(env.CHATZY_TEST_ENV_FILE);
  const dotenvPath = trimmed(env.DOTENV_CONFIG_PATH);

  if (testEnvFile && dotenvPath) {
    const a = normalizeComparablePath(testEnvFile, realpathSync);
    const b = normalizeComparablePath(dotenvPath, realpathSync);
    if (a !== b) fail('TEST_DB_CONFIG_CONFLICT', 'Conflicting test env file variables configured.');
  }

  const rawFile = testEnvFile || dotenvPath;
  if (!rawFile) return null;

  const repoRoot = path.dirname(backendDirectory);
  if (hasPathLikeDotenvName(rawFile) || isInsideDirectory(rawFile, backendDirectory, realpathSync) || isInsideDirectory(rawFile, repoRoot, realpathSync)) {
    fail('TEST_DB_DOTENV_FORBIDDEN', 'Refusing to load repository or dot-prefixed .env files as isolated test database configuration.');
  }

  for (const key of DB_KEYS) {
    if (trimmed(env['DB_' + key]) || trimmed(env['CHATZY_TEST_DB_' + key])) {
      fail('TEST_DB_CONFIG_CONFLICT', 'Do not mix inline database env variables with an explicit test env file.');
    }
  }

  if (!existsSync(rawFile)) {
    fail('TEST_DB_ENV_MISSING', 'Explicit test database environment file could not be read.');
  }

  const parsed = dotenv.parse(readFileSync(rawFile, 'utf8'));
  if (/dotenv/i.test(trimmed(parsed.NODE_OPTIONS))) {
    fail('TEST_DB_DOTENV_FORBIDDEN', 'Dotenv preload options are forbidden in isolated test configuration.');
  }
  const fileTarget = trimmed(parsed.CHATZY_TEST_DB_TARGET);
  const envTarget = trimmed(env.CHATZY_TEST_DB_TARGET);
  if (fileTarget && envTarget && normalizeTarget(fileTarget) !== normalizeTarget(envTarget)) {
    fail('TEST_DB_CONFIG_CONFLICT', 'Test env file target conflicts with CHATZY_TEST_DB_TARGET.');
  }
  const filePrefix = trimmed(parsed.CHATZY_TEST_DB_TENANT_PREFIX);
  const envPrefix = trimmed(env.CHATZY_TEST_DB_TENANT_PREFIX);
  if (filePrefix && envPrefix && filePrefix !== envPrefix) {
    fail('TEST_DB_CONFIG_CONFLICT', 'Test env file tenant prefix conflicts with CHATZY_TEST_DB_TENANT_PREFIX.');
  }

  return parsed;
}

function readInlineValues(sourceEnv) {
  const values = {};
  let prefixedCount = 0;
  let unprefixedOnlyCount = 0;

  for (const key of DB_KEYS) {
    const pref = trimmed(sourceEnv['CHATZY_TEST_DB_' + key]);
    const raw = trimmed(sourceEnv['DB_' + key]);
    if (pref && raw) {
      const a = ['HOST', 'NAME', 'SSL'].includes(key) ? pref.toLowerCase() : pref;
      const b = ['HOST', 'NAME', 'SSL'].includes(key) ? raw.toLowerCase() : raw;
      if (a !== b) {
        fail('TEST_DB_CONFIG_CONFLICT', 'Conflicting prefixed and unprefixed test database settings detected.');
      }
    }
    if (pref) prefixedCount++;
    else if (raw) unprefixedOnlyCount++;
    values[key] = pref;
  }

  if (prefixedCount > 0 && unprefixedOnlyCount > 0) {
    fail('TEST_DB_CONFIG_AMBIGUOUS', 'Mixed partial CHATZY_TEST_DB_* and DB_* variables are not permitted.');
  }
  if (unprefixedOnlyCount > 0) {
    fail('TEST_DB_UNPREFIXED_FORBIDDEN', 'Unprefixed DB_* variables are forbidden for isolated test configuration; use CHATZY_TEST_DB_*.');
  }

  return {
    source: 'prefixed_env',
    values
  };
}

/**
 * Resolves and validates an explicitly selected disposable test database configuration.
 * Prevents repository `.env` files from supplying or overriding test DB credentials and
 * never embeds credentials or host secrets in errors.
 */
export function resolveIsolatedTestDbConfig({
  env = process.env,
  backendDirectory = DEFAULT_BACKEND_DIRECTORY,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  realpathSync = fs.realpathSync,
  protectedFiles,
  allowProductionHttpServer = false
} = {}) {
  if (/dotenv/i.test(trimmed(env.NODE_OPTIONS))) {
    fail('TEST_DB_DOTENV_FORBIDDEN', 'Dotenv preload options in NODE_OPTIONS are forbidden during isolated tests.');
  }
  validateSafetyFlags(env, allowProductionHttpServer);

  if (trimmed(env.CHATZY_DISPOSABLE_TEST_DB) !== '1') {
    fail('TEST_DB_DISPOSABLE_REQUIRED', 'Explicit disposable test database confirmation (CHATZY_DISPOSABLE_TEST_DB=1) is required.');
  }

  const targetRaw = trimmed(env.CHATZY_TEST_DB_TARGET);
  if (!targetRaw) {
    fail('TEST_DB_TARGET_REQUIRED', 'Explicit disposable test database target (CHATZY_TEST_DB_TARGET) is required.');
  }

  const fileEnv = resolveEnvFileConfig(env, { backendDirectory, existsSync, readFileSync, realpathSync });
  if (fileEnv) {
    validateSafetyFlags(fileEnv, allowProductionHttpServer, env);
  }
  const extracted = fileEnv
    ? { source: 'test_env_file', values: readInlineValues(fileEnv).values }
    : readInlineValues(env);
  const { source, values } = extracted;

  for (const key of REQUIRED_DB_KEYS) {
    if (!values[key]) {
      fail('TEST_DB_ENV_MISSING', 'Missing required explicit disposable test database configuration.');
    }
  }

  if (isPlaceholder(values.HOST) || isPlaceholder(values.USER) || isPlaceholder(values.PASSWORD)) {
    fail('TEST_DB_CREDENTIALS_PLACEHOLDER', 'Placeholder test database credentials are not permitted.');
  }

  const host = normalizeHost(values.HOST);
  if (!host || /\s/.test(host) || FORBIDDEN_HOST_NAMES.has(host) || FORBIDDEN_HOST_NAMES.has(host.replace(/^\[|\]$/g, '')) || /\.invalid$/i.test(host)) {
    fail('TEST_DB_HOST_INVALID', 'Disposable test database host must be a valid isolated remote host.');
  }

  const database = trimmed(values.NAME);
  if (database !== 'chatzy') {
    fail('TEST_DB_NAME_INVALID', 'Isolated test database name must be chatzy.');
  }

  const sslSetting = trimmed(values.SSL);
  if (sslSetting !== 'true') {
    fail('TEST_DB_TLS_REQUIRED', 'Isolated test database requires explicit TLS (SSL=true).');
  }

  const portText = values.PORT || '4000';
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail('TEST_DB_PORT_INVALID', 'Isolated test database port must be a valid TCP port.');
  }

  const protectedData = collectProtectedEnvData({ backendDirectory, existsSync, readFileSync, protectedFiles });
  const hostIsProtected = protectedData.hosts.has(host);
  const isSharedStarterGateway = SHARED_STARTER_GATEWAY_HOST_PATTERN.test(host);

  if (hostIsProtected && !isSharedStarterGateway) {
    fail('TEST_DB_PROTECTED_TARGET', 'Refusing to connect to the host configured in protected repository .env files.');
  }
  if (protectedData.users.has(values.USER) || protectedData.passwords.has(values.PASSWORD)) {
    fail('TEST_DB_PROTECTED_CREDENTIALS', 'Refusing to reuse credentials from protected repository .env files.');
  }

  const normalizedTarget = normalizeTarget(targetRaw);
  if (normalizedTarget !== host && normalizedTarget !== `${host}/${database}`) {
    fail('TEST_DB_TARGET_MISMATCH', 'Resolved disposable test database host does not match CHATZY_TEST_DB_TARGET.');
  }

  const envExpectedPrefix = trimmed(env.CHATZY_TEST_DB_TENANT_PREFIX);
  const fileExpectedPrefix = trimmed(fileEnv?.CHATZY_TEST_DB_TENANT_PREFIX);
  const expectedPrefix = envExpectedPrefix || fileExpectedPrefix;
  let confirmedTenantPrefix = null;

  if (hostIsProtected && isSharedStarterGateway && !envExpectedPrefix) {
    fail(
      'TEST_DB_TENANT_PREFIX_REQUIRED',
      'Explicit expected test-instance tenant prefix (CHATZY_TEST_DB_TENANT_PREFIX) is required for shared TiDB Cloud Starter gateways.'
    );
  }
  const activeExpectedPrefix = (hostIsProtected && isSharedStarterGateway) ? envExpectedPrefix : expectedPrefix;
  if (activeExpectedPrefix) {
    if (isPlaceholder(activeExpectedPrefix) || !TENANT_PREFIX_PATTERN.test(activeExpectedPrefix)) {
      fail('TEST_DB_TENANT_PREFIX_INVALID', 'Expected test-instance tenant prefix is malformed or uses a placeholder.');
    }
    const parsedTestUser = parseTenantQualifiedUser(values.USER);
    if (!parsedTestUser) {
      fail('TEST_DB_TENANT_PREFIX_INVALID', 'Test database user must include a valid <tenantPrefix>.<username>.');
    }
    if (parsedTestUser.prefix !== activeExpectedPrefix) {
      fail('TEST_DB_TENANT_PREFIX_MISMATCH', 'Test database user prefix does not match expected CHATZY_TEST_DB_TENANT_PREFIX.');
    }
    if (hostIsProtected && isSharedStarterGateway) {
      const protectedPrefixes = protectedData.hostTenantPrefixes.get(host) || [];
      if (
        protectedPrefixes.length === 0 ||
        protectedPrefixes.some(p => !p || p.toLowerCase() === activeExpectedPrefix.toLowerCase())
      ) {
        fail(
          'TEST_DB_PROTECTED_TARGET',
          'Refusing shared gateway connection because the protected instance tenant prefix is missing or matches the test prefix.'
        );
      }
    }
    confirmedTenantPrefix = parsedTestUser.prefix;
  }

  const ssl = Object.freeze({ minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true });
  const db = Object.freeze({
    host,
    port,
    user: values.USER,
    password: values.PASSWORD,
    database,
    ssl
  });

  // Distinct from independent external TiDB Cloud ownership checks: this proof binds
  // only process-local configuration isolation checked within the current Node process.
  const targetProof = Object.freeze({
    approved: true,
    disposableConfirmed: true,
    isolatedFromEnvFile: true,
    ownershipVerifiedExternally: false,
    authorizationScope: 'process_local_isolation_only',
    sharedGatewayMatched: hostIsProtected && isSharedStarterGateway,
    tenantPrefixConfirmed: Boolean(confirmedTenantPrefix),
    source,
    target: host,
    database,
    port,
    protectedHostsChecked: protectedData.hosts.size,
    protectedUsersChecked: protectedData.users.size
  });
  APPROVED_TARGET_PROOFS.set(
    targetProof,
    Object.freeze({
      host,
      port,
      user: values.USER,
      database,
      ssl,
      sharedGatewayMatched: hostIsProtected && isSharedStarterGateway,
      tenantPrefix: confirmedTenantPrefix
    })
  );

  function toChildDbEnv() {
    return {
      CHATZY_DISABLE_DOTENV: '1',
      CHATZY_DISPOSABLE_TEST_DB: '1',
      CHATZY_TEST_DB_TARGET: host,
      DB_HOST: host,
      DB_PORT: String(port),
      DB_USER: values.USER,
      DB_PASSWORD: values.PASSWORD,
      DB_NAME: database,
      DB_SSL: 'true'
    };
  }

  return Object.freeze({ db, targetProof, source, toChildDbEnv });
}

/**
 * Verifies an opaque process-local proof minted by `resolveIsolatedTestDbConfig()`
 * before any diagnostic precheck, locking probe, or fingerprint scan runs.
 * Does not independently assert cloud-account ownership; operator/Stage 1A verification
 * of external cloud isolation remains mandatory.
 */
export function assertApprovedDisposableTargetProof(targetProof, db = null) {
  const registered = targetProof && APPROVED_TARGET_PROOFS.get(targetProof);
  const validRegisteredSsl = Boolean(
    registered?.ssl &&
    typeof registered.ssl === 'object' &&
    registered.ssl.rejectUnauthorized === true &&
    registered.ssl.verifyIdentity === true &&
    ['TLSv1.2', 'TLSv1.3'].includes(String(registered.ssl.minVersion || '').trim())
  );
  if (
    !registered ||
    targetProof.approved !== true ||
    targetProof.disposableConfirmed !== true ||
    targetProof.isolatedFromEnvFile !== true ||
    targetProof.ownershipVerifiedExternally !== false ||
    targetProof.database !== 'chatzy' ||
    typeof targetProof.target !== 'string' ||
    !targetProof.target.trim() ||
    FORBIDDEN_HOST_NAMES.has(targetProof.target) ||
    /\.invalid$/i.test(targetProof.target) ||
    !registered.host ||
    registered.host !== targetProof.target ||
    !Number.isInteger(registered.port) ||
    registered.port !== targetProof.port ||
    typeof registered.user !== 'string' ||
    !registered.user.trim() ||
    registered.database !== 'chatzy' ||
    !validRegisteredSsl ||
    (registered.sharedGatewayMatched && (
      targetProof.sharedGatewayMatched !== true ||
      targetProof.tenantPrefixConfirmed !== true ||
      typeof registered.tenantPrefix !== 'string' ||
      !TENANT_PREFIX_PATTERN.test(registered.tenantPrefix)
    ))
  ) {
    fail('TEST_DB_TARGET_UNVERIFIED', 'Approved disposable test database target proof is required before scanning.');
  }
  if (db !== null && db !== undefined) {
    if (typeof db !== 'object') {
      fail('TEST_DB_TARGET_MISMATCH', 'Database connection config must match complete approved disposable target and TLS identity.');
    }
    const dbHost = normalizeHost(db.host || '');
    const validDbSsl = Boolean(
      db.ssl &&
      typeof db.ssl === 'object' &&
      db.ssl.rejectUnauthorized === true &&
      db.ssl.verifyIdentity === true &&
      ['TLSv1.2', 'TLSv1.3'].includes(String(db.ssl.minVersion || '').trim())
    );
    if (
      !dbHost ||
      dbHost !== registered.host ||
      typeof db.user !== 'string' ||
      !db.user ||
      db.user !== registered.user ||
      (registered.tenantPrefix && parseTenantQualifiedUser(db.user)?.prefix !== registered.tenantPrefix) ||
      db.database !== registered.database ||
      !Number.isInteger(db.port) ||
      db.port !== registered.port ||
      !validDbSsl
    ) {
      fail('TEST_DB_TARGET_MISMATCH', 'Database connection config does not match complete approved disposable target and TLS identity.');
    }
  }
  return targetProof;
}

/**
 * Strips potentially overriding DB / dotenv variables before applying an isolated
 * test database configuration for a spawned child process or process setup.
 */
export function buildSanitizedChildEnv(baseEnv, isolatedConfig, extraEnv = {}) {
  const next = { ...baseEnv };
  delete next.DOTENV_CONFIG_PATH;
  delete next.CHATZY_TEST_ENV_FILE;
  delete next.CHATZY_TEST_DB_TARGET;
  delete next.CHATZY_TEST_DB_TENANT_PREFIX;
  if (/dotenv/i.test(trimmed(next.NODE_OPTIONS))) {
    delete next.NODE_OPTIONS;
  }
  for (const key of DB_KEYS) {
    delete next['DB_' + key];
    delete next['CHATZY_TEST_DB_' + key];
  }
  return {
    ...next,
    ...isolatedConfig.toChildDbEnv(),
    ...extraEnv
  };
}

/**
 * Replaces overriding ambient variables in-place on a mutable environment map
 * (such as `process.env`) without retaining stale keys dropped by sanitization.
 */
export function applySanitizedProcessEnv(targetEnv, isolatedConfig, extraEnv = {}) {
  const next = buildSanitizedChildEnv(targetEnv, isolatedConfig, extraEnv);
  for (const key of Object.keys(targetEnv)) {
    if (!Object.hasOwn(next, key)) {
      delete targetEnv[key];
    }
  }
  Object.assign(targetEnv, next);
  return targetEnv;
}

/**
 * Computes an in-memory SHA-256 digest of a protected env file solely to detect
 * unintended file mutations during test cleanup without retaining secrets.
 */
export function envFileSnapshotHash(filePath, { existsSync = fs.existsSync, readFileSync = fs.readFileSync } = {}) {
  if (!existsSync(filePath)) return null;
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

const ALLOWED_DB_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'FoundationError',
  'TestDbEnvError'
]);
const SAFE_DB_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const SAFE_SQL_STATE_PATTERN = /^[0-9A-Z]{5}$/;

function extractSingleErrorCode(error, { allowJsErrorName = false } = {}) {
  if (!error || typeof error !== 'object') return null;
  if (typeof error.code === 'string' && SAFE_DB_ERROR_CODE_PATTERN.test(error.code)) {
    return error.code;
  }
  if (Number.isInteger(error.code)) {
    if (error.code > 0 && error.code <= 65535) return `MYSQL_ERRNO_${error.code}`;
    if (error.code === 0) return 'MYSQL_PROTOCOL_ERROR';
  }
  if (Number.isInteger(error.errno)) {
    if (error.errno > 0 && error.errno <= 65535) return `MYSQL_ERRNO_${error.errno}`;
    if (error.errno < 0 && error.errno >= -65535) return `SYSTEM_ERRNO_${Math.abs(error.errno)}`;
  }
  if (
    allowJsErrorName &&
    typeof error.name === 'string' &&
    ALLOWED_DB_ERROR_NAMES.has(error.name) &&
    error.name !== 'Error'
  ) {
    return `JS_${error.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}`.slice(0, 64);
  }
  return null;
}

function extractBoundedErrno(error) {
  if (!error || typeof error !== 'object') return null;
  if (Number.isInteger(error.errno) && error.errno >= -65535 && error.errno <= 65535) {
    return error.errno;
  }
  if (Number.isInteger(error.code) && error.code >= 0 && error.code <= 65535) {
    return error.code;
  }
  return null;
}

/**
 * Clones an immutable `db` configuration (and nested `ssl` options) so `mysql2`
 * `ConnectionConfig` can normalize `ssl.rejectUnauthorized` without mutating or
 * crashing with `TypeError` on `Object.freeze(isolated.db.ssl)`.
 */
export function toMysqlConnectionOptions(db, extra = {}) {
  const base = db && typeof db === 'object' ? { ...db } : {};
  const extraOpts = extra && typeof extra === 'object' ? { ...extra } : {};
  const sslSource = extraOpts.ssl !== undefined ? extraOpts.ssl : base.ssl;
  if (sslSource && typeof sslSource === 'object') {
    base.ssl = { ...sslSource };
    delete extraOpts.ssl;
  }
  return { ...base, ...extraOpts };
}

/**
 * Extracts strictly bounded, non-secret diagnostic fields from driver, TLS, or
 * JS exceptions (including unmapped TiDB/MySQL errnos, integer packet codes,
 * Node `AggregateError`, `cause` chains, and allowlisted built-in JS errors).
 * Never surfaces messages, SQL text, hostnames, usernames, or credentials.
 */
export function classifyDbError(error) {
  if (!error || typeof error !== 'object') {
    return { errorCode: 'UNEXPECTED_ERROR', errorName: null, errno: null, sqlState: null, subErrorCodes: [] };
  }

  const errorName = typeof error.name === 'string' && ALLOWED_DB_ERROR_NAMES.has(error.name)
    ? error.name
    : null;
  let errno = extractBoundedErrno(error);
  let sqlState = typeof error.sqlState === 'string' && SAFE_SQL_STATE_PATTERN.test(error.sqlState)
    ? error.sqlState
    : null;

  const subErrorCodes = [];
  if (Array.isArray(error.errors)) {
    const seenSub = new Set();
    for (const item of error.errors.slice(0, 16)) {
      const code = extractSingleErrorCode(item, { allowJsErrorName: true }) ||
        extractSingleErrorCode(item?.cause, { allowJsErrorName: true });
      if (code && !seenSub.has(code)) {
        seenSub.add(code);
        subErrorCodes.push(code);
        if (subErrorCodes.length >= 8) break;
      }
    }
  }

  let errorCode = extractSingleErrorCode(error, { allowJsErrorName: false });
  if (!errorCode && subErrorCodes.length > 0) {
    errorCode = `AGGREGATE_${subErrorCodes[0]}`.slice(0, 64);
  }

  if (!errorCode || errno === null || sqlState === null) {
    const visited = new Set([error]);
    let current = error.cause;
    for (let depth = 0; depth < 4 && current && typeof current === 'object' && !visited.has(current); depth++) {
      visited.add(current);
      if (!errorCode) errorCode = extractSingleErrorCode(current, { allowJsErrorName: false });
      if (errno === null) errno = extractBoundedErrno(current);
      if (sqlState === null && typeof current.sqlState === 'string' && SAFE_SQL_STATE_PATTERN.test(current.sqlState)) {
        sqlState = current.sqlState;
      }
      current = current.cause;
    }
  }

  if (!errorCode) {
    errorCode = extractSingleErrorCode(error, { allowJsErrorName: true }) || 'UNEXPECTED_ERROR';
  }

  return { errorCode, errorName, errno, sqlState, subErrorCodes };
}

/**
 * Formats sanitized error classification fields for structured script failure logs.
 */
export function formatDbErrorFields(error) {
  const classified = classifyDbError(error);
  return {
    errorCode: classified.errorCode,
    ...(classified.errno !== null ? { errno: classified.errno } : {}),
    ...(classified.sqlState ? { sqlState: classified.sqlState } : {}),
    ...(classified.subErrorCodes.length ? { subErrorCodes: classified.subErrorCodes } : {}),
    ...(classified.errorName && classified.errorName !== 'Error' ? { errorName: classified.errorName } : {})
  };
}
