/**
 * VAT on purchase orders. Run: npx tsx lib/procurement/po-vat.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  SA_VAT_RATE,
  computePoVat,
  defaultPoVatRate,
  normalizeVatTreatment,
  parsePoVatRate,
  poMoneyColumns,
  poVatRateOf,
} from './po-vat';
import { normalizePoItems } from './types';
import { poInventoryJournalLines, poVatForAmount } from '../accounting/po-accept-books';
import { buildPurchaseOrderPdf } from './po-document-pdf';
import { purchaseOrderEmailHtml } from './po-email';

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.005, a + ' vs ' + b);

async function main() {
  // PO-20261208-L0YS: 750 @ 25.70 and 750 @ 25.87, 15% VAT.
  const lines = [
    { item_name: 'Fortified Porridge Banana - 1kg', product_id: 8, quantity: 750, unit_price: 25.7 },
    { item_name: 'Fortified Porridge Original - 1kg', product_id: 6, quantity: 750, unit_price: 25.87 },
  ];
  const t = computePoVat(lines, SA_VAT_RATE);
  near(t.subtotal, 38677.5);
  near(t.vat, 5801.63);
  near(t.total, 44479.13);
  near(t.items.reduce((s, l) => s + l.vat_amount, 0), t.vat);
  near(t.items[0].line_total_incl_vat, 19275 + t.items[0].vat_amount);
  assert.equal(t.items[0].vat_treatment, 'standard');

  // Re-pricing must keep VAT: the money columns are subtotal, tax and an INCLUSIVE total (the bug wrote total = subtotal).
  const cols = poMoneyColumns(t);
  near(cols.total_amount, 44479.13);
  near(cols.tax_amount, 5801.63);
  near(cols.subtotal, 38677.5);
  assert.notEqual(cols.total_amount, cols.subtotal);

  // No VAT: totals equal the goods.
  const none = computePoVat(lines, 0);
  near(none.vat, 0);
  near(none.total, 38677.5);

  // A zero-rated or exempt line carries no VAT; the rest still does.
  const mixed = computePoVat(
    [
      { item_name: 'Taxable', quantity: 10, unit_price: 100 },
      { item_name: 'Zero-rated', quantity: 10, unit_price: 100, vat_treatment: 'zero_rated' as const },
      { item_name: 'Exempt', quantity: 1, unit_price: 50, vat_treatment: 'exempt' as const },
    ],
    SA_VAT_RATE
  );
  near(mixed.subtotal, 2050);
  near(mixed.taxableSubtotal, 1000);
  near(mixed.vat, 150);
  near(mixed.total, 2200);
  assert.equal(mixed.items[1].vat_amount, 0);
  assert.equal(mixed.items[2].vat_amount, 0);
  near(mixed.items[0].vat_amount, 150);

  // Defaults: 15% for a VAT-registered South African supplier only.
  assert.equal(defaultPoVatRate('4190251605'), 0.15);
  assert.equal(defaultPoVatRate(null), 0);
  assert.equal(defaultPoVatRate(''), 0);
  assert.equal(defaultPoVatRate('1234567890'), 0);
  assert.deepEqual(parsePoVatRate(undefined), { ok: true, rate: null });
  assert.deepEqual(parsePoVatRate(0.15), { ok: true, rate: 0.15 });
  assert.deepEqual(parsePoVatRate(0), { ok: true, rate: 0 });
  assert.equal(parsePoVatRate(0.2).ok, false);
  assert.equal(normalizeVatTreatment('zero-rated'), 'zero_rated');
  assert.equal(normalizeVatTreatment('Exempt'), 'exempt');
  assert.equal(normalizeVatTreatment(undefined), 'standard');

  // The rate a stored PO carries.
  assert.equal(poVatRateOf({ metadata: { po_desk: { vat_rate: 0.15 } } }), 0.15);
  assert.equal(poVatRateOf({ metadata: { vat_rate: 0 }, tax_amount: 10, subtotal: 100 }), 0);
  assert.equal(poVatRateOf({ tax_amount: 5801.63, subtotal: 38677.5 }), 0.15);
  assert.equal(poVatRateOf({ tax_amount: 0, subtotal: 132600, metadata: {} }), 0);
  assert.equal(poVatRateOf({}), 0);

  // normalizePoItems keeps the VAT treatment.
  const norm = normalizePoItems([{ item_name: 'X', quantity: 1, unit_price: 10, vat_treatment: 'zero_rated' }]);
  assert.ok('items' in norm && norm.items[0].vat_treatment === 'zero_rated');

  // Receipt posting for this PO: Dr 1140 38,677.50, Dr 1150 5,801.63, Cr co-packer payables 44,479.13.
  const vat = poVatForAmount({ amount: 38677.5, poGoodsExVat: 38677.5, poTaxAmount: 5801.63, supplierVatNumber: '4190251605' });
  near(vat, 5801.63);
  const jl = poInventoryJournalLines({ inventoryAccountId: 1, apAccountId: 2, vatAccountId: 3, amount: 38677.5, vat });
  near(jl[0].debit, 38677.5);
  near(jl[1].debit, 5801.63);
  near(jl[2].credit, 44479.13);
  near(jl.reduce((s, l) => s + l.debit - l.credit, 0), 0);

  // PDF: per-line VAT and the three totals.
  const pdf = await buildPurchaseOrderPdf({
    number: 'PO-VAT-1',
    currency: 'ZAR',
    items: t.items,
    totalAmount: t.total,
    vatRate: 0.15,
    subtotalAmount: t.subtotal,
    vatAmount: t.vat,
    buyer: { name: 'Big Five Foods', vat_number: '4280321847' },
    supplier: { name: 'Co-packer', vat_number: '4190251605' },
  });
  const raw = pdf.toString('latin1');
  const parts: string[] = [];
  const hex = /<([0-9a-fA-F]+)>/g;
  let m: RegExpExecArray | null;
  while ((m = hex.exec(raw))) {
    if (m[1].length >= 2 && m[1].length % 2 === 0) parts.push(Buffer.from(m[1], 'hex').toString('latin1'));
  }
  const text = parts.join('');
  assert.match(text, /Unit ex VAT/);
  assert.match(text, /Incl VAT/);
  assert.match(text, /Subtotal \(ex VAT\)/);
  assert.match(text, /VAT 15%/);
  assert.match(text, /Order total \(incl VAT\)/);
  assert.match(text, /44,479\.13/);
  assert.match(text, /38,677\.50/);
  assert.match(text, /5,801\.63/);
  assert.match(text, /not a tax invoice/i);

  // Email shows the VAT-inclusive total.
  const html = purchaseOrderEmailHtml({
    supplierName: 'Co-packer',
    buyerName: 'Big Five Foods',
    number: 'PO-VAT-1',
    totalLabel: 'R 44,479.13',
    subtotalLabel: 'R 38,677.50',
    vatLabel: 'VAT 15%: R 5,801.63',
    senderCopied: true,
  });
  assert.match(html, /incl\. VAT/);
  assert.match(html, /44,479\.13/);
  assert.match(html, /5,801\.63/);

  // Wiring: every path that writes PO money columns goes through computePoVat (the old code wrote total = subtotal).
  const src = (rel: string) => readFileSync(resolve(rel), 'utf8');
  const route = src('app/api/suppliers/purchase-orders/route.ts');
  assert.match(route, /computePoVat\(normalized\.items, vatRate\)/);
  assert.match(route, /tax_amount: vatTotals\.vat/);
  assert.match(route, /poVatRateOf\(po\)/);
  assert.doesNotMatch(route, /subtotal: normalized\.total/);
  const price = src('lib/commercial/po-price.ts');
  assert.match(price, /computePoVat\(priced\.items, rate\)/);
  assert.doesNotMatch(price, /subtotal: priced\.total/);
  const parties = src('lib/procurement/po-parties.ts');
  assert.match(parties, /computePoVat\(priced\.items, vatRate\)/);
  assert.doesNotMatch(parties, /total_amount: priced\.total/);
  assert.doesNotMatch(parties, /subtotal: priced\.total/);

  console.log('po-vat tests ok');
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
