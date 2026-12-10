/**
 * Stock allocation for SupplierAdvisor® (see supabase/migrations/20261211_stock_allocation.sql).
 *
 *   on hand   = physical stock (stock_levels.qty_on_hand, from the ledger)
 *   allocated = held for confirmed order lines (stock_levels.qty_reserved, one hold per line: reservation key alloc:<id>)
 *   short     = ordered but not covered by stock (a back-order). Orders are never blocked.
 *   available = on hand - allocated - short. It can be negative ("short by"). Shop, quotes, the reorder plan and the
 *               stock desk read available.
 *
 * Every change goes through the bfg_stock_* functions, which post to the stock ledger through bfg_post_stock. This
 * module is a thin typed wrapper; it never writes tables directly.
 */
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { mapBfgRpcError, type StockRpcClient } from '@/lib/inventory/post-stock';

export type AllocationSource = 'shop_order' | 'sales_order' | 'manual';

export type AllocationLine = {
  profileId: number;
  sourceType: AllocationSource;
  sourceRef: string;
  lineNo: number;
};

export type AllocationErr = { ok: false; code: string; message: string; unavailable?: boolean };
export type AllocateOk = {
  ok: true;
  allocationId: number;
  status: 'open' | 'dispatched' | 'released';
  changed: boolean;
  qtyOrdered: number;
  qtyAllocated: number;
  qtyShort: number;
  shortAdded: number;
};
export type DispatchOk = { ok: true; allocationId: number; replay: boolean; movementId: number | null };
export type ReleaseOk = { ok: true; changed: boolean; released: number };

export type Availability = {
  productId: number;
  name: string;
  sku: string | null;
  qtyOnHand: number;
  qtyAllocated: number;
  qtyShort: number;
  qtyAvailable: number;
  shortBy: number;
};

type Deps = { client?: StockRpcClient };
const client = (d?: Deps): StockRpcClient => d?.client ?? (getSupabaseServer() as unknown as StockRpcClient);

/** True when the allocation functions are not in the database yet (migration not applied): callers fall back. */
export function isAllocationUnavailable(error: { code?: string | null; message?: string | null } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '');
  return code === 'PGRST202' || code === '42883' || code === '42P01' || /could not find the function|does not exist/i.test(msg);
}

function err(error: { message?: string | null; details?: string | null; code?: string | null }): AllocationErr {
  if (isAllocationUnavailable(error)) {
    return { ok: false, code: 'allocation_unavailable', message: 'Stock allocation is not enabled yet', unavailable: true };
  }
  const m = mapBfgRpcError(error);
  return { ok: false, code: m.code === 'BFG_DB_ERROR' ? String(error.message || m.code) : m.code, message: m.error };
}

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

export function lineArgs(l: AllocationLine) {
  return { p_profile_id: l.profileId, p_source_type: l.sourceType, p_source_ref: l.sourceRef, p_line_no: l.lineNo };
}

/** Allocate (or re-target after an edit) one order line. Never refused for lack of stock: the rest is short. */
export async function allocateLine(
  l: AllocationLine & {
    productId: number;
    warehouseId: number;
    quantity: number;
    actor: string;
    orderNumber?: string | null;
    customerLabel?: string | null;
    confirmedAt?: string | null;
  },
  deps?: Deps
): Promise<AllocateOk | AllocationErr> {
  const { data, error } = await client(deps).rpc('bfg_stock_allocate_line', {
    ...lineArgs(l),
    p_product_id: l.productId,
    p_warehouse_id: l.warehouseId,
    p_qty: l.quantity,
    p_actor: l.actor,
    p_order_number: l.orderNumber ?? null,
    p_customer_label: l.customerLabel ?? null,
    p_confirmed_at: l.confirmedAt ?? null,
  });
  if (error) return err(error);
  const d = (data || {}) as Record<string, unknown>;
  return {
    ok: true,
    allocationId: n(d.allocation_id),
    status: (String(d.status || 'open') as AllocateOk['status']),
    changed: d.changed === true,
    qtyOrdered: n(d.qty_ordered),
    qtyAllocated: n(d.qty_allocated),
    qtyShort: n(d.qty_short),
    shortAdded: n(d.short_added),
  };
}

/** Cancel: release the line's allocation (idempotent). */
export async function releaseLine(
  l: AllocationLine & { actor: string; reason?: string | null },
  deps?: Deps
): Promise<ReleaseOk | AllocationErr> {
  const { data, error } = await client(deps).rpc('bfg_stock_release_line', {
    ...lineArgs(l),
    p_actor: l.actor,
    p_reason: l.reason ?? null,
  });
  if (error) return err(error);
  const d = (data || {}) as Record<string, unknown>;
  return { ok: true, changed: d.changed === true, released: n(d.released) };
}

/**
 * Dispatch / collection: one issue movement per line, consuming its allocation. Refused (BFG_NEGATIVE_STOCK or
 * BFG_INSUFFICIENT_AVAILABLE) when the goods are not physically there. legacyIssueKey: the PR #357 key, so a line it
 * already deducted is never deducted twice.
 */
