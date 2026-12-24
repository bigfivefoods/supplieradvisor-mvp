/**
 * Run: npx --yes tsx lib/accounting/cogs-dispatch.test.ts
 */
import assert from 'node:assert/strict';
import {
  cogsAtDispatchEnabled,
  cogsAtDispatchProfileIds,
  dispatchReliefLines,
  invoiceCogsCreditCode,
  planDispatchRelief,
  sastDate,
} from './cogs-dispatch';

assert.deepEqual([...cogsAtDispatchProfileIds(' 102, x, 0, 7 ')], [102, 7]);
assert.equal(cogsAtDispatchEnabled(102, '102'), true);
assert.equal(cogsAtDispatchEnabled(110, '102'), false);
assert.equal(cogsAtDispatchEnabled(102, ''), false);
assert.equal(cogsAtDispatchEnabled(102, null), false);

// Off → invoice still credits inventory (unchanged); on → held in 2130 until dispatch
assert.equal(invoiceCogsCreditCode(102, ''), '1140');
assert.equal(invoiceCogsCreditCode(102, '102'), '2130');
assert.equal(invoiceCogsCreditCode(110, '102'), '1140');

// Dispatch of 100 OnePot at R26.52 (allocation path) → R2,652.00
const ok = planDispatchRelief({ id: 92, profile_id: 102, movement_type: 'issue', quantity: '-100', unit_cost: '26.5200', reference_type: 'stock_allocation' });
assert.equal(ok.skip, null);
assert.equal(ok.amount, 2652);
assert.equal(ok.quantity, 100);

// Reservations, releases, receipts, count adjustments and non-order issues post nothing
assert.equal(planDispatchRelief({ id: 1, profile_id: 102, movement_type: 'reserve', quantity: 0, unit_cost: 26.52, reference_type: 'stock_allocation' }).skip, 'not_issue');
assert.equal(planDispatchRelief({ id: 2, profile_id: 102, movement_type: 'release', quantity: 0, unit_cost: 26.52, reference_type: 'stock_allocation' }).skip, 'not_issue');
assert.equal(planDispatchRelief({ id: 3, profile_id: 102, movement_type: 'adjustment', quantity: -5, unit_cost: 26.52, reference_type: 'count' }).skip, 'not_issue');
assert.equal(planDispatchRelief({ id: 4, profile_id: 102, movement_type: 'issue', quantity: -5, unit_cost: 26.52, reference_type: 'manual' }).skip, 'not_order_dispatch');
assert.equal(planDispatchRelief({ id: 5, profile_id: 102, movement_type: 'issue', quantity: 5, unit_cost: 26.52, reference_type: 'shop_order' }).skip, 'no_qty');
assert.equal(planDispatchRelief({ id: 6, profile_id: 102, movement_type: 'issue', quantity: -5, unit_cost: 0, reference_type: 'shop_order' }).skip, 'no_cost');

// Journal: Dr 2130 · Cr 1140, balanced
const lines = dispatchReliefLines({ clearingAccountId: 17, inventoryAccountId: 6, amount: 2652, memo: 'm' });
assert.deepEqual(lines.map((l) => [l.accountId, l.debit, l.credit]), [[17, 2652, 0], [6, 0, 2652]]);

// Dates are South African calendar dates
assert.equal(sastDate('2026-12-10T23:30:00Z'), '2026-12-11');
assert.equal(sastDate('2026-12-10T13:31:08Z'), '2026-12-10');

console.log('cogs-dispatch tests passed');
