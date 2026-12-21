/**
 * Run: npx --yes tsx lib/accounting/one-sale-one-recognition.test.ts
 * Pure tests: no database.
 */
import assert from 'node:assert/strict';
import {
  canonicalInvoiceRef,
  directCogsAllocationBlocked,
  findExistingSettlementForReceipt,
  invoiceRefsInText,
  receiptQuotesRecognisedInvoice,
  type SettlementCandidate,
  decideQuotedShopInvoiceReceipt,
  decideSupplementaryShopInvoiceReceipt,
} from './one-sale-one-recognition';

// Shop numbers in the spellings banks use
assert.deepEqual(invoiceRefsInText('INVESTECPBInv-2026-0017'), ['INV-2026-0017']);
assert.deepEqual(invoiceRefsInText('INV20260004'), ['INV-2026-0004']);
assert.deepEqual(invoiceRefsInText('Recognise AR INV-20261208-R8OV'), ['INV-20261208-R8OV']);
assert.deepEqual(invoiceRefsInText('PSTK_12796411065683503118'), []);
assert.deepEqual(invoiceRefsInText('KELPACK BIG001'), []);
assert.equal(canonicalInvoiceRef('inv-2026-17'), 'INV-2026-0017');
assert.equal(canonicalInvoiceRef('INV-20261130-ICL6'), 'INV-20261130-ICL6');

const candidates: SettlementCandidate[] = [
  // Finance settlement of the Finance twin of shop INV-2026-0017
  { journalId: 1286, entryNumber: 'JE-01266', date: '2026-12-08', amount: 69838.35, invoiceRefs: ['INV-20261208-R8OV', 'INV-2026-0017'] },
  { journalId: 1260, entryNumber: 'JE-01260', date: '2026-12-07', amount: 13710.88, invoiceRefs: ['INV-20261204-6A2S', 'INV-2026-0015'] },
  { journalId: 1249, entryNumber: 'JE-01249', date: '2026-12-02', amount: 15433, invoiceRefs: ['INV-20261201-A843', 'INV-2026-0010'] },
];

// Bank line quoting the shop number links to the existing settlement
assert.equal(
  findExistingSettlementForReceipt({ memo: 'INVESTECPBInv-2026-0017', amount: 69838.35, date: '2026-12-08', candidates })?.journalId,
  1286
);
assert.equal(
  findExistingSettlementForReceipt({ memo: 'INVESTECPBInv-2026-0015', amount: 13710.88, date: '2026-12-05', candidates })?.journalId,
  1260
);
// Quotes a number but the amount differs: no match (a person decides)
assert.equal(
  findExistingSettlementForReceipt({ memo: 'INVESTECPBInv-2026-0017', amount: 60729, date: '2026-12-08', candidates }),
  null
);
// Quotes a different invoice with the same amount: no match
assert.equal(
  findExistingSettlementForReceipt({ memo: 'Inv-2026-0099', amount: 15433, date: '2026-12-03', candidates }),
  null
);
// No number quoted, one settlement of that amount in the window: match
assert.equal(
  findExistingSettlementForReceipt({ memo: 'R026G4L140 ONGAVA', amount: 15433, date: '2026-12-03', candidates })?.journalId,
  1249
);
// Outside the window: no match
assert.equal(
  findExistingSettlementForReceipt({ memo: 'R026G4L140 ONGAVA', amount: 15433, date: '2027-01-30', candidates }),
  null
);
// Already linked to another bank line: not reused
assert.equal(
  findExistingSettlementForReceipt({
    memo: 'INVESTECPBInv-2026-0017', amount: 69838.35, date: '2026-12-08',
    candidates: candidates.map((c) => ({ ...c, alreadyReconciled: c.journalId === 1286 })),
  }),
  null
);
// Two same-amount settlements and no number: ambiguous
assert.equal(
  findExistingSettlementForReceipt({
    memo: 'FNB APP PAYMENT', amount: 15433, date: '2026-12-03',
    candidates: [...candidates, { journalId: 9, entryNumber: 'X', date: '2026-12-04', amount: 15433, invoiceRefs: [] }],
  }),
  null
);

// Revenue coding refused when the receipt quotes a recognised invoice
assert.equal(
  receiptQuotesRecognisedInvoice('INVESTECPBInv-2026-0017', ['INV-20261208-R8OV', 'INV-2026-0017']),
  'INV-2026-0017'
);
assert.equal(receiptQuotesRecognisedInvoice('PSTK_1279', ['INV-2026-0017']), null);

