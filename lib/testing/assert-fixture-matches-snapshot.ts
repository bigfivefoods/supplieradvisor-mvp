/**
 * Brief 129. Guards CI Postgres fixtures against drifting from production.
 *
 * The Postgres jobs in .github/workflows/typecheck.yml build their schema with
 * hand-typed CREATE TABLE statements. On 4 Dec 2026 a fixture modelled
 * stock_levels.qty_available as a plain numeric while production has it as
 * GENERATED ALWAYS AS (qty_on_hand - qty_reserved) STORED, so tests were green
 * while every real stock write failed with 428C9.
 *
 * After a test has built its throwaway schema, call assertFixtureMatchesSnapshot().
 * It reads that scratch database's information_schema.columns (never production)
 * and compares every fixture column that also exists in
 * supabase/schema-snapshot/public-columns.json: data type, udt, nullability,
 * generated status, generation expression and identity status. Fixture tables may
 * have fewer columns than production, but must not declare a production column
 * with a different shape. A table that is not in the snapshot is allowed only when
 * it is listed in fixtureOnly with a reason.
 *
 * Node built-ins only: the fleet Postgres job runs without node_modules.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type ColumnShape = {
  data_type: string;
  udt_name: string;
  is_nullable: string;
  is_generated: string;
  generation_expression: string | null;
  is_identity: string;
  column_default?: string | null;
};

export type TableShapes = Record<string, Record<string, ColumnShape>>;

export type FixtureOnlyTable = { table: string; reason: string };

export const COMPARED_FIELDS = [
  'data_type',
  'udt_name',
  'is_nullable',
  'is_generated',
  'generation_expression',
  'is_identity',
] as const;

const SNAPSHOT_PATH = 'supabase/schema-snapshot/public-columns.json';
const SNAPSHOT_SQL_PATH = 'scripts/schema-snapshot.sql';

export function loadSnapshot(path = SNAPSHOT_PATH): TableShapes {
  const parsed = JSON.parse(readFileSync(resolve(path), 'utf8'));
  if (!parsed || typeof parsed.tables !== 'object') throw new Error(`${path} has no tables object`);
  return parsed.tables as TableShapes;
}

function normaliseExpression(value: string | null | undefined): string | null {
  if (value == null) return null;
  let text = value.replace(/\s+/g, ' ').trim();
  while (text.startsWith('(') && text.endsWith(')') && balanced(text.slice(1, -1))) text = text.slice(1, -1).trim();
  return text.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').toLowerCase();
}

function balanced(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

export function describeShape(shape: ColumnShape): string {
  const generated =
    shape.is_generated === 'NEVER' ? 'not generated' : `GENERATED ${shape.is_generated} AS ${shape.generation_expression ?? '(?)'}`;
  return [
    shape.data_type === shape.udt_name ? shape.data_type : `${shape.data_type} (${shape.udt_name})`,
    shape.is_nullable === 'NO' ? 'NOT NULL' : 'nullable',
    generated,
    shape.is_identity === 'YES' ? 'identity' : 'not identity',
  ].join(', ');
}

/** Pure comparison. Returns one message per problem; an empty array means the fixture matches. */
export function compareFixtureToSnapshot(
  fixture: TableShapes,
  snapshot: TableShapes,
  options: { fixtureOnly?: FixtureOnlyTable[]; label?: string } = {}
): string[] {
  const problems: string[] = [];
  const label = options.label ? `${options.label}: ` : '';
  const fixtureOnly = new Map<string, string>();
  for (const entry of options.fixtureOnly ?? []) {
    if (!entry.reason || entry.reason.trim().length < 10) {
      problems.push(`${label}fixtureOnly entry for "${entry.table}" needs a real reason`);
    }
    fixtureOnly.set(entry.table, entry.reason);
  }

  for (const table of Object.keys(fixture).sort()) {
    const production = snapshot[table];
    if (!production) {
      if (!fixtureOnly.has(table)) {
        problems.push(
          `${label}fixture table "${table}" is not in ${SNAPSHOT_PATH}. Refresh the snapshot if production has it, or list it in fixtureOnly with a reason.`
        );
      }
      continue;
    }
    if (fixtureOnly.has(table)) {
      problems.push(`${label}fixtureOnly lists "${table}" but production has that table. Remove it from fixtureOnly.`);
    }
    for (const column of Object.keys(fixture[table]).sort()) {
      const prodColumn = production[column];
      if (!prodColumn) continue; // a column production does not have (yet) is not drift against production
      const fix = fixture[table][column];
      const differing = COMPARED_FIELDS.filter((field) => {
        if (field === 'generation_expression') {
          return normaliseExpression(fix[field]) !== normaliseExpression(prodColumn[field]);
        }
        return fix[field] !== prodColumn[field];
      });
      if (differing.length) {
        problems.push(
          `${label}fixture table "${table}" column "${column}" differs from production in ${differing.join(', ')}. ` +
            `Fixture: ${describeShape(fix)}. Production: ${describeShape(prodColumn)}.`
        );
      }
    }
  }
  for (const table of fixtureOnly.keys()) {
    if (!fixture[table] && !snapshot[table]) {
      problems.push(`${label}fixtureOnly lists "${table}" but the fixture has no such table. Remove the stale entry.`);
    }
  }
  return problems;
}

