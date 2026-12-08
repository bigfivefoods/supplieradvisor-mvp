/**
 * Brief 129, step 4. Pure logic for the "migration changes columns but the production
 * column snapshot was not refreshed" CI guard. The CLI is scripts/check-schema-snapshot.ts.
 *
 * A PR that adds or edits a file under supabase/migrations/ which adds a column, alters a
 * column, or creates a table must also change supabase/schema-snapshot/public-columns.json.
 * The one way to skip it is a "schema-snapshot: n/a" line in the PR body.
 */
export const SNAPSHOT_FILE = 'supabase/schema-snapshot/public-columns.json';
export const MIGRATIONS_DIR = 'supabase/migrations/';

export type ChangedFile = { status: string; path: string };

/** Removes -- line comments and block comments so commented-out DDL is not flagged. */
export function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

const COLUMN_DDL_PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: 'CREATE TABLE', pattern: /\bCREATE\s+(?:(?:GLOBAL\s+|LOCAL\s+)?UNLOGGED\s+|(?!TEMP\b|TEMPORARY\b|GLOBAL\b|LOCAL\b))TABLE\b/i },
  { label: 'ADD COLUMN', pattern: /\bADD\s+COLUMN\b/i },
  // ALTER TABLE t ADD c int (COLUMN keyword is optional in Postgres)
  {
    label: 'ADD <column>',
    pattern: /\bALTER\s+TABLE\b[^;]*?\bADD\s+(?!COLUMN\b|CONSTRAINT\b|PRIMARY\b|UNIQUE\b|FOREIGN\b|CHECK\b|EXCLUDE\b|GENERATED\b)(?:IF\s+NOT\s+EXISTS\s+)?"?[a-z_][a-z0-9_]*"?\s+[a-z"(]/i,
  },
  { label: 'ALTER COLUMN', pattern: /\bALTER\s+COLUMN\b/i },
  { label: 'DROP COLUMN', pattern: /\bDROP\s+COLUMN\b/i },
  { label: 'RENAME COLUMN', pattern: /\bRENAME\s+(?:COLUMN\s+)?[a-z_"][a-z0-9_"]*\s+TO\b/i },
];

/** Returns the labels of the column-affecting statements found in a migration. */
export function columnChangesIn(sql: string): string[] {
  const text = stripSqlComments(sql);
  const found: string[] = [];
  for (const { label, pattern } of COLUMN_DDL_PATTERNS) {
    if (pattern.test(text)) found.push(label);
  }
  return found;
}

export function prBodySkipsSnapshot(prBody: string | undefined | null): boolean {
  return /^[ \t]*schema-snapshot:[ \t]*n\/a\b/im.test(prBody ?? '');
}

export type GuardResult = { ok: boolean; skipped: boolean; offenders: { file: string; changes: string[] }[]; message: string };

export function checkSchemaSnapshot(options: {
  changedFiles: ChangedFile[];
  readFile: (path: string) => string;
  prBody?: string | null;
}): GuardResult {
  const { changedFiles, readFile } = options;
  const live = changedFiles.filter((f) => !f.status.startsWith('D'));
  const migrations = live.filter((f) => f.path.startsWith(MIGRATIONS_DIR) && f.path.endsWith('.sql'));
  const offenders = migrations
    .map((f) => ({ file: f.path, changes: columnChangesIn(readFile(f.path)) }))
    .filter((o) => o.changes.length > 0);
  const snapshotChanged = changedFiles.some((f) => f.path === SNAPSHOT_FILE);

  if (offenders.length === 0) {
    return { ok: true, skipped: false, offenders, message: 'No migration in this PR adds or alters columns or tables.' };
  }
  if (snapshotChanged) {
    return { ok: true, skipped: false, offenders, message: `${SNAPSHOT_FILE} was updated alongside the column-changing migration(s).` };
  }
  if (prBodySkipsSnapshot(options.prBody)) {
    return { ok: true, skipped: true, offenders, message: 'Snapshot check skipped by "schema-snapshot: n/a" in the PR body.' };
  }
  const list = offenders.map((o) => `  - ${o.file}: ${o.changes.join(', ')}`).join('\n');
  return {
    ok: false,
    skipped: false,
    offenders,
    message:
      `These migrations add or alter columns or tables, but ${SNAPSHOT_FILE} was not changed:\n${list}\n` +
      `Refresh the snapshot after the migration is applied to production (scripts/schema-snapshot.sql, then scripts/schema-snapshot-write.mjs), ` +
      `or add a line "schema-snapshot: n/a" to the PR body with the reason.`,
  };
}

/** Parses `git diff --name-status` output (tab separated; renames carry two paths). */
export function parseNameStatus(output: string): ChangedFile[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('\t');
      return { status: parts[0], path: parts[parts.length - 1] };
    });
}
