/**
 * Run: npx --yes tsx lib/bfg-shop-sync/shop-order-stock.test.ts
 * Web-order stock: nothing is deducted at packing; dispatch or courier collection issues ONE movement per order line;
 * cancel after issue returns it once; orders already shipped at the 10 Dec 2026 reset are covered and never deducted
 * again (Komani was deducted by the reset; Caledon was never in the count). In-memory fakes only.
 */
import assert from 'node:assert/strict';
import { createFakePorts, FakeDb, FakeStock } from './fakes';
import { handleOrderCancelled, handleOrderRefund, handleOrderStatus, type HandlerCtx } from './handlers';
import {
  allocationPhase,
  applyShopOrderStock,
  fulfilmentPhase,
  isCoveredByAdjustment,
  lineKeys,
  readStockMeta,
  SHOP_STOCK_COVERED_BEFORE_ISO,
  stockLinesFromItems,
} from './shop-order-stock';
import type { Row } from './ports';

const BEFORE = '2026-12-10T09:00:00.000Z';
const AFTER = '2026-12-10T12:00:00.000Z'; // after the 11:30Z cutoff
const REF = 'bfg-shop-test0001';

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (e) {
    console.error(`FAIL - ${name}`);
    throw e;
  }
}

const ITEMS = [
  { product_id: 2, quantity: 40, name: 'One-Pot Meal · Chicken · 1kg' },
  { product_id: 3, quantity: 10, name: 'One-Pot Meal · Beef · 1kg' },
  { product_id: null, quantity: 1, name: 'Transport' },
];

function setup(opts: { status?: string; version?: string | null; stockOnHand?: Record<number, number>; ref?: string; allocation?: 'on' | 'off' | 'unavailable' } = {}) {
  const db = new FakeDb();
  const stock = new FakeStock();
  stock.allocation = opts.allocation ?? 'off';
  for (const [p, q] of Object.entries(opts.stockOnHand ?? { 2: 100, 3: 100 })) stock.setOnHand(Number(p), q);
  const ref = opts.ref ?? REF;
  const order: Row = {
    id: 7001,
    order_number: 'SO-TEST-1',
    status: opts.status ?? 'confirmed',
    items: ITEMS,
    metadata: { shop_order_ref: ref, ...(opts.version === null ? {} : { shop_status_state_version: opts.version ?? BEFORE }) },
  };
  db.orders.push(order);
  const ports = createFakePorts(db, Date.parse(AFTER), stock);
  const mk = (event: string, version: string): HandlerCtx => ({
    ports,
    profileId: 102,
    bankAccountId: null,
    envelope: { contract_version: '1.0', event, idempotency_key: `${event}:${version}`, state_version: version, sent_at: version, dry_run: false, profile_id: 102, outbox_id: 'o', attempt: 1 } as HandlerCtx['envelope'],
  });
  const status = (fulfilment: string, version: string) =>
    handleOrderStatus(mk('order.status', version), {
      reference: ref, fulfilment_status: fulfilment, payment_status: 'paid', courier: '', tracking_reference: '', expected_delivery_date: null, delivered_at: null,
    });
  return { db, stock, order, ports, mk, status, ref };
}
const stockMeta = (o: Row) => readStockMeta(o.metadata);

