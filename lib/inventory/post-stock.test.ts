/**
 * Shared stock poster wrapper (mocked rpc; no database).
 * Run: npx --yes tsx lib/inventory/post-stock.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BFG_POST_STOCK_PARAMS,
  BfgStockError,
  assertStockPosted,
  isNegativeStockError,
  mapBfgRpcError,
  postStock,
  toBfgPostStockArgs,
  toBfgTransferStockArgs,
  transferStock,
  type StockRpcClient,
} from './post-stock';
import {
  TRANSFER_REFERENCE_TYPE,
  cancelRestockTransferLine,
  receiveTransferLine,
  shipTransferLine,
  transferReceiveKey,
  transferShipKey,
} from './transfer-order-stock';

type Call = { fn: string; args: Record<string, unknown> };
function mockClient(reply: (c: Call) => { data: unknown; error: { message?: string; details?: string; code?: string } | null }) {
  const calls: Call[] = [];
  const client: StockRpcClient = {
    rpc: async (fn, args) => {
      const c = { fn, args };
      calls.push(c);
      return reply(c);
    },
  };
  return { client, calls };
}

const okLevel = (over: Record<string, unknown> = {}) => ({
  ok: true,
  idempotent_replay: false,
  movement_id: 77,
  movement_qty: 5,
  reserved_delta: 0,
  qty_on_hand: 15,
  qty_reserved: 2,
  qty_available: 13,
  ...over,
});

let n = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  n += 1;
  console.log(`ok ${n} - ${name}`);
}

async function main() {
await test('params map every SQL argument by name', () => {
  const args = toBfgPostStockArgs(
    {
      profileId: 102,
      productId: 9,
      warehouseId: 1,
      movementType: 'sale',
      quantity: 3,
      reference: 'INV-1001',
      referenceType: 'invoice',
      referenceId: 55,
      notes: 'web order',
      idempotencyKey: 'bfg-web:INV-1001:9',
      releaseReserved: true,
      createdBy: 'user-1',
      containerId: 4,
      reservationKey: 'bfg-order-item:abc',
    },
    12.5
  );
  for (const p of Object.values(BFG_POST_STOCK_PARAMS)) assert.ok(p in args, `missing ${p}`);
  assert.equal(args.p_movement_type, 'sale');
  assert.equal(args.p_mode, 'delta');
  assert.equal(args.p_reference, 'INV-1001');
  assert.equal(args.p_reference_type, 'invoice');
  assert.equal(args.p_reference_id, '55');
  assert.equal(args.p_reason, 'web order');
  assert.equal(args.p_release_reserved, true);
  assert.equal(args.p_unit_cost, 12.5);
  assert.equal(args.p_actor, 'user-1');
  assert.deepEqual(args.p_movement_meta, { container_id: 4 });
  assert.equal(args.p_reservation_key, 'bfg-order-item:abc');
});

await test('absolute count → mode absolute; default actor', () => {
  const args = toBfgPostStockArgs({ profileId: 102, productId: 9, warehouseId: 1, movementType: 'count', absoluteQty: 0 });
  assert.equal(args.p_mode, 'absolute');
  assert.equal(args.p_qty, 0);
  assert.equal(args.p_actor, 'supplieradvisor:system');
  assert.equal(args.p_unit_cost, null);
  assert.equal(args.p_movement_meta, null);
});

await test('postStock calls bfg_post_stock once and returns the level', async () => {
  const { client, calls } = mockClient(() => ({ data: okLevel(), error: null }));
  const res = await postStock(
    { profileId: 102, productId: 9, warehouseId: 1, movementType: 'receive', quantity: 5, unitCost: 10 },
    { client }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fn, 'bfg_post_stock');
  assert.ok(res.ok);
  if (res.ok) {
    assert.equal(res.movement_id, 77);
    assert.equal(res.qty_on_hand, 15);
    assert.equal(res.qty_reserved, 2);
    assert.equal(res.qty_available, 13);
    assert.equal(res.idempotent_replay, false);
  }
});

await test('replay is surfaced', async () => {
  const { client } = mockClient(() => ({ data: okLevel({ idempotent_replay: true }), error: null }));
  const res = await postStock(
    { profileId: 102, productId: 9, warehouseId: 1, movementType: 'receive', quantity: 5, idempotencyKey: 'k1' },
    { client, resolveCost: false }
  );
  assert.ok(res.ok && res.idempotent_replay);
});

await test('BFG_NEGATIVE_STOCK is typed (409) and detail parsed', async () => {
  const { client } = mockClient(() => ({
    data: null,
    error: { code: 'P0001', message: 'BFG_NEGATIVE_STOCK', details: '{"qty_on_hand":2,"requested":5}' },
  }));
  const res = await postStock(
    { profileId: 102, productId: 9, warehouseId: 1, movementType: 'issue', quantity: 5 },
    { client, resolveCost: false }
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, 'BFG_NEGATIVE_STOCK');
    assert.equal(res.status, 409);
    assert.equal((res.detail as Record<string, unknown>).qty_on_hand, 2);
    assert.ok(isNegativeStockError(res));
    assert.match(res.error, /Insufficient stock/);
  }
  await assert.rejects(
    assertStockPosted({ profileId: 102, productId: 9, warehouseId: 1, movementType: 'issue', quantity: 5 }, { client, resolveCost: false }),
    (e: unknown) => e instanceof BfgStockError && e.code === 'BFG_NEGATIVE_STOCK'
  );
});

await test('error code map', () => {
  const cases: [string, number][] = [
    ['BFG_INSUFFICIENT_AVAILABLE', 409],
    ['BFG_RESERVED_NEGATIVE', 409],
    ['BFG_IDEMPOTENCY_CONFLICT', 409],
    ['BFG_NOT_FOUND', 404],
    ['BFG_LOT_REQUIRED', 422],
    ['BFG_VARIANCE_REASON_REQUIRED', 422],
    ['BFG_PO_NOT_RECEIVABLE', 409],
    ['BFG_INVALID_ARGUMENT', 400],
  ];
  for (const [code, status] of cases) {
    const m = mapBfgRpcError({ message: code, details: '{}' });
    assert.equal(m.code, code);
    assert.equal(m.status, status);
  }
  const other = mapBfgRpcError({ message: 'connection reset', code: '08006' });
  assert.equal(other.code, 'BFG_DB_ERROR');
  assert.equal(other.status, 500);
});

await test('validation happens before any rpc', async () => {
  const { client, calls } = mockClient(() => ({ data: okLevel(), error: null }));
  const bad = await postStock({ profileId: 102, productId: 9, warehouseId: 0, movementType: 'receive', quantity: 1 }, { client });
  assert.equal(bad.ok, false);
  const badType = await postStock(
    { profileId: 102, productId: 9, warehouseId: 1, movementType: 'teleport' as never, quantity: 1 },
    { client }
  );
  assert.equal(!badType.ok && badType.code, 'BFG_INVALID_MOVEMENT_TYPE');
  const zero = await postStock({ profileId: 102, productId: 9, warehouseId: 1, movementType: 'receive', quantity: 0 }, { client });
  assert.equal(zero.ok, false);
  assert.equal(calls.length, 0);
});

await test('transfer path: one rpc, both legs, idempotent replay', async () => {
  const args = toBfgTransferStockArgs({ profileId: 102, productId: 9, fromWarehouseId: 1, toWarehouseId: 4, quantity: -3, idempotencyKey: 'trf-1' });
  assert.equal(args.p_qty, 3);
  assert.equal(args.p_reference_type, 'stock_transfer');
  const { client, calls } = mockClient(() => ({
    data: {
      ok: true,
      idempotent_replay: true,
      issue_movement_id: 10,
      receive_movement_id: 11,
      from: okLevel({ movement_id: 10, qty_on_hand: 7 }),
      to: okLevel({ movement_id: 11, qty_on_hand: 3 }),
    },
    error: null,
  }));
  const res = await transferStock(
    { profileId: 102, productId: 9, fromWarehouseId: 1, toWarehouseId: 4, quantity: 3, idempotencyKey: 'trf-1' },
    { client, resolveCost: false }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fn, 'bfg_transfer_stock');
  assert.ok(res.ok);
  if (res.ok) {
    assert.equal(res.issue_movement_id, 10);
    assert.equal(res.receive_movement_id, 11);
    assert.equal(res.from.qty_on_hand, 7);
    assert.equal(res.to.qty_on_hand, 3);
    assert.equal(res.idempotent_replay, true);
  }
  const same = await transferStock({ profileId: 102, productId: 9, fromWarehouseId: 1, toWarehouseId: 1, quantity: 3 }, { client });
  assert.equal(same.ok, false);
  assert.equal(calls.length, 1);
});

await test('transfer orders: ship / receive / cancel post with deterministic keys', async () => {
  const { client, calls } = mockClient(() => ({ data: okLevel(), error: null }));
  const order = { id: 31, transfer_number: 'TRF-31', from_warehouse_id: 1, to_warehouse_id: 4 };
  await shipTransferLine({ companyId: 102, order, lineId: 2, productId: 9, qty: 5, actor: 'u1' }, { client, resolveCost: false });
  await receiveTransferLine({ companyId: 102, order, lineId: 2, productId: 9, qty: 3, alreadyReceived: 2, actor: 'u1' }, { client, resolveCost: false });
  await cancelRestockTransferLine({ companyId: 102, order, lineId: 2, productId: 9, qty: 5, actor: 'u1' }, { client, resolveCost: false });
  assert.deepEqual(calls.map((c) => c.args.p_movement_type), ['transfer_ship', 'transfer_receive', 'transfer_cancel']);
  assert.equal(calls[0].args.p_warehouse_id, 1);
  assert.equal(calls[1].args.p_warehouse_id, 4);
  assert.equal(calls[2].args.p_warehouse_id, 1);
  assert.equal(calls[0].args.p_idempotency_key, transferShipKey(31, 2));
  assert.equal(calls[1].args.p_idempotency_key, transferReceiveKey(31, 2, 2));
  assert.ok(calls.every((c) => c.args.p_reference_type === TRANSFER_REFERENCE_TYPE && c.args.p_reference === 'TRF-31'));
  assert.notEqual(transferReceiveKey(31, 2, 0), transferReceiveKey(31, 2, 3));
});

await test('rg proof: no stock_levels / stock_movements writes outside the poster', () => {
  const files = [
    'app/api/inventory/stock/route.ts',
    'app/api/inventory/transfers/route.ts',
    'app/api/inventory/transfers/driver/route.ts',
    'app/api/inventory/sync-transfer/route.ts',
    'app/api/inventory/scan/route.ts',
    'app/api/manufacturing/production-orders/route.ts',
    'lib/procurement/receive-from-po.ts',
    'lib/portals/supplier-dc-stock.ts',
    'lib/portals/customer-site-stock.ts',
  ];
  for (const f of files) {
    const s = readFileSync(resolve(f), 'utf8');
    assert.doesNotMatch(
      s,
      /from\(['"]stock_(levels|movements)['"]\)\s*\.(insert|update|upsert|delete)/,
      `${f} writes stock tables directly`
    );
  }
  const poster = readFileSync(resolve('lib/inventory/post-stock.ts'), 'utf8');
  assert.doesNotMatch(poster, /from\(['"]stock_levels['"]\)/);
  assert.equal((poster.match(/from\(['"]stock_movements['"]\)/g) || []).length, 1, 'only recordContainerMovement');
});

console.log(`${n} passed`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
