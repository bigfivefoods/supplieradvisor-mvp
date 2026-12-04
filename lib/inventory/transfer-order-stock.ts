/**
 * Stock legs for stock_transfer_orders (dashboard transfers and the public
 * driver hand-off). Ship, receive and cancel-restock are separate events in
 * time (goods are in transit in between), so each is one bfg_post_stock call
 * with a deterministic idempotency key: a retried request never moves stock twice.
 */
import { postStock, type StockPostDeps, type StockPostErr, type StockPostOk } from '@/lib/inventory/post-stock';

export const TRANSFER_REFERENCE_TYPE = 'stock_transfer_order';

export type TransferOrderRef = {
  id: number;
  transfer_number?: string | null;
  from_warehouse_id: number;
  to_warehouse_id: number;
};

export function transferShipKey(orderId: number, lineId: number | string) {
  return `sto:${orderId}:line:${lineId}:ship`;
}

/** Keyed by the qty already received, so the same request replays but a later partial posts. */
export function transferReceiveKey(orderId: number, lineId: number | string, alreadyReceived: number) {
  return `sto:${orderId}:line:${lineId}:receive:${Number(alreadyReceived) || 0}`;
}

export function transferCancelKey(orderId: number, lineId: number | string) {
  return `sto:${orderId}:line:${lineId}:cancel`;
}

export async function shipTransferLine(opts: {
  companyId: number;
  order: TransferOrderRef;
  lineId: number | string;
  productId: number;
  qty: number;
  lotNumber?: string | null;
  notes?: string | null;
  actor?: string | null;
}, deps: StockPostDeps = {}): Promise<StockPostOk | StockPostErr> {
  return postStock({
    profileId: opts.companyId,
    productId: opts.productId,
    warehouseId: Number(opts.order.from_warehouse_id),
    movementType: 'transfer_ship',
    quantity: Math.abs(opts.qty),
    fromWarehouseId: Number(opts.order.from_warehouse_id),
    toWarehouseId: Number(opts.order.to_warehouse_id),
    reference: opts.order.transfer_number || null,
    referenceType: TRANSFER_REFERENCE_TYPE,
    referenceId: opts.order.id,
    lotNumber: opts.lotNumber || null,
    notes: opts.notes || null,
    createdBy: opts.actor || null,
    idempotencyKey: transferShipKey(opts.order.id, opts.lineId),
  }, deps);
}

export async function receiveTransferLine(opts: {
  companyId: number;
  order: TransferOrderRef;
  lineId: number | string;
  productId: number;
  qty: number;
  alreadyReceived: number;
  lotNumber?: string | null;
  notes?: string | null;
  actor?: string | null;
}, deps: StockPostDeps = {}): Promise<StockPostOk | StockPostErr> {
  return postStock({
    profileId: opts.companyId,
    productId: opts.productId,
    warehouseId: Number(opts.order.to_warehouse_id),
    movementType: 'transfer_receive',
    quantity: Math.abs(opts.qty),
    fromWarehouseId: Number(opts.order.from_warehouse_id),
    toWarehouseId: Number(opts.order.to_warehouse_id),
    reference: opts.order.transfer_number || null,
    referenceType: TRANSFER_REFERENCE_TYPE,
    referenceId: opts.order.id,
    lotNumber: opts.lotNumber || null,
    notes: opts.notes || null,
    createdBy: opts.actor || null,
    idempotencyKey: transferReceiveKey(opts.order.id, opts.lineId, opts.alreadyReceived),
  }, deps);
}

export async function cancelRestockTransferLine(opts: {
  companyId: number;
  order: TransferOrderRef;
  lineId: number | string;
  productId: number;
  qty: number;
  lotNumber?: string | null;
  actor?: string | null;
}, deps: StockPostDeps = {}): Promise<StockPostOk | StockPostErr> {
  return postStock({
    profileId: opts.companyId,
    productId: opts.productId,
    warehouseId: Number(opts.order.from_warehouse_id),
    movementType: 'transfer_cancel',
    quantity: Math.abs(opts.qty),
    reference: opts.order.transfer_number || null,
    referenceType: TRANSFER_REFERENCE_TYPE,
    referenceId: opts.order.id,
    lotNumber: opts.lotNumber || null,
    notes: `Cancel restock ${opts.order.transfer_number || opts.order.id}`,
    createdBy: opts.actor || null,
    idempotencyKey: transferCancelKey(opts.order.id, opts.lineId),
  }, deps);
}
