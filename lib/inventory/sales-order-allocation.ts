/**
 * Admin sales orders (Customers → Orders in SupplierAdvisor®) and stock allocation.
 *
 * Web orders from bigfivegroup.africa are handled by lib/bfg-shop-sync (metadata.shop_order_ref); this module skips
 * them so a line is never handled twice. For every other sales order:
 *
 *   confirmed / processing / invoiced / paid / ... -> allocate every goods line (re-target on edit; never refused:
 *                                                    what stock cannot cover is short and alerted)
 *   shipped / delivered / completed (on the change)  -> dispatch: one issue per line through its allocation. Refused when
 *                                                    the goods are not physically there; the caller then refuses the
 *                                                    status change (on hand can never go below zero)
 *   cancelled / void / deleted                       -> release every line (a cancelled line stays closed; reopening
 *                                                    the order needs a new order). Draft does nothing.
 *
 * Lines are keyed (source 'sales_order', ref 'SO-<id>', line = index in items), the same keys the 10 Dec 2026 backfill
 * used. Pure apart from the injected port, so it is unit-tested without a database.
 */
import { shortAlertText } from './allocation-text';

export type SalesOrderLike = {
  id: number | string;
  profile_id?: number | string | null;
  order_number?: string | null;
  customer_name?: string | null;
  status?: string | null;
  items?: unknown;
  metadata?: unknown;
  created_at?: string | null;
};

export type SoPhase = 'allocate' | 'dispatch' | 'release' | 'none';

const ALLOCATE = new Set(['confirmed', 'processing', 'open', 'invoiced', 'paid', 'packed', 'in_production', 'ready', 'accepted', 'on_hold', 'partially_paid']);
const DISPATCH = new Set(['shipped', 'delivered', 'completed', 'fulfilled', 'dispatched', 'collected']);
const RELEASE = new Set(['cancelled', 'canceled', 'void', 'voided', 'rejected', 'deleted']);

export function salesOrderPhase(status: unknown): SoPhase {
  const s = String(status || '').trim().toLowerCase();
  if (ALLOCATE.has(s)) return 'allocate';
  if (DISPATCH.has(s)) return 'dispatch';
  if (RELEASE.has(s)) return 'release';
  return 'none';
}

export type SoLine = { lineNo: number; productId: number; quantity: number; name: string };

export function salesOrderLines(items: unknown): SoLine[] {
  if (!Array.isArray(items)) return [];
  const out: SoLine[] = [];
  items.forEach((it, i) => {
    const r = (it || {}) as Record<string, unknown>;
    const productId = Number(r.product_id);
    const quantity = Number(r.quantity);
    if (Number.isInteger(productId) && productId > 0 && Number.isFinite(quantity) && quantity > 0) {
      out.push({ lineNo: i, productId, quantity, name: String(r.name || r.description || 'product ' + productId) });
    }
  });
  return out;
}

export function isShopOrder(order: SalesOrderLike): boolean {
  const m = (order.metadata || {}) as Record<string, unknown>;
  return !!m.shop_order_ref;
}

export const salesOrderRef = (order: SalesOrderLike) => 'SO-' + Number(order.id);

type Res = { ok: true } | { ok: false; code: string; message: string };
export type SoStockPort = {
  defaultWarehouseId(profileId: number): Promise<number | null>;
  allocate(p: { profileId: number; ref: string; lineNo: number; productId: number; warehouseId: number; quantity: number; orderNumber: string | null; customer: string | null; actor: string; confirmedAt: string | null }): Promise<({ ok: true; shortAdded: number }) | { ok: false; code: string; message: string }>;
  release(p: { profileId: number; ref: string; lineNo: number; actor: string; reason: string }): Promise<Res>;
  dispatch(p: { profileId: number; ref: string; lineNo: number; productId: number; warehouseId: number; quantity: number; orderNumber: string | null; actor: string }): Promise<Res>;
  /** Line numbers that currently hold an open allocation for this order (to release lines removed by an edit). */
  openLines(p: { profileId: number; ref: string }): Promise<number[]>;
  /** Physical stock this order may ship for one product: on hand - all holds + this order's own holds. */
  dispatchHeadroom(p: { profileId: number; ref: string; productId: number; warehouseId: number }): Promise<number>;
};

export type SoStockOutcome = {
  phase: SoPhase;
  skipped?: 'shop_order' | 'no_lines' | 'not_enabled' | 'no_change' | 'no_warehouse';
  shorts: Array<{ lineNo: number; productId: number; name: string; qty: number }>;
  failures: Array<{ lineNo: number; code: string; message: string }>;
  /** Plain words for the in-app alert when something is short. */
  shortText?: string;
};

const UNAVAILABLE = 'allocation_unavailable';

/**
 * Apply the stock side of one sales-order change. previousStatus = the status before this change (null on create).
 * For 'dispatch' call it BEFORE saving the status, and refuse the change when failures is not empty.
 */
