/**
 * Brief 129 unit tests. No database needed: they exercise the comparison, the snapshot
 * file itself and the migration guard. Run: npx --yes tsx lib/testing/assert-fixture-matches-snapshot.test.ts
 * (The Postgres-backed regression test lives in lib/inventory/bfg-stock-migration.test.ts.)
 */
import assert from 'node:assert/strict';
import {
  compareFixtureToSnapshot,
  loadSnapshot,
  productionColumnDdl,
  type ColumnShape,
  type TableShapes,
} from './assert-fixture-matches-snapshot';
import { checkSchemaSnapshot, columnChangesIn, parseNameStatus, SNAPSHOT_FILE } from './schema-snapshot-guard';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const plain = (data_type: string, extra: Partial<ColumnShape> = {}): ColumnShape => ({
  data_type,
  udt_name: data_type === 'bigint' ? 'int8' : data_type,
  is_nullable: 'YES',
  is_generated: 'NEVER',
  generation_expression: null,
  is_identity: 'NO',
  ...extra,
});

const snapshot = loadSnapshot();

test('the committed snapshot has the production stock_levels.qty_available generated column', () => {
  const col = snapshot.stock_levels.qty_available;
  assert.equal(col.is_generated, 'ALWAYS');
  assert.match(col.generation_expression ?? '', /qty_on_hand\s*-\s*qty_reserved/);
  assert.ok(Object.keys(snapshot).length > 400);
});

test('the committed snapshot holds columns only (no row data keys)', () => {
  const allowed = new Set(['data_type', 'udt_name', 'is_nullable', 'is_generated', 'generation_expression', 'is_identity', 'column_default']);
  for (const [table, cols] of Object.entries(snapshot)) {
    for (const [column, shape] of Object.entries(cols)) {
      for (const key of Object.keys(shape)) assert.ok(allowed.has(key), `${table}.${column} has unexpected key ${key}`);
    }
  }
});

test('regression: qty_available declared as plain numeric fails, naming table, column and both shapes', () => {
  const oldFixture: TableShapes = {
    stock_levels: { qty_available: plain('numeric', { udt_name: 'numeric' }) },
  };
  const problems = compareFixtureToSnapshot(oldFixture, snapshot);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /stock_levels/);
  assert.match(problems[0], /qty_available/);
  assert.match(problems[0], /Fixture: numeric, nullable, not generated/);
  assert.match(problems[0], /Production: numeric, nullable, GENERATED ALWAYS AS \(qty_on_hand - qty_reserved\)/);
  assert.match(problems[0], /is_generated/);
});

test('regression: the generated shape passes', () => {
  const prod = snapshot.stock_levels.qty_available;
  const fixed: TableShapes = {
    // Postgres 16/17 may report the expression with different outer parentheses or spacing
    stock_levels: { qty_available: { ...prod, generation_expression: '((qty_on_hand  -  qty_reserved))' } },
  };
  assert.deepEqual(compareFixtureToSnapshot(fixed, snapshot), []);
});

test('a generated column with a different expression fails', () => {
  const prod = snapshot.stock_levels.qty_available;
  const wrong: TableShapes = { stock_levels: { qty_available: { ...prod, generation_expression: '(qty_on_hand)' } } };
  const problems = compareFixtureToSnapshot(wrong, snapshot);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /generation_expression/);
});

test('type, nullability and identity differences are each reported', () => {
  const prof = snapshot.profiles.id;
  assert.equal(prof.is_identity, 'YES');
  const problems = compareFixtureToSnapshot(
    {
      profiles: { id: { ...prof, is_identity: 'NO' } },
      stock_levels: { qty_on_hand: { ...snapshot.stock_levels.qty_on_hand, data_type: 'integer', udt_name: 'int4' } },
      products: { name: { ...snapshot.products.name, is_nullable: snapshot.products.name.is_nullable === 'YES' ? 'NO' : 'YES' } },
    },
    snapshot
  );
  assert.equal(problems.length, 3);
  assert.ok(problems.some((p) => /"profiles" column "id" differs from production in is_identity/.test(p)));
  assert.ok(problems.some((p) => /"stock_levels" column "qty_on_hand" differs from production in data_type, udt_name/.test(p)));
  assert.ok(problems.some((p) => /"products" column "name" differs from production in is_nullable/.test(p)));
});

test('fixture tables may have fewer columns, and columns production lacks are ignored', () => {
  const problems = compareFixtureToSnapshot(
    { profiles: { id: snapshot.profiles.id, a_column_only_in_the_fixture: plain('text') } },
    snapshot
  );
  assert.deepEqual(problems, []);
});

test('a table missing from the snapshot fails unless listed in fixtureOnly with a reason', () => {
  const fixture: TableShapes = { scratch_only: { id: plain('bigint') } };
  const failing = compareFixtureToSnapshot(fixture, snapshot);
  assert.equal(failing.length, 1);
  assert.match(failing[0], /"scratch_only" is not in supabase\/schema-snapshot\/public-columns\.json/);
  assert.deepEqual(
    compareFixtureToSnapshot(fixture, snapshot, { fixtureOnly: [{ table: 'scratch_only', reason: 'CTAS holder used only by this test' }] }),
    []
  );
  assert.match(
    compareFixtureToSnapshot(fixture, snapshot, { fixtureOnly: [{ table: 'scratch_only', reason: 'x' }] }).join('\n'),
    /needs a real reason/
  );
  assert.match(
    compareFixtureToSnapshot({ profiles: { id: snapshot.profiles.id } }, snapshot, {
      fixtureOnly: [{ table: 'profiles', reason: 'wrongly listed as fixture only' }],
    }).join('\n'),
    /production has that table/
  );
});

