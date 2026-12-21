/**
 * Bank reconciliation auto-match: invoices vs customer_invoices id safety.
 *
 * Run:
 *   NODE_OPTIONS="--conditions=react-server" npx --yes tsx --import ./lib/banking/test-support/register.mjs lib/banking/bank-automatch-invoice-id.test.ts
 *
 * Fixture mirrors Big Five Foods™ profile 102 offsets:
 *   customer_invoices.id 56 = White Star Cruises INV-2026-0022 (books twin invoices.id 55)
 *   invoices.id 56          = Shaka Nursery INV-2026-0023
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeDb, resetFakeDb, type Row } from './test-support/fake-supabase';
import type { CrmIdentityRow, IdentityRow } from './invoice-match-identity';
import { runAutoMatch } from './match-engine';
import { matchBankToInvoice } from '@/lib/accounting/allocate';
import {
  findBooksTwin,
  parseInvoiceMatchSource,
  resolveInvoiceMatchTarget,
} from './invoice-match-identity';

const PID = 102;

function fixture(extra?: { crmOnly?: boolean }) {
  const invoices: Row[] = [
    { id: 55, profile_id: PID, direction: 'receivable', invoice_number: 'INV-2026-0022', counterparty_name: 'White Star Cruises', status: 'sent', issue_date: '2026-12-15', due_date: '2026-12-22', total_amount: 10000, amount_paid: 0, currency: 'ZAR' },
    { id: 56, profile_id: PID, direction: 'receivable', invoice_number: 'INV-2026-0023', counterparty_name: 'Shaka Nursery', status: 'sent', issue_date: '2026-12-15', due_date: '2026-12-22', total_amount: 2500, amount_paid: 0, currency: 'ZAR' },
    { id: 57, profile_id: PID, direction: 'receivable', invoice_number: 'INV-2026-0024', counterparty_name: 'Rockpot', status: 'sent', issue_date: '2026-12-15', due_date: '2026-12-22', total_amount: 2500, amount_paid: 0, currency: 'ZAR' },
  ];
  const customer_invoices: Row[] = [
    { id: 56, profile_id: PID, invoice_number: 'INV-2026-0022', customer_name: 'White Star Cruises', status: 'sent', issue_date: '2026-12-15', due_date: '2026-12-22', total_amount: 10000, amount_paid: 0, currency: 'ZAR', metadata: { finance_invoice_id: 55 } },
    { id: 57, profile_id: PID, invoice_number: 'INV-2026-0023', customer_name: 'Shaka Nursery', status: 'sent', issue_date: '2026-12-15', due_date: '2026-12-22', total_amount: 2500, amount_paid: 0, currency: 'ZAR', metadata: { finance_invoice_id: 56 } },
  ];
  if (extra?.crmOnly) {
    customer_invoices.push({ id: 90, profile_id: PID, invoice_number: 'CRM-ONLY-90', customer_name: 'CRM Only Customer', status: 'sent', issue_date: '2026-12-16', due_date: '2026-12-23', total_amount: 7777, amount_paid: 0, currency: 'ZAR', metadata: {} });
    // invoices.id 90 belongs to a different customer entirely
    invoices.push({ id: 90, profile_id: PID, direction: 'receivable', invoice_number: 'INV-OTHER-90', counterparty_name: 'Other Books Customer', status: 'sent', issue_date: '2026-12-16', due_date: '2026-12-23', total_amount: 7777, amount_paid: 0, currency: 'ZAR' });
  }
  return {
    invoices,
    customer_invoices,
    bank_transactions: [
      { id: 501, profile_id: PID, amount: 10000, description: 'WHITE STAR CRUISES INV-2026-0022', reference: 'INV-2026-0022', counterparty_name: 'White Star Cruises', txn_date: '2026-12-18', allocation_status: 'unallocated', currency: 'ZAR', bank_account_id: 1 },
      { id: 502, profile_id: PID, amount: 7777, description: 'CRM ONLY CUSTOMER CRM-ONLY-90', reference: 'CRM-ONLY-90', counterparty_name: 'CRM Only Customer', txn_date: '2026-12-18', allocation_status: 'unallocated', currency: 'ZAR', bank_account_id: 1 },
    ],
    bank_match_rules: [],
    chart_of_accounts: [],
    payments: [],
    journal_entries: [],
    journal_lines: [],
  };
}

const row = (table: string, id: number) => fakeDb.tables[table].find((r) => Number(r.id) === id)!;

async function main() {
  // 1. Source selects the real date column on `invoices`
  const engineSrc = readFileSync('lib/banking/match-engine.ts', 'utf8');
  const invoiceSelects = [...engineSrc.matchAll(/\.from\('invoices'\)\s*\.select\(\s*([`'"])([\s\S]*?)\1|booksSelect =\s*\n?\s*'([^']*)'/g)].map((m) => m[2] ?? m[3] ?? '');
  assert.ok(invoiceSelects.length >= 1, 'expected invoices select in match-engine');
  for (const sel of invoiceSelects) {
    assert.ok(!/\binvoice_date\b/.test(sel), `invoices select must not use invoice_date: ${sel}`);
    assert.ok(/\bissue_date\b/.test(sel), `invoices select should use issue_date: ${sel}`);
  }

  // 2. Suggestions: books invoices load, CRM mirrors map to their books twin
  resetFakeDb(fixture());
  let preview = await runAutoMatch({ companyId: PID, dryRun: true, minConfidence: 80 });
  assert.ok(
    !fakeDb.selects.some((s) => s.table === 'invoices' && /\binvoice_date\b/.test(s.columns)),
    'runAutoMatch must not select invoice_date from invoices'
  );
  let r501 = preview.results.find((r) => r.bank_transaction_id === 501)!;
  let invSugs = (r501.suggestions || []).filter((s) => s.kind === 'invoice');
  assert.ok(invSugs.length >= 1, 'expected an invoice suggestion for the White Star receipt');
  const top = invSugs[0] as Extract<(typeof invSugs)[number], { kind: 'invoice' }>;
  assert.equal(top.invoice_number, 'INV-2026-0022');
  assert.equal(top.invoice_source, 'invoices');
  assert.equal(top.invoice_id, 55, 'White Star suggestion must point at books invoices.id 55, not CRM id 56');
  assert.ok(
    !invSugs.some((s) => s.kind === 'invoice' && s.invoice_source === 'customer_invoices'),
    'mirrored CRM invoices must not be suggested with CRM ids'
  );

  // 3. Apply auto-match settles White Star (invoices 55), never Shaka Nursery (invoices 56)
  resetFakeDb(fixture());
  const applied = await runAutoMatch({ companyId: PID, dryRun: false, minConfidence: 80 });
  const a501 = applied.results.find((r) => r.bank_transaction_id === 501)!;
  assert.equal(a501.applied, true, `auto-match should apply: ${a501.error || a501.detail}`);
  assert.equal(row('invoices', 55).status, 'paid', 'White Star invoices.id 55 should be paid');
  assert.equal(row('invoices', 56).status, 'sent', 'Shaka Nursery invoices.id 56 must be untouched');
  assert.equal(Number(row('invoices', 56).amount_paid), 0);
  assert.equal(Number(row('bank_transactions', 501).matched_invoice_id), 55);

  // 4. Books load failure (e.g. bad column): CRM ids are tagged customer_invoices and still resolve to the twin
  // Simulate the books load failing (as the missing invoice_date column did).
  resetFakeDb(fixture(), { invoices: ['issue_date'] });
  preview = await runAutoMatch({ companyId: PID, dryRun: true, minConfidence: 80 });
  r501 = preview.results.find((r) => r.bank_transaction_id === 501)!;
  invSugs = (r501.suggestions || []).filter((s) => s.kind === 'invoice');
  const crmTop = invSugs[0] as Extract<(typeof invSugs)[number], { kind: 'invoice' }>;
  assert.equal(crmTop.invoice_id, 56);
  assert.equal(crmTop.invoice_source, 'customer_invoices');
  resetFakeDb(fixture());
  // Apply path: suggestion carries source; simulate the apply with that source.
  const m4 = await matchBankToInvoice({
    profileId: PID,
    bankTxnId: 501,
    invoiceId: crmTop.invoice_id,
    invoiceSource: crmTop.invoice_source,
    invoiceNumber: crmTop.invoice_number,
  });
  assert.equal(m4.ok, true, JSON.stringify(m4));
  assert.equal(row('invoices', 55).status, 'paid', 'CRM id 56 must settle its twin White Star invoices.id 55');
  assert.equal(row('invoices', 56).status, 'sent', 'Shaka Nursery must not be settled by CRM id 56');

  // 5. Legacy caller (no source) passing CRM id 56 used to settle invoices 56; with the
  //    invoice number it now resolves to the CRM invoice's twin.
  resetFakeDb(fixture());
  const m5 = await matchBankToInvoice({ profileId: PID, bankTxnId: 501, invoiceId: 56, invoiceNumber: 'INV-2026-0022' });
  assert.equal(m5.ok, true, JSON.stringify(m5));
  assert.equal(row('invoices', 55).status, 'paid');
  assert.equal(row('invoices', 56).status, 'sent');

  // 6. Manual dropdown (legacy, no source, no number) still matches invoices.id 56 = Shaka
  resetFakeDb(fixture());
  fakeDb.tables.bank_transactions[0].amount = 2500;
  const m6 = await matchBankToInvoice({ profileId: PID, bankTxnId: 501, invoiceId: 56 });
  assert.equal(m6.ok, true, JSON.stringify(m6));
  assert.equal(row('invoices', 56).status, 'paid', 'manual invoices.id 56 settles Shaka Nursery');
  assert.equal(row('invoices', 55).status, 'sent');

  // 7. Explicit source 'invoices' with a wrong invoice number is refused
  resetFakeDb(fixture());
  const m7 = await matchBankToInvoice({ profileId: PID, bankTxnId: 501, invoiceId: 56, invoiceSource: 'invoices', invoiceNumber: 'INV-2026-0022' });
  assert.equal(m7.ok, false);
  assert.equal(row('invoices', 56).status, 'sent');
  assert.equal(row('invoices', 55).status, 'sent');

  // 8. CRM-only invoice (no books twin) with an id that collides with a books invoice
  resetFakeDb(fixture({ crmOnly: true }));
  const m8 = await matchBankToInvoice({ profileId: PID, bankTxnId: 502, invoiceId: 90, invoiceSource: 'customer_invoices', invoiceNumber: 'CRM-ONLY-90' });
  assert.equal(m8.ok, true, JSON.stringify(m8));
  assert.equal(row('customer_invoices', 90).status, 'paid', 'CRM-only invoice should be settled in customer_invoices');
  assert.equal(row('invoices', 90).status, 'sent', 'books invoices.id 90 (other customer) must be untouched');

  // 9. CRM-only invoice is suggested with source customer_invoices even when ids collide
  resetFakeDb(fixture({ crmOnly: true }));
  preview = await runAutoMatch({ companyId: PID, dryRun: true, minConfidence: 80 });
  const r502 = preview.results.find((r) => r.bank_transaction_id === 502)!;
  const s502 = (r502.suggestions || []).filter((s) => s.kind === 'invoice') as Array<{ invoice_id: number; invoice_source: string; invoice_number: string | null }>;
  assert.ok(s502.some((s) => s.invoice_id === 90 && s.invoice_source === 'customer_invoices' && s.invoice_number === 'CRM-ONLY-90'), JSON.stringify(s502));

  // 10. source 'invoices' never falls through to customer_invoices
  resetFakeDb(fixture());
  fakeDb.tables.invoices = fakeDb.tables.invoices.filter((r) => r.id !== 57);
  fakeDb.tables.customer_invoices.push({ id: 57, profile_id: PID, invoice_number: 'CRM-57', customer_name: 'X', status: 'sent', total_amount: 1, amount_paid: 0 });
  const m10 = await matchBankToInvoice({ profileId: PID, bankTxnId: 501, invoiceId: 57, invoiceSource: 'invoices' });
  assert.equal(m10.ok, false);
  assert.equal(row('customer_invoices', 57).status, 'sent');

  // Pure resolver checks
  assert.equal(parseInvoiceMatchSource('customer_invoices'), 'customer_invoices');
  assert.equal(parseInvoiceMatchSource('invoices'), 'invoices');
  assert.equal(parseInvoiceMatchSource('bogus'), null);
  const books = fixture().invoices;
  const crm56 = fixture().customer_invoices[0];
  const twin = findBooksTwin(crm56 as CrmIdentityRow, books as IdentityRow[]);
  assert.equal(twin?.id, 55);
  const res = resolveInvoiceMatchTarget({ invoiceId: 56, source: 'customer_invoices', books: books[1] as IdentityRow, crm: crm56 as CrmIdentityRow, crmTwin: twin });
  assert.deepEqual(res, { ok: true, source: 'invoices', id: 55, redirectedFromCrmId: 56 });

  console.log('bank-automatch-invoice-id.test.ts: all assertions passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
