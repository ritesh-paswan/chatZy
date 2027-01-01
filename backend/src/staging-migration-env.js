import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const DEFAULT_BACKEND_DIRECTORY = fileURLToPath(new URL('..', import.meta.url));
const DB_KEYS = Object.freeze(['HOST', 'PORT', 'USER', 'PASSWORD', 'NAME', 'SSL']);
const REQUIRED_DB_KEYS = Object.freeze(['HOST', 'USER', 'PASSWORD', 'NAME', 'SSL']);
const PLACEHOLDER_PATTERN = /^(?:your-|replace-|changeme|placeholder|<)/i;
const FORBIDDEN_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);
const SHARED_STARTER_GATEWAY_HOST_PATTERN =
  /^gateway\d+\.[a-z0-9-]+\.prod\.(?:aws|gcp|alicloud)\.tidbcloud\.com$/i;
const TENANT_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{6,30}[A-Za-z0-9]$/;
const TENANT_ACCOUNT_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
const DISPOSABLE_ACCOUNT_PATTERN = /(?:^stage1_(?:ddl|ro|dml)$|disposable|step17|sandbox|smoke_test)/i;
const RUNTIME_APP_ACCOUNT_PATTERN = /(?:^|_)(?:app|runtime|web|api)(?:_dml|_ro)?$/i;
const PRODUCTION_MARKER_PATTERN = /^(?:prod|production)$/i;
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
const APPROVED_STAGING_PROOFS = new WeakMap();

/**
 * Fail-closed configuration error for non-disposable staging migrations.
 * Never embeds credentials, passwords, or target host strings.
 */
export class StagingMigrationEnvError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StagingMigrationEnvError';
    this.code = code;
    this.status = 500;
  }
}