(async () => {
  await test('fulfilment phases: only dispatched and later issue; packed, dispatching and others do nothing', async () => {
    for (const f of ['dispatched', 'out_for_delivery', 'delivered', 'completed']) assert.equal(fulfilmentPhase(f), 'issue');
    for (const f of ['processing', 'dispatching', 'received', 'confirmed', 'on_hold', 'delayed', 'cancelled', '']) assert.equal(fulfilmentPhase(f), null);
  });

  await test('goods lines only: transport and lines without a product are skipped, index follows the order line', async () => {
    assert.deepEqual(stockLinesFromItems(ITEMS), [
      { index: 0, productId: 2, quantity: 40, name: 'One-Pot Meal · Chicken · 1kg' },
      { index: 1, productId: 3, quantity: 10, name: 'One-Pot Meal · Beef · 1kg' },
    ]);
    assert.deepEqual(stockLinesFromItems(null), []);
    assert.deepEqual(stockLinesFromItems([{ product_id: 5, quantity: 0 }, { product_id: 'x', quantity: 2 }]), []);
  });

  await test('keys are stable per order line and action', async () => {
    const k = lineKeys('bfg-shop-abc', 3);
    assert.equal(k.issue, 'shop:bfg-shop-abc:l3:issue');
    assert.notEqual(k.issue, lineKeys('bfg-shop-abc', 4).issue);
    assert.notEqual(k.issue, k.return);
  });

  await test('covered rule: shipped at or before the cutoff (or with no stored time) is covered; packed is never covered', async () => {
    const c = SHOP_STOCK_COVERED_BEFORE_ISO;
    assert.equal(isCoveredByAdjustment({ orderStatus: 'shipped', storedStatusVersion: BEFORE }), true);
    assert.equal(isCoveredByAdjustment({ orderStatus: 'shipped', storedStatusVersion: c }), true, 'the cutoff instant itself is covered');
    assert.equal(isCoveredByAdjustment({ orderStatus: 'shipped', storedStatusVersion: undefined }), true, 'pre-sync shipped order');
    assert.equal(isCoveredByAdjustment({ orderStatus: 'shipped', storedStatusVersion: AFTER }), false);
    assert.equal(isCoveredByAdjustment({ orderStatus: 'processing', storedStatusVersion: BEFORE }), false, 'packed before the cutoff is NOT covered');
    assert.equal(isCoveredByAdjustment({ orderStatus: 'confirmed', storedStatusVersion: BEFORE }), false);
  });

  await test('packing and dispatching (packed, not collected) deduct nothing', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE });
    await t.status('processing', AFTER);
    await t.status('dispatching', '2026-12-10T12:05:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 100 });
    assert.deepEqual(t.stock.level(3), { onHand: 100 });
    assert.equal(t.stock.moves.length, 0);
    assert.equal(stockMeta(t.order), null);
  });

  await test('dispatch posts ONE issue per line; later events (out for delivery, delivered, completed) never deduct again', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE });
    await t.status('processing', '2026-12-10T12:00:00.000Z');
    await t.status('dispatched', '2026-12-10T13:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
    assert.deepEqual(t.stock.level(3), { onHand: 90 });
    assert.equal(stockMeta(t.order)?.state, 'issued');
    await t.status('out_for_delivery', '2026-12-10T14:00:00.000Z');
    await t.status('delivered', '2026-12-11T09:00:00.000Z');
    await t.status('completed', '2026-12-11T10:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
    assert.equal(t.stock.moves.filter((m) => m.action === 'issue').length, 2);
  });

  await test('the issue is idempotent on its line key even if the order metadata marker is lost', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE });
    await t.status('dispatched', '2026-12-10T13:00:00.000Z');
    t.order.metadata = { shop_order_ref: REF, shop_status_state_version: BEFORE };
    t.order.status = 'confirmed';
    await t.status('delivered', '2026-12-10T14:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 60 }, 'the replayed key posts nothing');
  });

  await test('dispatch with no earlier packed event still issues the lines once', async () => {
    const t = setup({ status: 'invoiced', version: BEFORE });
    await t.status('delivered', AFTER);
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
    assert.equal(stockMeta(t.order)?.state, 'issued');
  });

  await test('Komani-style order already shipped before the cutoff is covered: delivery deducts nothing', async () => {
    const t = setup({ status: 'shipped', version: BEFORE });
    await t.status('delivered', AFTER);
    await t.status('completed', '2026-12-11T09:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 100 });
    assert.equal(t.stock.moves.length, 0);
    assert.equal(stockMeta(t.order)?.state, 'covered');
  });

  await test('Bellas / Colleen / Palm: packed before the cutoff, so NOT covered; they deduct when they ship', async () => {
    const t = setup({ status: 'processing', version: BEFORE });
    await t.status('dispatching', AFTER);
    assert.equal(t.stock.moves.length, 0, 'still packed');
    await t.status('dispatched', '2026-12-11T09:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
    assert.deepEqual(t.stock.level(3), { onHand: 90 });
    assert.equal(stockMeta(t.order)?.state, 'issued');
  });

  await test('cancelling an order that was never issued (packed only) moves no stock', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE });
    await t.status('processing', AFTER);
    t.db.invoices.push({ id: 9001, status: 'sent', amount_paid: 0, customer_id: 1, metadata: { shop_order_ref: REF } });
    await handleOrderCancelled(t.mk('order.cancelled', '2026-12-10T12:30:00.000Z'), { reference: REF, reason: 'cancelled_by_staff', cancelled_at: '2026-12-10T12:30:00.000Z', paid_at: null, note: '' });
    assert.deepEqual(t.stock.level(2), { onHand: 100 });
    assert.equal(t.stock.moves.length, 0);
    assert.equal(t.order.status, 'cancelled');
  });

  await test('cancelling an issued order returns the stock once; cancelling again does nothing', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE });
    await t.status('dispatched', AFTER);
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
    t.db.invoices.push({ id: 9002, status: 'sent', amount_paid: 0, customer_id: 1, metadata: { shop_order_ref: REF } });
    const ev = { reference: REF, reason: 'cancelled_by_staff' as const, cancelled_at: '2026-12-11T08:00:00.000Z', paid_at: null, note: '' };
    await handleOrderCancelled(t.mk('order.cancelled', '2026-12-11T08:00:00.000Z'), ev);
    assert.deepEqual(t.stock.level(2), { onHand: 100 });
    assert.deepEqual(t.stock.level(3), { onHand: 100 });
    assert.equal(stockMeta(t.order)?.state, 'returned');
    await handleOrderCancelled(t.mk('order.cancelled', '2026-12-11T08:01:00.000Z'), ev);
    assert.deepEqual(t.stock.level(2), { onHand: 100 });
    assert.equal(t.stock.moves.filter((m) => m.action === 'return').length, 2);
  });

  await test('cancelling a covered order moves no stock automatically (manual adjustment)', async () => {
    const t = setup({ status: 'shipped', version: BEFORE });
    await t.status('delivered', AFTER);
    assert.equal(stockMeta(t.order)?.state, 'covered');
    t.db.invoices.push({ id: 9003, status: 'sent', amount_paid: 0, customer_id: 1, metadata: { shop_order_ref: REF } });
    await handleOrderCancelled(t.mk('order.cancelled', '2026-12-11T08:00:00.000Z'), { reference: REF, reason: 'cancelled_by_staff', cancelled_at: '2026-12-11T08:00:00.000Z', paid_at: null, note: '' });
    assert.deepEqual(t.stock.level(2), { onHand: 100 });
    assert.equal(stockMeta(t.order)?.state, 'covered');
  });

  await test('a refund never adds stock back', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE });
    await t.status('dispatched', AFTER);
    await handleOrderRefund(t.mk('order.refund', '2026-12-11T08:00:00.000Z'), { reference: REF, refunded_at: '2026-12-11T08:00:00.000Z', amount_cents: 100, paystack_reference: null, reason: 'x', note: '' });
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
  });

  await test('short stock never goes negative or fails the order: it alerts and the next event retries only what did not post', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, stockOnHand: { 2: 100, 3: 4 } }); // Beef short by 6
    const out = await t.status('dispatched', AFTER);
    assert.equal(out.result, 'updated', 'the order still moves to shipped');
    assert.equal(t.order.status, 'shipped');
    assert.deepEqual(t.stock.level(2), { onHand: 60 }, 'the Chicken line posted');
    assert.deepEqual(t.stock.level(3), { onHand: 4 }, 'the Beef line was refused, not made negative');
    assert.equal(stockMeta(t.order)?.state, 'pending');
    assert.equal(stockMeta(t.order)?.error, 'BFG_NEGATIVE_STOCK');
    assert.ok(t.db.alerts.some((a) => a.code === 'stock_not_posted'));
    t.stock.setOnHand(3, 20); // a receipt is captured
    await t.status('delivered', '2026-12-11T09:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 60 }, 'Chicken is not deducted a second time');
    assert.deepEqual(t.stock.level(3), { onHand: 10 });
    assert.equal(stockMeta(t.order)?.state, 'issued');
  });

  await test('no default warehouse: alert, no posts, order still syncs', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE });
    t.stock.warehouse = null;
    const out = await t.status('dispatched', AFTER);
    assert.equal(out.result, 'updated');
    assert.equal(t.stock.moves.length, 0);
    assert.ok(t.db.alerts.some((a) => a.code === 'stock_not_posted'));
  });

  await test('without a stock port the handlers behave exactly as before', async () => {
    const db = new FakeDb();
    db.orders.push({ id: 1, order_number: 'SO-X', status: 'confirmed', items: ITEMS, metadata: { shop_order_ref: REF } });
    const ports = createFakePorts(db, Date.parse(AFTER));
    const out = await handleOrderStatus(
      { ports, profileId: 102, bankAccountId: null, envelope: { event: 'order.status', idempotency_key: 'k', state_version: AFTER, dry_run: false } as HandlerCtx['envelope'] },
      { reference: REF, fulfilment_status: 'dispatched', payment_status: 'paid', courier: '', tracking_reference: '', expected_delivery_date: null, delivered_at: null }
    );
    assert.equal(out.result, 'updated');
    assert.equal((db.orders[0].metadata as Row).stock, undefined);
  });

  await test('goods-free orders (transport only) post nothing', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE });
    t.order.items = [{ product_id: null, quantity: 1, name: 'Transport' }];
    await t.status('dispatched', AFTER);
    assert.equal(t.stock.moves.length, 0);
  });


  // ───────────── allocation (20261211_stock_allocation.sql semantics) ─────────────
  await test('allocation phases: every not-yet-shipped status allocates; shipped and cancelled do not', async () => {
    for (const f of ['received', 'processing', 'dispatching', 'on_hold', 'delayed', '']) assert.equal(allocationPhase(f), 'allocate');
    for (const f of ['dispatched', 'delivered', 'cancelled', 'refunded']) assert.equal(allocationPhase(f), null);
  });

  await test('allocation: a confirmed order holds stock without changing on hand', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, allocation: 'on' });
    await t.status('processing', AFTER);
    assert.deepEqual(t.stock.allocationOf(t.ref, 0), { productId: 2, qty: 40, allocated: 40, short: 0, status: 'open' });
    assert.equal(t.stock.allocationOf(t.ref, 1)?.allocated, 10);
    assert.deepEqual(t.stock.level(2), { onHand: 100 });
    assert.equal(t.stock.reserved(2), 40);
    assert.equal(stockMeta(t.order)?.state, 'allocated');
    await t.status('dispatching', '2026-12-10T12:10:00.000Z');
    assert.equal(t.stock.reserved(2), 40, 'replayed allocation holds the same stock');
  });

  await test('allocation: an order beyond stock is accepted, the rest is short, and Craig is alerted with SKU and qty', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, allocation: 'on', stockOnHand: { 2: 30, 3: 100 } });
    const out = await t.status('processing', AFTER);
    assert.equal(out.result, 'updated', 'never blocked');
    assert.deepEqual(t.stock.allocationOf(t.ref, 0), { productId: 2, qty: 40, allocated: 30, short: 10, status: 'open' });
    const alert = t.db.alerts.find((a) => a.code === 'stock_short');
    assert.ok(alert, 'stock_short alert raised');
    assert.match(alert!.title, /Chicken · 1kg short by 10 \(SO-TEST-1\)/);
    assert.ok(!/Beef/.test(alert!.title), 'only short lines are listed');
  });

  await test('allocation race: two orders for the last 40 Chicken are both accepted; one allocated, the other short', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, allocation: 'on', stockOnHand: { 2: 40, 3: 100 } });
    const REF2 = 'bfg-shop-test0002';
    t.db.orders.push({ id: 7002, order_number: 'SO-TEST-2', status: 'confirmed', items: ITEMS, metadata: { shop_order_ref: REF2, shop_status_state_version: BEFORE } });
    const run = (ref: string, v: string) =>
      handleOrderStatus(t.mk('order.status', v), { reference: ref, fulfilment_status: 'processing', payment_status: 'paid', courier: '', tracking_reference: '', expected_delivery_date: null, delivered_at: null });
    const [a, b] = await Promise.all([run(t.ref, AFTER), run(REF2, '2026-12-10T12:00:01.000Z')]);
    assert.equal(a.result, 'updated');
    assert.equal(b.result, 'updated');
    const l1 = t.stock.allocationOf(t.ref, 0)!;
    const l2 = t.stock.allocationOf(REF2, 0)!;
    assert.equal(l1.allocated + l2.allocated, 40, 'never more allocated than on hand');
    assert.deepEqual([l1.short + l2.short, Math.min(l1.allocated, l2.allocated), Math.max(l1.allocated, l2.allocated)], [40, 0, 40]);
    assert.equal(t.db.alerts.filter((x) => x.code === 'stock_short').length, 1, 'the short order is alerted');
  });

  await test('allocation: dispatch consumes the allocation once; replays deduct nothing', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, allocation: 'on' });
    await t.status('processing', AFTER);
    await t.status('dispatched', '2026-12-10T13:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
    assert.deepEqual(t.stock.level(3), { onHand: 90 });
    assert.equal(t.stock.reserved(2), 0);
    assert.equal(t.stock.allocationOf(t.ref, 0)?.status, 'dispatched');
    assert.equal(stockMeta(t.order)?.state, 'issued');
    await t.status('delivered', '2026-12-11T09:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
  });

  await test('allocation: cancel before dispatch releases the allocation and moves no stock', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, allocation: 'on' });
    await t.status('processing', AFTER);
    t.db.invoices.push({ id: 9101, status: 'sent', amount_paid: 0, customer_id: 1, metadata: { shop_order_ref: REF } });
    await handleOrderCancelled(t.mk('order.cancelled', '2026-12-10T12:30:00.000Z'), { reference: REF, reason: 'cancelled_by_staff', cancelled_at: '2026-12-10T12:30:00.000Z', paid_at: null, note: '' });
    assert.equal(t.stock.allocationOf(t.ref, 0)?.status, 'released');
    assert.equal(t.stock.reserved(2), 0);
    assert.deepEqual(t.stock.level(2), { onHand: 100 });
    assert.equal(stockMeta(t.order)?.state, 'released');
  });

  await test('allocation: a short line cannot ship stock that is not there (on hand never below zero)', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, allocation: 'on', stockOnHand: { 2: 30, 3: 100 } });
    await t.status('processing', AFTER);
    const out = await t.status('dispatched', '2026-12-10T13:00:00.000Z');
    assert.equal(out.result, 'updated', 'the order status still syncs');
    assert.deepEqual(t.stock.level(2), { onHand: 30 }, 'Chicken refused, not negative');
    assert.ok(t.db.alerts.some((a) => a.code === 'stock_not_posted'));
    assert.notEqual(stockMeta(t.order)?.state, 'issued', 'retried on the next event');
  });

  await test('allocation: lines already deducted by PR #357 are not deducted again', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, allocation: 'on' });
    t.stock.keys.add('shop:' + REF + ':l0:issue');
    t.stock.setOnHand(2, 60); // #357 already took the 40
    await t.status('dispatched', AFTER);
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
    assert.deepEqual(t.stock.level(3), { onHand: 90 });
    assert.equal(t.stock.allocationOf(t.ref, 0)?.status, 'dispatched');
  });

  await test('allocation not in the database yet: falls back to the PR #357 behaviour', async () => {
    const t = setup({ status: 'confirmed', version: BEFORE, allocation: 'unavailable' });
    await t.status('processing', AFTER);
    assert.equal(t.stock.moves.length, 0);
    assert.equal(stockMeta(t.order), null);
    await t.status('dispatched', '2026-12-10T13:00:00.000Z');
    assert.deepEqual(t.stock.level(2), { onHand: 60 });
    assert.equal(stockMeta(t.order)?.state, 'issued');
  });

  await test('allocation: a placed order allocates straight away', async () => {
    const t = setup({ status: 'invoiced', version: null, allocation: 'on' });
    const out = await applyShopOrderStock(
      { stock: t.stock.port(), profileId: 102, reference: t.ref, order: t.order, nowIso: AFTER, actor: 'test' },
      { kind: 'placed' },
      { orderStatus: '', storedStatusVersion: undefined }
    );
    assert.equal(out.meta?.state, 'allocated');
    assert.equal(t.stock.reserved(2), 40);
  });

  await test('an order already delivered in SupplierAdvisor® with no stock marker: a repeated delivered event posts no stock', async () => {
    for (const allocation of ['off', 'on'] as const) {
      const t = setup({ status: 'delivered', version: AFTER, allocation });
      await t.status('delivered', '2026-12-11T09:00:00.000Z');
      await t.status('completed', '2026-12-11T10:00:00.000Z');
      assert.equal(t.stock.moves.length, 0, `no stock movement (${allocation})`);
      assert.deepEqual(t.stock.level(2), { onHand: 100 });
      assert.equal(stockMeta(t.order)?.state, 'covered');
      assert.equal(t.order.status, 'delivered');
    }
  });

  await test('covered rule treats delivered as shipped-or-later', async () => {
    assert.equal(isCoveredByAdjustment({ orderStatus: 'delivered', storedStatusVersion: BEFORE }), true);
    assert.equal(isCoveredByAdjustment({ orderStatus: 'delivered', storedStatusVersion: undefined }), true);
  });

  console.log(`${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
