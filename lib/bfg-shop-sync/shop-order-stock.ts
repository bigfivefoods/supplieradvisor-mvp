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
 * Stock problems never fail the order sync: a refused post (for example BFG_NEGATIVE_STOCK) is recorded in the
 * order's metadata.stock.error and raised as an alert; the next status event retries the lines that did not post.
 */
import type { Row, StockPort } from './ports';

/** 10 Dec 2026 13:30 SAST: before the FINAL adjustment (SINCE-COUNT-2026-12-04-FINAL) was posted. */
export const SHOP_STOCK_COVERED_BEFORE_ISO = '2026-12-10T11:30:00.000Z';

/** 'pending' = a stock post was refused before any state settled; the next event retries. */
export type ShopStockState = 'pending' | 'issued' | 'covered' | 'returned';
export type ShopStockMeta = { state: ShopStockState; at: string; error?: string | null };

export type StockLine = { index: number; productId: number; quantity: number };

export type StockEvent = { kind: 'status'; fulfilment: string } | { kind: 'cancelled' };

export type StockOutcome = {
  /** New metadata.stock value to store, or undefined when nothing changed. */
  meta?: ShopStockMeta;
  posted: number;
  failures: Array<{ line: number; code: string; message: string }>;
};

const ISSUE_FULFILMENT = new Set(['dispatched', 'out_for_delivery', 'delivered', 'completed']);

/** 'issue' when the goods have left; null for everything else (including packed and dispatching). */
export function fulfilmentPhase(fulfilment: string): 'issue' | null {
  return ISSUE_FULFILMENT.has(String(fulfilment || '').toLowerCase()) ? 'issue' : null;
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
      out.push({ index, productId, quantity });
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
  if (String(p.orderStatus || '') !== 'shipped') return false;
  const stored = Date.parse(String(p.storedStatusVersion || ''));
  if (!Number.isFinite(stored)) return true;
  return stored <= Date.parse(p.coveredBeforeIso || SHOP_STOCK_COVERED_BEFORE_ISO);
}

export function readStockMeta(metadata: unknown): ShopStockMeta | null {
  const s = ((metadata || {}) as Row).stock as Row | undefined;
  if (!s || typeof s !== 'object') return null;
  const state = String(s.state || '') as ShopStockState;
  if (!['pending', 'issued', 'covered', 'returned'].includes(state)) return null;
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
  if (state === 'returned') return none;

  if (event.kind === 'status') {
    if (!fulfilmentPhase(event.fulfilment)) return none; // packed or dispatching: still in the warehouse
    if (state === 'issued' || state === 'covered') return none;
    if (!state && isCoveredByAdjustment({ orderStatus: previous.orderStatus, storedStatusVersion: previous.storedStatusVersion, coveredBeforeIso: c.coveredBeforeIso })) {
      return { ...none, meta: { state: 'covered', at: c.nowIso, error: null } };
    }
    const wh = await c.stock.defaultWarehouseId(c.profileId);
    if (!wh) return { posted: 0, failures: [{ line: -1, code: 'no_warehouse', message: 'No default warehouse for this company.' }] };
    return done(c, 'issued', await postLines(c, wh, lines, 'issue'));
  }

  // cancelled: only an order we issued comes back
  if (state !== 'issued') return none;
  const wh = await c.stock.defaultWarehouseId(c.profileId);
  if (!wh) return { posted: 0, failures: [{ line: -1, code: 'no_warehouse', message: 'No default warehouse for this company.' }] };
  return done(c, 'returned', await postLines(c, wh, lines, 'return'));
}
