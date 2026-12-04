/**
 * The ONE stock posting path for SupplierAdvisor® and the bigfivegroup.africa
 * leadership portal.
 *
 * Every change to stock_levels / stock_movements / inventory_lots /
 * products.qty_on_hand goes through public.bfg_post_stock() (single post) or
 * public.bfg_transfer_stock() (two-leg move) in Postgres
 * (supabase/migrations/20261204_bfg_shared_stock_poster.sql). Those functions
 * lock the level row, refuse negative stock (BFG_NEGATIVE_STOCK), keep
 * qty_available = qty_on_hand - qty_reserved, maintain the lot ledger and the
 * product roll-up, and replay safely on an idempotency key.
 *
 * This module is a thin typed wrapper. Param names live in one place
 * (BFG_POST_STOCK_PARAMS / toBfgPostStockArgs) so the SQL contract is easy to
 * follow. No code outside this file may insert or update stock_levels or
 * stock_movements (see lib/inventory/stock-writers.test.ts).
 */
import { getSupabaseServer } from '@/lib/supabase/server-client';

export type StockMovementType =
  | 'receive'
  | 'issue'
  | 'sale'
  | 'transfer_issue'
  | 'transfer_receive'
  | 'transfer_ship'
  | 'transfer'
  | 'transfer_cancel'
  | 'produce'
  | 'consume'
  | 'count'
  | 'adjustment'
  | 'return'
  | 'reserve'
  | 'release';

export const STOCK_MOVEMENT_TYPES: readonly StockMovementType[] = [
  'receive',
  'issue',
  'sale',
  'transfer_issue',
  'transfer_receive',
  'transfer_ship',
  'transfer',
  'transfer_cancel',
  'produce',
  'consume',
  'count',
  'adjustment',
  'return',
  'reserve',
  'release',
];

export type StockPostMode = 'delta' | 'absolute' | 'reserve' | 'release';

export type StockPost = {
  profileId: number;
  productId: number;
  warehouseId: number;
  movementType: StockMovementType;
  /** Movement qty. Outbound types always reduce, inbound always add. */
  quantity?: number;
  /** Count: set on-hand to this value; the delta is computed under the DB lock. */
  absoluteQty?: number;
  /** 'reserve' / 'release' adjust qty_reserved only (movement type must match). */
  mode?: StockPostMode;
  unitCost?: number | null;
  /** Free-text document number (PO number, invoice / order number, TRF-...). */
  reference?: string | null;
  referenceType?: string | null;
  referenceId?: string | number | null;
  lotNumber?: string | null;
  expiryDate?: string | null;
  fromWarehouseId?: number | null;
  toWarehouseId?: number | null;
  containerId?: number | null;
  serialNumber?: string | null;
  gtin14?: string | null;
  scanRaw?: string | null;
  manufacturedDate?: string | null;
  notes?: string | null;
  /** Issue/sale against an approved order: consume up to |qty| of the reservation. */
  releaseReserved?: boolean;
  /** Same key → the first movement is returned, nothing posts twice. */
  idempotencyKey?: string | null;
  /**
   * Names a reservation (e.g. one order line). reserve records the hold under
   * it; release / outbound with it free only what that key still holds.
   */
  reservationKey?: string | null;
  /** Who posted (user id, email, 'driver:…', 'system:…'). Required by the DB. */
  createdBy?: string | null;
};

export type StockPostOk = {
  ok: true;
  movement_id: number;
  qty_on_hand: number;
  qty_reserved: number;
  qty_available: number;
  movement_qty: number;
  reserved_delta: number;
  idempotent_replay: boolean;
};

export type BfgStockErrorCode =
  | 'BFG_INVALID_ARGUMENT'
  | 'BFG_INVALID_MOVEMENT_TYPE'
  | 'BFG_NOT_FOUND'
  | 'BFG_NEGATIVE_STOCK'
  | 'BFG_INSUFFICIENT_AVAILABLE'
  | 'BFG_RESERVED_NEGATIVE'
  | 'BFG_IDEMPOTENCY_CONFLICT'
  | 'BFG_LOT_REQUIRED'
  | 'BFG_PO_NOT_FOUND'
  | 'BFG_PO_NOT_RECEIVABLE'
  | 'BFG_PO_LINE_INVALID'
  | 'BFG_VARIANCE_REASON_REQUIRED'
  | 'BFG_DB_ERROR';

