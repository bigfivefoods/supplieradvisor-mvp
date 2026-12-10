/**
 * PROPOSED data correction, 10 Dec 2026: shop sales booked twice, receipts booked as sales,
 * and co-packer stock payments expensed to COGS (Big Five Foods, profile 102).
 *
 * NOT RUN. Needs Dr Craig Muller's explicit approval, then:
 *   npx tsx scripts/corrections/2026-12-10-shop-sale-double-count.ts            # dry run: reads only, prints the plan
 *   CONFIRM=shop-sale-double-count-2026-12-10 npx tsx scripts/corrections/2026-12-10-shop-sale-double-count.ts --apply
 *
 * Every step uses the app's own posting helpers (reversePostedJournal / postBalancedJournal), so entries get
 * normal JE numbers, period locks are honoured, and originals are stamped reversed_by_journal_id. Nothing is deleted.
 * Idempotent: a journal already stamped reversed_by_journal_id is skipped; a reclass already posted (same source_id) is skipped.
 * See docs/corrections/2026-12-10-shop-sale-double-count.md for the plain list.
 */
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { postBalancedJournal, reversePostedJournal } from '@/lib/accounting/post-journal';

const PROFILE_ID = 102;
const TAG = 'shop-sale-double-count-2026-12-10';
const APPLY = process.argv.includes('--apply') && process.env.CONFIRM === TAG;

type Reverse = { entry: string; expectBank?: number; expectRevenue?: number; reason: string; relinkBankTo?: string };
const REVERSALS: Reverse[] = [
  // Shop-ledger duplicates of sales already recognised by SupplierAdvisor (revenue + VAT + 1130)
  { entry: 'BFG-INV-2026-0006', expectRevenue: 5695.0, reason: 'Duplicate of JE-01245 INV-20261130-ICL6' },
  { entry: 'BFG-INV-2026-0015', expectRevenue: 11922.5, reason: 'Duplicate of JE-01255 INV-20261204-6A2S' },
  { entry: 'BFG-INV-2026-0016', expectRevenue: 1450.5, reason: 'Duplicate of JE-01261 INV-20261208-QJLC' },
  { entry: 'BFG-INV-2026-0017', expectRevenue: 60729.0, reason: 'Duplicate of JE-01264 INV-20261208-R8OV' },
  { entry: 'BFG-INV-2026-0018', expectRevenue: 18347.0, reason: 'Duplicate of JE-01267 INV-20261209-XZUZ' },
  // Their shop-ledger payments (second Dr bank for receipts already settled)
  { entry: 'BFG-PAY-6f89af64-8a14-4719-9bb0-ef7476654427', expectBank: 5695.0, reason: 'Duplicate of JE-01313 (INV-2026-0006 / ICL6)' },
  { entry: 'BFG-PAY-660170cc-c246-450a-8c4c-1750ae8b6e33', expectBank: 13710.88, reason: 'Duplicate of JE-01260 (INV-2026-0015 / 6A2S)' },
  { entry: 'BFG-PAY-a7c645b4-93c2-45dd-9d31-9ff3b545469c', expectBank: 1668.08, reason: 'Duplicate of JE-01263 (INV-2026-0016 / QJLC)' },
  { entry: 'BFG-PAY-a2d767b2-4936-4976-9851-d4d4c5965028', expectBank: 69838.35, reason: 'Duplicate of JE-01266 (INV-2026-0017 / R8OV)' },
  { entry: 'BFG-PAY-bd5431f6-fd45-40de-9623-931a4e5e4249', expectBank: 21099.05, reason: 'Duplicate of JE-01269 (INV-2026-0018 / XZUZ)' },
  // Bank receipts coded to Sales (VAT-inclusive) for invoices already settled: reverse, then link the bank line to the settlement
  { entry: 'JE-01212', expectRevenue: 517.0, reason: 'Receipt INV20260004 already settled by JE-01247', relinkBankTo: 'JE-01247' },
  { entry: 'JE-01310', expectRevenue: 15433.0, reason: 'Receipt Inv-2026-0010 already settled by JE-01249', relinkBankTo: 'JE-01249' },
  { entry: 'JE-01311', expectRevenue: 2870.0, reason: 'Receipt for INV-2026-0005 already settled by its shop payment', relinkBankTo: 'BFG-PAY-c4b4caf2-85fd-4739-9476-5aca0dcdabb7' },
  { entry: 'JE-01314', expectRevenue: 13710.88, reason: 'Receipt Inv-2026-0015 already settled by JE-01260', relinkBankTo: 'JE-01260' },
  { entry: 'JE-01315', expectRevenue: 69838.35, reason: 'Receipt Inv-2026-0017 already settled by JE-01266', relinkBankTo: 'JE-01266' },
  { entry: 'JE-01316', expectRevenue: 1611.29, reason: 'Paystack payout for INV-2026-0016, already settled by JE-01263', relinkBankTo: 'JE-01263' },
];

// Co-packer stock payments coded to 5110: move to the co-packer's AP account, as JE-01082..JE-01084 did for 5100.
const COGS_RECLASS: Array<{ entry: string; amount: number }> = [
  { entry: 'JE-01320', amount: 13727.2 },
  { entry: 'JE-01370', amount: 24172.16 },
  { entry: 'JE-01321', amount: 54603.77 },
  { entry: 'JE-01322', amount: 9671.52 },
];
const AP_CODE = '2180-0000012';
const FROM_COGS_CODE = '5110';

