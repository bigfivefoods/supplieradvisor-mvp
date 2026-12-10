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

function setup(opts: { status?: string; version?: string | null; stockOnHand?: Record<number, number>; ref?: string } = {}) {
  const db = new FakeDb();
  const stock = new FakeStock();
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
      { index: 0, productId: 2, quantity: 40 },
      { index: 1, productId: 3, quantity: 10 },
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

  console.log(`${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
