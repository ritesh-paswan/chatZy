import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const MIGRATION_FILE_PATTERN = /^(\d{3})_([a-z0-9_]+)\.sql$/;

const FORBIDDEN_SQL_PATTERN =
  /\b(?:CREATE\s+DATABASE|CREATE\s+SCHEMA|DROP\s+DATABASE|DROP\s+SCHEMA|ALTER\s+DATABASE|USE|GRANT|REVOKE|CREATE\s+USER|ALTER\s+USER|DROP\s+USER|RENAME\s+USER|SET\s+PASSWORD|FLUSH|LOAD\s+DATA|INTO\s+OUTFILE|DROP\s+TABLE|TRUNCATE|INSERT|UPDATE|DELETE|REPLACE|REFERENCES|FOREIGN|CHECK)\b/i;

const ALLOWED_DDL_START_PATTERN =
  /^(?:CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE)\b/i;

const REQUIRED_APPLY_DB_PRIVILEGES = Object.freeze(['SELECT', 'SHOW VIEW', 'CREATE', 'ALTER', 'INDEX']);
const REQUIRED_TRACKING_TABLE_PRIVILEGES = Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

/**
 * Splits normalized SQL text into individual statements while respecting quoted literals,
 * backtick identifiers, and single-line (`--`) or block (`/* ... *\/`) comments.
 */
