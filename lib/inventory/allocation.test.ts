/** Unit tests for the stock allocation wrappers (mocked rpc; no database). */
import assert from 'node:assert/strict';
import { allocateLine, dispatchLine, isAllocationUnavailable, releaseLine, shortAlertText } from './allocation';
import type { StockRpcClient } from './post-stock';

let passed = 0;
const ok = (name: string) => {
  passed += 1;
  console.log('ok - ' + name);
};
function mock(reply: { data?: unknown; error?: { message?: string; code?: string; details?: string } | null }) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const client: StockRpcClient = {
    rpc: (fn, args) => {
      calls.push({ fn, args });
      return Promise.resolve({ data: reply.data ?? null, error: reply.error ?? null });
    },
  };
  return { client, calls };
}
const line = { profileId: 102, sourceType: 'shop_order' as const, sourceRef: 'bfg-shop-x', lineNo: 2 };

(async () => {
  {
    const m = mock({ data: { allocation_id: 7, status: 'open', changed: true, qty_ordered: 100, qty_allocated: 73, qty_short: 27, short_added: 27 } });
    const r = await allocateLine({ ...line, productId: 2, warehouseId: 1, quantity: 100, actor: 't' }, { client: m.client });
    assert.deepEqual(r, { ok: true, allocationId: 7, status: 'open', changed: true, qtyOrdered: 100, qtyAllocated: 73, qtyShort: 27, shortAdded: 27 });
    assert.equal(m.calls[0].fn, 'bfg_stock_allocate_line');
    assert.deepEqual(
      [m.calls[0].args.p_profile_id, m.calls[0].args.p_source_type, m.calls[0].args.p_source_ref, m.calls[0].args.p_line_no, m.calls[0].args.p_qty],
      [102, 'shop_order', 'bfg-shop-x', 2, 100]
    );
    ok('allocateLine maps the result, including the shortfall');
  }
  {
    const m = mock({ error: { code: 'PGRST202', message: 'Could not find the function public.bfg_stock_allocate_line' } });
    const r = await allocateLine({ ...line, productId: 2, warehouseId: 1, quantity: 1, actor: 't' }, { client: m.client });
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.code, 'allocation_unavailable');
    ok('missing migration is reported as allocation_unavailable (callers fall back)');
  }
  {
    const m = mock({ error: { message: 'BFG_NEGATIVE_STOCK', details: '{"qty_on_hand": 30, "requested": 40}' } });
    const r = await dispatchLine({ ...line, productId: 2, warehouseId: 1, quantity: 40, actor: 't', legacyIssueKey: 'shop:bfg-shop-x:l2:issue' }, { client: m.client });
    assert.equal(!r.ok && r.code, 'BFG_NEGATIVE_STOCK');
    assert.equal(m.calls[0].args.p_legacy_issue_key, 'shop:bfg-shop-x:l2:issue');
    ok('dispatch refused for missing stock keeps the BFG code');
  }
  {
    const m = mock({ data: { changed: false } });
    const r = await releaseLine({ ...line, actor: 't' }, { client: m.client });
    assert.deepEqual(r, { ok: true, changed: false, released: 0 });
    ok('release replay reports no change');
  }
  assert.equal(isAllocationUnavailable({ code: '42883', message: 'function does not exist' }), true);
  assert.equal(isAllocationUnavailable({ message: 'BFG_NEGATIVE_STOCK' }), false);
  ok('unavailable detection');
  assert.equal(
    shortAlertText([{ name: 'OnePot Chicken - 1kg', qty: 27, ref: 'SO-20261209-XH02' }]),
    'OnePot Chicken - 1kg short by 27 (SO-20261209-XH02)'
  );
  ok('short alert text names SKU, quantity and order');
  console.log(passed + ' passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
