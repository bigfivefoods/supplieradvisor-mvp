/**
 * Receive PO lines into buyer warehouse stock (soft match by source/sku/name)
 * through a goods receipt (lib/procurement/po-receipts.ts → bfg_receive_po).
 * Creates product stubs for unmatched lines so the golden path "stocked" stage can complete.
 * Finished goods no longer need a lot: a lot is required only when the product
 * is lot-tracked (products.track_lot), enforced in the database.
 */
import { getSupabaseServer } from '@/lib/supabase/server-client';
import type { PoLineItem } from '@/lib/procurement/types';
import { batchLineIndex } from '@/lib/portals/supplier-portal-party';
import {
  defaultReceiptRef,
  receivePoGoods,
  type ReceiptLineInput,
  type ReceivePoOk,
} from '@/lib/procurement/po-receipts';
import {
  missingSelectColumn,
  stripSelectColumn,
} from '@/lib/portals/select-retry';

export type ReceiveFromPoResult = {
  ok: boolean;
  receivedLines: number;
  skippedLines: number;
  qtyTotal: number;
  createdProducts: number;
  warnings: string[];
  error?: string;
  code?: string;
  status?: number;
  /** Every PO line is already fully received (nothing left to receive). */
  alreadyReceived?: boolean;
  receipt?: ReceivePoOk;
};

function asLines(items: unknown): PoLineItem[] {
  if (!Array.isArray(items)) return [];
  return items as PoLineItem[];
}

function fail(error: string, warnings: string[], extra: Partial<ReceiveFromPoResult> = {}): ReceiveFromPoResult {
  return {
    ok: false,
    receivedLines: 0,
    skippedLines: 0,
    qtyTotal: 0,
    createdProducts: 0,
    warnings,
    error,
    ...extra,
  };
}

/** Qty already received per PO line (kept on the PO by bfg_receive_po). */
export function receivedByLine(meta: Record<string, unknown>): Record<number, number> {
  const raw = meta.received_by_line;
  const out: Record<number, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const idx = Number(k);
      const rec = v && typeof v === 'object' ? Number((v as { received?: unknown }).received) : Number(v);
      if (Number.isInteger(idx) && Number.isFinite(rec)) out[idx] = rec;
    }
  }
  return out;
}

/**
 * Pure: the "receive everything still open" plan used by the PO desk button
 * when no per-line quantities are given. Optional deliveredQuantity scales
 * every line (legacy header-level delivered qty). Batches (order_batches)
 * split a line into lots.
 */
export function planOpenReceiptLines(opts: {
  items: PoLineItem[];
  received: Record<number, number>;
  deliveredQuantity?: number | null;
  batchesByLine?: Map<number, Record<string, unknown>[]>;
}): ReceiptLineInput[] {
  const orderedSum = opts.items.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  const delivered = opts.deliveredQuantity != null ? Number(opts.deliveredQuantity) : null;
  const scale =
    delivered != null && Number.isFinite(delivered) && delivered > 0 && orderedSum > 0 &&
    Math.abs(delivered - orderedSum) > 0.0001
      ? delivered / orderedSum
      : 1;
  const out: ReceiptLineInput[] = [];
  opts.items.forEach((line, i) => {
    const ordered = Math.round((Number(line.quantity) || 0) * scale * 1000) / 1000;
    const open = Math.max(0, Math.round((ordered - (opts.received[i] || 0)) * 1000) / 1000);
    if (!(open > 0)) return;
    const lots = (opts.batchesByLine?.get(i) || []).filter((b) => String(b.batch_number || '').trim());
    if (lots.length) {
      let left = open;
      lots.forEach((lot, j) => {
        const meta = lot.metadata && typeof lot.metadata === 'object' ? (lot.metadata as Record<string, unknown>) : {};
        const lotQty = Number(lot.qty);
        const qty = j === lots.length - 1 ? left : Math.min(left, lotQty > 0 ? lotQty : left);
        if (!(qty > 0)) return;
        left = Math.round((left - qty) * 1000) / 1000;
        out.push({
          lineIndex: i,
          receivedQty: qty,
          lotNumber: String(lot.batch_number).trim(),
          productionDate: String(lot.produced_at || meta.manufactured_date || '').slice(0, 10) || null,
          expiryDate: String(lot.expiry_date || meta.expiry_date || '').slice(0, 10) || null,
        });
      });
      return;
    }
    out.push({ lineIndex: i, receivedQty: open });
  });
  return out;
}

