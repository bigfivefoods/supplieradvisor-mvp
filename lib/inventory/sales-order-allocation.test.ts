/** Unit tests: admin sales orders ↔ stock allocation (in-memory port; no database). Run: npx tsx lib/inventory/sales-order-allocation.test.ts */
import assert from 'node:assert/strict';
import { dispatchRefusedMessage, salesOrderLines, salesOrderPhase, syncSalesOrderStock, type SoStockPort } from './sales-order-allocation';

let passed = 0;
const ok = (name: string) => {
  passed += 1;
  console.log('ok - ' + name);
};

/** Mimics the SQL: holds capped by free stock, the rest short; dispatch issues the line and frees its hold. */
function fakePort(onHand: Record<number, number>, opts: { unavailable?: boolean } = {}) {
  type A = { ref: string; lineNo: number; productId: number; ordered: number; held: number; status: 'open' | 'dispatched' | 'released' };
  const allocs: A[] = [];
  const issues: Array<{ ref: string; lineNo: number; qty: number }> = [];
  const held = (pid: number) => allocs.filter((a) => a.status === 'open' && a.productId === pid).reduce((s, a) => s + a.held, 0);
  const find = (ref: string, lineNo: number) => allocs.find((a) => a.ref === ref && a.lineNo === lineNo);
  const un = { ok: false as const, code: 'allocation_unavailable', message: 'not installed' };
  const port: SoStockPort = {
    defaultWarehouseId: async () => 1,
    async allocate(p) {
      if (opts.unavailable) return un;
      let a = find(p.ref, p.lineNo);
      if (a && a.status !== 'open') return { ok: true, shortAdded: 0 };
      if (!a) {
        a = { ref: p.ref, lineNo: p.lineNo, productId: p.productId, ordered: 0, held: 0, status: 'open' };
        allocs.push(a);
      }
      const shortBefore = a.ordered - a.held;
      a.held = 0;
      a.productId = p.productId;
      a.ordered = p.quantity;
      a.held = Math.min(p.quantity, Math.max(0, (onHand[p.productId] || 0) - held(p.productId)));
      return { ok: true, shortAdded: Math.max(0, a.ordered - a.held - shortBefore) };
    },
    async release(p) {
      if (opts.unavailable) return un;
      const a = find(p.ref, p.lineNo);
      if (a && a.status === 'open') a.status = 'released';
      return { ok: true };
    },
    async dispatch(p) {
      if (opts.unavailable) return un;
      const a = find(p.ref, p.lineNo);
      const room = (onHand[p.productId] || 0) - held(p.productId) + (a && a.status === 'open' ? a.held : 0);
      if (room < p.quantity) return { ok: false, code: 'BFG_NEGATIVE_STOCK', message: 'not enough' };
      onHand[p.productId] -= p.quantity;
      if (a) a.status = 'dispatched';
      issues.push({ ref: p.ref, lineNo: p.lineNo, qty: p.quantity });
      return { ok: true };
    },
    async openLines(p) {
      if (opts.unavailable) throw new Error('allocation_unavailable');
      return allocs.filter((a) => a.ref === p.ref && a.status === 'open').map((a) => a.lineNo);
    },
    async dispatchHeadroom(p) {
      if (opts.unavailable) throw new Error('allocation_unavailable');
      const own = allocs.filter((a) => a.ref === p.ref && a.status === 'open' && a.productId === p.productId).reduce((s, a) => s + a.held, 0);
      return (onHand[p.productId] || 0) - held(p.productId) + own;
    },
  };
  return { port, allocs, issues, onHand };
}

const base = { profileId: 102, actor: 'test' };
const order = (over: Record<string, unknown> = {}) => ({
  id: 501,
  order_number: 'SO-TEST-1',
  customer_name: 'Test Customer',
  status: 'confirmed',
  items: [
    { product_id: 1, name: 'Chicken', quantity: 30 },
    { description: 'Delivery fee', quantity: 1 },
    { product_id: 2, name: 'Original', quantity: 5 },
  ],
  ...over,
});