export const BFG_STOCK_ERROR_CODES: readonly BfgStockErrorCode[] = [
  'BFG_INVALID_ARGUMENT',
  'BFG_INVALID_MOVEMENT_TYPE',
  'BFG_NOT_FOUND',
  'BFG_NEGATIVE_STOCK',
  'BFG_INSUFFICIENT_AVAILABLE',
  'BFG_RESERVED_NEGATIVE',
  'BFG_IDEMPOTENCY_CONFLICT',
  'BFG_LOT_REQUIRED',
  'BFG_PO_NOT_FOUND',
  'BFG_PO_NOT_RECEIVABLE',
  'BFG_PO_LINE_INVALID',
  'BFG_VARIANCE_REASON_REQUIRED',
];

export type StockPostErr = {
  ok: false;
  error: string;
  status: number;
  code: BfgStockErrorCode;
  detail?: Record<string, unknown> | null;
};

/** Typed error for callers that prefer throw/catch (see assertStockPosted). */
export class BfgStockError extends Error {
  readonly code: BfgStockErrorCode;
  readonly status: number;
  readonly detail: Record<string, unknown> | null;
  constructor(err: StockPostErr) {
    super(err.error);
    this.name = 'BfgStockError';
    this.code = err.code;
    this.status = err.status;
    this.detail = err.detail ?? null;
  }
}

export function isNegativeStockError(err: { code?: string } | null | undefined): boolean {
  return err?.code === 'BFG_NEGATIVE_STOCK';
}

const STATUS_BY_CODE: Record<BfgStockErrorCode, number> = {
  BFG_INVALID_ARGUMENT: 400,
  BFG_INVALID_MOVEMENT_TYPE: 400,
  BFG_NOT_FOUND: 404,
  BFG_NEGATIVE_STOCK: 409,
  BFG_INSUFFICIENT_AVAILABLE: 409,
  BFG_RESERVED_NEGATIVE: 409,
  BFG_IDEMPOTENCY_CONFLICT: 409,
  BFG_LOT_REQUIRED: 422,
  BFG_PO_NOT_FOUND: 404,
  BFG_PO_NOT_RECEIVABLE: 409,
  BFG_PO_LINE_INVALID: 422,
  BFG_VARIANCE_REASON_REQUIRED: 422,
  BFG_DB_ERROR: 500,
};

function parseDetail(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'object') return raw as Record<string, unknown>;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function humanMessage(code: BfgStockErrorCode, detail: Record<string, unknown> | null): string {
  const d = detail || {};
  switch (code) {
    case 'BFG_NEGATIVE_STOCK':
      return `Insufficient stock (have ${d.qty_on_hand ?? 0}, need ${d.requested ?? '?'})`;
    case 'BFG_INSUFFICIENT_AVAILABLE':
      return `Not enough unreserved stock (available ${d.qty_available ?? 0}, need ${d.requested ?? '?'})`;
    case 'BFG_RESERVED_NEGATIVE':
      return `Cannot release more than is reserved (reserved ${d.qty_reserved ?? 0})`;
    case 'BFG_NOT_FOUND':
      return 'Product or warehouse not found for this company';
    case 'BFG_IDEMPOTENCY_CONFLICT':
      return 'This idempotency key was already used for a different stock post';
    case 'BFG_LOT_REQUIRED':
      return 'This product is lot-tracked: a lot number is required';
    case 'BFG_VARIANCE_REASON_REQUIRED':
      return 'Receiving more than ordered needs a variance reason';
    case 'BFG_PO_NOT_FOUND':
      return 'Purchase order not found';
    case 'BFG_PO_NOT_RECEIVABLE':
      return `This purchase order cannot be received${d.status ? ` (status ${d.status})` : ''}`;
    case 'BFG_PO_LINE_INVALID':
      return `Invalid purchase order line${d.reason ? `: ${d.reason}` : ''}`;
    default:
      return String(d.reason || code);
  }
}

/** Map a PostgREST / Postgres error from the bfg_* functions to a typed error. */
export function mapBfgRpcError(error: {
  message?: string | null;
  details?: string | null;
  code?: string | null;
}): StockPostErr {
  const message = String(error.message || '');
  const code = (BFG_STOCK_ERROR_CODES.find((c) => message === c || message.startsWith(`${c}`)) ||
    'BFG_DB_ERROR') as BfgStockErrorCode;
  const detail = parseDetail(error.details);
  return {
    ok: false,
    code,
    status: STATUS_BY_CODE[code],
    detail,
    error: code === 'BFG_DB_ERROR' ? message || 'Stock post failed' : humanMessage(code, detail),
  };
}

