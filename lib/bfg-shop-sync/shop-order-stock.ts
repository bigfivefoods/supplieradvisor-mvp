/**
 * Web-order stock: deduct when the goods leave (dispatch or courier collection), never at packing.
 *
 * Why: before this, nothing reduced stock_levels when a bigfivegroup.africa order was sent, so on-hand stayed at the
 * last physical count while sales ran past it. Every post goes through bfg_post_stock (lib/inventory/post-stock.ts)
 * and is keyed to the ORDER LINE, so a replayed event, a retry or two writers can never post a line twice.
 *
 *   fulfilment dispatched | out_for_delivery | delivered | completed -> ONE issue movement per goods line
 *   fulfilment processing | dispatching (packed, not yet collected)  -> nothing (packed stock is still in the warehouse)
 *   order.cancelled after the line was issued                        -> ONE return movement per line
 *   order.refund                                                     -> nothing (the goods may not come back)
 *
 * Already-covered orders: on 10 Dec 2026 Craig reset on-hand to the 4 Dec count less the Komani shipment
 * (reference SINCE-COUNT-2026-12-04-FINAL, posted 13:3x SAST) and said the Caledon pallet was never in that count.
 * So every order that was ALREADY shipped (dispatched or later) at or before the cutoff is "covered": it is never
 * deducted again. Orders still packed (Bellas Blessing, Colleen Hodge, Palm Footwear at the time of writing) are not
 * covered and deduct when they ship. A covered order that is later cancelled moves no stock automatically: whether
 * its goods came back is a manual stock adjustment.
 *
 * Allocation (20261211_stock_allocation.sql, when the StockPort supports it and the migration is applied):
 *   order placed / any not-yet-shipped status (received, processing, dispatching, on_hold...) -> allocate every line
 *     (idempotent per line). Orders are NEVER refused: what stock cannot cover is recorded as short (a back-order)
 *     and raised as a stock_short alert listing each SKU and quantity.
 *   dispatch / collection -> bfg_stock_dispatch_line: one issue per line that consumes its allocation (the #357 issue
 *     key is passed so a line #357 already deducted is never deducted twice).
 *   cancelled before dispatch -> release every line; after dispatch -> return as before.
 * If the database does not have the allocation functions yet, everything falls back to the #357 behaviour above.
 *
 * Stock problems never fail the order sync: a refused post (for example BFG_NEGATIVE_STOCK) is recorded in the
 * order's metadata.stock.error and raised as an alert; the next status event retries the lines that did not post.
 */
import type { Row, StockPort } from './ports';

/** 10 Dec 2026 13:30 SAST: before the FINAL adjustment (SINCE-COUNT-2026-12-04-FINAL) was posted. */
export const SHOP_STOCK_COVERED_BEFORE_ISO = '2026-12-10T11:30:00.000Z';

/** 'pending' = a stock post was refused before any state settled; the next event retries. */
export type ShopStockState = 'pending' | 'allocated' | 'issued' | 'covered' | 'returned' | 'released';
export type ShopStockMeta = { state: ShopStockState; at: string; error?: string | null };

export type StockLine = { index: number; productId: number; quantity: number; name?: string };

export type StockEvent = { kind: 'status'; fulfilment: string } | { kind: 'cancelled' } | { kind: 'placed' };

export type StockShort = { line: number; productId: number; name: string; qty: number };

export type StockOutcome = {
  /** New metadata.stock value to store, or undefined when nothing changed. */
  meta?: ShopStockMeta;
  posted: number;
  failures: Array<{ line: number; code: string; message: string }>;
  /** Lines that could not be fully allocated by this event (newly short). */
  shorts?: StockShort[];
};

/** sales_orders.status values meaning the goods have left (shipped or later). */
export const SHIPPED_OR_LATER_ORDER_STATUS = new Set(['shipped', 'delivered', 'fulfilled', 'completed']);

/** sales_orders.status values meaning the order is delivered (or later). */
const DELIVERED_OR_LATER_ORDER_STATUS = new Set(['delivered', 'fulfilled', 'completed']);

const ISSUE_FULFILMENT = new Set(['dispatched', 'out_for_delivery', 'delivered', 'completed']);
/** Not shipped and not cancelled: the order is confirmed and its stock is allocated. */
const ALLOCATE_FULFILMENT = new Set(['', 'received', 'confirmed', 'processing', 'dispatching', 'on_hold', 'delayed', 'packed']);

/** 'issue' when the goods have left; null for everything else (including packed and dispatching). */
export function fulfilmentPhase(fulfilment: string): 'issue' | null {
  return ISSUE_FULFILMENT.has(String(fulfilment || '').toLowerCase()) ? 'issue' : null;
}

/** 'allocate' while the order is confirmed but not shipped; null for shipped, cancelled or unknown statuses. */
export function allocationPhase(fulfilment: string): 'allocate' | null {
  return ALLOCATE_FULFILMENT.has(String(fulfilment || '').toLowerCase()) ? 'allocate' : null;
}