export function splitSqlStatements(sqlText) {
  const normalized = String(sqlText || '').replace(/\r\n/g, '\n');
  const statements = [];
  let current = '';
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    const next = normalized[i + 1] ?? '';

    if (lineComment) {
      if (ch === '\n') {
        lineComment = false;
        current += '\n';
      }
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      current += ch;
      if (quote !== '`' && ch === '\\' && next) {
        current += next;
        i++;
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          current += next;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (ch === '-' && next === '-' && (i === 0 || /\s/.test(normalized[i - 1])) && (!normalized[i + 2] || /\s/.test(normalized[i + 2]))) {
      lineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      const stmt = current.trim();
      if (stmt) statements.push(stmt);
      current = '';
      continue;
    }
    current += ch;
  }

  if (quote) fail('MIGRATION_SQL_SYNTAX_INVALID', 'Unterminated string or identifier quote in migration SQL.');
  if (blockComment) fail('MIGRATION_SQL_SYNTAX_INVALID', 'Unterminated block comment in migration SQL.');

  const trailing = current.trim();
  if (trailing) statements.push(trailing);
  return statements;
}

/**
 * Computes deterministic SHA-256 over LF-normalized UTF-8 SQL file contents so
 * CRLF/LF git line endings never introduce spurious historical drift.
 */
export function migrationChecksum(rawSql) {
  const normalized = String(rawSql || '').replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Validates that every SQL statement in a migration file belongs strictly to the
 * allowed non-destructive DDL subset (no cluster/user/database/DML/FK operations).
 */
export function parseMigrationStatements(rawSql) {
  const statements = splitSqlStatements(rawSql);
  if (!statements.length) {
    fail('MIGRATION_EMPTY_SQL', 'Migration file contains zero executable SQL statements.');
  }
  for (const statement of statements) {
    if (!ALLOWED_DDL_START_PATTERN.test(statement) || FORBIDDEN_SQL_PATTERN.test(statement)) {
      fail('MIGRATION_SQL_SCOPE_INVALID', 'Migration file contains forbidden or non-DDL SQL statements.');
    }
  }
  return statements;
}

/**
 * Discovers, validates, and lexicographically sorts incremental `NNN_name.sql` files.
 */
export function loadMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR, { readdirSync = fs.readdirSync, readFileSync = fs.readFileSync } = {}) {
  if (!fs.existsSync(migrationsDir)) {
    fail('MIGRATION_DIRECTORY_MISSING', 'Migrations directory does not exist.');
  }
  const entries = readdirSync(migrationsDir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const seenVersions = new Set();
  const migrations = [];

  for (const filename of entries) {
    const match = MIGRATION_FILE_PATTERN.exec(filename);
    if (!match) {
      fail('MIGRATION_FILENAME_INVALID', `Invalid migration filename format: ${filename}`);
    }
    const version = match[1];
    if (seenVersions.has(version)) {
      fail('MIGRATION_DUPLICATE_VERSION', `Duplicate migration version number detected: ${version}`);
    }
    seenVersions.add(version);

    const rawSql = readFileSync(path.join(migrationsDir, filename), 'utf8');
    const statements = parseMigrationStatements(rawSql);
    migrations.push(Object.freeze({
      version,
      filename,
      checksum: migrationChecksum(rawSql),
      statements: Object.freeze(statements),
      statementsTotal: statements.length
    }));
  }

  return Object.freeze(migrations.sort((a, b) => Number(a.version) - Number(b.version)));
}

function unquoteSqlIdent(raw) {
  return String(raw || '').trim().replace(/^`|`$/g, '');
}

/**
 * Parses `SHOW GRANTS FOR CURRENT_USER()` statements and enforces least-privilege
 * separation between dry-run/read inspection, DDL migration execution, and runtime accounts.
 */
export function evaluateMigrationGrants(grantRows) {
  const globalPrivs = new Set();
  const dbPrivs = new Set();
  const tablePrivs = new Map();
  let grantOption = false;

  for (const row of Array.isArray(grantRows) ? grantRows : []) {
    const text = typeof row === 'string' ? row : String(Object.values(row || {})[0] || '');
    const parsed = /^GRANT\s+(.+?)\s+ON\s+(.+?)\s+TO\s+/i.exec(text.trim());
    if (!parsed) continue;
    const privs = parsed[1]
      .split(',')
      .map(p => p.trim().toUpperCase())
      .filter(Boolean);
    const scope = parsed[2].trim();
    if (/\bWITH\s+GRANT\s+OPTION\b/i.test(text)) grantOption = true;

    if (/^\*\.\*$/.test(scope)) {
      for (const priv of privs) {
        if (priv !== 'USAGE') globalPrivs.add(priv);
      }
      continue;
    }

    const dbWildcard = /^(`?[^.`]+`?)\.\*$/.exec(scope);
    if (dbWildcard && unquoteSqlIdent(dbWildcard[1]) === 'chatzy') {
      for (const priv of privs) dbPrivs.add(priv);
      continue;
    }

    const tableTarget = /^(`?[^.`]+`?)\.(`?[^.`]+`?)$/.exec(scope);
    if (tableTarget && unquoteSqlIdent(tableTarget[1]) === 'chatzy') {
      const table = unquoteSqlIdent(tableTarget[2]);
      const set = tablePrivs.get(table) ?? new Set();
      for (const priv of privs) set.add(priv);
      tablePrivs.set(table, set);
    }
  }

  const hasExcessiveGlobal = grantOption ||
    globalPrivs.has('ALL PRIVILEGES') ||
    globalPrivs.has('SUPER') ||
    globalPrivs.has('SHUTDOWN');

  const hasDbPriv = priv => dbPrivs.has('ALL PRIVILEGES') || dbPrivs.has(priv);
  const hasTablePriv = (table, priv) => hasDbPriv(priv) || (tablePrivs.get(table)?.has('ALL PRIVILEGES') ?? false) || (tablePrivs.get(table)?.has(priv) ?? false);

  const missingRead = ['SELECT', 'SHOW VIEW'].filter(priv => !hasDbPriv(priv));
  const missingDdl = REQUIRED_APPLY_DB_PRIVILEGES.filter(priv => !hasDbPriv(priv));
  const missingTracking = [];
  for (const table of ['schema_migrations', 'schema_migration_lock']) {
    for (const priv of REQUIRED_TRACKING_TABLE_PRIVILEGES) {
      if (!hasTablePriv(table, priv)) {
        missingTracking.push(`${priv} ON chatzy.${table}`);
      }
    }
  }

  return Object.freeze({
    hasExcessiveGlobal,
    missingRead: Object.freeze(missingRead),
    missingApplyPrivileges: Object.freeze([...missingDdl, ...missingTracking]),
    canDryRun: missingRead.length === 0 && !hasExcessiveGlobal,
    canApply: missingRead.length === 0 && missingDdl.length === 0 && missingTracking.length === 0 && !hasExcessiveGlobal
  });
}
