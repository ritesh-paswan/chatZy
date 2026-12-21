import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const WINDOWS_SID_PATTERN = /^S-1-\d+(?:-\d+)+$/;
const WINDOWS_ACE_PATTERN = /^(.+?):((?:\([^)\r\n]+\))+)$/;
const ICACLS_SUMMARY_PATTERN = /Successfully processed (\d+) files?; Failed processing (\d+) files?/i;

let cachedWindowsPrincipal = null;

function createAclError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  let canonical = resolved;
  try {
    canonical = typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function resolveNativePath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Returns the dedicated temporary state directory for live integration ledgers,
 * meters, and fixture recovery manifests (never raw shared `os.tmpdir()` and
 * never the isolated credential directory `%LOCALAPPDATA%\chatzy-stage1-isolated`).
 */
export function defaultIntegrationStateDirectory({ tmpdir = os.tmpdir() } = {}) {
  return path.join(tmpdir, 'chatzy-integration-state');
}

/**
 * Ensures the target directory is not a symlink/junction, shared temp root,
 * repository directory, or the separate credential store.
 */
export function assertDedicatedIntegrationDirectory(
  directoryPath,
  { env = process.env, tmpdir = os.tmpdir(), backendDirectory = null } = {}
) {
  if (typeof directoryPath !== 'string' || !directoryPath.trim()) {
    throw createAclError('INTEGRATION_CONFIGURATION_INVALID', 'Integration state directory path is required.');
  }
  const resolved = path.resolve(directoryPath);
  if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Integration state directory must not be a symbolic link or junction.');
  }
  const comparable = normalizePathForCompare(resolved);
  const rootComparable = normalizePathForCompare(path.parse(resolved).root);
  const tmpComparable = normalizePathForCompare(tmpdir);
  if (comparable === rootComparable || comparable === tmpComparable) {
    throw createAclError(
      'INTEGRATION_CONFIGURATION_INVALID',
      'Integration ledger, meters, and fixture manifests require a dedicated subdirectory rather than the shared temp root.'
    );
  }
  if (backendDirectory && comparable === normalizePathForCompare(backendDirectory)) {
    throw createAclError('INTEGRATION_CONFIGURATION_INVALID', 'Integration temporary directory must remain outside backend repository root.');
  }
  const credentialDir = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'chatzy-stage1-isolated') : null;
  if (credentialDir && comparable === normalizePathForCompare(credentialDir)) {
    throw createAclError('INTEGRATION_CONFIGURATION_INVALID', 'Integration temporary directory must remain separate from credential storage.');
  }
  return resolved;
}

/**
 * Resolves the active Windows account name and SID via `whoami /user`.
 */
export function getCurrentWindowsPrincipal({ execFileSyncFn = execFileSync } = {}) {
  const isDefaultExec = execFileSyncFn === execFileSync;
  if (isDefaultExec && cachedWindowsPrincipal) {
    return cachedWindowsPrincipal;
  }
  const raw = String(execFileSyncFn('whoami', ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  }) || '').trim();
  const match = /^"([^"]+)","([^"]+)"$/.exec(raw);
  if (!match || !WINDOWS_SID_PATTERN.test(match[2].trim())) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Unable to verify current Windows principal SID.');
  }
  const principal = Object.freeze({
    account: match[1].trim(),
    sid: match[2].trim()
  });
  if (isDefaultExec) {
    cachedWindowsPrincipal = principal;
  }
  return principal;
}

/**
 * Parses `icacls <path>` stdout into exact `{ principal, flags }` ACE records,
 * failing closed on malformed output or non-zero failure counts.
 */
export function parseWindowsIcaclsOutput(stdout, targetPath) {
  const text = String(stdout || '');
  const summaryMatch = ICACLS_SUMMARY_PATTERN.exec(text);
  if (!summaryMatch || Number(summaryMatch[1]) < 1 || Number(summaryMatch[2]) !== 0) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'icacls did not report clean single-target processing.');
  }
  const lines = text
    .slice(0, summaryMatch.index)
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .filter(line => line.trim().length > 0);
  if (lines.length === 0) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'icacls returned no ACL entries.');
  }

  const candidatePrefixes = [...new Set([
    path.resolve(targetPath),
    resolveNativePath(targetPath)
  ])];
  const firstLine = lines[0];
  let firstRemainder = null;
  for (const prefix of candidatePrefixes) {
    if (firstLine.toLowerCase().startsWith(prefix.toLowerCase() + ' ')) {
      firstRemainder = firstLine.slice(prefix.length + 1).trim();
      break;
    }
  }
  if (firstRemainder === null) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Unexpected icacls path output.');
  }

  const rawEntries = [firstRemainder, ...lines.slice(1).map(line => line.trim())].filter(Boolean);
  return rawEntries.map(entry => {
    const aceMatch = WINDOWS_ACE_PATTERN.exec(entry);
    if (!aceMatch) {
      throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Malformed Windows ACE returned by icacls.');
    }
    return {
      principal: aceMatch[1].trim(),
      flags: aceMatch[2].trim().toUpperCase()
    };
  });
}

/**
 * Verifies via `icacls` (never `mode: 0o600`) that `targetPath` grants access
 * exclusively to the active Windows user with zero inherited/unrelated ACEs.
 */
