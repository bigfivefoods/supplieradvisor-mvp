/**
 * Bank → invoice identity safety.
 *
 * Two invoice tables exist:
 *  - `invoices`          accounting AR/AP (the books)
 *  - `customer_invoices` CRM trade-loop receivables
 *
 * Their `id` sequences are independent, so the same numeric id can point at two
 * different customers' invoices (e.g. Big Five Foods™ profile 102:
 * customer_invoices.id 56 = White Star Cruises INV-2026-0022, while
 * invoices.id 56 = Shaka Nursery INV-2026-0023). A CRM invoice is normally
 * mirrored into the books as an `invoices` row with the SAME invoice_number
 * (often stamped as customer_invoices.metadata.finance_invoice_id).
 *
 * Every bank-match suggestion therefore carries an explicit `invoice_source`,
 * and the match handler resolves the id only inside that source.
 */

export type InvoiceMatchSource = 'invoices' | 'customer_invoices';

export function parseInvoiceMatchSource(v: unknown): InvoiceMatchSource | null {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'invoices' || s === 'accounting' || s === 'books') return 'invoices';
  if (s === 'customer_invoices' || s === 'crm') return 'customer_invoices';
  return null;
}

export function normInvoiceNumber(v: unknown): string {
  return String(v ?? '')
    .replace(/\s+/g, '')
    .toUpperCase();
}

function sameNumber(a: unknown, b: unknown): boolean {
  const na = normInvoiceNumber(a);
  const nb = normInvoiceNumber(b);
  return !!na && na === nb;
}

export type IdentityRow = {
  id: number | string;
  invoice_number?: string | null;
  direction?: string | null;
};

export type CrmIdentityRow = IdentityRow & {
  metadata?: unknown;
};

export function crmFinanceInvoiceId(crm: CrmIdentityRow): number | null {
  const meta =
    crm.metadata && typeof crm.metadata === 'object'
      ? (crm.metadata as Record<string, unknown>)
      : {};
  const n = Number(meta.finance_invoice_id || 0);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Find the books (`invoices`) twin of a CRM invoice: stamped
 * metadata.finance_invoice_id first (only if that row carries the same invoice
 * number or the CRM row has no number), otherwise same invoice_number among
 * receivable books invoices (lowest id, like crm-invoice-gl findFinanceTwin).
 */
export function findBooksTwin<T extends IdentityRow>(
  crm: CrmIdentityRow,
  books: T[]
): T | null {
  const stamped = crmFinanceInvoiceId(crm);
  const crmNum = normInvoiceNumber(crm.invoice_number);
  if (stamped) {
    const row = books.find((b) => Number(b.id) === stamped);
    if (row) {
      const rowNum = normInvoiceNumber(row.invoice_number);
      if (!crmNum || !rowNum || rowNum === crmNum) return row;
    }
  }
  if (!crmNum) return null;
  const twins = books
    .filter(
      (b) =>
        normInvoiceNumber(b.invoice_number) === crmNum &&
        (!b.direction || b.direction === 'receivable')
    )
    .sort((a, b) => Number(a.id) - Number(b.id));
  return twins[0] || null;
}

export type ResolvedMatchTarget =
  | {
      ok: true;
      source: InvoiceMatchSource;
      id: number;
      /** Set when a CRM invoice was redirected to its books twin. */
      redirectedFromCrmId?: number;
    }
  | { ok: false; error: string; status: number };

const MISMATCH = 'Invoice number does not match the selected invoice';

/**
 * Decide which table/row a bank → invoice match must settle.
 *
 * - source 'invoices': only the `invoices` row with that id (never falls
 *   through to customer_invoices).
 * - source 'customer_invoices': the CRM row with that id. If that CRM invoice
 *   has a books twin (same invoice), settle the twin through the accounting
 *   path — never the `invoices` row that merely shares the numeric id.
 * - no source (older callers): unchanged — `invoices` first, then
 *   customer_invoices. If the caller also sends the invoice number and the
 *   `invoices` row with that id has a different number while the CRM row with
 *   that id has the requested number, the CRM row is used.
 *
 * `books` / `crm` are the rows found by id in each table (null if none).
 * `crmTwin` is the books twin of `crm` (only needed for CRM targets).
 */
export function resolveInvoiceMatchTarget(input: {
  invoiceId: number;
  source?: InvoiceMatchSource | null;
  invoiceNumber?: string | null;
  books: IdentityRow | null;
  crm: CrmIdentityRow | null;
  crmTwin?: IdentityRow | null;
}): ResolvedMatchTarget {
  const wantNum = normInvoiceNumber(input.invoiceNumber);
  const { books, crm } = input;

  const crmTarget = (): ResolvedMatchTarget => {
    if (!crm) return { ok: false, error: 'Invoice not found', status: 404 };
    if (wantNum && normInvoiceNumber(crm.invoice_number) && !sameNumber(crm.invoice_number, wantNum)) {
      return { ok: false, error: MISMATCH, status: 409 };
    }
    const twin = input.crmTwin || null;
    if (twin) {
      return {
        ok: true,
        source: 'invoices',
        id: Number(twin.id),
        redirectedFromCrmId: Number(crm.id),
      };
    }
    return { ok: true, source: 'customer_invoices', id: Number(crm.id) };
  };

  if (input.source === 'invoices') {
    if (!books) return { ok: false, error: 'Invoice not found', status: 404 };
    if (wantNum && normInvoiceNumber(books.invoice_number) && !sameNumber(books.invoice_number, wantNum)) {
      return { ok: false, error: MISMATCH, status: 409 };
    }
    return { ok: true, source: 'invoices', id: Number(books.id) };
  }

  if (input.source === 'customer_invoices') return crmTarget();

  // No source (legacy callers)
  if (books) {
    if (
      wantNum &&
      normInvoiceNumber(books.invoice_number) &&
      !sameNumber(books.invoice_number, wantNum) &&
      crm &&
      sameNumber(crm.invoice_number, wantNum)
    ) {
      return crmTarget();
    }
    if (wantNum && normInvoiceNumber(books.invoice_number) && !sameNumber(books.invoice_number, wantNum)) {
      return { ok: false, error: MISMATCH, status: 409 };
    }
    return { ok: true, source: 'invoices', id: Number(books.id) };
  }
  if (crm) return crmTarget();
  return { ok: false, error: 'Invoice not found', status: 404 };
}