async function main() {
  const db = getSupabaseServer();
  const { data: coa } = await db.from('chart_of_accounts').select('id, code, account_type').eq('profile_id', PROFILE_ID);
  const byCode = new Map((coa || []).map((a) => [String(a.code), a]));
  const byId = new Map((coa || []).map((a) => [Number(a.id), a]));
  const apId = Number(byCode.get(AP_CODE)?.id);
  const cogsId = Number(byCode.get(FROM_COGS_CODE)?.id);
  if (!apId || !cogsId) throw new Error('Accounts ' + AP_CODE + ' / ' + FROM_COGS_CODE + ' not found');

  const entries = [...REVERSALS.map((r) => r.entry), ...REVERSALS.map((r) => r.relinkBankTo).filter(Boolean), ...COGS_RECLASS.map((c) => c.entry)] as string[];
  const { data: rows } = await db
    .from('journal_entries')
    .select('id, entry_number, entry_date, source, source_id, metadata')
    .eq('profile_id', PROFILE_ID)
    .in('entry_number', entries);
  const je = new Map((rows || []).map((r) => [String(r.entry_number), r]));
  const { data: lines } = await db
    .from('journal_lines')
    .select('journal_entry_id, account_id, debit, credit')
    .in('journal_entry_id', (rows || []).map((r) => Number(r.id)));
  const sums = (id: number) => {
    let revenue = 0, bank = 0;
    for (const l of lines || []) {
      if (Number(l.journal_entry_id) !== id) continue;
      const a = byId.get(Number(l.account_id));
      if (String(a?.account_type) === 'revenue') revenue += Number(l.credit) - Number(l.debit);
      if (String(a?.code) === '1110') bank += Number(l.debit) - Number(l.credit);
    }
    return { revenue: Math.round(revenue * 100) / 100, bank: Math.round(bank * 100) / 100 };
  };

  console.log(APPLY ? 'APPLYING (' + TAG + ')' : 'DRY RUN: nothing will be written');
  for (const r of REVERSALS) {
    const row = je.get(r.entry);
    if (!row) { console.log('MISSING', r.entry); continue; }
    const meta = (row.metadata || {}) as Record<string, unknown>;
    const s = sums(Number(row.id));
    const okAmt = (r.expectRevenue == null || s.revenue === r.expectRevenue) && (r.expectBank == null || s.bank === r.expectBank);
    if (meta.reversed_by_journal_id) { console.log('SKIP already reversed', r.entry); continue; }
    if (!okAmt) { console.log('STOP amount changed', r.entry, s); continue; }
    console.log('REVERSE', r.entry, row.entry_date, 'revenue', s.revenue, 'bank', s.bank, '-', r.reason);
    if (!APPLY) continue;
    const res = await reversePostedJournal({
      profileId: PROFILE_ID,
      journalId: Number(row.id),
      memo: 'Reversal of ' + r.entry + ': ' + r.reason,
      metadata: { correction: TAG },
    } as Parameters<typeof reversePostedJournal>[0]);
    if (!res.ok) { console.log('  FAILED', res.error); continue; }
    if (r.relinkBankTo && row.source === 'bank_allocation') {
      const target = je.get(r.relinkBankTo);
      if (target) {
        await db
          .from('bank_transactions')
          .update({ matched_journal_id: Number(target.id), updated_at: new Date().toISOString() })
          .eq('profile_id', PROFILE_ID)
          .eq('id', String(row.source_id));
        console.log('  bank line', row.source_id, 'now linked to', r.relinkBankTo);
      }
    }
  }

  for (const c of COGS_RECLASS) {
    const row = je.get(c.entry);
    if (!row) { console.log('MISSING', c.entry); continue; }
    const sourceId = TAG + ':' + c.entry;
    const { data: done } = await db.from('journal_entries').select('id').eq('profile_id', PROFILE_ID).eq('source', 'correction').eq('source_id', sourceId).limit(1);
    if (done && done.length) { console.log('SKIP already reclassed', c.entry); continue; }
    console.log('RECLASS', c.entry, row.entry_date, c.amount, FROM_COGS_CODE, '->', AP_CODE);
    if (!APPLY) continue;
    const res = await postBalancedJournal({
      profileId: PROFILE_ID,
      entryDate: String(row.entry_date),
      memo: 'Reclass ' + c.entry + ' co-packer payment from ' + FROM_COGS_CODE + ' COGS to AP ' + AP_CODE + ' (stock reaches COGS when sold)',
      source: 'correction',
      sourceId,
      currency: 'ZAR',
      createdBy: TAG,
      metadata: { correction: TAG, reclass_of: c.entry },
      lines: [
        { accountId: apId, debit: c.amount, credit: 0 },
        { accountId: cogsId, debit: 0, credit: c.amount },
      ],
    });
    if (!res.ok) console.log('  FAILED', res.error);
  }
  console.log('Also: void INV-20261113-BQ68 in Finance (reverses JE-01132); not done here.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
