'use client';

/**
 * Goods receipt dialog for the PO desk: actual qty per line (over / under
 * allowed), lot + production date, variance reason, chosen warehouse (blank =
 * the supplier's warehouse), and close short. Posts through the shared
 * receive-from-PO logic (bfg_receive_po), the same path the leadership
 * portal uses.
 */
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { PoLineItem } from '@/lib/procurement/types';
import {
  buildReceiveForm,
  lineNeedsVarianceReason,
  receiveFormErrors,
  receiveFormToBody,
  type ReceiveForm,
} from '@/lib/procurement/po-receipt-form';

type Warehouse = { id: number; name: string; is_default?: boolean | null };

export default function PoReceiveDialog(props: {
  po: { id: number; po_number?: string | null; status: string; items?: PoLineItem[] | null; metadata?: unknown };
  companyId: number;
  withAuth: (path: string, opts?: { method?: string; jsonBody?: Record<string, unknown> }) => Promise<Response>;
  onClose: () => void;
  onDone: () => void | Promise<void>;
}) {
  const { po, companyId, withAuth, onClose, onDone } = props;
  const [form, setForm] = useState<ReceiveForm>(() => buildReceiveForm(po));
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [busy, setBusy] = useState(false);
  const [shortReason, setShortReason] = useState('');
  const errors = useMemo(() => receiveFormErrors(form), [form]);
  const canCloseShort = ['sent', 'accepted', 'partially_received'].includes(String(po.status).toLowerCase());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await withAuth(`/api/inventory/warehouses?companyId=${companyId}`);
        const data = (await res.json().catch(() => ({}))) as { warehouses?: Warehouse[] };
        if (!cancelled && Array.isArray(data.warehouses)) setWarehouses(data.warehouses);
      } catch {
        /* list is optional: blank = supplier's warehouse */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [companyId, withAuth]);

  const setLine = (i: number, patch: Partial<ReceiveForm['lines'][number]>) =>
    setForm((f) => ({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));

  const submit = async () => {
    if (errors.length) {
      toast.error(errors[0]);
      return;
    }
    setBusy(true);
    try {
      const res = await withAuth('/api/suppliers/purchase-orders', {
        method: 'PATCH',
        jsonBody: { id: po.id, ...receiveFormToBody(form) },
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        receive?: { qtyTotal?: number; receivedLines?: number; warnings?: string[]; receipt?: { idempotent_replay?: boolean; po_status?: string; journal_status?: string } };
      };
      if (!res.ok) throw new Error(data.error || data.code || 'Receive failed');
      const r = data.receive;
      toast.success(
        r?.receipt?.idempotent_replay
          ? `GRN ${form.receiptRef} was already captured`
          : `Received qty ${r?.qtyTotal ?? 0} on ${r?.receivedLines ?? 0} line(s)`,
        { description: [r?.receipt?.po_status, ...(r?.warnings || []).slice(0, 2)].filter(Boolean).join(' · ') || undefined }
      );
      await onDone();
      onClose();
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Receive failed');
    } finally {
      setBusy(false);
    }
  };

  const closeShort = async () => {
    if (!shortReason.trim()) {
      toast.error('Give a reason to close this PO short');
      return;
    }
    setBusy(true);
    try {
      const res = await withAuth('/api/suppliers/purchase-orders', {
        method: 'PATCH',
        jsonBody: { id: po.id, action: 'close_short', reason: shortReason.trim() },
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Close short failed');
      toast.success('PO closed short');
      await onDone();
      onClose();
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Close short failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-3xl max-h-[90vh] overflow-y-auto p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-lg font-semibold">Goods received · {po.po_number || `PO ${po.id}`}</h3>
            <p className="text-xs text-neutral-500">
              Enter what actually arrived. Partial receipts are fine; receive again when the rest arrives.
            </p>
          </div>
          <button type="button" className="text-sm text-neutral-500" onClick={onClose} disabled={busy}>
            Close
          </button>
        </div>
        <div className="grid sm:grid-cols-3 gap-3 text-sm">
          <label className="space-y-1">
            <span className="text-xs text-neutral-600">GRN / receipt ref</span>
            <input className="input w-full" value={form.receiptRef} onChange={(e) => setForm({ ...form, receiptRef: e.target.value })} />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-neutral-600">Warehouse</span>
            <select className="input w-full" value={form.warehouseId} onChange={(e) => setForm({ ...form, warehouseId: e.target.value })}>
              <option value="">Supplier&apos;s warehouse (default)</option>
              {warehouses.map((w) => (
                <option key={w.id} value={String(w.id)}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-xs text-neutral-600">Notes</span>
            <input className="input w-full" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </label>
        </div>
        <div className="space-y-3">
          {form.lines.map((l, i) => {
            const over = lineNeedsVarianceReason(l);
            const under = Number(l.qty) + l.receivedSoFar < l.ordered - 1e-9;
            return (
              <div key={l.lineIndex} className="border rounded-lg p-3 space-y-2">
                <div className="flex flex-wrap justify-between text-sm">
                  <span className="font-medium">{l.itemName}</span>
                  <span className="text-xs text-neutral-500">
                    Ordered {l.ordered} · received so far {l.receivedSoFar}
                  </span>
                </div>
                <div className="grid sm:grid-cols-4 gap-2 text-sm">
                  <label className="space-y-1">
                    <span className="text-xs text-neutral-600">Qty received now</span>
                    <input className="input w-full" inputMode="decimal" value={l.qty} onChange={(e) => setLine(i, { qty: e.target.value })} />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-neutral-600">Lot number</span>
                    <input className="input w-full" value={l.lotNumber} onChange={(e) => setLine(i, { lotNumber: e.target.value })} />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-neutral-600">Production date</span>
                    <input type="date" className="input w-full" value={l.productionDate} onChange={(e) => setLine(i, { productionDate: e.target.value })} />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-neutral-600">
                      Variance reason{over ? ' (required)' : under ? ' (optional)' : ''}
                    </span>
                    <input
                      className={`input w-full ${over && !l.varianceReason.trim() ? 'border-orange-400' : ''}`}
                      value={l.varianceReason}
                      onChange={(e) => setLine(i, { varianceReason: e.target.value })}
                    />
                  </label>
                </div>
              </div>
            );
          })}
        </div>
        {errors.length > 0 && <p className="text-xs text-orange-700">{errors[0]}</p>}
        <div className="flex flex-wrap gap-2 justify-end">
          <button type="button" className="btn-primary !py-2 !px-4 text-sm" disabled={busy || errors.length > 0} onClick={() => void submit()}>
            {busy ? 'Saving…' : 'Receive into stock'}
          </button>
        </div>
        {canCloseShort && (
          <div className="border-t pt-3 flex flex-wrap items-end gap-2 text-sm">
            <label className="flex-1 space-y-1 min-w-[200px]">
              <span className="text-xs text-neutral-600">Close short (no more goods expected) — reason</span>
              <input className="input w-full" value={shortReason} onChange={(e) => setShortReason(e.target.value)} />
            </label>
            <button type="button" className="btn-secondary !py-2 !px-4 text-sm" disabled={busy} onClick={() => void closeShort()}>
              Close short
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