/** Reads the throwaway database's column shapes with the same SELECT used to build the snapshot. */
export function readFixtureShapes(databaseUrl: string, schema = 'public'): TableShapes {
  const sql = readFileSync(resolve(SNAPSHOT_SQL_PATH), 'utf8').replace(
    "WHERE c.table_schema = 'public'",
    `WHERE c.table_schema = '${schema.replace(/'/g, "''")}'`
  );
  const out = execFileSync('psql', [databaseUrl, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A'], {
    input: sql,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  return JSON.parse(out) as TableShapes;
}

export function assertFixtureMatchesSnapshot(options: {
  databaseUrl: string;
  fixtureOnly?: FixtureOnlyTable[];
  schema?: string;
  label?: string;
  snapshot?: TableShapes;
}): { tablesChecked: number; columnsChecked: number } {
  const host = new URL(options.databaseUrl).hostname;
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error(`assertFixtureMatchesSnapshot only reads a local scratch database, not ${host}.`);
  }
  const fixture = readFixtureShapes(options.databaseUrl, options.schema);
  const snapshot = options.snapshot ?? loadSnapshot();
  const problems = compareFixtureToSnapshot(fixture, snapshot, {
    fixtureOnly: options.fixtureOnly,
    label: options.label,
  });
  if (problems.length) {
    throw new Error(
      `Fixture schema drift against ${SNAPSHOT_PATH} (${problems.length}):\n- ${problems.join('\n- ')}\n` +
        'Fix the fixture so it declares production column shapes. If production itself changed, refresh the snapshot with scripts/schema-snapshot.sql.'
    );
  }
  return {
    tablesChecked: Object.keys(fixture).length,
    columnsChecked: Object.values(fixture).reduce((n, cols) => n + Object.keys(cols).length, 0),
  };
}

/**
 * Builds a column definition for a fixture stub from the production snapshot so the
 * stub cannot drift: "name type [NOT NULL] [GENERATED BY DEFAULT AS IDENTITY]".
 * Generated (computed) columns are returned as plain-typed columns only when
 * allowGeneratedAsPlain is true; otherwise it throws so a fixture author writes the
 * real GENERATED ALWAYS AS (...) STORED definition by hand.
 * If production has no such column the fallback type is used.
 */
export function productionColumnDdl(
  table: string,
  column: string,
  fallbackType: string,
  options: { snapshot?: TableShapes; allowGeneratedAsPlain?: boolean } = {}
): string {
  const snapshot = options.snapshot ?? loadSnapshot();
  const shape = snapshot[table]?.[column];
  if (!shape) return `${column} ${fallbackType}`;
  if (shape.is_generated !== 'NEVER' && !options.allowGeneratedAsPlain) {
    throw new Error(
      `${table}.${column} is GENERATED ALWAYS AS ${shape.generation_expression} in production. Declare it with that expression in the fixture.`
    );
  }
  let type = shape.data_type;
  if (type === 'ARRAY') type = `${shape.udt_name.replace(/^_/, '')}[]`;
  else if (type === 'USER-DEFINED') type = shape.udt_name;
  else if (type === 'character varying') type = 'varchar';
  const parts = [column, type];
  if (shape.is_nullable === 'NO') parts.push('NOT NULL');
  if (shape.is_identity === 'YES') parts.push('GENERATED BY DEFAULT AS IDENTITY');
  return parts.join(' ');
}
