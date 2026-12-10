/**
 * Input VAT catch-up SQL and the bank-VAT health check on a throwaway local or CI Postgres.
 * Seeds a stub ledger shaped like profile 102 from the schedule inside
 * docs/corrections/2026-12-10-input-vat-catch-up.apply.sql, then checks that:
 *  - the dry run leaves nothing behind,
 *  - apply (other suppliers only, the file's default) posts balanced journals and moves 1150 by the expected amount,
 *  - a second apply is refused (tag guard),
 *  - apply with the co-packer block posts the full amount,
 *  - a changed bank line stops the apply,
 *  - the health-check SQL flags a bank line whose VAT never reached 1150.
 * Refuses to run without INPUT_VAT_DATABASE_URL, and refuses any Supabase host (never production).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BANK_VAT_UNPOSTED_SQL } from '@/lib/accounting/vat-capture';

const url = process.env.INPUT_VAT_DATABASE_URL || '';
if (!url) {
  console.log('skip - INPUT_VAT_DATABASE_URL not set (never point this at production)');
  process.exit(0);
}
if (/onkklullmgrdqoertngp|wpchtkfkaavcjyfgmktn|supabase\.(co|com)|pooler/i.test(url)) {
  throw new Error('Refusing to run the input VAT test against a Supabase host.');
}
const psql = (sql: string): string =>
  execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A'], { encoding: 'utf8', input: sql, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
function runFile(path: string, vars: string[] = []): { ok: boolean; out: string } {
  try {
    const out = execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...vars.flatMap((v) => ['-v', v]), '-f', path], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String((e as { stderr?: string }).stderr || (e as Error).message) };
  }
}

const dry = resolve('docs/corrections/2026-12-10-input-vat-catch-up.dry-run.sql');
const apply = resolve('docs/corrections/2026-12-10-input-vat-catch-up.apply.sql');
const text = readFileSync(apply, 'utf8');
const rows = [...text.matchAll(/\('([0-9a-f-]{36})'::uuid, (\d+), date '([\d-]+)', '([a-z-]+)', date '([\d-]+)', '(other|co-packer)', '([\d-]+)', ([\d.]+), ([\d.]+)\)/g)].map((m) => ({
  id: m[1], jid: Number(m[2]), paid: m[3], block: m[6], code: m[7], gross: Number(m[8]), vat: Number(m[9]),
}));
assert.ok(rows.length > 0, 'schedule parsed');
const r2 = (n: number) => Math.round(n * 100) / 100;
const other = r2(rows.filter((r) => r.block === 'other').reduce((s, r) => s + r.vat, 0));
const co = r2(rows.filter((r) => r.block === 'co-packer').reduce((s, r) => s + r.vat, 0));
console.log('schedule', rows.length, 'other', other, 'co-packer', co);

function seed() {
  const codes = [...new Set(['1110', '1150', '2120', ...rows.map((r) => r.code)])];
  let sql = `
drop table if exists public.journal_lines, public.journal_entries, public.chart_of_accounts, public.accounting_settings,
  public.accounting_period_locks, public.bank_transactions cascade;
create table public.chart_of_accounts(id bigserial primary key, profile_id bigint, code text, is_header boolean default false);
create table public.journal_entries(id bigserial primary key, profile_id bigint, entry_date date, memo text, status text, source text,
  source_id text, created_by text, entry_number text, currency text, posted_at timestamptz, metadata jsonb default '{}'::jsonb);
create table public.journal_lines(id bigserial primary key, journal_entry_id bigint references public.journal_entries(id), account_id bigint not null,
  debit numeric default 0, credit numeric default 0, memo text, profile_id bigint, counterparty text);
create table public.accounting_settings(profile_id bigint primary key, next_journal_number int);
create table public.accounting_period_locks(id bigserial primary key, profile_id bigint, period_key text, locked boolean);
create table public.bank_transactions(id uuid primary key, profile_id bigint, amount numeric, tax_amount numeric, allocation_status text, matched_journal_id bigint);
insert into public.accounting_settings values (102, 1396);
`;
  sql += codes.map((c) => `insert into public.chart_of_accounts(profile_id, code) values (102, '${c}');`).join('\n');
  const acct = (c: string) => `(select id from public.chart_of_accounts where profile_id=102 and code='${c}')`;
  // opening position: 1150 62,222.12 Dr, 2120 106,783.36 Cr in the FY
  sql += `
insert into public.journal_entries(id, profile_id, entry_date, status, source, entry_number) values (1, 102, '2026-03-01', 'posted', 'opening_balance', 'JE-00001');
insert into public.journal_lines(journal_entry_id, account_id, debit, credit, profile_id) values
 (1, ${acct('1150')}, 62222.12, 0, 102), (1, ${acct('2120')}, 0, 106783.36, 102), (1, ${acct('1110')}, 44561.24, 0, 102);
`;
  for (const r of rows) {
    sql += `insert into public.journal_entries(id, profile_id, entry_date, status, source, entry_number) values (${r.jid}, 102, '${r.paid}', 'posted', 'bank_allocation', 'JE-B${r.jid}') on conflict (id) do nothing;
insert into public.journal_lines(journal_entry_id, account_id, debit, credit, profile_id) values (${r.jid}, ${acct(r.code)}, ${r.gross}, 0, 102), (${r.jid}, ${acct('1110')}, 0, ${r.gross}, 102);
insert into public.bank_transactions values ('${r.id}', 102, -${r.gross}, 0, 'allocated', ${r.jid});
`;
  }
  sql += "select setval('public.journal_entries_id_seq', 100000);";
  psql(sql);
}
const bal1150 = () => Number(psql("select round(sum(l.debit-l.credit),2) from journal_lines l join chart_of_accounts a on a.id=l.account_id where a.code='1150'"));
const tagged = () => Number(psql("select count(*) from journal_entries where metadata->>'tag'='input-vat-catch-up-2026-12-10'"));
const unbalanced = () => Number(psql('select count(*) from (select journal_entry_id from journal_lines group by 1 having round(sum(debit)-sum(credit),2)<>0) x'));

// 1. dry run leaves nothing behind
seed();
let r = runFile(dry);
assert.equal(r.ok, true, r.out);
assert.equal(tagged(), 0);
assert.equal(bal1150(), 62222.12);
assert.equal(Number(psql('select next_journal_number from accounting_settings')), 1396);

// 2. apply, file default (other suppliers only)
r = runFile(apply);
assert.equal(r.ok, true, r.out);
assert.equal(bal1150(), r2(62222.12 + other));
assert.equal(Number(psql("select count(*) from journal_entries where metadata->>'block'='co-packer'")), 0);
assert.ok(tagged() >= 1);
assert.equal(unbalanced(), 0);

// 3. second apply refused, nothing changes
const before = tagged();
r = runFile(apply);
assert.equal(r.ok, false);
assert.match(r.out, /already applied/);
assert.equal(tagged(), before);

// 4. fresh ledger, apply with the co-packer block
seed();
r = runFile(apply, ['include_copacker=true']);
assert.equal(r.ok, true, r.out);
assert.equal(bal1150(), r2(62222.12 + other + co));
assert.ok(Number(psql("select count(*) from journal_entries where metadata->>'block'='co-packer'")) >= 1);
assert.equal(unbalanced(), 0);
// each journal is dated inside the VAT period of its bank lines
assert.equal(Number(psql(`select count(*) from journal_entries e, jsonb_array_elements_text(e.metadata->'bank_transaction_ids') b(id)
  join journal_entries bj on bj.id = (select matched_journal_id from bank_transactions where id = b.id::uuid)
  where e.metadata->>'tag'='input-vat-catch-up-2026-12-10'
    and (extract(year from e.entry_date) <> extract(year from bj.entry_date)
      or (extract(month from e.entry_date)::int + 1) / 2 <> (extract(month from bj.entry_date)::int + 1) / 2)`)), 0);

// 5. a bank line reallocated since 10 Dec stops the apply
seed();
psql(`update bank_transactions set matched_journal_id = 1 where id = '${rows[0].id}'`);
r = runFile(apply);
assert.equal(r.ok, false);
assert.match(r.out, /scheduled bank lines changed/);
assert.equal(tagged(), 0);

// 6. health check SQL: VAT on the bank line, none on the journal
seed();
const one = rows.find((x) => x.block === 'other') || rows[0];
psql(`update bank_transactions set tax_amount = ${one.vat} where id = '${one.id}'`);
const health = () => psql(BANK_VAT_UNPOSTED_SQL.replace('$1', '102'));
assert.match(health(), new RegExp(one.id));
psql(`insert into journal_lines(journal_entry_id, account_id, debit, credit, profile_id)
  values (${one.jid}, (select id from chart_of_accounts where code='1150'), ${one.vat}, 0, 102),
         (${one.jid}, (select id from chart_of_accounts where code='${one.code}'), 0, ${one.vat}, 102)`);
assert.equal(health(), '');

console.log('input VAT catch-up and health check passed on a throwaway Postgres');