export function verifyWindowsRestrictedAcl(
  targetPath,
  {
    isDirectory = false,
    principal = null,
    execFileSyncFn = execFileSync,
    platform = process.platform
  } = {}
) {
  if (platform !== 'win32') return { verified: false, platform, skipped: true };
  const resolved = resolveNativePath(targetPath);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Protected temporary path must not be a symbolic link.');
  }
  if (isDirectory && !stat.isDirectory()) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Protected integration target is not a directory.');
  }
  if (!isDirectory && !stat.isFile()) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Protected integration target is not a regular file.');
  }

  const owner = principal || getCurrentWindowsPrincipal({ execFileSyncFn });
  const stdout = execFileSyncFn('icacls', [resolved], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  });
  const aces = parseWindowsIcaclsOutput(stdout, resolved);
  if (aces.length !== 1) {
    throw createAclError(
      'INTEGRATION_ACL_VERIFICATION_FAILED',
      'Unexpected or non-exclusive Windows ACL entries detected on integration temporary path.'
    );
  }
  const [ace] = aces;
  const matchesOwner = ace.principal.toLowerCase() === owner.account.toLowerCase()
    || ace.principal.toLowerCase() === `*${owner.sid.toLowerCase()}`;
  if (!matchesOwner) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Integration temporary path is accessible to an unexpected Windows principal.');
  }
  if (ace.flags.includes('(DENY)') || ace.flags.includes('(N)') || !ace.flags.includes('(F)')) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Integration temporary path lacks exclusive owner Full Control flags.');
  }
  if (isDirectory && (!ace.flags.includes('(OI)') || !ace.flags.includes('(CI)'))) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Integration temporary directory lacks (OI)(CI) inheritance flags.');
  }
  return { verified: true, path: resolved, aces };
}

/**
 * Creates (if needed) and applies explicit single-user Windows NTFS ACL
 * restrictions on the dedicated temporary integration directory and any
 * pre-existing regular files within it, then verifies effective ACLs via `icacls`.
 */
export function ensureRestrictedIntegrationDirectory(
  directoryPath,
  {
    env = process.env,
    tmpdir = os.tmpdir(),
    backendDirectory = null,
    execFileSyncFn = execFileSync,
    platform = process.platform
  } = {}
) {
  const target = assertDedicatedIntegrationDirectory(directoryPath, { env, tmpdir, backendDirectory });
  if (!fs.existsSync(target)) {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  }
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Integration temporary directory must be a real non-symlink directory.');
  }
  const resolved = resolveNativePath(target);
  if (platform !== 'win32') {
    fs.chmodSync(resolved, 0o700);
    return { path: resolved, verified: false, platform };
  }

  const owner = getCurrentWindowsPrincipal({ execFileSyncFn });
  execFileSyncFn('icacls', [resolved, '/inheritance:r', '/grant:r', `*${owner.sid}:(OI)(CI)F`], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  });
  const dirCheck = verifyWindowsRestrictedAcl(resolved, {
    isDirectory: true,
    principal: owner,
    execFileSyncFn,
    platform
  });

  // Strip previously inherited temp ACLs from any pre-existing files inside the directory.
  for (const name of fs.readdirSync(resolved)) {
    const childPath = path.join(resolved, name);
    const childStat = fs.lstatSync(childPath);
    if (childStat.isSymbolicLink() || childStat.isDirectory()) {
      throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Unexpected symlink or nested directory inside restricted integration state directory.');
    }
    if (childStat.isFile()) {
      execFileSyncFn('icacls', [childPath, '/reset'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000
      });
      verifyWindowsRestrictedAcl(childPath, {
        isDirectory: false,
        principal: owner,
        execFileSyncFn,
        platform
      });
    }
  }
  return { path: resolved, verified: dirCheck.verified, aces: dirCheck.aces, platform };
}

/**
 * Ensures an individual regular file inside the restricted temporary directory
 * inherits clean exclusive owner-only ACLs and verifies them via `icacls`.
 */
export function ensureAndVerifyRestrictedFile(
  filePath,
  {
    resetExisting = false,
    execFileSyncFn = execFileSync,
    platform = process.platform
  } = {}
) {
  const resolved = resolveNativePath(filePath);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Restricted integration file must be a regular non-symlink file.');
  }
  if (platform !== 'win32') {
    fs.chmodSync(resolved, 0o600);
    return { path: resolved, verified: false, platform };
  }
  const owner = getCurrentWindowsPrincipal({ execFileSyncFn });
  if (resetExisting) {
    execFileSyncFn('icacls', [resolved, '/reset'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
  }
  return verifyWindowsRestrictedAcl(resolved, {
    isDirectory: false,
    principal: owner,
    execFileSyncFn,
    platform
  });
}

/**
 * Writes a temporary integration file and verifies effective Windows ACLs
 * on initial creation (or resets/verifies when `verify` is enabled).
 */
export function writeRestrictedIntegrationFile(
  filePath,
  content,
  { flag = undefined, verify = true, execFileSyncFn = execFileSync, platform = process.platform } = {}
) {
  const resolvedTarget = path.resolve(filePath);
  const existed = fs.existsSync(resolvedTarget);
  if (existed && fs.lstatSync(resolvedTarget).isSymbolicLink()) {
    throw createAclError('INTEGRATION_ACL_VERIFICATION_FAILED', 'Cannot overwrite a symbolic link.');
  }
  fs.writeFileSync(resolvedTarget, content, { mode: 0o600, ...(flag ? { flag } : {}) });
  if (verify) {
    return ensureAndVerifyRestrictedFile(resolvedTarget, {
      resetExisting: existed,
      execFileSyncFn,
      platform
    });
  }
  return { path: resolvedTarget, verified: false, platform };
}