test('productionColumnDdl builds stub columns from the snapshot and refuses generated columns', () => {
  assert.equal(productionColumnDdl('profiles', 'id', 'bigint', { snapshot }), 'id bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY');
  assert.equal(productionColumnDdl('some_table', 'x', 'int', { snapshot }), 'x int');
  assert.throws(() => productionColumnDdl('stock_levels', 'qty_available', 'numeric', { snapshot }), /GENERATED ALWAYS AS/);
});

// ── step 4: migration guard ──────────────────────────────────────────────────
const migration = (name: string) => `supabase/migrations/${name}.sql`;
const files = (sqlByPath: Record<string, string>) => (path: string) => sqlByPath[path] ?? '';

test('guard fails on a sample migration that adds a column without a snapshot refresh', () => {
  const path = migration('20261208_sample_add_column');
  const result = checkSchemaSnapshot({
    changedFiles: [{ status: 'A', path }],
    readFile: files({ [path]: 'ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS foo text;' }),
    prBody: 'Adds a column.',
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.offenders.map((o) => o.file), [path]);
  assert.match(result.message, /was not changed/);
  assert.match(result.message, /schema-snapshot: n\/a/);
});

test('guard passes when the snapshot changes in the same PR', () => {
  const path = migration('20261208_sample_add_column');
  const result = checkSchemaSnapshot({
    changedFiles: [{ status: 'A', path }, { status: 'M', path: SNAPSHOT_FILE }],
    readFile: files({ [path]: 'CREATE TABLE public.new_thing (id bigint);' }),
  });
  assert.equal(result.ok, true);
});

test('guard passes only with the exact "schema-snapshot: n/a" line in the PR body', () => {
  const path = migration('20261208_sample_alter');
  const read = files({ [path]: 'ALTER TABLE public.profiles ALTER COLUMN name SET NOT NULL;' });
  const changedFiles = [{ status: 'A', path }];
  assert.equal(checkSchemaSnapshot({ changedFiles, readFile: read, prBody: 'Reason.\n\nschema-snapshot: n/a (column not live in prod yet)\n' }).ok, true);
  assert.equal(checkSchemaSnapshot({ changedFiles, readFile: read, prBody: 'schema-snapshot: n/a' }).skipped, true);
  assert.equal(checkSchemaSnapshot({ changedFiles, readFile: read, prBody: 'the schema-snapshot: n/a rule is great' }).ok, false);
  assert.equal(checkSchemaSnapshot({ changedFiles, readFile: read, prBody: 'schema-snapshot: updated' }).ok, false);
  assert.equal(checkSchemaSnapshot({ changedFiles, readFile: read, prBody: null }).ok, false);
});

test('guard ignores migrations without column changes, comments, other files and deleted files', () => {
  const idx = migration('20261208_index_only');
  const commented = migration('20261208_commented');
  const gone = migration('20261208_removed');
  const result = checkSchemaSnapshot({
    changedFiles: [
      { status: 'A', path: idx },
      { status: 'A', path: commented },
      { status: 'D', path: gone },
      { status: 'M', path: 'lib/inventory/post-stock.ts' },
    ],
    readFile: files({
      [idx]: 'CREATE INDEX IF NOT EXISTS i ON public.t (a);\nALTER TABLE public.t ADD CONSTRAINT c CHECK (a > 0);\nCREATE OR REPLACE FUNCTION public.f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;\nCREATE POLICY p ON public.t FOR SELECT USING (true);',
      [commented]: '-- ALTER TABLE t ADD COLUMN x int;\n/* CREATE TABLE y (id int); */ SELECT 1;',
      [gone]: 'ALTER TABLE t ADD COLUMN x int;',
    }),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.offenders, []);
});

test('guard recognises each column-changing statement form', () => {
  assert.deepEqual(columnChangesIn('CREATE TABLE IF NOT EXISTS public.x (id int);'), ['CREATE TABLE']);
  assert.deepEqual(columnChangesIn('CREATE UNLOGGED TABLE x (id int);'), ['CREATE TABLE']);
  assert.deepEqual(columnChangesIn('CREATE TEMP TABLE x (id int);'), []);
  assert.ok(columnChangesIn('ALTER TABLE t ADD COLUMN c int').includes('ADD COLUMN'));
  assert.ok(columnChangesIn('ALTER TABLE t ADD c int').includes('ADD <column>'));
  assert.ok(columnChangesIn('ALTER TABLE t ALTER COLUMN c TYPE bigint').includes('ALTER COLUMN'));
  assert.ok(columnChangesIn('ALTER TABLE t DROP COLUMN c').includes('DROP COLUMN'));
  assert.ok(columnChangesIn('ALTER TABLE t RENAME COLUMN a TO b').includes('RENAME COLUMN'));
  assert.deepEqual(columnChangesIn('ALTER TABLE t ADD PRIMARY KEY (id); ALTER TABLE t ADD UNIQUE (a); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES u(id);'), []);
});

test('parseNameStatus reads git diff --name-status output', () => {
  assert.deepEqual(parseNameStatus('A\tsupabase/migrations/a.sql\nM\tREADME.md\n'), [
    { status: 'A', path: 'supabase/migrations/a.sql' },
    { status: 'M', path: 'README.md' },
  ]);
});

console.log(`${passed} passed`);
