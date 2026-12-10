/**
 * Bank feed re-delivery dedupe.
 * Run: npx --yes tsx lib/banking/dedupe.test.ts
 */
import assert from 'node:assert/strict';
import { balanceKey, dropBalanceDuplicates } from './dedupe';
import type { CanonicalTxn } from './types';


assert.equal(balanceKey('2026-08-22', -8, 3039.96), '2026-08-22|-800|303996');
assert.equal(balanceKey('2026-08-22T12:00:00Z', -8, 3039.96), '2026-08-22|-800|303996');
assert.equal(balanceKey('2026-08-22', -8, null), null);
assert.equal(balanceKey('2026-08-22', 0, 10), null);

const t = (d: string, amt: number, bal: number | null, desc: string, id: string): CanonicalTxn =>
  ({ provider: 'fnb', provider_txn_id: id, booked_at: d, amount: amt, currency: 'ZAR', description: desc, reference: null, counterparty: null, balance_after: bal, raw: {} } as CanonicalTxn);

// Re-delivered fee with a date suffix: same date, amount and balance -> dropped.
const existing = new Set([balanceKey('2026-08-22', -8, 3039.96)!]);
const r1 = dropBalanceDuplicates([t('2026-08-22', -8, 3039.96, 'DECLINED FOREIGN T 485442*3674  21 AUG', 'b')], existing);
assert.equal(r1.dropped, 1);
assert.equal(r1.keep.length, 0);

// Four genuine R8 fees on one day have different running balances -> all kept.
const fees = [3063.96, 3055.96, 3047.96, 3039.96].map((b, i) => t('2026-08-22', -8, b, 'DECLINED FOREIGN T 485442*3674', 'f' + i));
assert.equal(dropBalanceDuplicates(fees, new Set()).keep.length, 4);

// Same batch carrying both copies -> one kept.
const both = [fees[0], t('2026-08-22', -8, 3063.96, 'DECLINED FOREIGN T 485442*3674  21 AUG', 'x')];
assert.equal(dropBalanceDuplicates(both, new Set()).keep.length, 1);

// Unknown balance falls back to provider id only -> kept.
assert.equal(dropBalanceDuplicates([t('2026-08-22', -8, null, 'X', 'n')], existing).keep.length, 1);

console.log('dedupe.test.ts: ok');
