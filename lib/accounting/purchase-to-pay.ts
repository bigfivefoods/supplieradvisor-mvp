/**
 * Purchase-to-pay (P2P) rules for supplier accounts: PO deposits on the supplier's 2180 leaf,
 * deposits offset against bills, supplier statements, aged payables and the "no stock payments
 * straight to COGS" control. Pure functions only — server helpers live in purchase-to-pay-server.ts.
 *
 * Settings per supplier live in srm_suppliers.metadata.p2p (no schema change):
 *   { group: 'stock' | 'service' | 'other', default_cost_account: '1140' | '6200' | …,
 *     cost_via?: 'po_receipt', vat_status: 'registered' | 'confirm' | 'unknown', vat_rate: 15 | null,
 *     bank_match: string[], flags: string[] }
 */

export type P2pGroup = 'stock' | 'service' | 'other';

export type SupplierP2pSettings = {
  group: P2pGroup;
  defaultCostAccount: string | null;
  costVia: 'po_receipt' | 'bill' | null;
  vatStatus: 'registered' | 'confirm' | 'unknown';
  vatRate: number | null;
  bankMatch: string[];
  flags: string[];
};

export type KnownSupplier = {
  id: number;
  name: string;
  glAccountId: number | null;
  glAccountCode: string | null;
  p2p: SupplierP2pSettings;
};

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** Read srm_suppliers.metadata.p2p with safe defaults. */
export function readSupplierP2p(metadata: unknown): SupplierP2pSettings {
  const p = asRecord(asRecord(metadata).p2p);
  const group = ['stock', 'service', 'other'].includes(String(p.group)) ? (String(p.group) as P2pGroup) : 'other';
  const vat = ['registered', 'confirm', 'unknown'].includes(String(p.vat_status))
    ? (String(p.vat_status) as SupplierP2pSettings['vatStatus'])
    : 'unknown';
  const strList = (v: unknown) =>
    Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const code = String(p.default_cost_account || '').trim();
  const via = String(p.cost_via || '').trim();
  const rate = Number(p.vat_rate);
  return {
    group,
    defaultCostAccount: code || null,
    costVia: via === 'po_receipt' || via === 'bill' ? via : null,
    vatStatus: vat,
    vatRate: Number.isFinite(rate) && rate > 0 ? rate : null,
    bankMatch: strList(p.bank_match),
    flags: strList(p.flags),
  };
}

