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

console.log('one-sale-one-recognition: ok');