/** Goods lines of a sales order (product_id and a positive quantity; transport and services have no product). */
export function stockLinesFromItems(items: unknown): StockLine[] {
  if (!Array.isArray(items)) return [];
  const out: StockLine[] = [];
  items.forEach((it, index) => {
    const r = (it || {}) as Row;
    const productId = Number(r.product_id);
    const quantity = Number(r.quantity);
    if (Number.isInteger(productId) && productId > 0 && Number.isFinite(quantity) && quantity > 0) {
      out.push({ index, productId, quantity, ...(r.name ? { name: String(r.name) } : {}) });
    }
  });
  return out;
}

/** One stable key per order line and action. */
export function lineKeys(reference: string, index: number) {
  const base = `shop:${reference}:l${index}`;
  return { issue: `${base}:issue`, return: `${base}:return` };
}

/**
 * True when the order had already shipped at or before the cutoff, so the 10 Dec reset covers it (Komani was
 * deducted by it; Caledon was never in the count). A shipped order with no stored status time predates the
 * sync and is also covered. Packed orders are never covered.
 */
export function isCoveredByAdjustment(p: {
  orderStatus: string;
  storedStatusVersion: unknown;
  coveredBeforeIso?: string;
}): boolean {
  // `delivered` (and the later `fulfilled` / `completed`) is shipped-or-later: the goods have left.
  if (!SHIPPED_OR_LATER_ORDER_STATUS.has(String(p.orderStatus || ''))) return false;
  const stored = Date.parse(String(p.storedStatusVersion || ''));
  if (!Number.isFinite(stored)) return true;
  return stored <= Date.parse(p.coveredBeforeIso || SHOP_STOCK_COVERED_BEFORE_ISO);
}

export function readStockMeta(metadata: unknown): ShopStockMeta | null {
  const s = ((metadata || {}) as Row).stock as Row | undefined;
  if (!s || typeof s !== 'object') return null;
  const state = String(s.state || '') as ShopStockState;
  if (!['pending', 'allocated', 'issued', 'covered', 'returned', 'released'].includes(state)) return null;
  return { state, at: String(s.at || ''), error: s.error ? String(s.error) : null };
}

type Ctx = {
  stock: StockPort;
  profileId: number;
  reference: string;
  order: Row;
  nowIso: string;
  actor: string;
  coveredBeforeIso?: string;
};

async function postLines(c: Ctx, warehouseId: number, lines: StockLine[], action: 'issue' | 'return'): Promise<StockOutcome> {
  const failures: StockOutcome['failures'] = [];
  let posted = 0;
  for (const l of lines) {
    const res = await c.stock.post({
      profileId: c.profileId,
      productId: l.productId,
      warehouseId,
      action,
      quantity: l.quantity,
      idempotencyKey: lineKeys(c.reference, l.index)[action],
      reference: `web order ${c.reference}`,
      referenceType: 'shop_order_line',
      referenceId: `${c.reference}#${l.index}`,
      notes: `Web order ${c.reference} line ${l.index + 1}: ${action}`,
      createdBy: c.actor,
    });
    if (res.ok) posted += 1;
    else failures.push({ line: l.index, code: res.code, message: res.message });
  }
  return { posted, failures };
}

function done(c: Ctx, state: ShopStockState, out: StockOutcome): StockOutcome {
  if (out.failures.length) {
    // Keep the old state so the next event retries; lines that did post replay safely on their keys.
    const prev = readStockMeta(c.order.metadata);
    return { ...out, meta: { state: prev?.state ?? 'pending', at: c.nowIso, error: out.failures[0].code } };
  }
  return { ...out, meta: { state, at: c.nowIso, error: null } };
}

const UNAVAILABLE = 'allocation_unavailable';

/** Allocate every line. Returns null when allocation is not available (caller falls back). */
async function allocateLines(c: Ctx, warehouseId: number, lines: StockLine[]): Promise<StockOutcome | null> {
  const stock = c.stock;
  if (!stock.allocate) return null;
  const failures: StockOutcome['failures'] = [];
  const shorts: StockShort[] = [];
  let posted = 0;
  for (const l of lines) {
    const res = await stock.allocate({
      profileId: c.profileId,
      reference: c.reference,
      lineNo: l.index,
      actor: c.actor,
      productId: l.productId,
      warehouseId,
      quantity: l.quantity,
      orderNumber: c.order.order_number ? String(c.order.order_number) : null,
      customer: c.order.customer_name ? String(c.order.customer_name) : null,
    });
    if (!res.ok && res.code === UNAVAILABLE) return null;
    if (!res.ok) {
      failures.push({ line: l.index, code: res.code, message: res.message });
      continue;
    }
    posted += 1;
    if (res.shortAdded > 0) shorts.push({ line: l.index, productId: l.productId, name: l.name || 'product ' + l.productId, qty: res.shortAdded });
  }
  return { posted, failures, shorts };
}

