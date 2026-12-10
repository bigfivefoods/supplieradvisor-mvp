/**
 * Goods received against a purchase order — the ONE receiving path for
 * SupplierAdvisor® (PO desk) and the bigfivegroup.africa leadership portal
 * (signed POST /api/webhooks/bfg-po-receive).
 *
 *   1. public.bfg_receive_po() — one DB transaction: po_receipts + lines,
 *      bfg_post_stock('receive') per line (idempotency key po_receipt_line:<id>),
 *      PO received totals and status.
 *   2. postPoReceiptBooks() — right after, for POs created after the
 *      migration (bfg_po_journal_timing = 'receipt'): Dr 1140 Inventory ·
 *      Cr supplier AP at received qty × PO unit cost, one journal per receipt.
 *
 * Retry safety: a replayed receipt (same idempotency key or same receipt_ref
 * on the PO) returns the first receipt; postPoReceiptBooks then links the
 * existing journal or posts the missing one. journal_entries has a partial
 * unique index on (profile_id, source, source_id) WHERE source = 'po_receipt',
 * so a race can never create two. po_receipts.journal_status = 'pending'
 * marks a receipt whose journal is still owed (e.g. a locked period), so it
 * cannot be skipped silently.
 */
import { getSupabaseServer } from '@/lib/supabase/server-client';
import {
  mapBfgRpcError,
  type StockPostErr,
  type StockRpcClient,
} from '@/lib/inventory/post-stock';

export const PO_RECEIPT_JOURNAL_SOURCE = 'po_receipt';

export type JournalTiming = 'accept' | 'receipt';

export type ReceiptLineInput = {
  /** 0-based index into purchase_orders.items */
  lineIndex: number;
  /** Actual qty received (0 allowed; never capped at ordered). */
  receivedQty: number;
  /** Buyer product id; defaults to items[lineIndex].product_id. */
  productId?: number | null;
  lotNumber?: string | null;
  productionDate?: string | null;
  expiryDate?: string | null;
  varianceReason?: string | null;
};

export type ReceivePoInput = {
  companyId: number;
  poId: number;
  receiptRef: string;
  lines: ReceiptLineInput[];
  actor: string;
  warehouseId?: number | null;
  receivedAt?: string | null;
  notes?: string | null;
  idempotencyKey?: string | null;
  source?: 'supplieradvisor' | 'bfg_portal' | 'auto' | string;
  dryRun?: boolean;
};

export type ReceiptLineResult = {
  receipt_line_id: number | null;
  line_index: number;
  product_id: number;
  ordered_qty: number;
  prior_received_qty: number;
  received_qty: number;
  variance_qty: number;
  variance_reason: string | null;
  lot_number: string | null;
  production_date: string | null;
  unit_cost: number;
  line_cost: number;
  movement_id: number | null;
  qty_on_hand: number | null;
};

export type ReceiptBooks = {
  status: 'not_required' | 'posted' | 'pending' | 'dry_run';
  journalId: number | null;
  amount: number;
  reason?: string;
  error?: string;
};

export type ReceivePoOk = {
  ok: true;
  idempotent_replay: boolean;
  dry_run: boolean;
  receipt_id: number | null;
  receipt_ref: string;
  po_id: number;
  po_number: string | null;
  warehouse_id: number;
  journal_timing: JournalTiming;
  journal_status: string;
  total_qty: number;
  total_cost: number;
  po_status: string | null;
  receipt_status: string | null;
  lines: ReceiptLineResult[];
  books: ReceiptBooks;
};

/** Named rpc args for public.bfg_receive_po (one place to follow the SQL contract). */
export function toBfgReceivePoArgs(input: ReceivePoInput): Record<string, unknown> {
  return {
    p_profile_id: Number(input.companyId),
    p_po_id: Number(input.poId),
    p_receipt_ref: String(input.receiptRef || '').trim(),
    p_lines: input.lines.map((l) => ({
      line_index: Number(l.lineIndex),
      received_qty: Number(l.receivedQty),
      product_id: l.productId != null && Number(l.productId) > 0 ? Number(l.productId) : undefined,
      lot_number: l.lotNumber ? String(l.lotNumber).trim() : undefined,
      production_date: l.productionDate ? String(l.productionDate).slice(0, 10) : undefined,
      expiry_date: l.expiryDate ? String(l.expiryDate).slice(0, 10) : undefined,
      variance_reason: l.varianceReason ? String(l.varianceReason).trim() : undefined,
    })),
    p_actor: String(input.actor || '').trim(),
    p_warehouse_id: input.warehouseId != null && Number(input.warehouseId) > 0 ? Number(input.warehouseId) : null,
    p_received_at: input.receivedAt || null,
    p_notes: input.notes || null,
    p_idempotency_key: input.idempotencyKey ? String(input.idempotencyKey).trim() : null,
    p_source: input.source || 'supplieradvisor',
    p_dry_run: Boolean(input.dryRun),
  };
}

