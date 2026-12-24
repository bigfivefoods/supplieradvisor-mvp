/** The real SoStockPort: the bfg_stock_* functions (lib/inventory/allocation.ts) plus two reads. Server only. */
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { allocateLine, dispatchLine, isAllocationUnavailable, releaseLine } from './allocation';
import { defaultWarehouseId } from './post-stock';
import type { SoStockPort } from './sales-order-allocation';

export function createSalesOrderStockPort(): SoStockPort {
  return {
    defaultWarehouseId,
    async allocate(p) {
      const r = await allocateLine({ profileId: p.profileId, sourceType: 'sales_order', sourceRef: p.ref, lineNo: p.lineNo, productId: p.productId, warehouseId: p.warehouseId, quantity: p.quantity, actor: p.actor, orderNumber: p.orderNumber, customerLabel: p.customer, confirmedAt: p.confirmedAt });
      return r.ok ? { ok: true, shortAdded: r.shortAdded } : { ok: false, code: r.code, message: r.message };
    },
    async release(p) {
      const r = await releaseLine({ profileId: p.profileId, sourceType: 'sales_order', sourceRef: p.ref, lineNo: p.lineNo, actor: p.actor, reason: p.reason });
      return r.ok ? { ok: true } : { ok: false, code: r.code, message: r.message };
    },
    async dispatch(p) {
      const r = await dispatchLine({ profileId: p.profileId, sourceType: 'sales_order', sourceRef: p.ref, lineNo: p.lineNo, productId: p.productId, warehouseId: p.warehouseId, quantity: p.quantity, actor: p.actor, orderNumber: p.orderNumber });
      return r.ok ? { ok: true } : { ok: false, code: r.code, message: r.message };
    },
    async openLines(p) {
      const { data, error } = await getSupabaseServer()
        .from('stock_allocations')
        .select('line_no')
        .eq('profile_id', p.profileId)
        .eq('source_type', 'sales_order')
        .eq('source_ref', p.ref)
        .eq('status', 'open');
      if (error) {
        if (isAllocationUnavailable(error)) throw new Error('allocation_unavailable');
        throw new Error(error.message);
      }
      return ((data || []) as Array<{ line_no: number }>).map((r) => Number(r.line_no));
    },
    async dispatchHeadroom(p) {
      const sb = getSupabaseServer();
      const [lv, own] = await Promise.all([
        sb.from('stock_levels').select('qty_on_hand, qty_reserved').eq('profile_id', p.profileId).eq('product_id', p.productId).eq('warehouse_id', p.warehouseId).is('lot_number', null),
        sb.from('stock_allocations').select('qty_allocated').eq('profile_id', p.profileId).eq('source_type', 'sales_order').eq('source_ref', p.ref).eq('product_id', p.productId).eq('warehouse_id', p.warehouseId).eq('status', 'open'),
      ]);
      if (lv.error || own.error) throw new Error('allocation_unavailable');
      const level = ((lv.data || []) as Array<{ qty_on_hand: number; qty_reserved: number }>).reduce((s, r) => s + Number(r.qty_on_hand || 0) - Number(r.qty_reserved || 0), 0);
      const held = ((own.data || []) as Array<{ qty_allocated: number }>).reduce((s, r) => s + Number(r.qty_allocated || 0), 0);
      return level + held;
    },
  };
}