/** SQL parameter names of public.bfg_post_stock (named-argument rpc). */
export const BFG_POST_STOCK_PARAMS = {
  profileId: 'p_profile_id',
  productId: 'p_product_id',
  warehouseId: 'p_warehouse_id',
  qty: 'p_qty',
  movementType: 'p_movement_type',
  actor: 'p_actor',
  mode: 'p_mode',
  lotNumber: 'p_lot_number',
  reference: 'p_reference',
  reason: 'p_reason',
  unitCost: 'p_unit_cost',
  referenceType: 'p_reference_type',
  referenceId: 'p_reference_id',
  expiryDate: 'p_expiry_date',
  idempotencyKey: 'p_idempotency_key',
  releaseReserved: 'p_release_reserved',
  movementMeta: 'p_movement_meta',
  reservationKey: 'p_reservation_key',
} as const;

export const DEFAULT_STOCK_ACTOR = 'supplieradvisor:system';

function clean(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function finiteOrNull(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Pure: StockPost → named rpc args for bfg_post_stock. */
export function toBfgPostStockArgs(
  opts: StockPost,
  resolvedUnitCost?: number | null
): Record<string, unknown> {
  const P = BFG_POST_STOCK_PARAMS;
  const mode: StockPostMode =
    opts.mode ||
    (opts.absoluteQty != null && Number.isFinite(Number(opts.absoluteQty)) ? 'absolute' : 'delta');
  const qty = mode === 'absolute' ? Number(opts.absoluteQty) : Number(opts.quantity);
  const meta: Record<string, unknown> = {};
  if (finiteOrNull(opts.fromWarehouseId)) meta.from_warehouse_id = Number(opts.fromWarehouseId);
  if (finiteOrNull(opts.toWarehouseId)) meta.to_warehouse_id = Number(opts.toWarehouseId);
  if (finiteOrNull(opts.containerId)) meta.container_id = Number(opts.containerId);
  if (clean(opts.serialNumber)) meta.serial_number = clean(opts.serialNumber);
  if (clean(opts.gtin14)) meta.gtin14 = clean(opts.gtin14);
  if (clean(opts.scanRaw)) meta.scan_raw = String(opts.scanRaw).slice(0, 2000);
  if (clean(opts.manufacturedDate)) meta.manufactured_date = String(opts.manufacturedDate).slice(0, 10);
  const unit = resolvedUnitCost ?? finiteOrNull(opts.unitCost);
  return {
    [P.profileId]: Number(opts.profileId),
    [P.productId]: Number(opts.productId),
    [P.warehouseId]: Number(opts.warehouseId),
    [P.qty]: qty,
    [P.movementType]: opts.movementType,
    [P.actor]: clean(opts.createdBy) || DEFAULT_STOCK_ACTOR,
    [P.mode]: mode,
    [P.lotNumber]: clean(opts.lotNumber),
    [P.reference]: clean(opts.reference),
    [P.reason]: clean(opts.notes),
    [P.unitCost]: unit != null && unit > 0 ? unit : null,
    [P.referenceType]: clean(opts.referenceType),
    [P.referenceId]: opts.referenceId != null ? clean(String(opts.referenceId)) : null,
    [P.expiryDate]: clean(opts.expiryDate) ? String(opts.expiryDate).slice(0, 10) : null,
    [P.idempotencyKey]: clean(opts.idempotencyKey),
    [P.releaseReserved]: Boolean(opts.releaseReserved),
    [P.movementMeta]: Object.keys(meta).length ? meta : null,
    [P.reservationKey]: clean(opts.reservationKey),
  };
}

/** Minimal client surface so tests can inject a mocked rpc. */
export type StockRpcClient = {
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => PromiseLike<{
    data: unknown;
    error: { message?: string | null; details?: string | null; code?: string | null } | null;
  }>;
  from?: ReturnType<typeof getSupabaseServer>['from'];
};

export type StockPostDeps = { client?: StockRpcClient; resolveCost?: boolean };
type Deps = StockPostDeps;

async function resolveUnitCost(
  client: StockRpcClient,
  profileId: number,
  productId: number,
  explicit: number | null | undefined
): Promise<number | null> {
  if (explicit != null && Number.isFinite(Number(explicit)) && Number(explicit) > 0) {
    return Number(explicit);
  }
  if (!client.from) return null;
  try {
    const { productCostFromRow } = await import('@/lib/commercial/engine');
    const { data } = await client
      .from('products')
      .select('cost_price, prices')
      .eq('profile_id', profileId)
      .eq('id', productId)
      .maybeSingle();
    const cost = productCostFromRow(
      data && typeof data === 'object' ? (data as unknown as Record<string, unknown>) : null
    );
    return cost != null && cost > 0 ? cost : null;
  } catch {
    return null; // the DB falls back to products.cost_price
  }
}

function asRow(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function invalid(error: string): StockPostErr {
  return { ok: false, error, status: 400, code: 'BFG_INVALID_ARGUMENT' };
}

export function validateStockPost(opts: StockPost): StockPostErr | null {
  const profileId = Number(opts.profileId);
  const productId = Number(opts.productId);
  const warehouseId = Number(opts.warehouseId);
  if (
    !Number.isFinite(profileId) ||
    profileId <= 0 ||
    !Number.isFinite(productId) ||
    productId <= 0 ||
    !Number.isFinite(warehouseId) ||
    warehouseId <= 0
  ) {
    return invalid('profile, product, and warehouse required');
  }
  if (!STOCK_MOVEMENT_TYPES.includes(opts.movementType)) {
    return {
      ok: false,
      error: `Unknown movement type "${opts.movementType}"`,
      status: 400,
      code: 'BFG_INVALID_MOVEMENT_TYPE',
    };
  }
  if (opts.absoluteQty != null && opts.mode !== 'reserve' && opts.mode !== 'release') {
    const n = Number(opts.absoluteQty);
    if (!Number.isFinite(n) || n < 0) return invalid('qty_on_hand must be zero or more');
    return null;
  }
  const raw = Number(opts.quantity);
  if (!Number.isFinite(raw) || raw === 0) return invalid('quantity required');
  return null;
}

function okFrom(data: unknown): StockPostOk {
  const r = asRow(data);
  return {
    ok: true,
    movement_id: Number(r.movement_id),
    qty_on_hand: Number(r.qty_on_hand ?? 0),
    qty_reserved: Number(r.qty_reserved ?? 0),
    qty_available: Number(r.qty_available ?? 0),
    movement_qty: Number(r.movement_qty ?? 0),
    reserved_delta: Number(r.reserved_delta ?? 0),
    idempotent_replay: r.idempotent_replay === true,
  };
}

export async function postStock(
  opts: StockPost,
  deps: Deps = {}
): Promise<StockPostOk | StockPostErr> {
  const bad = validateStockPost(opts);
  if (bad) return bad;
  const client = deps.client || (getSupabaseServer() as unknown as StockRpcClient);
  const cost =
    deps.resolveCost === false
      ? finiteOrNull(opts.unitCost)
      : await resolveUnitCost(client, Number(opts.profileId), Number(opts.productId), opts.unitCost);
  const { data, error } = await client.rpc('bfg_post_stock', toBfgPostStockArgs(opts, cost));
  if (error) return mapBfgRpcError(error);
  return okFrom(data);
}

/** Throwing variant: returns the ok result or throws BfgStockError. */
export async function assertStockPosted(opts: StockPost, deps: Deps = {}): Promise<StockPostOk> {
  const res = await postStock(opts, deps);
  if (!res.ok) throw new BfgStockError(res);
  return res;
}

export type StockTransfer = {
  profileId: number;
  productId: number;
  fromWarehouseId: number;
  toWarehouseId: number;
  quantity: number;
  createdBy?: string | null;
  lotNumber?: string | null;
  reference?: string | null;
  notes?: string | null;
  unitCost?: number | null;
  referenceType?: string | null;
  referenceId?: string | number | null;
  expiryDate?: string | null;
  idempotencyKey?: string | null;
  releaseReserved?: boolean;
};

export type StockTransferOk = {
  ok: true;
  issue_movement_id: number;
  receive_movement_id: number;
  from: StockPostOk;
  to: StockPostOk;
  idempotent_replay: boolean;
};

/** Pure: StockTransfer → named rpc args for bfg_transfer_stock. */
export function toBfgTransferStockArgs(
  opts: StockTransfer,
  resolvedUnitCost?: number | null
): Record<string, unknown> {
  const unit = resolvedUnitCost ?? finiteOrNull(opts.unitCost);
  return {
    p_profile_id: Number(opts.profileId),
    p_product_id: Number(opts.productId),
    p_from_warehouse_id: Number(opts.fromWarehouseId),
    p_to_warehouse_id: Number(opts.toWarehouseId),
    p_qty: Math.abs(Number(opts.quantity)),
    p_actor: clean(opts.createdBy) || DEFAULT_STOCK_ACTOR,
    p_lot_number: clean(opts.lotNumber),
    p_reference: clean(opts.reference),
    p_reason: clean(opts.notes),
    p_unit_cost: unit != null && unit > 0 ? unit : null,
    p_reference_type: clean(opts.referenceType) || 'stock_transfer',
    p_reference_id: opts.referenceId != null ? clean(String(opts.referenceId)) : null,
    p_expiry_date: clean(opts.expiryDate) ? String(opts.expiryDate).slice(0, 10) : null,
    p_idempotency_key: clean(opts.idempotencyKey),
    p_release_reserved: Boolean(opts.releaseReserved),
  };
}

/** Both legs (transfer_issue at source, transfer_receive at destination) in one DB transaction. */
export async function transferStock(
  opts: StockTransfer,
  deps: Deps = {}
): Promise<StockTransferOk | StockPostErr> {
  const from = Number(opts.fromWarehouseId);
  const to = Number(opts.toWarehouseId);
  const qty = Number(opts.quantity);
  if (!(from > 0) || !(to > 0) || from === to) {
    return invalid('Source and destination warehouses are required and must differ');
  }
  if (!Number.isFinite(qty) || qty === 0) return invalid('quantity required');
  if (!(Number(opts.profileId) > 0) || !(Number(opts.productId) > 0)) {
    return invalid('profile and product required');
  }
  const client = deps.client || (getSupabaseServer() as unknown as StockRpcClient);
  const cost =
    deps.resolveCost === false
      ? finiteOrNull(opts.unitCost)
      : await resolveUnitCost(client, Number(opts.profileId), Number(opts.productId), opts.unitCost);
  const { data, error } = await client.rpc('bfg_transfer_stock', toBfgTransferStockArgs(opts, cost));
  if (error) return mapBfgRpcError(error);
  const r = asRow(data);
  return {
    ok: true,
    issue_movement_id: Number(r.issue_movement_id),
    receive_movement_id: Number(r.receive_movement_id),
    from: okFrom(r.from),
    to: okFrom(r.to),
    idempotent_replay: r.idempotent_replay === true,
  };
}

/**
 * Container stock (container_inventory) is a separate ledger and out of scope
 * for the shared poster. Its audit row in stock_movements has no warehouse and
 * never touches stock_levels; it is written only here so every stock_movements
 * insert lives in this module.
 */
export async function recordContainerMovement(row: {
  profileId: number;
  productId: number | null;
  containerId: number;
  movementType: 'receive' | 'transfer';
  quantity: number;
  notes?: string | null;
  lotNumber?: string | null;
  serialNumber?: string | null;
  expiryDate?: string | null;
  gtin14?: string | null;
  scanRaw?: string | null;
  onchainHash?: string | null;
  createdBy?: string | null;
}): Promise<Record<string, unknown> | null> {
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('stock_movements')
    .insert({
      profile_id: row.profileId,
      product_id: row.productId,
      warehouse_id: null,
      container_id: row.containerId,
      movement_type: row.movementType,
      quantity: row.quantity,
      notes: row.notes || null,
      lot_number: row.lotNumber || null,
      serial_number: row.serialNumber || null,
      expiry_date: row.expiryDate || null,
      gtin14: row.gtin14 || null,
      scan_raw: row.scanRaw || null,
      onchain_hash: row.onchainHash || null,
      created_by: row.createdBy || null,
      created_at: new Date().toISOString(),
    } as never)
    .select('*')
    .single();
  return (data as Record<string, unknown> | null) ?? null;
}

/** Company default warehouse: is_default first, else the lowest id. */
export async function defaultWarehouseId(profileId: number): Promise<number | null> {
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('warehouses')
    .select('id, is_default')
    .eq('profile_id', profileId)
    .order('is_default', { ascending: false })
    .order('id', { ascending: true })
    .limit(1)
    .maybeSingle();
  const id = Number((data as { id?: number } | null)?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
}
