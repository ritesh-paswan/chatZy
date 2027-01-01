import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { migrationStatements, TABLES, verifyTable } from '../src/matchmaking/schema.js';
import { matchRow, pair, CATEGORIES } from '../src/matchmaking/validation.js';
import { verifiedConnection } from '../src/matchmaking/database-preflight.js';
const migration = fs.readFileSync(new URL('../migrations/002_matchmaking_safety.sql', import.meta.url), 'utf8');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const base = () => ({ id: id(1), creation_key: id(2), deployment_id: id(3), server_epoch: id(4), user_a_id: id(5), user_b_id: id(6), status: 'PENDING', publication_state: 'UNPUBLISHED', created_at: 100, started_at: null, ended_at: null, end_reason: null });
test('MM-DB-001/003: canonical schema contains exactly the same three additive statements', () => {
  const statements = migrationStatements(migration); assert.equal(statements.length, 3);
  const schema = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const profileMarker = schema.indexOf('-- Existing installations use migrations/003_student_profiles.sql.');
  const suffix = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS matches'), profileMarker !== -1 ? profileMarker : undefined);
  assert.deepEqual(migrationStatements(suffix), statements);
  for (const bad of [migration + '\nDROP TABLE users;', migration.replace('user_reports (', 'other_table ('), migration.replace('BIGINT NOT NULL', 'BIGINT NOT NULL CHECK (created_at > 0)')]) assert.throws(() => migrationStatements(bad), { code: 'MIGRATION_SQL_SCOPE_INVALID' });
});
for (const name of Object.keys(TABLES)) test('MM-DB-003: schema verifier detects column/index/uniqueness conflicts for ' + name, async () => {
  const expected = TABLES[name];
  const columns = expected.columns.map(([field, type, size, nullable]) => ({ name: field, type, column_type: type, extra: '', size, nullable: nullable ? 'YES' : 'NO', collation: type === 'char' ? 'ascii_bin' : null, default_value: field === 'review_version' ? '0' : null }));
  const indexes = Object.entries(expected.indexes).flatMap(([key, [unique, ...fields]]) => fields.map((field, index) => ({ Key_name: key, Column_name: field, Seq_in_index: index + 1, Non_unique: unique ? 0 : 1 })));
  const constraints = [];
  const connection = { execute: async sql => [structuredClone(sql.includes('TABLE_CONSTRAINTS') ? constraints : columns)], query: async () => [structuredClone(indexes)] };
  assert.equal((await verifyTable(connection, name)).name, name);
  columns[0].type = 'varchar'; await assert.rejects(verifyTable(connection, name), { code: 'MIGRATION_COLUMN_CONFLICT' }); columns[0].type = 'char';
  columns[0].column_type = 'bigint unsigned'; await assert.rejects(verifyTable(connection, name), { code: 'MIGRATION_COLUMN_CONFLICT' }); columns[0].column_type = 'char';
  constraints.push({ type: 'FOREIGN KEY' }); await assert.rejects(verifyTable(connection, name), { code: 'MIGRATION_CONSTRAINT_CONFLICT' }); constraints.length = 0;
  indexes[0].Non_unique = 1; await assert.rejects(verifyTable(connection, name), { code: 'MIGRATION_INDEX_CONFLICT' });
});
test('MM-DB-005/015: participant order and publication/state combinations are validated', () => {
  assert.deepEqual(pair(id(6), id(5)), [id(5), id(6)]); assert.throws(() => pair(id(5), id(5)));
  assert.equal(matchRow(base()).status, 'PENDING');
  for (const status of ['PENDING', 'ACTIVE', 'ENDED']) for (const publication_state of ['UNPUBLISHED', 'PUBLISHED', 'ABORTED', 'UNCERTAIN']) {
    const row = { ...base(), status, publication_state, started_at: status === 'PENDING' ? null : 200, ended_at: status === 'ENDED' ? 300 : null, end_reason: status === 'ENDED' ? 'left' : null };
    if (status === 'PENDING' && publication_state === 'UNPUBLISHED' || status === 'ACTIVE' && ['UNPUBLISHED','PUBLISHED'].includes(publication_state) || status === 'ENDED') assert.ok(matchRow(row));
    else assert.throws(() => matchRow(row));
  }
  for (const row of [{ ...base(), created_at: null }, { ...base(), user_a_id: id(7) }, { ...base(), started_at: 1 }, { ...base(), status: 'unknown' }]) assert.throws(() => matchRow(row));
  assert.equal(CATEGORIES.length, 7); assert.ok(CATEGORIES.includes('suspected_underage'));
});

test('MM-DB-002 target and TLS guards stop before opening a database connection', async () => {
  const valid = { database: 'chatzy', ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true } };
  for (const patch of [{ database: 'unrelated' }, { ssl: undefined }, { ssl: { ...valid.ssl, rejectUnauthorized: false } }, { ssl: { ...valid.ssl, verifyIdentity: false } }]) await assert.rejects(verifiedConnection({ ...valid, ...patch }), { code: 'PREFLIGHT_TARGET_OR_TLS_INVALID' });
});