/**
 * Receive goods against a PO (one goods receipt). With `lines`, posts the
 * ACTUAL qty per line (over / under / zero, never capped). Without, receives
 * whatever is still open on every line. Repeatable: each call is a new
 * partial receipt; a replayed receiptRef / idempotencyKey returns the first.
 * Lots are optional unless the product is lot-tracked (products.track_lot).
 */
export async function receivePurchaseOrderToInventory(opts: {
  companyId: number;
  poId: number;
  warehouseId?: number | null;
  lotPrefix?: string | null;
  /** Create inventory products when no match (default true) */
  createMissingProducts?: boolean;
  /** Scale open qty by delivered_quantity / order_quantity when set (no-lines mode). */
  deliveredQuantity?: number | null;
  lines?: ReceiptLineInput[];
  receiptRef?: string | null;
  receivedAt?: string | null;
  notes?: string | null;
  idempotencyKey?: string | null;
  actor?: string | null;
  source?: string;
  dryRun?: boolean;
}): Promise<ReceiveFromPoResult> {
  const supabase = getSupabaseServer();
  const warnings: string[] = [];
  let createdProducts = 0;
  const createMissing = opts.createMissingProducts !== false;

  const PO_SELECT_BASE =
    'id, buyer_profile_id, supplier_profile_id, items, status, metadata, delivered_quantity, order_quantity, po_number';
  let poSelect = PO_SELECT_BASE;
  let po: Record<string, unknown> | null = null;
  let lastError: { message: string } | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const { data, error: selErr } = await supabase
      .from('purchase_orders')
      .select(poSelect)
      .eq('id', opts.poId)
      .eq('buyer_profile_id', opts.companyId)
      .maybeSingle();
    if (!selErr) {
      po = data as Record<string, unknown> | null;
      lastError = null;
      break;
    }
    const bad = missingSelectColumn(selErr.message);
    if (bad) {
      poSelect = stripSelectColumn(poSelect, bad);
      continue;
    }
    lastError = selErr;
    break;
  }

  if (lastError) return fail(lastError.message, warnings);
  if (!po) return fail('PO not found', warnings, { code: 'BFG_PO_NOT_FOUND', status: 404 });

  const meta =
    po.metadata && typeof po.metadata === 'object' && !Array.isArray(po.metadata)
      ? { ...(po.metadata as Record<string, unknown>) }
      : {};
  const lines = asLines(po.items);
  if (!lines.length) return fail('PO has no line items', warnings, { code: 'BFG_PO_LINE_INVALID', status: 422 });

  const batchHit = await supabase
    .from('order_batches')
    .select('batch_number, qty, uom, produced_at, expiry_date, order_line_index, metadata')
    .eq('company_id', opts.companyId)
    .eq('order_id', opts.poId)
    .limit(200);
  const batchRows: Record<string, unknown>[] = (batchHit.data ||
    []) as unknown as Record<string, unknown>[];
  const batchesByLine = new Map<number, Record<string, unknown>[]>();
  for (const raw of batchRows) {
    if (!String(raw.batch_number || '').trim()) continue;
    const idx = batchLineIndex(raw);
    const list = batchesByLine.get(idx) || [];
    list.push(raw);
    batchesByLine.set(idx, list);
  }

  const planned: ReceiptLineInput[] =
    opts.lines && opts.lines.length
      ? opts.lines
      : planOpenReceiptLines({
          items: lines,
          received: receivedByLine(meta),
          deliveredQuantity: opts.deliveredQuantity,
          batchesByLine,
        });
  if (!planned.length) {
    return {
      ok: true,
      alreadyReceived: true,
      receivedLines: 0,
      skippedLines: 0,
      qtyTotal: 0,
      createdProducts: 0,
      warnings: ['Every line on this PO is already received'],
      error: 'ALREADY_RECEIVED',
    };
  }

  // Resolve the buyer's product for each PO line used by the receipt
  const now = new Date().toISOString();
  const productByLine: Record<number, number> = {};
  const needed = [...new Set(planned.filter((l) => !(Number(l.productId) > 0)).map((l) => l.lineIndex))];
  let skippedLines = 0;
  for (const i of needed) {
    const line = lines[i];
    if (!line) continue;
    const resolved = await resolvePoLineProduct({
      companyId: opts.companyId,
      poId: opts.poId,
      line,
      index: i,
      createMissing,
      now,
    });
    if (resolved.created) createdProducts += 1;
    if (resolved.warning) warnings.push(resolved.warning);
    if (resolved.productId) productByLine[i] = resolved.productId;
  }
  const receiptLines = planned
    .map((l) => ({ ...l, productId: Number(l.productId) > 0 ? Number(l.productId) : productByLine[l.lineIndex] }))
    .filter((l) => {
      if (l.productId) return true;
      skippedLines += 1;
      return false;
    });
  if (!receiptLines.length) {
    return fail('No lines could be matched to an inventory product', warnings, { skippedLines, createdProducts });
  }

  const actor = String(opts.actor || '').trim() || 'supplieradvisor:system';
  const res = await receivePoGoods({
    companyId: opts.companyId,
    poId: opts.poId,
    receiptRef: String(opts.receiptRef || '').trim() || defaultReceiptRef(opts.poId),
    lines: receiptLines,
    actor,
    warehouseId: opts.warehouseId ?? null,
    receivedAt: opts.receivedAt || null,
    notes: opts.notes || null,
    idempotencyKey: opts.idempotencyKey || null,
    source: opts.source || 'supplieradvisor',
    dryRun: opts.dryRun,
  });
  if (!res.ok) {
    return fail(res.error, warnings, { code: res.code, status: res.status, skippedLines, createdProducts });
  }
  if (res.books.status === 'pending') {
    warnings.push(`Stock received; the 1140 journal is pending (${res.books.error || 'retry'})`);
  }

  if (!res.dry_run && !res.idempotent_replay) {
    // Batch metadata (supplier ref, best-before) for lots; reload so the
    // receipt totals written by bfg_receive_po are not overwritten.
    const { data: fresh } = await supabase
      .from('purchase_orders')
      .select('metadata')
      .eq('id', opts.poId)
      .eq('buyer_profile_id', opts.companyId)
      .maybeSingle();
    const freshMeta =
      fresh?.metadata && typeof fresh.metadata === 'object' && !Array.isArray(fresh.metadata)
        ? { ...(fresh.metadata as Record<string, unknown>) }
        : {};
    if (!freshMeta.lots_received_at && batchRows.length) {
      await copyPoLotsToInventory({
        companyId: opts.companyId,
        poId: opts.poId,
        poNumber: String(po.po_number || `PO-${opts.poId}`),
        items: lines,
        productByLine,
        warehouseId: res.warehouse_id || null,
        meta: freshMeta,
      });
      if (freshMeta.lots_received_at) {
        await supabase
          .from('purchase_orders')
          .update({ metadata: freshMeta, updated_at: new Date().toISOString() })
          .eq('id', opts.poId)
          .eq('buyer_profile_id', opts.companyId);
      }
    }
  }

  return {
    ok: true,
    alreadyReceived: false,
    receivedLines: res.lines.filter((l) => l.received_qty > 0).length,
    skippedLines,
    qtyTotal: res.total_qty,
    createdProducts,
    warnings,
    receipt: res,
  };
}