export function validateReceivePoInput(input: ReceivePoInput): string | null {
  if (!(Number(input.companyId) > 0) || !(Number(input.poId) > 0)) return 'companyId and poId required';
  if (!String(input.receiptRef || '').trim()) return 'receipt_ref required';
  if (!String(input.actor || '').trim()) return 'actor required';
  if (!Array.isArray(input.lines) || input.lines.length === 0) return 'at least one line required';
  for (const l of input.lines) {
    if (!Number.isInteger(Number(l.lineIndex)) || Number(l.lineIndex) < 0) return 'line_index must be 0 or more';
    const q = Number(l.receivedQty);
    if (!Number.isFinite(q) || q < 0) return 'received_qty must be zero or more';
  }
  return null;
}

/** A receipt reference when the caller has none (GRN-<po>-<yyyymmddhhmmss>). */
export function defaultReceiptRef(poId: number, at: Date = new Date()): string {
  const stamp = at.toISOString().replace(/\D/g, '').slice(0, 14);
  return `GRN-${poId}-${stamp}`;
}

type Row = Record<string, unknown>;
function asRow(raw: unknown): Row {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Row) : {};
}
function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Pure decision for the receipt-time journal. Exported for tests.
 * - accept-timing POs (existing before the migration): never (1140 was/will be on accept)
 * - an accept-time po_inventory journal already exists for the PO: never (no double 1140)
 * - zero cost: nothing to post
 * - a po_receipt journal already exists for the receipt: link it (retry)
 * - otherwise: post
 */
export function receiptJournalDecision(opts: {
  timing: JournalTiming;
  totalCost: number;
  journalStatus?: string | null;
  journalEntryId?: number | null;
  existingReceiptJournalId?: number | null;
  hasAcceptJournal: boolean;
}): { action: 'skip' | 'link' | 'post'; reason: string } {
  if (opts.timing !== 'receipt') return { action: 'skip', reason: 'accept_timing_po' };
  if (opts.journalStatus === 'posted' && opts.journalEntryId) return { action: 'skip', reason: 'already_posted' };
  if (opts.existingReceiptJournalId) return { action: 'link', reason: 'journal_exists' };
  if (opts.hasAcceptJournal) return { action: 'skip', reason: 'accept_journal_exists' };
  if (!(opts.totalCost >= 0.005)) return { action: 'skip', reason: 'zero_amount' };
  return { action: 'post', reason: 'goods_received' };
}

/** SAST calendar date of a timestamp (journal entry_date). */
export function sastDate(iso: string | null | undefined): string {
  const d = iso ? new Date(iso) : new Date();
  const t = Number.isFinite(d.getTime()) ? d : new Date();
  return new Date(t.getTime() + 2 * 3600 * 1000).toISOString().slice(0, 10);
}

/** Journal lookup by source/source_id (posted and not reversed). */
async function findLiveJournal(profileId: number, source: string, sourceId: string): Promise<number | null> {
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('journal_entries')
    .select('id, status, metadata')
    .eq('profile_id', profileId)
    .eq('source', source)
    .eq('source_id', sourceId)
    .eq('status', 'posted')
    .order('id', { ascending: true });
  for (const j of data || []) {
    const meta = asRow((j as Row).metadata);
    if (meta.reversed_by_journal_id) continue;
    const id = Number((j as Row).id);
    if (id > 0) return id;
  }
  return null;
}

/**
 * Post (or link) the receipt-time Dr 1140 · Cr AP journal. Safe to call any
 * number of times for the same receipt.
 */
