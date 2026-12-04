/**
 * Pure helpers for the PO desk goods-receipt dialog (client safe: no server
 * imports). The server contract is PATCH /api/suppliers/purchase-orders
 * { action: 'receive_inventory', lines: [...] } → bfg_receive_po.
 */
import type { PoLineItem } from '@/lib/procurement/types';

export type ReceiveFormLine = {
  lineIndex: number;
  itemName: string;
  ordered: number;
  receivedSoFar: number;
  qty: string;
  lotNumber: string;
  productionDate: string;
  varianceReason: string;
};

export type ReceiveForm = {
  receiptRef: string;
  warehouseId: string;
  notes: string;
  lines: ReceiveFormLine[];
};

function receivedByLineFromMeta(meta: unknown): Record<number, number> {
  const out: Record<number, number> = {};
  const raw = meta && typeof meta === 'object' ? (meta as { received_by_line?: unknown }).received_by_line : null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const n = v && typeof v === 'object' ? Number((v as { received?: unknown }).received) : Number(v);
      if (Number.isInteger(Number(k)) && Number.isFinite(n)) out[Number(k)] = n;
    }
  }
  return out;
}

export function buildReceiveForm(po: {
  id: number;
  items?: PoLineItem[] | null;
  metadata?: unknown;
}, now: Date = new Date()): ReceiveForm {
  const got = receivedByLineFromMeta(po.metadata);
  const stamp = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 12);
  return {
    receiptRef: `GRN-${po.id}-${stamp}`,
    warehouseId: '',
    notes: '',
    lines: (po.items || []).map((it, i) => {
      const ordered = Number(it.quantity) || 0;
      const so = got[i] || 0;
      const open = Math.max(0, Math.round((ordered - so) * 1000) / 1000);
      return {
        lineIndex: i,
        itemName: String(it.item_name || `Line ${i + 1}`),
        ordered,
        receivedSoFar: so,
        qty: String(open),
        lotNumber: '',
        productionDate: '',
        varianceReason: '',
      };
    }),
  };
}

/** Over-receipt (cumulative above ordered) needs a reason; under is allowed and may carry one. */
export function lineNeedsVarianceReason(l: ReceiveFormLine): boolean {
  const q = Number(l.qty);
  return Number.isFinite(q) && l.receivedSoFar + q > l.ordered + 1e-9;
}

export function receiveFormErrors(form: ReceiveForm): string[] {
  const errs: string[] = [];
  if (!form.receiptRef.trim()) errs.push('GRN / receipt reference is required');
  let any = false;
  for (const l of form.lines) {
    const q = Number(l.qty);
    if (l.qty.trim() === '' || !Number.isFinite(q) || q < 0) {
      errs.push(`${l.itemName}: enter the quantity received (0 if none)`);
      continue;
    }
    if (q > 0) any = true;
    if (lineNeedsVarianceReason(l) && !l.varianceReason.trim()) {
      errs.push(`${l.itemName}: give a reason for receiving more than ordered`);
    }
  }
  if (!any) errs.push('Enter at least one received quantity above 0');
  return errs;
}

export function receiveFormToBody(form: ReceiveForm): Record<string, unknown> {
  const wh = Number(form.warehouseId);
  return {
    action: 'receive_inventory',
    receipt_ref: form.receiptRef.trim(),
    warehouseId: Number.isInteger(wh) && wh > 0 ? wh : null,
    notes: form.notes.trim() || null,
    idempotency_key: `po-desk:${form.receiptRef.trim()}`,
    createMissingProducts: true,
    lines: form.lines
      .filter((l) => Number(l.qty) > 0 || l.varianceReason.trim())
      .map((l) => ({
        line_index: l.lineIndex,
        received_qty: Number(l.qty),
        lot_number: l.lotNumber.trim() || null,
        production_date: l.productionDate || null,
        variance_reason: l.varianceReason.trim() || null,
      })),
  };
}