/** Match a PO line to the buyer's inventory product (source id, own id, SKU, name), else create a stub. */
async function resolvePoLineProduct(opts: {
  companyId: number;
  poId: number;
  line: PoLineItem;
  index: number;
  createMissing: boolean;
  now: string;
}): Promise<{ productId: number | null; created: boolean; warning?: string }> {
  const supabase = getSupabaseServer();
  const line = opts.line;
  const i = opts.index;
  const sellerProductId = line.product_id != null ? Number(line.product_id) : null;
  const name = String(line.item_name || '').trim();
  const sku = (line as { sku?: string }).sku ? String((line as { sku?: string }).sku) : null;
  const uom = (line as { uom?: string }).uom ? String((line as { uom?: string }).uom) : null;
  const unitCost = Number(line.unit_price || 0) || null;

  // 1) Imported product linked to seller source
  if (sellerProductId && Number.isFinite(sellerProductId)) {
    const { data: bySource } = await supabase
      .from('products')
      .select('id')
      .eq('profile_id', opts.companyId)
      .eq('source_product_id', sellerProductId)
      .limit(1)
      .maybeSingle();
    if (bySource?.id) return { productId: Number(bySource.id), created: false };
  }
  // 2) Same product id if buyer owns it (the Big Five Foods portal case)
  if (sellerProductId) {
    const { data: own } = await supabase
      .from('products')
      .select('id')
      .eq('profile_id', opts.companyId)
      .eq('id', sellerProductId)
      .maybeSingle();
    if (own?.id) return { productId: Number(own.id), created: false };
  }
  // 3) SKU match
  if (sku) {
    const { data: bySku } = await supabase
      .from('products')
      .select('id')
      .eq('profile_id', opts.companyId)
      .ilike('sku', sku)
      .limit(1)
      .maybeSingle();
    if (bySku?.id) return { productId: Number(bySku.id), created: false };
  }
  // 4) Name match
  if (name) {
    const { data: byName } = await supabase
      .from('products')
      .select('id')
      .eq('profile_id', opts.companyId)
      .ilike('name', name)
      .limit(1)
      .maybeSingle();
    if (byName?.id) return { productId: Number(byName.id), created: false };
  }
  // 5) Create stub product so receive never silently drops lines
  if (opts.createMissing && name) {
    const stubSku = (sku || `PO${opts.poId}-L${i + 1}`).slice(0, 40);
    const insertRow: Record<string, unknown> = {
      profile_id: opts.companyId,
      name: name.slice(0, 200),
      sku: stubSku,
      status: 'active',
      product_type: 'raw_material',
      uom: uom || 'ea',
      updated_at: opts.now,
    };
    if (sellerProductId) insertRow.source_product_id = sellerProductId;
    if (unitCost != null) {
      insertRow.cost_price = unitCost;
    }
    const { data: created, error: createErr } = await supabase
      .from('products')
      .insert(insertRow)
      .select('id')
      .single();
    if (createErr || !created?.id) {
      return {
        productId: null,
        created: false,
        warning: `Skipped “${name}” — could not create inventory product (${createErr?.message || 'unknown'})`,
      };
    }
    return { productId: Number(created.id), created: true, warning: `Created inventory product “${name}” (${stubSku})` };
  }
  return { productId: null, created: false, warning: `Skipped “${name || 'line'}” — no matching product and create disabled` };
}