export async function postPoReceiptBooks(opts: {
  companyId: number;
  receiptId: number;
  createdBy?: string | null;
}): Promise<ReceiptBooks> {
  const supabase = getSupabaseServer();
  const { data: rec } = await supabase
    .from('po_receipts')
    .select('*')
    .eq('id', opts.receiptId)
    .eq('profile_id', opts.companyId)
    .maybeSingle();
  if (!rec) return { status: 'pending', journalId: null, amount: 0, error: 'receipt not found' };
  const r = rec as Row;
  const poId = Number(r.po_id);
  const amount = Math.round(num(r.total_cost) * 100) / 100;
  const timing = (String(r.journal_timing) === 'receipt' ? 'receipt' : 'accept') as JournalTiming;

  const existingReceiptJournalId = await findLiveJournal(opts.companyId, PO_RECEIPT_JOURNAL_SOURCE, String(opts.receiptId));
  const { PO_INVENTORY_SOURCE } = await import('@/lib/accounting/po-accept-books');
  const acceptJournal = timing === 'receipt'
    ? await findLiveJournal(opts.companyId, PO_INVENTORY_SOURCE, String(poId))
    : null;
  const decision = receiptJournalDecision({
    timing,
    totalCost: amount,
    journalStatus: r.journal_status as string,
    journalEntryId: r.journal_entry_id != null ? Number(r.journal_entry_id) : null,
    existingReceiptJournalId,
    hasAcceptJournal: Boolean(acceptJournal),
  });

  const mark = async (status: 'posted' | 'not_required', journalId: number | null) => {
    await supabase
      .from('po_receipts')
      .update({ journal_status: status, journal_entry_id: journalId })
      .eq('id', opts.receiptId)
      .eq('profile_id', opts.companyId);
  };

  if (decision.action === 'skip') {
    if (decision.reason === 'already_posted') {
      return { status: 'posted', journalId: Number(r.journal_entry_id), amount, reason: decision.reason };
    }
    if (String(r.journal_status) === 'pending') await mark('not_required', null);
    return { status: 'not_required', journalId: null, amount, reason: decision.reason };
  }
  if (decision.action === 'link' && existingReceiptJournalId) {
    await mark('posted', existingReceiptJournalId);
    return { status: 'posted', journalId: existingReceiptJournalId, amount, reason: decision.reason };
  }

  const { data: poRow } = await supabase
    .from('purchase_orders')
    .select('id, po_number, supplier_name, currency, metadata, items, subtotal, total_amount, tax_amount')
    .eq('id', poId)
    .eq('buyer_profile_id', opts.companyId)
    .maybeSingle();
  const po = asRow(poRow);
  const meta = asRow(po.metadata);
  const { postBalancedJournal, resolveCoaAccountIdByCode } = await import('@/lib/accounting/post-journal');
  const { INVENTORY_CODE } = await import('@/lib/accounting/inventory-cogs');
  const { resolvePartyControlAccountId } = await import('@/lib/accounting/party-gl-accounts');
  const { poInventoryJournalLines, poVatForAmount, poSupplierVatNumber, poInventoryAmount, poInputVatAlreadyClaimed, PO_INPUT_VAT_ALREADY_CLAIMED_KEY } = await import('@/lib/accounting/po-accept-books');
  const { INPUT_VAT_ACCOUNT_CODE } = await import('@/lib/accounting/vat-capture');
  const inventoryId = await resolveCoaAccountIdByCode(opts.companyId, INVENTORY_CODE);
  const srmId = Number(meta.srm_supplier_id || 0);
  const supplierName = po.supplier_name ? String(po.supplier_name) : null;
  const partyAp = await resolvePartyControlAccountId({
    profileId: opts.companyId,
    kind: 'ap',
    partyId: srmId > 0 ? srmId : null,
    counterpartyName: supplierName,
  });
  const apId = partyAp || (await resolveCoaAccountIdByCode(opts.companyId, '2110'));
  if (!inventoryId || !apId) {
    return { status: 'pending', journalId: null, amount, error: 'COA missing Inventory (1140) or AP' };
  }
  const poNumber = po.po_number ? String(po.po_number) : `PO-${poId}`;
  // Input VAT: this receipt's share of the PO's VAT, when the supplier is VAT-registered.
  const vat = poVatForAmount({
    amount,
    poGoodsExVat: poInventoryAmount(po),
    poTaxAmount: po.tax_amount as number | string | null,
    supplierVatNumber: await poSupplierVatNumber(opts.companyId, { ...po, metadata: meta }),
    // VAT already claimed (catch-up journals): Dr 1140 ex VAT, Cr payables ex VAT, no 1150.
    inputVatAlreadyClaimed: poInputVatAlreadyClaimed(meta),
  });
  const vatAccountId = vat > 0 ? await resolveCoaAccountIdByCode(opts.companyId, INPUT_VAT_ACCOUNT_CODE) : null;
  if (vat > 0 && !vatAccountId) {
    return { status: 'pending', journalId: null, amount, error: 'COA missing VAT input (1150)' };
  }
  const memo = `GRN ${String(r.receipt_ref)} · ${poNumber} inventory${supplierName ? ` · ${supplierName}` : ''}`.slice(0, 500);
  const posted = await postBalancedJournal({
    profileId: opts.companyId,
    entryDate: sastDate(String(r.received_at || '')),
    memo,
    source: PO_RECEIPT_JOURNAL_SOURCE,
    sourceId: String(opts.receiptId),
    currency: String(po.currency || 'ZAR'),
    createdBy: opts.createdBy || String(r.received_by || '') || null,
    metadata: {
      ias2: true,
      po_receipt: true,
      po_receipt_id: opts.receiptId,
      receipt_ref: r.receipt_ref,
      purchase_order_id: poId,
      po_number: poNumber,
      amount,
      vat,
      total_inc_vat: Math.round((amount + vat) * 100) / 100,
      ...(poInputVatAlreadyClaimed(meta) ? { input_vat_already_claimed: meta[PO_INPUT_VAT_ALREADY_CLAIMED_KEY] } : {}),
      supplier_name: supplierName,
    },
    lines: poInventoryJournalLines({
      inventoryAccountId: inventoryId,
      apAccountId: apId,
      amount,
      memo,
      counterparty: supplierName,
      purchaseOrderId: poId,
      vat,
      vatAccountId,
    }),
  });
  if (!posted.ok) {
    // Lost a race to the unique index: link the winner.
    const winner = await findLiveJournal(opts.companyId, PO_RECEIPT_JOURNAL_SOURCE, String(opts.receiptId));
    if (winner) {
      await mark('posted', winner);
      return { status: 'posted', journalId: winner, amount, reason: 'journal_exists' };
    }
    return { status: 'pending', journalId: null, amount, error: posted.error };
  }
  await mark('posted', posted.journalId);
  return { status: 'posted', journalId: posted.journalId, amount, reason: decision.reason };
}