/** Dispatch every line through the allocation (one issue per line). Returns null when not available. */
async function dispatchLines(c: Ctx, warehouseId: number, lines: StockLine[]): Promise<StockOutcome | null> {
  const stock = c.stock;
  if (!stock.dispatch) return null;
  const failures: StockOutcome['failures'] = [];
  let posted = 0;
  for (const l of lines) {
    const res = await stock.dispatch({
      profileId: c.profileId,
      reference: c.reference,
      lineNo: l.index,
      actor: c.actor,
      productId: l.productId,
      warehouseId,
      quantity: l.quantity,
      orderNumber: c.order.order_number ? String(c.order.order_number) : null,
      legacyIssueKey: lineKeys(c.reference, l.index).issue,
    });
    if (!res.ok && res.code === UNAVAILABLE) {
      if (posted === 0 && !failures.length) return null;
      failures.push({ line: l.index, code: res.code, message: res.message });
      continue;
    }
    if (res.ok) posted += 1;
    else failures.push({ line: l.index, code: res.code, message: res.message });
  }
  return { posted, failures };
}

/** Release every line (cancel before dispatch). Returns null when not available. */
async function releaseLines(c: Ctx, lines: StockLine[]): Promise<StockOutcome | null> {
  const stock = c.stock;
  if (!stock.release) return null;
  const failures: StockOutcome['failures'] = [];
  let posted = 0;
  for (const l of lines) {
    const res = await stock.release({ profileId: c.profileId, reference: c.reference, lineNo: l.index, actor: c.actor, reason: 'web order cancelled' });
    if (!res.ok && res.code === UNAVAILABLE) return null;
    if (res.ok) posted += 1;
    else failures.push({ line: l.index, code: res.code, message: res.message });
  }
  return { posted, failures };
}

/**
 * Decide and post the stock for one order event. Pure of the database apart from the injected StockPort.
 * previous: the sales order status and last status-event time as they were BEFORE this event updated them.
 */
export async function applyShopOrderStock(
  c: Ctx,
  event: StockEvent,
  previous: { orderStatus: string; storedStatusVersion: unknown }
): Promise<StockOutcome> {
  const none: StockOutcome = { posted: 0, failures: [] };
  const lines = stockLinesFromItems(c.order.items);
  if (!lines.length) return none;
  const prev = readStockMeta(c.order.metadata);
  const state = prev?.state === 'pending' ? undefined : prev?.state;
  if (state === 'returned' || state === 'released') return none;
  const settled = state === 'issued' || state === 'covered';

  const allocateNow = event.kind === 'placed' || (event.kind === 'status' && !!allocationPhase(event.fulfilment));
  if (allocateNow) {
    if (settled || !c.stock.allocate) return none;
    if (SHIPPED_OR_LATER_ORDER_STATUS.has(String(previous.orderStatus || '')) || String(previous.orderStatus || '') === 'cancelled') return none;
    const wh = await c.stock.defaultWarehouseId(c.profileId);
    if (!wh) return { posted: 0, failures: [{ line: -1, code: 'no_warehouse', message: 'No default warehouse for this company.' }] };
    const out = await allocateLines(c, wh, lines);
    if (!out) return none; // allocation not enabled yet: #357 behaviour (nothing at packing)
    if (state === 'allocated' && !out.failures.length) return { ...out, meta: prev ?? undefined };
    return done(c, 'allocated', out);
  }

  if (event.kind === 'status') {
    if (!fulfilmentPhase(event.fulfilment)) return none; // cancelled / unknown status here: nothing
    if (settled) return none;
    if (!state && isCoveredByAdjustment({ orderStatus: previous.orderStatus, storedStatusVersion: previous.storedStatusVersion, coveredBeforeIso: c.coveredBeforeIso })) {
      return { ...none, meta: { state: 'covered', at: c.nowIso, error: null } };
    }
    // An order SupplierAdvisor® already shows as delivered (or later) that carries no stock marker at all (a 'pending' marker still retries)
    // outside this sync (for example closed by hand, covered by the 10 Dec count). A repeated delivered event
    // must not issue its stock now. Mark it covered so later events agree. No movement is posted.
    if (!prev && DELIVERED_OR_LATER_ORDER_STATUS.has(String(previous.orderStatus || ''))) {
      return { ...none, meta: { state: 'covered', at: c.nowIso, error: null } };
    }
    const wh = await c.stock.defaultWarehouseId(c.profileId);
    if (!wh) return { posted: 0, failures: [{ line: -1, code: 'no_warehouse', message: 'No default warehouse for this company.' }] };
    const viaAllocation = await dispatchLines(c, wh, lines);
    return done(c, 'issued', viaAllocation ?? (await postLines(c, wh, lines, 'issue')));
  }

  // cancelled: an issued order comes back; a confirmed one releases its allocation
  if (state === 'issued') {
    const wh = await c.stock.defaultWarehouseId(c.profileId);
    if (!wh) return { posted: 0, failures: [{ line: -1, code: 'no_warehouse', message: 'No default warehouse for this company.' }] };
    return done(c, 'returned', await postLines(c, wh, lines, 'return'));
  }
  if (state === 'covered') return none;
  const released = await releaseLines(c, lines);
  if (!released) return none;
  return done(c, 'released', released);
}