export async function dispatchLine(
  l: AllocationLine & {
    productId: number;
    warehouseId: number;
    quantity: number;
    actor: string;
    orderNumber?: string | null;
    legacyIssueKey?: string | null;
  },
  deps?: Deps
): Promise<DispatchOk | AllocationErr> {
  const { data, error } = await client(deps).rpc('bfg_stock_dispatch_line', {
    ...lineArgs(l),
    p_product_id: l.productId,
    p_warehouse_id: l.warehouseId,
    p_qty: l.quantity,
    p_actor: l.actor,
    p_order_number: l.orderNumber ?? null,
    p_legacy_issue_key: l.legacyIssueKey ?? null,
  });
  if (error) return err(error);
  const d = (data || {}) as Record<string, unknown>;
  return { ok: true, allocationId: n(d.allocation_id), replay: d.replay === true, movementId: d.movement_id ? n(d.movement_id) : null };
}

/** Per-product availability for a company (all warehouses). */
export async function productAvailability(profileId: number): Promise<Availability[] | AllocationErr> {
  const { data, error } = await getSupabaseServer()
    .from('product_availability')
    .select('product_id, name, sku, qty_on_hand, qty_allocated, qty_short, qty_available, short_by')
    .eq('profile_id', profileId)
    .order('name');
  if (error) return err(error);
  return ((data || []) as Array<Record<string, unknown>>).map((r) => ({
    productId: n(r.product_id),
    name: String(r.name || ''),
    sku: r.sku ? String(r.sku) : null,
    qtyOnHand: n(r.qty_on_hand),
    qtyAllocated: n(r.qty_allocated),
    qtyShort: n(r.qty_short),
    qtyAvailable: n(r.qty_available),
    shortBy: n(r.short_by),
  }));
}

export type StockAlert = { kind: string; productId: number | null; warehouseId: number | null; ref: string | null; qty: number; detail: Record<string, unknown> };

export async function stockAlerts(profileId: number, deps?: Deps): Promise<StockAlert[] | AllocationErr> {
  const { data, error } = await client(deps).rpc('bfg_stock_alerts', { p_profile_id: profileId });
  if (error) return err(error);
  return ((data || []) as Array<Record<string, unknown>>).map((r) => ({
    kind: String(r.kind || ''),
    productId: r.product_id == null ? null : n(r.product_id),
    warehouseId: r.warehouse_id == null ? null : n(r.warehouse_id),
    ref: r.ref == null ? null : String(r.ref),
    qty: n(r.qty),
    detail: (r.detail || {}) as Record<string, unknown>,
  }));
}

export { shortAlertText } from './allocation-text';

export async function submitCount(
  p: { profileId: number; productId: number; warehouseId: number; countedQty: number; actor: string; reason?: string | null; countRef?: string | null },
  deps?: Deps
) {
  const { data, error } = await client(deps).rpc('bfg_stock_count_submit', {
    p_profile_id: p.profileId,
    p_product_id: p.productId,
    p_warehouse_id: p.warehouseId,
    p_counted_qty: p.countedQty,
    p_actor: p.actor,
    p_reason: p.reason ?? null,
    p_count_ref: p.countRef ?? null,
  });
  if (error) return err(error);
  return { ok: true as const, ...(data as Record<string, unknown>) };
}

export async function decideCount(
  p: { countLineId: number; approve: boolean; actor: string; note?: string | null },
  deps?: Deps
) {
  const { data, error } = await client(deps).rpc('bfg_stock_count_decide', {
    p_count_line_id: p.countLineId,
    p_approve: p.approve,
    p_actor: p.actor,
    p_note: p.note ?? null,
  });
  if (error) return err(error);
  return { ok: true as const, ...(data as Record<string, unknown>) };
}

export type ReconRow = { monthEnd: string; productId: number | null; productName: string; units: number; unitCost: number | null; ledgerValue: number; glBalance: number | null; difference: number | null };

/** Monthly stock-ledger-at-cost vs GL 1140 (report only). */
export async function glReconciliation(profileId: number, month: string, deps?: Deps): Promise<ReconRow[] | AllocationErr> {
  const { data, error } = await client(deps).rpc('bfg_stock_gl_reconciliation', { p_profile_id: profileId, p_month: month, p_gl_code: '1140' });
  if (error) return err(error);
  return ((data || []) as Array<Record<string, unknown>>).map((r) => ({
    monthEnd: String(r.month_end || ''),
    productId: r.product_id == null ? null : n(r.product_id),
    productName: String(r.product_name || ''),
    units: n(r.units),
    unitCost: r.unit_cost == null ? null : n(r.unit_cost),
    ledgerValue: n(r.ledger_value),
    glBalance: r.gl_balance == null ? null : n(r.gl_balance),
    difference: r.difference == null ? null : n(r.difference),
  }));
}