function fail(code, message) {
  throw new StagingMigrationEnvError(code, message);
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeHost(value) {
  return trimmed(value).toLowerCase().replace(/\.$/, '');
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

function collectEnvInventory({ backendDirectory, existsSync, readFileSync, explicitFiles, fileNames }) {
  const hosts = new Set();
  const users = new Set();
  const passwords = new Set();
  const hostTenantPrefixes = new Map();
  let fileCount = 0;

  const inspectParsed = parsed => {
    const rawHost = parsed.DB_HOST || parsed.CHATZY_TEST_DB_HOST || parsed.CHATZY_MIGRATION_DB_HOST;
    const rawUser = parsed.DB_USER || parsed.CHATZY_TEST_DB_USER || parsed.CHATZY_MIGRATION_DB_USER;
    const rawPass = parsed.DB_PASSWORD || parsed.CHATZY_TEST_DB_PASSWORD || parsed.CHATZY_MIGRATION_DB_PASSWORD;
    const host = normalizeHost(rawHost);
    const user = trimmed(rawUser);
    const parsedUser = parseTenantQualifiedUser(user);
    if (host && !isPlaceholder(host) && !FORBIDDEN_HOSTS.has(host) && !host.endsWith('.invalid')) {
      hosts.add(host);
      if (!hostTenantPrefixes.has(host)) hostTenantPrefixes.set(host, []);
      hostTenantPrefixes.get(host).push(parsedUser?.prefix ?? null);
    }
    if (user && !isPlaceholder(user)) users.add(user);
    const password = trimmed(rawPass);
    if (password && !isPlaceholder(password)) passwords.add(password);
  };

  if (Array.isArray(explicitFiles)) {
    for (const entry of explicitFiles) {
      if (!entry?.content) continue;
      fileCount++;
      inspectParsed(dotenv.parse(entry.content));
    }
    return { hosts, users, passwords, hostTenantPrefixes, fileCount };
  }

  const repoRoot = path.dirname(backendDirectory);
  const seen = new Set();
  for (const dir of [backendDirectory, repoRoot]) {
    for (const fileName of fileNames) {
      const candidate = path.resolve(dir, fileName);
      if (seen.has(candidate) || !existsSync(candidate)) continue;
      seen.add(candidate);
      fileCount++;
      inspectParsed(dotenv.parse(readFileSync(candidate, 'utf8')));
    }
  }
  return { hosts, users, passwords, hostTenantPrefixes, fileCount };
}

function rejectDisposableOrProtectedAmbientVars(env) {
  if (/dotenv/i.test(trimmed(env.NODE_OPTIONS))) {
    fail('MIGRATION_DOTENV_FORBIDDEN', 'Dotenv preload options in NODE_OPTIONS are forbidden.');
  }
  if (trimmed(env.CHATZY_DISPOSABLE_TEST_DB) || trimmed(env.CHATZY_TEST_ENV_FILE) || trimmed(env.DOTENV_CONFIG_PATH) ||
      trimmed(env.CHATZY_TEST_DB_TARGET) || trimmed(env.CHATZY_TEST_DB_TENANT_PREFIX)) {
    fail('MIGRATION_DISPOSABLE_ENV_FORBIDDEN', 'Disposable test database flags or files cannot be used for staging migrations.');
  }
  for (const key of DB_KEYS) {
    if (trimmed(env['CHATZY_TEST_DB_' + key])) {
      fail('MIGRATION_DISPOSABLE_ENV_FORBIDDEN', 'Disposable CHATZY_TEST_DB_* variables cannot be used for staging migrations.');
    }
  }
}

function readIsolatedStagingEnvFile(env, { backendDirectory, existsSync, readFileSync, realpathSync }) {
  const filePath = trimmed(env.CHATZY_STAGING_MIGRATION_ENV_FILE);
  if (!filePath) return null;

  const baseName = path.basename(filePath);
  const repoRoot = path.dirname(backendDirectory);
  if (/^\.env(?:\.|$)/i.test(baseName) || isInsideDirectory(filePath, backendDirectory, realpathSync) ||
      isInsideDirectory(filePath, repoRoot, realpathSync)) {
    fail('MIGRATION_DOTENV_FORBIDDEN', 'Staging migration credential files must reside outside the repository and not use .env filenames.');
  }
  if (/disposable|step17/i.test(baseName)) {
    fail('MIGRATION_DISPOSABLE_CREDENTIALS_FORBIDDEN', 'Refusing to load disposable test credential files for staging migrations.');
  }
  for (const key of DB_KEYS) {
    if (trimmed(env['DB_' + key]) || trimmed(env['CHATZY_MIGRATION_DB_' + key])) {
      fail('MIGRATION_CONFIG_CONFLICT', 'Do not mix inline database variables with CHATZY_STAGING_MIGRATION_ENV_FILE.');
    }
  }
  if (!existsSync(filePath)) {
    fail('MIGRATION_ENV_FILE_MISSING', 'Explicit staging migration credential file could not be read.');
  }
  const parsed = dotenv.parse(readFileSync(filePath, 'utf8'));
  if (/dotenv/i.test(trimmed(parsed.NODE_OPTIONS))) {
    fail('MIGRATION_DOTENV_FORBIDDEN', 'Dotenv preload options are forbidden inside staging migration config.');
  }
  if (trimmed(parsed.CHATZY_DISPOSABLE_TEST_DB)) {
    fail('MIGRATION_DISPOSABLE_ENV_FORBIDDEN', 'Disposable database flags are forbidden inside staging migration config.');
  }
  const fileTargetEnv = trimmed(parsed.CHATZY_MIGRATION_TARGET_ENV);
  if (fileTargetEnv && PRODUCTION_MARKER_PATTERN.test(fileTargetEnv)) {
    fail('MIGRATION_PRODUCTION_FORBIDDEN', 'Production database migrations are forbidden in Step 1.11.');
  }
  if (fileTargetEnv && fileTargetEnv !== trimmed(env.CHATZY_MIGRATION_TARGET_ENV)) {
    fail('MIGRATION_CONFIG_CONFLICT', 'Staging credential file target environment conflicts with CHATZY_MIGRATION_TARGET_ENV.');
  }
  const fileConfirmHost = normalizeHost(parsed.CHATZY_MIGRATION_CONFIRM_HOST);
  const envConfirmHost = normalizeHost(env.CHATZY_MIGRATION_CONFIRM_HOST);
  if (fileConfirmHost && envConfirmHost && fileConfirmHost !== envConfirmHost) {
    fail('MIGRATION_CONFIG_CONFLICT', 'Staging credential file host confirmation conflicts with CHATZY_MIGRATION_CONFIRM_HOST.');
  }
  const filePrefix = trimmed(parsed.CHATZY_MIGRATION_TENANT_PREFIX);
  const envPrefix = trimmed(env.CHATZY_MIGRATION_TENANT_PREFIX);
  if (filePrefix && envPrefix && filePrefix !== envPrefix) {
    fail('MIGRATION_CONFIG_CONFLICT', 'Staging credential file tenant prefix conflicts with CHATZY_MIGRATION_TENANT_PREFIX.');
  }
  return parsed;
}

function readInlineStagingValues(sourceEnv) {
  const values = {};
  let unprefixedFound = false;
  for (const key of DB_KEYS) {
    const pref = trimmed(sourceEnv['CHATZY_MIGRATION_DB_' + key]);
    const raw = trimmed(sourceEnv['DB_' + key]);
    if (pref && raw) {
      fail('MIGRATION_CONFIG_CONFLICT', 'Do not supply both CHATZY_MIGRATION_DB_* and unprefixed DB_* variables.');
    }
    if (!pref && raw) unprefixedFound = true;
    values[key] = pref;
  }
  if (unprefixedFound) {
    fail('MIGRATION_UNPREFIXED_DB_FORBIDDEN', 'Unprefixed DB_* variables are forbidden; supply CHATZY_MIGRATION_DB_* or CHATZY_STAGING_MIGRATION_ENV_FILE.');
  }
  return values;
}

/**
 * Resolves and fail-closed validates an explicit non-disposable **staging** migration target.
 * Rejects production targets, local development `.env` credentials/targets, disposable test credentials,
 * `.root` superusers, and runtime application accounts.
 */
export function resolveStagingMigrationConfig({
  env = process.env,
  backendDirectory = DEFAULT_BACKEND_DIRECTORY,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  realpathSync = fs.realpathSync,
  protectedFiles,
  disposableFiles = []
} = {}) {
  rejectDisposableOrProtectedAmbientVars(env);

  const targetEnv = trimmed(env.CHATZY_MIGRATION_TARGET_ENV);
  if (PRODUCTION_MARKER_PATTERN.test(targetEnv)) {
    fail('MIGRATION_PRODUCTION_FORBIDDEN', 'Production database execution is prohibited in Step 1.11.');
  }
  if (targetEnv !== 'staging') {
    fail('MIGRATION_STAGING_CONFIRMATION_REQUIRED', 'Explicit target confirmation CHATZY_MIGRATION_TARGET_ENV=staging is required.');
  }

  const fileEnv = readIsolatedStagingEnvFile(env, { backendDirectory, existsSync, readFileSync, realpathSync });
  const source = fileEnv ? 'staging_env_file' : 'prefixed_env';
  const values = fileEnv ? readInlineStagingValues(fileEnv) : readInlineStagingValues(env);

  for (const key of REQUIRED_DB_KEYS) {
    if (!values[key]) {
      fail('MIGRATION_ENV_MISSING', 'Missing required explicit staging migration database configuration.');
    }
  }
  if (isPlaceholder(values.HOST) || isPlaceholder(values.USER) || isPlaceholder(values.PASSWORD)) {
    fail('MIGRATION_CREDENTIALS_PLACEHOLDER', 'Placeholder credentials are not permitted.');
  }

  const host = normalizeHost(values.HOST);
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (!host || /\s/.test(host) || FORBIDDEN_HOSTS.has(host) || FORBIDDEN_HOSTS.has(bareHost) ||
      /\.(?:invalid|test|local)$/i.test(host)) {
    fail('MIGRATION_HOST_INVALID', 'Staging database host must be a valid remote non-disposable endpoint.');
  }

  const confirmHost = normalizeHost(env.CHATZY_MIGRATION_CONFIRM_HOST || fileEnv?.CHATZY_MIGRATION_CONFIRM_HOST);
  if (!confirmHost) {
    fail('MIGRATION_HOST_CONFIRMATION_REQUIRED', 'Explicit host confirmation CHATZY_MIGRATION_CONFIRM_HOST is required.');
  }
  if (confirmHost !== host) {
    fail('MIGRATION_HOST_CONFIRMATION_MISMATCH', 'Configured host does not match CHATZY_MIGRATION_CONFIRM_HOST.');
  }

  const database = trimmed(values.NAME);
  if (database !== 'chatzy') {
    fail('MIGRATION_NAME_INVALID', 'Staging migration target database must be chatzy.');
  }
  if (trimmed(values.SSL) !== 'true') {
    fail('MIGRATION_TLS_REQUIRED', 'Staging migrations require verified TLS (SSL=true).');
  }

  const portText = values.PORT || '4000';
  const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail('MIGRATION_PORT_INVALID', 'Staging database port must be a valid TCP port (1..65535).');
  }

  const user = values.USER;
  const parsedUser = parseTenantQualifiedUser(user);
  const accountName = parsedUser ? parsedUser.account : user;
  if (accountName.toLowerCase() === 'root') {
    fail('MIGRATION_ROOT_USER_FORBIDDEN', 'Root database accounts are forbidden for migrations; use a dedicated staging DDL account.');
  }
  if (DISPOSABLE_ACCOUNT_PATTERN.test(accountName) || DISPOSABLE_ACCOUNT_PATTERN.test(user)) {
    fail('MIGRATION_DISPOSABLE_CREDENTIALS_FORBIDDEN', 'Disposable test accounts cannot be reused for staging migrations.');
  }
  if (RUNTIME_APP_ACCOUNT_PATTERN.test(accountName)) {
    fail('MIGRATION_RUNTIME_USER_FORBIDDEN', 'Application runtime accounts must stay separate from migration DDL privileges.');
  }
  if (/prod/i.test(accountName) && !/staging/i.test(accountName)) {
    fail('MIGRATION_PRODUCTION_FORBIDDEN', 'Production database account identifiers are forbidden in Step 1.11.');
  }

  const protectedData = collectEnvInventory({
    backendDirectory,
    existsSync,
    readFileSync,
    explicitFiles: protectedFiles,
    fileNames: PROTECTED_FILE_NAMES
  });
  const disposableData = collectEnvInventory({
    backendDirectory,
    existsSync,
    readFileSync,
    explicitFiles: disposableFiles,
    fileNames: []
  });

  const isSharedStarterGateway = SHARED_STARTER_GATEWAY_HOST_PATTERN.test(host);
  const hostIsProtected = protectedData.hosts.has(host);
  if (hostIsProtected && !isSharedStarterGateway) {
    fail('MIGRATION_PROTECTED_TARGET', 'Refusing to connect staging migration tooling to protected development/production host.');
  }
  if (protectedData.users.has(user) || protectedData.passwords.has(values.PASSWORD)) {
    fail('MIGRATION_PROTECTED_CREDENTIALS', 'Refusing to reuse credentials from protected repository .env files.');
  }
  if (disposableData.users.has(user) || disposableData.passwords.has(values.PASSWORD)) {
    fail('MIGRATION_DISPOSABLE_CREDENTIALS_FORBIDDEN', 'Refusing to reuse disposable test database credentials.');
  }

  let confirmedTenantPrefix = null;
  const expectedPrefix = trimmed(env.CHATZY_MIGRATION_TENANT_PREFIX || fileEnv?.CHATZY_MIGRATION_TENANT_PREFIX);
  if (isSharedStarterGateway || expectedPrefix) {
    if (!expectedPrefix) {
      fail('MIGRATION_TENANT_PREFIX_REQUIRED', 'Explicit CHATZY_MIGRATION_TENANT_PREFIX is required for TiDB Cloud Starter gateways.');
    }
    if (isPlaceholder(expectedPrefix) || !TENANT_PREFIX_PATTERN.test(expectedPrefix)) {
      fail('MIGRATION_TENANT_PREFIX_INVALID', 'Staging tenant prefix is malformed or uses a placeholder.');
    }
    if (!parsedUser || parsedUser.prefix !== expectedPrefix) {
      fail('MIGRATION_TENANT_PREFIX_MISMATCH', 'Database user prefix does not match CHATZY_MIGRATION_TENANT_PREFIX.');
    }
    if (hostIsProtected) {
      const protectedPrefixes = protectedData.hostTenantPrefixes.get(host) || [];
      if (protectedPrefixes.length === 0 || protectedPrefixes.some(p => !p || p.toLowerCase() === expectedPrefix.toLowerCase())) {
        fail('MIGRATION_PROTECTED_TARGET', 'Shared gateway tenant prefix overlaps protected development instance.');
      }
    }
    const disposablePrefixes = disposableData.hostTenantPrefixes.get(host) || [];
    if (disposablePrefixes.some(p => p && p.toLowerCase() === expectedPrefix.toLowerCase())) {
      fail('MIGRATION_DISPOSABLE_CREDENTIALS_FORBIDDEN', 'Shared gateway tenant prefix matches disposable test instance.');
    }
    confirmedTenantPrefix = parsedUser.prefix;
  }

  const ssl = Object.freeze({ minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true });
  const db = Object.freeze({ host, port, user, password: values.PASSWORD, database, ssl });
  const targetProof = Object.freeze({
    approved: true,
    targetEnvironment: 'staging',
    productionForbidden: true,
    nonDisposable: true,
    isolatedFromEnvFile: true,
    sharedGatewayMatched: hostIsProtected && isSharedStarterGateway,
    tenantPrefixConfirmed: Boolean(confirmedTenantPrefix),
    source,
    target: host,
    database,
    port
  });
  APPROVED_STAGING_PROOFS.set(targetProof, Object.freeze({
    host,
    port,
    user,
    database,
    ssl,
    tenantPrefix: confirmedTenantPrefix
  }));
  return Object.freeze({ db, targetProof, source });
}

/**
 * Verifies an unforgeable WeakMap proof created by `resolveStagingMigrationConfig()`.
 */
export function assertApprovedStagingTargetProof(targetProof, db = null) {
  const registered = targetProof && APPROVED_STAGING_PROOFS.get(targetProof);
  const validSsl = Boolean(
    registered?.ssl &&
    registered.ssl.rejectUnauthorized === true &&
    registered.ssl.verifyIdentity === true &&
    ['TLSv1.2', 'TLSv1.3'].includes(String(registered.ssl.minVersion || '').trim())
  );
  if (
    !registered ||
    targetProof.approved !== true ||
    targetProof.targetEnvironment !== 'staging' ||
    targetProof.productionForbidden !== true ||
    targetProof.nonDisposable !== true ||
    targetProof.isolatedFromEnvFile !== true ||
    targetProof.database !== 'chatzy' ||
    registered.database !== 'chatzy' ||
    !registered.host ||
    registered.host !== targetProof.target ||
    !Number.isInteger(registered.port) ||
    registered.port !== targetProof.port ||
    !validSsl
  ) {
    fail('MIGRATION_TARGET_UNVERIFIED', 'Valid staging target proof is required before connecting.');
  }
  if (db !== null && db !== undefined) {
    const dbHost = normalizeHost(db.host || '');
    const dbValidSsl = Boolean(
      db.ssl &&
      db.ssl.rejectUnauthorized === true &&
      db.ssl.verifyIdentity === true &&
      ['TLSv1.2', 'TLSv1.3'].includes(String(db.ssl.minVersion || '').trim())
    );
    if (
      !dbHost ||
      dbHost !== registered.host ||
      db.user !== registered.user ||
      db.database !== registered.database ||
      db.port !== registered.port ||
      !dbValidSsl
    ) {
      fail('MIGRATION_TARGET_MISMATCH', 'Database connection options must match the approved staging target proof.');
    }
  }
  return targetProof;
}
