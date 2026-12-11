/**
 * Applies supabase/migrations/20261213_journal_number_never_behind.sql to a throwaway local or CI Postgres and checks
 * that sa_next_document_number('journal') never issues a number journal_entries already holds.
 * Refuses to run without JOURNAL_NUMBER_DATABASE_URL, and refuses any Supabase host (never production).
 *
 *   JOURNAL_NUMBER_DATABASE_URL=postgres://localhost:5432/scratch npx --yes tsx lib/accounting/journal-number-migration.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const url = process.env.JOURNAL_NUMBER_DATABASE_URL || '';
if (!url) {
  console.log('skip - JOURNAL_NUMBER_DATABASE_URL not set (never point this at production)');
  process.exit(0);
}
if (/onkklullmgrdqoertngp|wpchtkfkaavcjyfgmktn|supabase\.(co|com)|pooler/i.test(url)) {
  throw new Error('Refusing to run the journal-number test against a Supabase host.');
}
function psql(sql: string): string {
  return execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A'], {
    encoding: 'utf8', input: sql, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function psqlFile(path: string) {
  execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', path], { stdio: 'pipe' });
}
const next = (company: number, kind: string) => psql(`select public.sa_next_document_number(${company}, '${kind}');`);

psql(`
drop table if exists public.journal_entries cascade;
drop table if exists public.accounting_settings cascade;
create table public.accounting_settings(
  profile_id integer primary key, journal_prefix text default 'JE', invoice_prefix_ar text default 'INV',
  invoice_prefix_ap text default 'BILL', next_ar_number int default 1001, next_ap_number int default 1001,
  next_journal_number int default 1, updated_at timestamptz default now());
create table public.journal_entries(
  id bigserial primary key, profile_id integer not null, entry_number text not null,
  constraint uq_je_profile_entry_number unique (profile_id, entry_number));
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
end $$;
`);
const mig = resolve('supabase/migrations/20261213_journal_number_never_behind.sql');
psqlFile(mig);
psqlFile(mig); // idempotent re-apply

// Production case: counter left at 1430 while JE-01430..JE-01478 exist for company 102.
psql("insert into public.accounting_settings(profile_id, next_journal_number) values (102, 1430), (103, 5);");
psql("insert into public.journal_entries(profile_id, entry_number) select 102, 'JE-' || lpad(g::text, 5, '0') from generate_series(1400, 1478) g;");
psql("insert into public.journal_entries(profile_id, entry_number) values (102, 'JE-MFG-1783000000000'), (102, 'XJE-99999'), (103, 'JE-00002');");

assert.equal(next(102, 'journal'), 'JE-01479', 'heals a counter left behind by SQL inserts');
assert.equal(next(102, 'journal'), 'JE-01480', 'then keeps counting');
assert.equal(psql('select next_journal_number from public.accounting_settings where profile_id = 102;'), '1481');

// A counter that is ahead of the ledger is respected (never lowered); other companies are independent.
assert.equal(next(103, 'journal'), 'JE-00005');
assert.equal(next(103, 'journal'), 'JE-00006');

// New company: row is created, numbering starts at 1.
assert.equal(next(104, 'journal'), 'JE-00001');

// Five-digit padding and wider numbers.
psql("update public.accounting_settings set next_journal_number = 99999 where profile_id = 104;");
psql("insert into public.journal_entries(profile_id, entry_number) values (104, 'JE-100003');");
assert.equal(next(104, 'journal'), 'JE-100004');

// ar / ap are unchanged.
assert.equal(next(102, 'ar'), 'INV-01001');
assert.equal(next(102, 'ar'), 'INV-01002');
assert.equal(next(102, 'ap'), 'BILL-01001');

// A custom prefix is honoured and only that prefix is scanned.
psql("update public.accounting_settings set journal_prefix = 'GL', next_journal_number = 1 where profile_id = 103;");
psql("insert into public.journal_entries(profile_id, entry_number) values (103, 'GL-00041');");
assert.equal(next(103, 'journal'), 'GL-00042');

// Unknown kind is still refused.
assert.throws(() => next(102, 'nope'));

console.log('journal-number migration tests passed');