type ReceiveDeps = {
  client?: StockRpcClient;
  postBooks?: typeof postPoReceiptBooks;
};

/** Atomic receipt + receipt-time books. Used by the SA PO desk and the signed portal route. */
export async function receivePoGoods(
  input: ReceivePoInput,
  deps: ReceiveDeps = {}
): Promise<ReceivePoOk | StockPostErr> {
  const bad = validateReceivePoInput(input);
  if (bad) return { ok: false, error: bad, status: 400, code: 'BFG_INVALID_ARGUMENT' };
  const client = deps.client || (getSupabaseServer() as unknown as StockRpcClient);
  const { data, error } = await client.rpc('bfg_receive_po', toBfgReceivePoArgs(input));
  if (error) return mapBfgRpcError(error);
  const r = asRow(data);
  const lines = (Array.isArray(r.lines) ? r.lines : []).map((raw) => {
    const l = asRow(raw);
    return {
      receipt_line_id: l.receipt_line_id != null ? Number(l.receipt_line_id) : l.id != null ? Number(l.id) : null,
      line_index: num(l.line_index),
      product_id: num(l.product_id),
      ordered_qty: num(l.ordered_qty),
      prior_received_qty: num(l.prior_received_qty),
      received_qty: num(l.received_qty),
      variance_qty: num(l.variance_qty),
      variance_reason: (l.variance_reason as string) ?? null,
      lot_number: (l.lot_number as string) ?? null,
      production_date: (l.production_date as string) ?? null,
      unit_cost: num(l.unit_cost),
      line_cost: num(l.line_cost),
      movement_id: l.movement_id != null ? Number(l.movement_id) : l.stock_movement_id != null ? Number(l.stock_movement_id) : null,
      qty_on_hand: l.qty_on_hand != null ? Number(l.qty_on_hand) : null,
    } satisfies ReceiptLineResult;
  });
  const out: ReceivePoOk = {
    ok: true,
    idempotent_replay: r.idempotent_replay === true,
    dry_run: r.dry_run === true,
    receipt_id: r.receipt_id != null ? Number(r.receipt_id) : null,
    receipt_ref: String(r.receipt_ref || input.receiptRef),
    po_id: num(r.po_id) || Number(input.poId),
    po_number: (r.po_number as string) ?? null,
    warehouse_id: num(r.warehouse_id),
    journal_timing: (r.journal_timing === 'receipt' ? 'receipt' : 'accept') as JournalTiming,
    journal_status: String(r.journal_status || ''),
    total_qty: num(r.total_qty),
    total_cost: num(r.total_cost),
    po_status: (r.po_status as string) ?? null,
    receipt_status: (r.receipt_status as string) ?? null,
    lines,
    books: { status: 'not_required', journalId: null, amount: num(r.total_cost) },
  };
  if (out.dry_run) {
    out.books = {
      status: 'dry_run',
      journalId: null,
      amount: out.journal_timing === 'receipt' ? out.total_cost : 0,
      reason: out.journal_timing === 'receipt' ? 'would_post_on_receipt' : 'accept_timing_po',
    };
    return out;
  }
  if (out.receipt_id) {
    out.books = await (deps.postBooks || postPoReceiptBooks)({
      companyId: Number(input.companyId),
      receiptId: out.receipt_id,
      createdBy: input.actor,
    });
    out.journal_status = out.books.status === 'posted' ? 'posted' : out.books.status === 'pending' ? 'pending' : out.journal_status;
  }
  return out;
}

