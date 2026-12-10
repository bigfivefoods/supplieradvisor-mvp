/**
 * VAT on purchase orders. Pure: no I/O, safe on the client and the server.
 *
 * Conventions (match the Big Five Foods™ PO desk and the accounting in lib/accounting/po-accept-books.ts):
 *  - Line unit prices are EXCLUDING VAT (the agreed cost price is an ex-VAT inventory cost).
 *  - purchase_orders.subtotal   = goods ex VAT
 *  - purchase_orders.tax_amount = VAT
 *  - purchase_orders.total_amount = subtotal + tax_amount (what is payable, including VAT)
 *  - Receipts post Dr 1140 ex VAT, Dr 1150 VAT input, Cr supplier AP for the total, using subtotal and tax_amount.
 *
 * Until 10 Dec 2026 the SupplierAdvisor® PO routes wrote total_amount = subtotal and never set tax_amount, and
 * re-pricing a PO (on email, PDF or PATCH) overwrote a VAT-inclusive total with the ex-VAT goods total.
 */
import { isVatRegisteredSupplier } from '@/lib/accounting/vat-capture';
import type { PoLineItem } from '@/lib/procurement/types';

export const SA_VAT_RATE = 0.15;

export const VAT_TREATMENTS = ['standard', 'zero_rated', 'exempt'] as const;
export type VatTreatment = (typeof VAT_TREATMENTS)[number];

export const VAT_TREATMENT_LABEL: Record<VatTreatment, string> = {
  standard: 'Standard',
  zero_rated: 'Zero-rated',
  exempt: 'Exempt',
};

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function normalizeVatTreatment(raw: unknown): VatTreatment {
  const v = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (v === 'zero_rated' || v === 'zero' || v === 'zero_rate' || v === '0') return 'zero_rated';
  if (v === 'exempt' || v === 'vat_exempt') return 'exempt';
  return 'standard';
}

/** New POs carry 15% VAT when the supplier is VAT-registered in South Africa, otherwise none. */
export function defaultPoVatRate(supplierVatNumber?: string | null): number {
  return isVatRegisteredSupplier(supplierVatNumber) ? SA_VAT_RATE : 0;
}

/** Accept only 0% or 15% from a client. Anything else is rejected rather than guessed. */
export function parsePoVatRate(raw: unknown): { ok: true; rate: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, rate: null };
  const n = Number(raw);
  if (n === 0 || n === SA_VAT_RATE) return { ok: true, rate: n };
  return { ok: false, error: 'VAT must be 15% or none.' };
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * The VAT rate a stored PO carries: metadata.vat_rate (SupplierAdvisor®), metadata.po_desk.vat_rate (PO desk),
 * else the ratio of tax_amount to subtotal. 0 when the PO has no VAT. Never invents a rate for a PO without VAT.
 */
export function poVatRateOf(po: { tax_amount?: unknown; subtotal?: unknown; metadata?: unknown }): number {
  const meta = asObj(po.metadata);
  const fromMeta = [meta.vat_rate, asObj(meta.po_desk).vat_rate]
    .map((v) => (v === undefined || v === null || v === '' ? NaN : Number(v)))
    .find((n) => Number.isFinite(n));
  if (fromMeta !== undefined) return fromMeta > 0 ? r2(fromMeta) : 0;
  const tax = Number(po.tax_amount || 0);
  const sub = Number(po.subtotal || 0);
  if (tax > 0 && sub > 0) return tax / sub >= 0.14 && tax / sub <= 0.16 ? SA_VAT_RATE : r2(tax / sub);
  return 0;
}

export type PoVatLine = PoLineItem & {
  line_total: number;
  vat_treatment: VatTreatment;
  vat_amount: number;
  line_total_incl_vat: number;
};

export type PoVatTotals = {
  rate: number;
  items: PoVatLine[];
  /** Goods ex VAT. */
  subtotal: number;
  /** Goods that carry VAT (standard-rated lines). */
  taxableSubtotal: number;
  vat: number;
  /** Subtotal + VAT. */
  total: number;
};

/**
 * Totals for a PO. VAT = rate × standard-rated goods (rounded once for the document), spread across the
 * standard-rated lines so the per-line amounts add up to the document VAT. Zero-rated and exempt lines carry no VAT.
 */
export function computePoVat(items: readonly PoLineItem[], rate: number): PoVatTotals {
  const r = rate > 0 ? rate : 0;
  const base = items.map((it) => {
    const qty = Number(it.quantity) || 0;
    const unit = Number(it.unit_price) || 0;
    const line = r2(qty * unit);
    return { it, line, treatment: normalizeVatTreatment(it.vat_treatment) };
  });
  const subtotal = r2(base.reduce((s, b) => s + b.line, 0));
  const taxable = r2(base.filter((b) => b.treatment === 'standard').reduce((s, b) => s + b.line, 0));
  const vat = r > 0 ? r2(taxable * r) : 0;
  let allocated = 0;
  const lastTaxable = r > 0 ? base.map((b) => b.treatment === 'standard' && b.line > 0).lastIndexOf(true) : -1;
  const out: PoVatLine[] = base.map((b, i) => {
    let lineVat = 0;
    if (r > 0 && b.treatment === 'standard') {
      lineVat = i === lastTaxable ? r2(vat - allocated) : r2(b.line * r);
      allocated = r2(allocated + lineVat);
    }
    return {
      ...b.it,
      line_total: b.line,
      vat_treatment: b.treatment,
      vat_amount: lineVat,
      line_total_incl_vat: r2(b.line + lineVat),
    };
  });
  return { rate: r, items: out, subtotal, taxableSubtotal: taxable, vat, total: r2(subtotal + vat) };
}

/** The money columns to write on purchase_orders for a set of lines. */
export function poMoneyColumns(t: PoVatTotals): { items: PoVatLine[]; subtotal: number; tax_amount: number; total_amount: number } {
  return { items: t.items, subtotal: t.subtotal, tax_amount: t.vat, total_amount: t.total };
}

/** Metadata keys that record how VAT was worked out. */
export function poVatMetadata(rate: number): { vat_rate: number; vat_price_basis: 'ex_vat' } {
  return { vat_rate: rate, vat_price_basis: 'ex_vat' };
}
