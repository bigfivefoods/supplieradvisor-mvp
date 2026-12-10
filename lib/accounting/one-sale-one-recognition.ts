/**
 * One sale, one recognition. Pure helpers that stop a customer receipt from
 * being booked as a second (VAT-inclusive) sale when the sale is already in
 * the books, and stop stock purchases going straight to COGS when COGS is
 * relieved per sale.
 *
 * Shop invoices carry two numbers: the SupplierAdvisor® Finance number
 * (INV-YYYYMMDD-XXXX) and the shop's tax-invoice number (INV-YYYY-NNNN).
 * Bank lines quote the shop number in many spellings
 * (INVESTECPBInv-2026-0017, INV20260004, Inv 2026 0010), so both are
 * normalised here before matching.
 */

export type SettlementCandidate = {
  journalId: number;
  entryNumber: string | null;
  /** YYYY-MM-DD */
  date: string;
  /** Amount the settlement debited to the bank GL. */
  amount: number;
  /** Every invoice number this receipt settles (Finance and shop numbers). */
  invoiceRefs: string[];
  /** Already linked to another bank line. */
  alreadyReconciled?: boolean;
};

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Canonical form of one invoice number, or null when it is not one. */
export function canonicalInvoiceRef(raw: string | null | undefined): string | null {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return null;
  const finance = s.match(/^INV-(\d{8})-([A-Z0-9]{4})(-R\d+)?$/);
  if (finance) return 'INV-' + finance[1] + '-' + finance[2] + (finance[3] || '');
  const shop = s.match(/^INV[-\s]?(\d{4})[-\s]?(\d{1,6})$/);
  if (shop) return 'INV-' + shop[1] + '-' + shop[2].padStart(4, '0');
  return s;
}

/** Invoice numbers quoted in a bank narrative, canonicalised. */
export function invoiceRefsInText(text: string | null | undefined): string[] {
  const s = String(text || '').toUpperCase();
  const out = new Set<string>();
  for (const m of s.matchAll(/INV-(\d{8})-([A-Z0-9]{4})(-R\d+)?/g)) {
    out.add('INV-' + m[1] + '-' + m[2] + (m[3] || ''));
  }
  // Shop numbers: INV-2026-0017, INV20260004, INV 2026 0010, ...Inv-2026-0015
  const rest = s.replace(/INV-\d{8}-[A-Z0-9]{4}(-R\d+)?/g, ' ');
  for (const m of rest.matchAll(/INV[-\s]?(20\d{2})[-\s]?(\d{4})(?!\d)/g)) {
    out.add('INV-' + m[1] + '-' + m[2]);
  }
  return [...out];
}

function daysBetween(a: string, b: string): number {
  const ta = Date.parse(String(a).slice(0, 10) + 'T00:00:00Z');
  const tb = Date.parse(String(b).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.POSITIVE_INFINITY;
  return Math.abs(ta - tb) / 86_400_000;
}

/**
 * A bank receipt whose money is already in the books through a settlement
 * journal (invoice_settlement or the shop's bfg_shop_payment) must be linked
 * to that journal, not posted again.
 *
 * Match rules, strictest first:
 *  1. same amount (to the cent) and the narrative quotes one of its invoice numbers;
 *  2. narrative quotes no invoice number at all, and exactly one settlement of the
 *     same amount falls within the date window.
 * Anything ambiguous returns null so a person decides.
 */
export function findExistingSettlementForReceipt(opts: {
  memo: string | null | undefined;
  amount: number;
  date: string;
  candidates: SettlementCandidate[];
  windowDays?: number;
}): SettlementCandidate | null {
  const want = round2(Math.abs(opts.amount));
  if (want < 0.02) return null;
  const windowDays = opts.windowDays ?? 21;
  const live = opts.candidates.filter(
    (c) =>
      !c.alreadyReconciled &&
      Math.abs(round2(c.amount) - want) < 0.005 &&
      daysBetween(c.date, opts.date) <= windowDays
  );
  if (!live.length) return null;
  const quoted = invoiceRefsInText(opts.memo);
  if (quoted.length) {
    const hits = live.filter((c) =>
      c.invoiceRefs.some((r) => {
        const ref = canonicalInvoiceRef(r);
        return ref != null && quoted.includes(ref);
      })
    );
    return hits.length === 1 ? hits[0] : null;
  }
  return live.length === 1 ? live[0] : null;
}

/**
 * True when a receipt quotes an invoice that is already recognised, so coding it
 * to a revenue account would book the sale twice.
 */
export function receiptQuotesRecognisedInvoice(
  memo: string | null | undefined,
  recognisedRefs: Iterable<string>
): string | null {
  const quoted = invoiceRefsInText(memo);
  if (!quoted.length) return null;
  const known = new Set<string>();
  for (const r of recognisedRefs) {
    const c = canonicalInvoiceRef(r);
    if (c) known.add(c);
  }
  return quoted.find((q) => known.has(q)) ?? null;
}

/**
 * Companies that relieve stock to COGS on each sale (invoice_cogs journals)
 * must not also expense stock purchases to COGS from the bank: the purchase
 * belongs on the supplier's AP account (or inventory) and reaches COGS when sold.
 */
export function directCogsAllocationBlocked(opts: {
  accountType: string | null | undefined;
  perpetualCogs: boolean;
  override?: boolean;
}): boolean {
  if (opts.override) return false;
  return opts.perpetualCogs && String(opts.accountType || '').toLowerCase() === 'cogs';
}