export async function closePoShort(
  opts: { companyId: number; poId: number; actor: string; reason: string },
  deps: { client?: StockRpcClient } = {}
): Promise<{ ok: true; idempotent_replay: boolean; po_status: string; short_by_line: unknown } | StockPostErr> {
  if (!String(opts.reason || '').trim()) {
    return { ok: false, error: 'A reason is required to close short', status: 400, code: 'BFG_INVALID_ARGUMENT' };
  }
  const client = deps.client || (getSupabaseServer() as unknown as StockRpcClient);
  const { data, error } = await client.rpc('bfg_close_po_short', {
    p_profile_id: Number(opts.companyId),
    p_po_id: Number(opts.poId),
    p_actor: String(opts.actor || '').trim() || 'supplieradvisor:system',
    p_reason: String(opts.reason).trim(),
  });
  if (error) return mapBfgRpcError(error);
  const r = asRow(data);
  return {
    ok: true,
    idempotent_replay: r.idempotent_replay === true,
    po_status: String(r.po_status || 'closed_short'),
    short_by_line: r.short_by_line ?? null,
  };
}

/**
 * Journal timing for a PO. Falls back to 'accept' (today's behaviour) if the
 * migration is not applied yet, so deploying the code first changes nothing.
 */
export async function poJournalTiming(
  poId: number,
  deps: { client?: StockRpcClient } = {}
): Promise<JournalTiming> {
  try {
    const client = deps.client || (getSupabaseServer() as unknown as StockRpcClient);
    const { data, error } = await client.rpc('bfg_po_journal_timing', { p_po_id: Number(poId) });
    if (error) return 'accept';
    return data === 'receipt' ? 'receipt' : 'accept';
  } catch {
    return 'accept';
  }
}

/** Parse request-body receipt lines (snake_case or camelCase). Pure. */
export function parseReceiptLinesBody(raw: unknown): { lines: ReceiptLineInput[]; error?: string } {
  if (raw == null) return { lines: [] };
  if (!Array.isArray(raw)) return { lines: [], error: 'lines must be an array' };
  if (raw.length > 200) return { lines: [], error: 'too many lines (max 200)' };
  const lines: ReceiptLineInput[] = [];
  for (const item of raw) {
    const r = asRow(item);
    const idx = Number(r.line_index ?? r.lineIndex);
    const qty = Number(r.received_qty ?? r.receivedQty ?? r.qty);
    if (!Number.isInteger(idx) || idx < 0) return { lines: [], error: 'each line needs line_index (0 or more)' };
    if (!Number.isFinite(qty) || qty < 0) return { lines: [], error: 'each line needs received_qty (0 or more)' };
    const str = (v: unknown) => (v == null || String(v).trim() === '' ? null : String(v).trim());
    const pid = Number(r.product_id ?? r.productId);
    lines.push({
      lineIndex: idx,
      receivedQty: qty,
      productId: Number.isFinite(pid) && pid > 0 ? pid : null,
      lotNumber: str(r.lot_number ?? r.lotNumber),
      productionDate: str(r.production_date ?? r.productionDate),
      expiryDate: str(r.expiry_date ?? r.expiryDate),
      varianceReason: str(r.variance_reason ?? r.varianceReason),
    });
  }
  return { lines };
}