async function copyPoLotsToInventory(opts: {
  companyId: number;
  poId: number;
  poNumber: string;
  items: PoLineItem[];
  productByLine: Record<number, number>;
  warehouseId: number | null;
  meta: Record<string, unknown>;
}): Promise<void> {
  if (opts.meta.lots_received_at) return;
  const supabase = getSupabaseServer();
  const hit = await supabase
    .from('order_batches')
    .select(
      'batch_number, qty, uom, produced_at, expiry_date, order_line_index, metadata'
    )
    .eq('company_id', opts.companyId)
    .eq('order_id', opts.poId)
    .limit(200);
  let rows: Record<string, unknown>[] = (hit.data ||
    []) as unknown as Record<string, unknown>[];
  if (hit.error) {
    const retry = await supabase
      .from('order_batches')
      .select('batch_number, qty, uom, produced_at, metadata')
      .eq('company_id', opts.companyId)
      .eq('order_id', opts.poId)
      .limit(200);
    rows = (retry.data || []) as unknown as Record<string, unknown>[];
  }
  if (!rows.length) return;

  const { inventoryLotPayloadFromBatch } = await import(
    '@/lib/portals/supplier-portal-party'
  );
  for (const raw of rows) {
    const batchNumber = String(raw.batch_number || '').trim();
    if (!batchNumber) continue;
    const lineIdx =
      raw.order_line_index != null ? Number(raw.order_line_index) : 0;
    const productId =
      (Number.isFinite(lineIdx) ? opts.productByLine[lineIdx] : null) ||
      (opts.items[lineIdx]?.product_id != null
        ? Number(opts.items[lineIdx].product_id)
        : null) ||
      Object.values(opts.productByLine)[0] ||
      null;
    const meta =
      raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
        ? (raw.metadata as Record<string, unknown>)
        : {};
    const manufactured =
      String(raw.produced_at || meta.manufactured_date || '').slice(0, 10) ||
      null;
    const expiry =
      String(raw.expiry_date || meta.expiry_date || '').slice(0, 10) || null;
    const bestBefore =
      String(meta.best_before || '').slice(0, 10) || null;
    if (!productId) continue;

    // bfg_post_stock creates/updates the lot (qty) when a receipt names it.
    // Here we only enrich received lots with the supplier's batch metadata;
    // lots not received are never created, so lot qty always matches stock.
    const existing = await supabase
      .from('inventory_lots')
      .select('id')
      .eq('profile_id', opts.companyId)
      .eq('product_id', productId)
      .eq('lot_number', batchNumber)
      .maybeSingle();
    if (!existing.data?.id) continue;
    const payload = inventoryLotPayloadFromBatch({
      companyId: opts.companyId,
      productId,
      batchNumber,
      qty: Number(raw.qty) || 0,
      manufacturedDate: manufactured,
      expiryDate: expiry,
      bestBefore,
      supplierRef: opts.poNumber,
      warehouseId: opts.warehouseId,
    });
    const enrich: Record<string, unknown> = {};
    for (const k of ['manufactured_date', 'expiry_date', 'best_before', 'supplier_ref']) {
      if (payload[k] != null && payload[k] !== '') enrich[k] = payload[k];
    }
    if (!Object.keys(enrich).length) continue;
    let up = await supabase.from('inventory_lots').update(enrich).eq('id', existing.data.id);
    if (up.error) {
      delete enrich.best_before;
      up = await supabase.from('inventory_lots').update(enrich).eq('id', existing.data.id);
    }
    if (up.error) {
      delete enrich.supplier_ref;
      await supabase.from('inventory_lots').update(enrich).eq('id', existing.data.id);
    }
  }
  opts.meta.lots_received_at = new Date().toISOString();
  const prev = Array.isArray(opts.meta.received_lots)
    ? (opts.meta.received_lots as unknown[])
    : [];
  opts.meta.received_lots = [
    ...prev,
    ...rows
      .filter((r) => String(r.batch_number || '').trim())
      .map((r) => ({
        batch_number: String(r.batch_number),
        qty: Number(r.qty) || 0,
        manufactured_date: String(
          r.produced_at ||
            (r.metadata && typeof r.metadata === 'object'
              ? (r.metadata as { manufactured_date?: unknown }).manufactured_date
              : '') ||
            ''
        ).slice(0, 10),
        expiry_date: String(
          r.expiry_date ||
            (r.metadata && typeof r.metadata === 'object'
              ? (r.metadata as { expiry_date?: unknown }).expiry_date
              : '') ||
            ''
        ).slice(0, 10),
      })),
  ];
}
