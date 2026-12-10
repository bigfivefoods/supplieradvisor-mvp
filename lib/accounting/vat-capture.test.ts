/**
 * Input and output VAT capture: bank allocations never post VAT gross, POs split ex-VAT / VAT / total,
 * and the health check finds bank lines whose VAT never reached 1150 or 2120. Pure functions only (no database).
 */
import assert from 'node:assert/strict';
import {
  bankLinesMissingVatPosting,
  buildBankAllocationLines,
  defaultVatAccountCode,
  isVatRegisteredSupplier,
  poVatSplit,
  vatAccountIdFromCoa,
  BANK_VAT_UNPOSTED_SQL,
} from '@/lib/accounting/vat-capture';
import { poInventoryJournalLines, poVatForAmount } from '@/lib/accounting/po-accept-books';

const sum = (xs: Array<{ debit: number; credit: number }>, k: 'debit' | 'credit') =>
  Math.round(xs.reduce((s, x) => s + x[k], 0) * 100) / 100;

// 1. default VAT accounts
assert.equal(defaultVatAccountCode(false), '1150');
assert.equal(defaultVatAccountCode(true), '2120');

// 2. outflow with VAT: Dr expense net, Dr 1150 VAT, Cr bank gross
{
  const r = buildBankAllocationLines({ amount: -1150, taxAmount: 150, bankGlId: 3, glAccountId: 34, taxGlAccountId: 7, memo: 'Office rent' });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.lines.map((l) => [l.account_id, l.debit, l.credit]), [[34, 1000, 0], [7, 150, 0], [3, 0, 1150]]);
    assert.equal(sum(r.lines, 'debit'), sum(r.lines, 'credit'));
  }
}

// 3. inflow with VAT: Dr bank gross, Cr income net, Cr 2120 VAT
{
  const r = buildBankAllocationLines({ amount: 575, taxAmount: 75, bankGlId: 3, glAccountId: 26, taxGlAccountId: 16 });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.lines.map((l) => [l.account_id, l.debit, l.credit]), [[3, 575, 0], [26, 0, 500], [16, 0, 75]]);
}

// 4. VAT but no VAT account: refused, never posted gross
{
  const r = buildBankAllocationLines({ amount: -1150, taxAmount: 150, bankGlId: 3, glAccountId: 34, taxGlAccountId: null });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /1150/);
  const i = buildBankAllocationLines({ amount: 575, taxAmount: 75, bankGlId: 3, glAccountId: 26 });
  assert.equal(i.ok, false);
  if (!i.ok) assert.match(i.error, /2120/);
}

// 5. no VAT: unchanged two-line journal
{
  const r = buildBankAllocationLines({ amount: -250, taxAmount: 0, bankGlId: 3, glAccountId: 41 });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.lines.map((l) => [l.account_id, l.debit, l.credit]), [[41, 250, 0], [3, 0, 250]]);
}

// 6. VAT at or above the bank amount is refused
assert.equal(buildBankAllocationLines({ amount: -100, taxAmount: 100, bankGlId: 3, glAccountId: 41, taxGlAccountId: 7 }).ok, false);

// 7. bank-reconciliation screen resolves the VAT account from its loaded chart of accounts
{
  const coa = [
    { id: 1, code: '1100', is_header: true },
    { id: 7, code: '1150', is_header: false },
    { id: 16, code: '2120', is_header: false },
  ];
  assert.equal(vatAccountIdFromCoa(coa, false), 7);
  assert.equal(vatAccountIdFromCoa(coa, true), 16);
  assert.equal(vatAccountIdFromCoa([{ id: 1, code: '1150', is_header: true }], false), null);
}

// 8. supplier VAT numbers and PO split
assert.equal(isVatRegisteredSupplier('4000000001'), true);
assert.equal(isVatRegisteredSupplier(' 4000 000 001 '), true);
assert.equal(isVatRegisteredSupplier(''), false);
assert.equal(isVatRegisteredSupplier('12345'), false);
assert.deepEqual(poVatSplit({ goodsExVat: 38677.5, poTaxAmount: 5801.63, supplierVatNumber: '4000000001' }), {
  exVat: 38677.5, vat: 5801.63, total: 44479.13, vatApplies: true,
});
// zero-VAT PO: as before
assert.deepEqual(poVatSplit({ goodsExVat: 132600, poTaxAmount: 0, supplierVatNumber: '4000000001' }), {
  exVat: 132600, vat: 0, total: 132600, vatApplies: false,
});
// PO carries VAT but the supplier is not VAT-registered: no input VAT
assert.equal(poVatSplit({ goodsExVat: 1000, poTaxAmount: 150, supplierVatNumber: null }).vatApplies, false);

// 9. PO inventory journal: Dr 1140 ex-VAT, Dr 1150 VAT, Cr AP total
{
  const lines = poInventoryJournalLines({ inventoryAccountId: 6, apAccountId: 172, amount: 38677.5, vat: 5801.63, vatAccountId: 7, purchaseOrderId: 6 });
  assert.deepEqual(lines.map((l) => [l.accountId, l.debit, l.credit]), [[6, 38677.5, 0], [7, 5801.63, 0], [172, 0, 44479.13]]);
  const plain = poInventoryJournalLines({ inventoryAccountId: 6, apAccountId: 172, amount: 132600 });
  assert.deepEqual(plain.map((l) => [l.accountId, l.debit, l.credit]), [[6, 132600, 0], [172, 0, 132600]]);
  // VAT without a VAT account is not posted (the callers refuse first)
  assert.equal(poInventoryJournalLines({ inventoryAccountId: 6, apAccountId: 172, amount: 100, vat: 15 }).length, 2);
}

// 10. goods receipt share of PO VAT
assert.equal(poVatForAmount({ amount: 19275, poGoodsExVat: 38677.5, poTaxAmount: 5801.63, supplierVatNumber: '4000000001' }), 2891.25);
assert.equal(poVatForAmount({ amount: 38677.5, poGoodsExVat: 38677.5, poTaxAmount: 5801.63, supplierVatNumber: '4000000001' }), 5801.63);
assert.equal(poVatForAmount({ amount: 14586, poGoodsExVat: 14586, poTaxAmount: 0, supplierVatNumber: '4000000001' }), 0);

// 11. health check: VAT on the bank line but none on the journal is flagged
{
  const bank = [
    { id: 'a', amount: -1150, tax_amount: 150, matched_journal_id: 10, allocation_status: 'allocated' },
    { id: 'b', amount: -1150, tax_amount: 150, matched_journal_id: 11, allocation_status: 'allocated' },
    { id: 'c', amount: 575, tax_amount: 75, matched_journal_id: 12, allocation_status: 'allocated' },
    { id: 'd', amount: -500, tax_amount: 0, matched_journal_id: 13, allocation_status: 'allocated' },
    { id: 'e', amount: -1150, tax_amount: 150, matched_journal_id: null, allocation_status: 'unallocated' },
  ];
  const lines = [
    { journal_entry_id: 10, account_code: '6200', debit: 1150, credit: 0 },
    { journal_entry_id: 11, account_code: '6200', debit: 1000, credit: 0 },
    { journal_entry_id: 11, account_code: '1150', debit: 150, credit: 0 },
    { journal_entry_id: 12, account_code: '4100', debit: 0, credit: 575 },
  ];
  assert.deepEqual(bankLinesMissingVatPosting(bank, lines).map((b) => b.id), ['a', 'c']);
  assert.match(BANK_VAT_UNPOSTED_SQL, /'1150'/);
  assert.match(BANK_VAT_UNPOSTED_SQL, /'2120'/);
}

console.log('vat-capture tests passed');
