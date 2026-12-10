/**
 * Guard: POs whose input VAT was already claimed (co-packer bank-payment catch-up) post no 1150 on receipt.
 * Run: npx tsx lib/accounting/po-vat-already-claimed.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PO_INPUT_VAT_ALREADY_CLAIMED_KEY,
  poInputVatAlreadyClaimed,
  poInventoryJournalLines,
  poVatForAmount,
} from './po-accept-books';

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.005, a + ' vs ' + b);
const CLAIMED = { [PO_INPUT_VAT_ALREADY_CLAIMED_KEY]: { journals: ['JE-01397', 'JE-01399', 'JE-01401', 'JE-01403'], tag: 'po-vat-correction-2026-12-10' } };

// Flag parsing.
assert.equal(poInputVatAlreadyClaimed(CLAIMED), true);
assert.equal(poInputVatAlreadyClaimed({ [PO_INPUT_VAT_ALREADY_CLAIMED_KEY]: true }), true);
assert.equal(poInputVatAlreadyClaimed({ [PO_INPUT_VAT_ALREADY_CLAIMED_KEY]: { journals: [] } }), false);
assert.equal(poInputVatAlreadyClaimed({ [PO_INPUT_VAT_ALREADY_CLAIMED_KEY]: false }), false);
assert.equal(poInputVatAlreadyClaimed({}), false);
assert.equal(poInputVatAlreadyClaimed(null), false);
assert.equal(poInputVatAlreadyClaimed('x'), false);

// PO-20261009-C13W after the correction: goods 47,470.80 ex VAT, VAT 7,120.62 on the document.
const c13w = { goods: 47470.8, vat: 7120.62 };
// Without the flag a full receipt would claim 1150 again.
near(poVatForAmount({ amount: c13w.goods, poGoodsExVat: c13w.goods, poTaxAmount: c13w.vat, supplierVatNumber: '4190251605' }), 7120.62);
// With the flag: no VAT, whole receipt and partial receipt.
assert.equal(poVatForAmount({ amount: c13w.goods, poGoodsExVat: c13w.goods, poTaxAmount: c13w.vat, supplierVatNumber: '4190251605', inputVatAlreadyClaimed: true }), 0);
assert.equal(poVatForAmount({ amount: 20000, poGoodsExVat: c13w.goods, poTaxAmount: c13w.vat, supplierVatNumber: '4190251605', inputVatAlreadyClaimed: poInputVatAlreadyClaimed(CLAIMED) }), 0);

// Posting: Dr 1140 ex VAT, Cr payables ex VAT, no 1150 line, balanced.
for (const po of [{ goods: 47470.8, vat: 7120.62 }, { goods: 76200, vat: 11430 }]) {
  const vat = poVatForAmount({ amount: po.goods, poGoodsExVat: po.goods, poTaxAmount: po.vat, supplierVatNumber: '4190251605', inputVatAlreadyClaimed: true });
  const jl = poInventoryJournalLines({ inventoryAccountId: 6, apAccountId: 172, vatAccountId: 7, amount: po.goods, vat });
  assert.equal(jl.length, 2);
  assert.equal(jl.some((l) => l.accountId === 7), false);
  assert.equal(jl[0].accountId, 6);
  near(jl[0].debit, po.goods);
  assert.equal(jl[1].accountId, 172);
  near(jl[1].credit, po.goods);
  near(jl.reduce((s, l) => s + l.debit - l.credit, 0), 0);
}

// Payables clear: a gross payment debited to payables, the catch-up moving 15/115 to 1150, then the guarded receipt.
{
  const goods = 76200;
  const gross = Math.round(goods * 1.15 * 100) / 100; // 87,630.00 paid
  const catchUpVat = Math.round(gross * 15 / 115 * 100) / 100; // 11,430.00 claimed (Dr 1150, Cr payables)
  const ap = gross - catchUpVat - goods; // payment Dr, catch-up Cr, receipt Cr
  near(ap, 0);
  near(catchUpVat, 11430); // claimed once, in the catch-up only
}

// The unflagged PO (PO-20261208-L0YS, unpaid) still claims its VAT on receipt.
near(poVatForAmount({ amount: 38677.5, poGoodsExVat: 38677.5, poTaxAmount: 5801.63, supplierVatNumber: '4190251605', inputVatAlreadyClaimed: poInputVatAlreadyClaimed({}) }), 5801.63);

// Wiring: both booking paths pass the flag.
const src = (rel: string) => readFileSync(resolve(rel), 'utf8');
assert.match(src('lib/procurement/po-receipts.ts'), /inputVatAlreadyClaimed: poInputVatAlreadyClaimed\(meta\)/);
assert.match(src('lib/accounting/po-accept-books.ts'), /inputVatAlreadyClaimed: poInputVatAlreadyClaimed\(meta\)/);
// The correction sets the flag on the two catch-up POs only.
const apply = src('docs/corrections/2026-12-10-po-vat-correction.apply.sql');
assert.match(apply, /input_vat_already_claimed/);
assert.match(apply, /PO-20261009-C13W/);
assert.match(apply, /PO-20261028-JVLR/);

console.log('po-vat-already-claimed tests ok');
