import { FoundationError } from './validation.js';

const id = name => [name, 'char', 36, false];
const time = (name, nullable = false) => [name, 'bigint', null, nullable];
export const TABLES = Object.freeze({
  matches: {
    columns: [id('id'), id('creation_key'), id('deployment_id'), id('server_epoch'), id('user_a_id'), id('user_b_id'), ['status', 'varchar', 16, false], ['publication_state', 'varchar', 16, false], time('created_at'), time('started_at', true), time('ended_at', true), ['end_reason', 'varchar', 32, true]],
    indexes: { PRIMARY: [true, 'id'], uq_matches_creation: [true, 'creation_key'], idx_matches_recovery: [false, 'deployment_id', 'status', 'server_epoch'], idx_matches_user_a: [false, 'deployment_id', 'user_a_id', 'ended_at'], idx_matches_user_b: [false, 'deployment_id', 'user_b_id', 'ended_at'], idx_matches_retention: [false, 'deployment_id', 'ended_at', 'id'] }
  },
  user_blocks: {
    columns: [id('blocker_id'), id('blocked_id'), time('created_at')],
    indexes: { PRIMARY: [true, 'blocker_id', 'blocked_id'], idx_blocks_reverse: [false, 'blocked_id', 'blocker_id'] }
  },
  user_reports: {
    columns: [id('id'), id('match_id'), id('reporter_id'), id('subject_id'), ['category', 'varchar', 32, false], ['status', 'varchar', 16, false], time('created_at'), time('reviewed_at', true), ['reviewed_by', 'char', 36, true], ['resolution', 'varchar', 24, true], time('review_version'), ['last_review_key', 'char', 36, true]],
    indexes: { PRIMARY: [true, 'id'], uq_reports_reporter_match: [true, 'reporter_id', 'match_id'], uq_reports_review_key: [true, 'last_review_key'], idx_reports_quota: [false, 'reporter_id', 'created_at'], idx_reports_review: [false, 'status', 'created_at', 'id'], idx_reports_context: [false, 'match_id', 'created_at'], idx_reports_subject: [false, 'subject_id', 'created_at'] }
  }
});

export function migrationStatements(sql) {
  const statements = sql.replace(/^\s*--[^\r\n]*/gm, '').split(';').map(value => value.trim()).filter(Boolean);
  if (statements.length !== 3 || statements.some((statement, index) => !new RegExp('^CREATE TABLE IF NOT EXISTS ' + Object.keys(TABLES)[index] + '\\s*\\([\\s\\S]+\\)$').test(statement) || /\b(?:DROP|ALTER|DELETE|UPDATE|TRUNCATE|INSERT|REFERENCES|FOREIGN|CHECK)\b/i.test(statement))) throw new FoundationError('MIGRATION_SQL_SCOPE_INVALID', 500);
  return statements;
}

export async function verifyTable(connection, name) {
  const expected = TABLES[name];
  if (!expected) throw new FoundationError('MIGRATION_TABLE_INVALID', 500);
  const [columns] = await connection.execute("SELECT COLUMN_NAME AS name,DATA_TYPE AS type,COLUMN_TYPE AS column_type,EXTRA AS extra,CHARACTER_MAXIMUM_LENGTH AS size,IS_NULLABLE AS nullable,COLUMN_DEFAULT AS default_value,COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION", [name]);
  if (columns.length !== expected.columns.length || expected.columns.some(([field, type, size, nullable], index) => {
    const column = columns[index];
    return column.name !== field || column.type !== type || column.nullable !== (nullable ? 'YES' : 'NO') || size !== null && Number(column.size) !== size || type === 'char' && column.collation !== 'ascii_bin' || /unsigned|zerofill/i.test(column.column_type) || column.extra !== '';
  })) throw new FoundationError('MIGRATION_COLUMN_CONFLICT', 500);
  if (name === 'user_reports' && String(columns.find(column => column.name === 'review_version').default_value) !== '0') throw new FoundationError('MIGRATION_DEFAULT_CONFLICT', 500);
  if (columns.some(column => column.name !== 'review_version' && column.default_value !== null)) throw new FoundationError('MIGRATION_DEFAULT_CONFLICT', 500);
  const [constraints] = await connection.execute("SELECT CONSTRAINT_TYPE AS type FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [name]);
  if (constraints.some(row => !['PRIMARY KEY', 'UNIQUE'].includes(row.type))) throw new FoundationError('MIGRATION_CONSTRAINT_CONFLICT', 500);
  const [indexes] = await connection.query('SHOW INDEX FROM `' + name + '`');
  const grouped = {};
  for (const row of indexes) (grouped[row.Key_name] ??= []).push(row);
  if (Object.keys(grouped).sort().join() !== Object.keys(expected.indexes).sort().join()) throw new FoundationError('MIGRATION_INDEX_CONFLICT', 500);
  for (const [index, [unique, ...fields]] of Object.entries(expected.indexes)) {
    const actual = grouped[index].sort((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index));
    if (actual.map(row => row.Column_name).join() !== fields.join() || actual.some(row => (Number(row.Non_unique) === 0) !== unique || row.Sub_part != null)) throw new FoundationError('MIGRATION_INDEX_CONFLICT', 500);
  }
  return { name, columns: columns.length, indexes: Object.keys(grouped) };
}