async function main() {
  // statuses
  assert.equal(salesOrderPhase('Confirmed'), 'allocate');
  assert.equal(salesOrderPhase('invoiced'), 'allocate');
  assert.equal(salesOrderPhase('shipped'), 'dispatch');
  assert.equal(salesOrderPhase('cancelled'), 'release');
  assert.equal(salesOrderPhase('draft'), 'none');
  assert.equal(salesOrderPhase('weird'), 'none');
  ok('status phases');

  // lines: non-goods lines skipped, line numbers are item indexes
  assert.deepEqual(salesOrderLines(order().items).map((l) => [l.lineNo, l.productId, l.quantity]), [[0, 1, 30], [2, 2, 5]]);
  ok('goods lines keyed by item index');

  // create confirmed: allocates, never refused, shortfall reported
  {
    const f = fakePort({ 1: 20, 2: 10 });
    const o = await syncSalesOrderStock(f.port, order(), { ...base, previousStatus: null });
    assert.equal(o.phase, 'allocate');
    assert.deepEqual(o.failures, []);
    assert.deepEqual(o.shorts.map((s) => [s.name, s.qty]), [['Chicken', 10]]);
    assert.match(o.shortText || '', /Chicken short by 10 \(SO-TEST-1\)/);
    assert.deepEqual(f.allocs.map((a) => [a.ref, a.lineNo, a.held]), [['SO-501', 0, 20], ['SO-501', 2, 5]]);
    ok('create confirmed allocates; short recorded, order accepted');

    // edit: quantity down, line removed -> re-target and release
    const edited = order({ items: [{ product_id: 1, name: 'Chicken', quantity: 12 }] });
    const o2 = await syncSalesOrderStock(f.port, edited, { ...base, previousStatus: 'confirmed' });
    assert.deepEqual(o2.shorts, []);
    assert.deepEqual(f.allocs.map((a) => [a.lineNo, a.held, a.status]), [[0, 12, 'open'], [2, 5, 'released']]);
    ok('edit re-targets quantities and releases removed lines');

    // replaying the same edit changes nothing
    const o3 = await syncSalesOrderStock(f.port, edited, { ...base, previousStatus: 'confirmed' });
    assert.deepEqual(o3.shorts, []);
    assert.equal(f.allocs.length, 2);
    ok('replay is idempotent');

    // ship: issues through the allocation, on hand drops
    const o4 = await syncSalesOrderStock(f.port, { ...edited, status: 'shipped' }, { ...base, previousStatus: 'confirmed' });
    assert.deepEqual(o4.failures, []);
    assert.deepEqual(f.issues, [{ ref: 'SO-501', lineNo: 0, qty: 12 }]);
    assert.equal(f.onHand[1], 8);
    ok('ship dispatches each line once');

    // shipped -> delivered: no second issue
    const o5 = await syncSalesOrderStock(f.port, { ...edited, status: 'delivered' }, { ...base, previousStatus: 'shipped' });
    assert.equal(o5.skipped, 'no_change');
    assert.equal(f.issues.length, 1);
    ok('delivered after shipped posts nothing');
  }

  // ship refused when goods are not physically there; nothing posted at all
  {
    const f = fakePort({ 1: 20, 2: 10 });
    const o = order({ status: 'shipped' });
    const r = await syncSalesOrderStock(f.port, o, { ...base, previousStatus: 'confirmed' });
    assert.equal(r.failures.length, 1);
    assert.equal(r.failures[0].lineNo, 0);
    assert.equal(f.issues.length, 0, 'Original must not ship when Chicken is refused');
    assert.match(dispatchRefusedMessage(r, o), /Chicken/);
    ok('ship refused as a whole when one line lacks stock (on hand never below zero)');
  }

  // another order's holds count against the ship
  {
    const f = fakePort({ 1: 20 });
    await syncSalesOrderStock(f.port, order({ id: 600, items: [{ product_id: 1, name: 'Chicken', quantity: 15 }] }), { ...base, previousStatus: null });
    const r = await syncSalesOrderStock(f.port, order({ id: 601, status: 'shipped', items: [{ product_id: 1, name: 'Chicken', quantity: 10 }] }), { ...base, previousStatus: 'draft' });
    assert.equal(r.failures.length, 1);
    ok("stock held for an earlier order can't be shipped to a later one");
  }

  // cancel and delete release everything
  {
    const f = fakePort({ 1: 100, 2: 100 });
    await syncSalesOrderStock(f.port, order(), { ...base, previousStatus: null });
    const r = await syncSalesOrderStock(f.port, order({ status: 'cancelled' }), { ...base, previousStatus: 'confirmed' });
    assert.equal(r.phase, 'release');
    assert.ok(f.allocs.every((a) => a.status === 'released'));
    ok('cancel releases every line');

    await syncSalesOrderStock(f.port, order({ id: 777 }), { ...base, previousStatus: null });
    await syncSalesOrderStock(f.port, order({ id: 777 }), { ...base, previousStatus: 'confirmed', deleting: true });
    assert.ok(f.allocs.filter((a) => a.ref === 'SO-777').every((a) => a.status === 'released'));
    ok('delete releases every line');
  }

  // web orders are left to shop sync
  {
    const f = fakePort({ 1: 100 });
    const r = await syncSalesOrderStock(f.port, order({ metadata: { shop_order_ref: 'BFG-123' } }), { ...base, previousStatus: null });
    assert.equal(r.skipped, 'shop_order');
    assert.equal(f.allocs.length, 0);
    ok('bigfivegroup.africa web orders skipped (shop sync owns them)');
  }

  // before the migration: soft no-op
  {
    const f = fakePort({ 1: 100 }, { unavailable: true });
    const a = await syncSalesOrderStock(f.port, order(), { ...base, previousStatus: null });
    const d = await syncSalesOrderStock(f.port, order({ status: 'shipped' }), { ...base, previousStatus: 'confirmed' });
    assert.equal(a.skipped, 'not_enabled');
    assert.equal(d.skipped, 'not_enabled');
    assert.deepEqual(d.failures, []);
    ok('allocation not installed -> soft no-op, status change not blocked');
  }

  console.log('\n' + passed + ' passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
