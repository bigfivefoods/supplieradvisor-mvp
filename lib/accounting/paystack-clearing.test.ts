/**
 * Paystack clearing helpers.
 * Run: npx --yes tsx lib/accounting/paystack-clearing.test.ts
 */
import assert from 'node:assert/strict';
import {
  isPaystackPayout,
  matchPayoutToClearingReceipt,
  payoutSettlementLines,
  receiptDebitTarget,
} from './paystack-clearing';

// Payout detection
assert.equal(isPaystackPayout('PSTK_12796411065683503118'), true);
assert.equal(isPaystackPayout('pstk 12345'), true);
assert.equal(isPaystackPayout('INVESTECPBInv-2026-0017'), false);
assert.equal(isPaystackPayout(null, 'PAYSTACK PAYOUT'), true);

// Receipt target
assert.equal(receiptDebitTarget({ paymentMethod: 'paystack', clearingAccountId: 999, isReceivable: true }), 'paystack_clearing');
assert.equal(receiptDebitTarget({ paymentMethod: 'eft', clearingAccountId: 999, isReceivable: true }), 'bank');
assert.equal(receiptDebitTarget({ paymentMethod: 'paystack', clearingAccountId: null, isReceivable: true }), 'bank', 'no 1115 -> unchanged behaviour');
assert.equal(receiptDebitTarget({ paymentMethod: 'paystack', clearingAccountId: 999, isReceivable: false }), 'bank', 'supplier payments stay on bank');

// Palm Footwear: gross R1,668.08 booked 8 Dec, FNB received R1,611.29 on 9 Dec -> fee R56.79
const palm = { journalId: 1283, entryNumber: 'JE-01263', date: '2026-12-08', gross: 1668.08, cleared: false };
const m1 = matchPayoutToClearingReceipt({ payoutNet: 1611.29, payoutDate: '2026-12-09', receipts: [palm] });
assert.equal(m1.kind, 'match');
if (m1.kind === 'match') {
  assert.equal(m1.fee, 56.79);
  assert.equal(m1.gross, 1668.08);
}

// Exact amount (no fee) matches with fee 0
const exact = matchPayoutToClearingReceipt({ payoutNet: 1668.08, payoutDate: '2026-12-09', receipts: [palm] });
assert.equal(exact.kind, 'match');
if (exact.kind === 'match') assert.equal(exact.fee, 0);

// Payout larger than the receipt: not a match
assert.equal(matchPayoutToClearingReceipt({ payoutNet: 1700, payoutDate: '2026-12-09', receipts: [palm] }).kind, 'none');

// Implied fee too large (more than 6%)
assert.equal(matchPayoutToClearingReceipt({ payoutNet: 1500, payoutDate: '2026-12-09', receipts: [palm] }).kind, 'none');

// Already cleared receipts are ignored
assert.equal(matchPayoutToClearingReceipt({ payoutNet: 1611.29, payoutDate: '2026-12-09', receipts: [{ ...palm, cleared: true }] }).kind, 'none');

// Outside the date window
assert.equal(matchPayoutToClearingReceipt({ payoutNet: 1611.29, payoutDate: '2027-01-20', receipts: [palm] }).kind, 'none');

// Two candidates -> ambiguous, nothing posted automatically
const colleen = { journalId: 1293, entryNumber: 'JE-01269', date: '2026-12-09', gross: 1650, cleared: false };
const amb = matchPayoutToClearingReceipt({ payoutNet: 1611.29, payoutDate: '2026-12-09', receipts: [palm, colleen] });
assert.equal(amb.kind, 'ambiguous');

// Journal lines: Dr bank net, Dr fee, Cr clearing gross; balanced
const lines = payoutSettlementLines({ bankGlId: 3, clearingGlId: 50, feeGlId: 41, net: 1611.29, fee: 56.79, memo: 'Paystack payout PSTK_1' });
assert.deepEqual(lines.map((l) => [l.accountId, l.debit, l.credit]), [[3, 1611.29, 0], [41, 56.79, 0], [50, 0, 1668.08]]);
const noFee = payoutSettlementLines({ bankGlId: 3, clearingGlId: 50, feeGlId: 41, net: 100, fee: 0, memo: 'x' });
assert.equal(noFee.length, 2);

console.log('paystack-clearing.test.ts: ok');