export async function syncSalesOrderStock(
  port: SoStockPort,
  order: SalesOrderLike,
  opts: { profileId: number; previousStatus: string | null; actor: string; deleting?: boolean }
): Promise<SoStockOutcome> {
  const phase: SoPhase = opts.deleting ? 'release' : salesOrderPhase(order.status);
  const out: SoStockOutcome = { phase, shorts: [], failures: [] };
  if (isShopOrder(order)) return { ...out, skipped: 'shop_order' };
  const ref = salesOrderRef(order);
  const lines = salesOrderLines(order.items);
  const orderNumber = order.order_number ? String(order.order_number) : null;

  if (phase === 'none') return { ...out, skipped: 'no_change' };

  if (phase === 'release') {
    const open = await port.openLines({ profileId: opts.profileId, ref }).catch(() => null);
    if (open === null) return { ...out, skipped: 'not_enabled' };
    for (const lineNo of open) {
      const r = await port.release({ profileId: opts.profileId, ref, lineNo, actor: opts.actor, reason: opts.deleting ? 'sales order deleted' : 'sales order ' + String(order.status || 'cancelled') });
      if (!r.ok && r.code === UNAVAILABLE) return { ...out, skipped: 'not_enabled' };
      if (!r.ok) out.failures.push({ lineNo, code: r.code, message: r.message });
    }
    return out;
  }

  if (!lines.length) return { ...out, skipped: 'no_lines' };
  if (phase === 'dispatch' && salesOrderPhase(opts.previousStatus) === 'dispatch') return { ...out, skipped: 'no_change' };

  const wh = await port.defaultWarehouseId(opts.profileId);
  if (!wh) return { ...out, skipped: 'no_warehouse', failures: [{ lineNo: -1, code: 'no_warehouse', message: 'No default warehouse for this company.' }] };

  if (phase === 'allocate') {
    for (const l of lines) {
      const r = await port.allocate({ profileId: opts.profileId, ref, lineNo: l.lineNo, productId: l.productId, warehouseId: wh, quantity: l.quantity, orderNumber, customer: order.customer_name ? String(order.customer_name) : null, actor: opts.actor, confirmedAt: order.created_at ? String(order.created_at) : null });
      if (!r.ok && r.code === UNAVAILABLE) return { ...out, skipped: 'not_enabled' };
      if (!r.ok) out.failures.push({ lineNo: l.lineNo, code: r.code, message: r.message });
      else if (r.shortAdded > 0) out.shorts.push({ lineNo: l.lineNo, productId: l.productId, name: l.name, qty: r.shortAdded });
    }
    // lines removed by an edit give their stock back
    const keep = new Set(lines.map((l) => l.lineNo));
    const open = await port.openLines({ profileId: opts.profileId, ref }).catch(() => [] as number[]);
    for (const lineNo of open) {
      if (keep.has(lineNo)) continue;
      const r = await port.release({ profileId: opts.profileId, ref, lineNo, actor: opts.actor, reason: 'line removed from sales order' });
      if (!r.ok) out.failures.push({ lineNo, code: r.code, message: r.message });
    }
    if (out.shorts.length) out.shortText = shortAlertText(out.shorts.map((s) => ({ name: s.name, qty: s.qty, ref: orderNumber || ref })));
    return out;
  }

  // dispatch: check every line first so a refused dispatch posts nothing at all
  const need = new Map<number, number>();
  for (const l of lines) need.set(l.productId, (need.get(l.productId) || 0) + l.quantity);
  for (const [productId, qty] of need) {
    const room = await port.dispatchHeadroom({ profileId: opts.profileId, ref, productId, warehouseId: wh }).catch(() => null);
    if (room === null) return { ...out, skipped: 'not_enabled' };
    if (room < qty) {
      for (const l of lines.filter((x) => x.productId === productId)) {
        out.failures.push({ lineNo: l.lineNo, code: 'BFG_NEGATIVE_STOCK', message: 'Only ' + Math.max(room, 0) + ' available to ship, ' + qty + ' needed' });
      }
    }
  }
  if (out.failures.length) return out;
  for (const l of lines) {
    const r = await port.dispatch({ profileId: opts.profileId, ref, lineNo: l.lineNo, productId: l.productId, warehouseId: wh, quantity: l.quantity, orderNumber, actor: opts.actor });
    if (!r.ok && r.code === UNAVAILABLE) return { ...out, skipped: 'not_enabled' };
    if (!r.ok) out.failures.push({ lineNo: l.lineNo, code: r.code, message: r.message });
  }
  return out;
}

/** The message shown when a dispatch is refused for missing stock. */
export function dispatchRefusedMessage(o: SoStockOutcome, order: SalesOrderLike): string {
  const lines = salesOrderLines(order.items);
  const names = o.failures
    .map((f) => lines.find((l) => l.lineNo === f.lineNo)?.name || 'line ' + (f.lineNo + 1))
    .join(', ');
  return 'Not enough physical stock to dispatch: ' + names + '. Receive or count the stock first, or mark the order shipped with skipStockDeduction if it already left before stock was tracked.';
}

/** For the order screens: the short warning to show after a save, or null. */
export function stockNoteFromResponse(json: unknown): string | null {
  const st = (json && typeof json === 'object' ? (json as Record<string, unknown>).stock : null) as SoStockOutcome | null | undefined;
  if (!st || !Array.isArray(st.shorts) || !st.shorts.length) return null;
  return 'Accepted short of stock: ' + (st.shortText || st.shorts.map((x) => x.name + ' ' + x.qty).join(', ')) + '. Added to the reorder plan.';
}