// Stock purchases may not go straight to COGS when COGS is relieved per sale
assert.equal(directCogsAllocationBlocked({ accountType: 'cogs', perpetualCogs: true }), true);
assert.equal(directCogsAllocationBlocked({ accountType: 'cogs', perpetualCogs: true, override: true }), false);
assert.equal(directCogsAllocationBlocked({ accountType: 'expense', perpetualCogs: true }), false);
assert.equal(directCogsAllocationBlocked({ accountType: 'cogs', perpetualCogs: false }), false);

// Receipt quoting a shop tax invoice whose SupplierAdvisor® copy was voided as expired (Ranmore case)
assert.deepEqual(
  decideQuotedShopInvoiceReceipt({
    amount: 19688,
    invoices: [{ shopNumber: 'INV-2026-0007', total: 19688, crm: { status: 'void', voidReason: 'expired_unpaid', financeInvoiceId: 40 }, liveRecognition: null }],
  }),
  { action: 'reinstate_and_settle' }
);
// Already recognised by a correction: the receipt becomes the settlement, no new recognition
assert.deepEqual(
  decideQuotedShopInvoiceReceipt({
    amount: 3082,
    invoices: [{ shopNumber: 'INV-2026-0008', total: 3082, crm: { status: 'void', voidReason: 'expired_unpaid', financeInvoiceId: 42 }, liveRecognition: 'JE-01394' }],
  }),
  { action: 'settle_against_existing_recognition', recognisedBy: 'JE-01394' }
);
// Open copy
assert.deepEqual(
  decideQuotedShopInvoiceReceipt({
    amount: 100,
    invoices: [{ shopNumber: 'INV-2026-0020', total: 100, crm: { status: 'sent', voidReason: '', financeInvoiceId: 60 }, liveRecognition: null }],
  }),
  { action: 'recognise_copy_and_settle' }
);
// Real cancellation, amount mismatch, no copy, several invoices: review
assert.equal(
  decideQuotedShopInvoiceReceipt({
    amount: 100,
    invoices: [{ shopNumber: 'INV-2026-0021', total: 100, crm: { status: 'void', voidReason: 'cancelled_by_staff', financeInvoiceId: 61 }, liveRecognition: null }],
  }).action,
  'review'
);
assert.equal(
  decideQuotedShopInvoiceReceipt({
    amount: 90,
    invoices: [{ shopNumber: 'INV-2026-0007', total: 100, crm: { status: 'void', voidReason: 'expired_unpaid', financeInvoiceId: 40 }, liveRecognition: null }],
  }).action,
  'review'
);
assert.equal(decideQuotedShopInvoiceReceipt({ amount: 100, invoices: [] }).action, 'review');
assert.equal(
  decideQuotedShopInvoiceReceipt({
    amount: 100,
    invoices: [
      { shopNumber: 'INV-2026-0007', total: 100, crm: null, liveRecognition: null },
      { shopNumber: 'INV-2026-0008', total: 100, crm: null, liveRecognition: null },
    ],
  }).action,
  'review'
);

console.log('one-sale-one-recognition: ok');

// Supplementary shop invoice (INV-2026-0021, transport supplement to INV-2026-0019): unpaid, unrecognised, exact amount
const supp = { shopNumber: 'INV-2026-0021', shopStatus: 'unpaid', isSupplementary: true, total: 11130.28, exVat: 9678.5, vat: 1451.78, liveRecognition: null };
assert.deepEqual(decideSupplementaryShopInvoiceReceipt({ amount: 11130.28, invoices: [supp] }), {
  action: 'recognise_supplement_from_receipt',
  exVat: 9678.5,
  vat: 1451.78,
});
// Not a supplementary invoice: unchanged behaviour (normal review path)
assert.deepEqual(decideSupplementaryShopInvoiceReceipt({ amount: 11130.28, invoices: [{ ...supp, isSupplementary: false }] }), { action: 'not_applicable' });
// Amount differs: review
assert.equal(decideSupplementaryShopInvoiceReceipt({ amount: 11000, invoices: [supp] }).action, 'review');
// Already paid: review
assert.equal(decideSupplementaryShopInvoiceReceipt({ amount: 11130.28, invoices: [{ ...supp, shopStatus: 'paid' }] }).action, 'review');
// Already recognised elsewhere: review
assert.equal(decideSupplementaryShopInvoiceReceipt({ amount: 11130.28, invoices: [{ ...supp, liveRecognition: 'JE-09999' }] }).action, 'review');
// Amounts do not add up: review
assert.equal(decideSupplementaryShopInvoiceReceipt({ amount: 11130.28, invoices: [{ ...supp, exVat: 9000 }] }).action, 'review');
// Several quoted invoices: not applicable
assert.deepEqual(decideSupplementaryShopInvoiceReceipt({ amount: 11130.28, invoices: [supp, supp] }), { action: 'not_applicable' });
console.log('supplementary shop invoice receipt: ok');