function norm(s: string): string {
  return String(s || '')
    .toUpperCase()
    .replace(/\(PTY\)|PTY|LTD|NPC|CC\b/g, ' ')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

/**
 * Which known supplier a bank line belongs to, from its description, reference and counterparty.
 * Matches the supplier's bank_match keywords first, then its trading name (whole words, ≥ 4 chars).
 * Returns null when nothing or more than one supplier matches (never guesses).
 */
export function matchKnownSupplier(
  line: { description?: string | null; reference?: string | null; counterparty?: string | null },
  suppliers: KnownSupplier[]
): KnownSupplier | null {
  const text = ' ' + norm([line.description, line.reference, line.counterparty].filter(Boolean).join(' ')) + ' ';
  if (!text.trim()) return null;
  const hits = new Map<number, KnownSupplier>();
  for (const s of suppliers) {
    for (const kw of s.p2p.bankMatch) {
      const k = norm(kw);
      if (k.length >= 3 && text.includes(' ' + k)) hits.set(s.id, s);
    }
  }
  if (hits.size === 0) {
    for (const s of suppliers) {
      const n = norm(s.name);
      if (n.length >= 4 && text.includes(' ' + n + ' ')) hits.set(s.id, s);
    }
  }
  return hits.size === 1 ? [...hits.values()][0] : null;
}

/** Sales-COGS accounts: only COGS relieved from stock on a sale should post here automatically. */
export const SALES_COGS_CODES = ['5100', '5110'];

export function isCogsAccount(acct: { code?: string | null; accountType?: string | null }): boolean {
  const t = String(acct.accountType || '').toLowerCase();
  if (t === 'cogs') return true;
  const c = String(acct.code || '').trim();
  return SALES_COGS_CODES.includes(c) || /^51\d\d$/.test(c);
}

export const MIN_REASON_LENGTH = 10;

export function hasReason(reason: string | null | undefined): boolean {
  return String(reason || '').trim().length >= MIN_REASON_LENGTH;
}

export type BankCogsDecision =
  | { blocked: false; overridden: boolean }
  | { blocked: true; error: string; suggestedGlAccountId: number | null; supplierId: number | null };

/**
 * Bank payment coded to a COGS account:
 *  - from a known supplier (to 5100/5110, or any COGS line for a stock supplier): blocked and steered to the supplier's 2180 account (or a bill / PO),
 *    unless overridden with a written reason;
 *  - from anyone else on a company that relieves COGS per sale: blocked unless overridden.
 */
export function bankCogsDecision(opts: {
  account: { code?: string | null; accountType?: string | null };
  perpetualCogs: boolean;
  supplier: KnownSupplier | null;
  override?: boolean;
  reason?: string | null;
}): BankCogsDecision {
  if (!isCogsAccount(opts.account)) return { blocked: false, overridden: false };
  const overridden = Boolean(opts.override) && hasReason(opts.reason);
  const salesCogs = SALES_COGS_CODES.includes(String(opts.account.code || '').trim());
  // Service suppliers may still be coded to their own cost line (e.g. 5130 delivery); never to sales COGS.
  const supplierBlocks =
    opts.supplier && (salesCogs || opts.supplier.p2p.group === 'stock') &&
    String(opts.account.code || '') !== String(opts.supplier.p2p.defaultCostAccount || '');
  if (opts.supplier && supplierBlocks) {
    if (overridden) return { blocked: false, overridden: true };
    const where = opts.supplier.glAccountCode
      ? 'their supplier account ' + opts.supplier.glAccountCode
      : 'their supplier account';
    return {
      blocked: true,
      error:
        'This payment is to ' + opts.supplier.name + ', a set-up supplier. Allocate it to ' + where +
        ' (as a deposit on a PO, or against their bill) instead of cost of sales. Stock reaches cost of sales when it is sold.' +
        ' If it really is a direct cost, override with a reason of at least ' + MIN_REASON_LENGTH + ' characters.',
      suggestedGlAccountId: opts.supplier.glAccountId,
      supplierId: opts.supplier.id,
    };
  }
  if (opts.supplier && String(opts.account.code || '') === String(opts.supplier.p2p.defaultCostAccount || '')) {
    return { blocked: false, overridden: false };
  }
  if (!opts.perpetualCogs) return { blocked: false, overridden: false };
  if (opts.override) return { blocked: false, overridden: true };
  return {
    blocked: true,
    error:
      'Cost of goods sold is booked from stock on each sale here, so a stock payment coded straight to COGS would count the cost twice. Code supplier and co-packer payments to the supplier account (2180) or inventory (1140).',
    suggestedGlAccountId: null,
    supplierId: null,
  };
}

/**
 * Manual journals touching cost of sales need a written reason; only owner / admin / finance may post them.
 * Automatic COGS from sales (source invoice_cogs) never comes through the manual route.
 */
export function manualCogsJournalDecision(opts: {
  lines: Array<{ code?: string | null; accountType?: string | null; debit?: number; credit?: number }>;
  reason?: string | null;
  role?: string | null;
  adminOverride?: boolean;
}): { ok: true; touchesCogs: boolean } | { ok: false; error: string; status: number } {
  const touches = opts.lines.some(
    (l) => isCogsAccount(l) && (Number(l.debit || 0) > 0 || Number(l.credit || 0) > 0)
  );
  if (!touches) return { ok: true, touchesCogs: false };
  const role = String(opts.role || '').toLowerCase();
  const privileged = ['owner', 'admin', 'finance'].includes(role);
  if (!privileged) {
    return {
      ok: false,
      status: 403,
      error: 'Only an owner, admin or finance user can post a manual journal to cost of sales.',
    };
  }
  if (hasReason(opts.reason)) return { ok: true, touchesCogs: true };
  if (opts.adminOverride && (role === 'owner' || role === 'admin')) return { ok: true, touchesCogs: true };
  return {
    ok: false,
    status: 422,
    error:
      'Cost of sales is posted automatically from stock when goods are sold. A manual journal to cost of sales needs a reason (at least ' +
      MIN_REASON_LENGTH + ' characters) or an owner/admin override. Supplier payments belong on the supplier account (2180).',
  };
}

export type DepositRow = { id: number | string; amount: number; applied: number };

/**
 * Offset PO deposits (already on the supplier's 2180 leaf as debits) against a new bill for that PO.
 * Both sit on the same account, so no journal is needed — the bill is just marked part-paid by the deposit.
 */
export function planApDepositApplication(opts: {
  billTotal: number;
  alreadyPaid: number;
  deposits: DepositRow[];
}): {
  applications: Array<{ depositId: number | string; amount: number }>;
  applied: number;
  newPaid: number;
  balanceOwing: number;
  status: 'paid' | 'partial' | 'unpaid';
} {
  let due = round2(Math.max(0, opts.billTotal - opts.alreadyPaid));
  const applications: Array<{ depositId: number | string; amount: number }> = [];
  for (const d of opts.deposits) {
    if (due <= 0.004) break;
    const free = round2(Number(d.amount || 0) - Number(d.applied || 0));
    if (free <= 0.004) continue;
    const take = round2(Math.min(free, due));
    applications.push({ depositId: d.id, amount: take });
    due = round2(due - take);
  }
  const applied = round2(applications.reduce((s, a) => s + a.amount, 0));
  const newPaid = round2(opts.alreadyPaid + applied);
  const balanceOwing = round2(Math.max(0, opts.billTotal - newPaid));
  const status = balanceOwing <= 0.004 ? 'paid' : newPaid > 0.004 ? 'partial' : 'unpaid';
  return { applications, applied, newPaid, balanceOwing, status };
}

export type LedgerEntry = {
  date: string; // YYYY-MM-DD
  debit: number;
  credit: number;
  ref?: string | null;
  memo?: string | null;
  source?: string | null;
  purchaseOrderId?: number | null;
};

export type StatementRow = LedgerEntry & { kind: 'bill' | 'payment' | 'deposit' | 'adjustment'; balance: number };

/** Classify a supplier-account line for the statement. */
export function statementKind(e: LedgerEntry): StatementRow['kind'] {
  const src = String(e.source || '').toLowerCase();
  if (e.credit > 0) return src === 'correction' || src === 'reversal' ? 'adjustment' : 'bill';
  if (e.purchaseOrderId && src === 'bank_allocation') return 'deposit';
  if (src === 'bank_allocation' || src === 'invoice_settlement' || src === 'payment') return 'payment';
  return src === 'correction' || src === 'reversal' ? 'adjustment' : 'payment';
}

/** Supplier statement: oldest first, running balance owed (credit − debit; negative = prepaid). */
export function buildSupplierStatement(entries: LedgerEntry[], opening = 0): {
  rows: StatementRow[];
  opening: number;
  closing: number;
  billed: number;
  paid: number;
} {
  const sorted = [...entries].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let bal = round2(opening);
  let billed = 0;
  let paid = 0;
  const rows: StatementRow[] = [];
  for (const e of sorted) {
    bal = round2(bal + Number(e.credit || 0) - Number(e.debit || 0));
    billed = round2(billed + Number(e.credit || 0));
    paid = round2(paid + Number(e.debit || 0));
    rows.push({ ...e, kind: statementKind(e), balance: bal });
  }
  return { rows, opening: round2(opening), closing: bal, billed, paid };
}

export type AgedBuckets = {
  current: number;
  d31_60: number;
  d61_90: number;
  d90_plus: number;
  owing: number;
  prepaid: number;
  balance: number;
};

function daysBetween(from: string, to: string): number {
  const a = Date.parse(String(from).slice(0, 10) + 'T00:00:00Z');
  const b = Date.parse(String(to).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86_400_000);
}

/**
 * Age one supplier account FIFO: each credit (bill / goods received) is an item owed from its date;
 * payments and deposits clear the oldest items first. Anything paid beyond what is billed is a prepayment.
 */
export function ageSupplierLedger(entries: LedgerEntry[], asOf: string): AgedBuckets {
  const sorted = [...entries]
    .filter((e) => e.date <= asOf)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const items: Array<{ date: string; open: number }> = [];
  let credit = 0;
  for (const e of sorted) {
    const c = Number(e.credit || 0);
    if (c > 0) items.push({ date: e.date, open: round2(c) });
  }
  let pay = round2(sorted.reduce((s, e) => s + Number(e.debit || 0), 0));
  for (const it of items) {
    if (pay <= 0) break;
    const take = Math.min(pay, it.open);
    it.open = round2(it.open - take);
    pay = round2(pay - take);
  }
  credit = round2(items.reduce((s, it) => s + it.open, 0));
  const out: AgedBuckets = { current: 0, d31_60: 0, d61_90: 0, d90_plus: 0, owing: credit, prepaid: round2(pay), balance: round2(credit - pay) };
  for (const it of items) {
    if (it.open <= 0) continue;
    const age = daysBetween(it.date, asOf);
    if (age <= 30) out.current = round2(out.current + it.open);
    else if (age <= 60) out.d31_60 = round2(out.d31_60 + it.open);
    else if (age <= 90) out.d61_90 = round2(out.d61_90 + it.open);
    else out.d90_plus = round2(out.d90_plus + it.open);
  }
  return out;
}

/** Validate that a PO can take a deposit from this supplier account. */
export function poDepositCheck(opts: {
  po: { id: number; buyer_profile_id?: number | null; supplier_id?: number | null; supplier_name?: string | null; status?: string | null } | null;
  profileId: number;
  supplier: { id: number; name: string } | null;
}): { ok: true } | { ok: false; error: string } {
  const po = opts.po;
  if (!po) return { ok: false, error: 'Purchase order not found' };
  if (Number(po.buyer_profile_id) !== Number(opts.profileId)) return { ok: false, error: 'Purchase order belongs to another company' };
  const st = String(po.status || '').toLowerCase();
  if (['cancelled', 'canceled', 'void', 'rejected'].includes(st)) return { ok: false, error: 'Purchase order is ' + st };
  if (!opts.supplier) return { ok: false, error: 'Pick the supplier account (2180) for a PO deposit' };
  if (po.supplier_id && Number(po.supplier_id) !== Number(opts.supplier.id)) {
    return { ok: false, error: 'That PO is for a different supplier' };
  }
  if (!po.supplier_id && po.supplier_name) {
    const a = norm(po.supplier_name);
    const b = norm(opts.supplier.name);
    if (a && b && a !== b && !a.includes(b) && !b.includes(a)) {
      return { ok: false, error: 'That PO is for ' + po.supplier_name + ', not ' + opts.supplier.name };
    }
  }
  return { ok: true };
}
