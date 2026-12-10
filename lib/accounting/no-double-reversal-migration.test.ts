/**
 * Applies supabase/migrations/20261210_no_double_reversal.sql to a throwaway local or CI Postgres and checks that a
 * second reversal of an already reversed journal is refused, whichever system posts it.
 * Refuses to run without NO_DOUBLE_REVERSAL_DATABASE_URL, and refuses any Supabase host (never production).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const url = process.env.NO_DOUBLE_REVERSAL_DATABASE_URL || '';
if (!url) {
  console.log('skip - NO_DOUBLE_REVERSAL_DATABASE_URL not set (never point this at production)');
  process.exit(0);
}
if (/onkklullmgrdqoertngp|wpchtkfkaavcjyfgmktn|supabase\.(co|com)|pooler/i.test(url)) {
  throw new Error('Refusing to run the no-double-reversal test against a Supabase host.');
}
function psql(sql: string): string {
  return execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A'], {
    encoding: 'utf8', input: sql, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function psqlFile(path: string) {
  execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', path], { stdio: 'pipe' });
}
function tryInsert(label: string, sql: string): { ok: boolean; msg: string; id: number } {
  try {
    const out = psql(sql);
    console.log('POSTED ', label, out);
    return { ok: true, msg: out, id: Number(out) };
  } catch (e) {
    const msg = String((e as { stderr?: string }).stderr || (e as Error).message);
    console.log('REFUSED', label, msg.split('\n')[0]);
    return { ok: false, msg, id: 0 };
  }
}
const ins = (profile: number, no: string, source: string, sid: string, meta: Record<string, unknown> = {}) =>
  "insert into public.journal_entries(profile_id, entry_number, source, source_id, metadata) values (" +
  profile + ", '" + no + "', '" + source + "', '" + sid + "', '" + JSON.stringify(meta) + "'::jsonb) returning id;";

psql("drop table if exists public.journal_entries cascade; create table public.journal_entries(id bigserial primary key, profile_id bigint, entry_number text, entry_date date default current_date, memo text, status text default 'posted', source text, source_id text, metadata jsonb default '{}'::jsonb);");
const mig = resolve('supabase/migrations/20261210_no_double_reversal.sql');
psqlFile(mig);
psqlFile(mig); // idempotent re-apply

// 1. Portal invoice reversed by a SupplierAdvisor® correction (stamped), then the shop voids it in the portal.
const a = tryInsert('portal invoice A', ins(102, 'BFG-INV-A', 'bfg_shop_invoice', 'shop-A')).id;
const ra = tryInsert('SA reversal of A', ins(102, 'REV-A', 'reversal', String(a), { reverses_journal_id: a })).id;
psql('update public.journal_entries set metadata = metadata || \'{"reversed_by_journal_id": ' + ra + '}\' where id = ' + a + ';');
let r = tryInsert('portal void after SA reversal', ins(102, 'VOID-A', 'bfg_shop_invoice_void', 'shop-A'));
assert.equal(r.ok, false);
assert.match(r.msg, /already reversed by REV-A/);

// 2. Portal void first, then a SupplierAdvisor® reversal.
const b = tryInsert('portal invoice B', ins(102, 'BFG-INV-B', 'bfg_shop_invoice', 'shop-B')).id;
assert.equal(tryInsert('portal void B', ins(102, 'VOID-B', 'bfg_shop_invoice_void', 'shop-B')).ok, true);
r = tryInsert('SA reversal after portal void', ins(102, 'REV-B', 'reversal', String(b), { reverses_journal_id: b }));
assert.equal(r.ok, false);
assert.match(r.msg, /already reversed by VOID-B/);

// 3. Second SupplierAdvisor® reversal without a stamp on the original.
const c = tryInsert('SA invoice C', ins(102, 'JE-C', 'invoice_recognition', '40')).id;
assert.equal(tryInsert('reversal C1', ins(102, 'REV-C1', 'reversal', String(c), { reverses_journal_id: c })).ok, true);
r = tryInsert('reversal C2', ins(102, 'REV-C2', 'reversal', String(c)));
assert.equal(r.ok, false);

// 4. Another profile with the same shop invoice id is independent.
assert.equal(tryInsert('profile 110 invoice', ins(110, 'V-1', 'bfg_shop_invoice', 'shop-A')).ok, true);
assert.equal(tryInsert('profile 110 void', ins(110, 'V-VOID', 'bfg_shop_invoice_void', 'shop-A')).ok, true);

// 5. Non-reversal sources are untouched.
assert.equal(tryInsert('bank allocation', ins(102, 'BA-1', 'bank_allocation', 'x')).ok, true);

console.log('no-double-reversal migration: ok');
