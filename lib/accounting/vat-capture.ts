/**
 * Input and output VAT capture for bank allocations and purchase orders.
 *
 * A bank line that carries VAT must post that VAT to the VAT control account:
 * 1150 VAT input (recoverable) for payments, 2120 VAT output (payable) for receipts.
 * Before 10 Dec 2026, allocations with a tax amount but no VAT account posted the
 * gross to the expense or income account and the VAT was lost from the return.
 * These helpers are pure so the rule is unit-tested without a database.
 */
import { round2 } from '@/lib/accounting/vat';

export const INPUT_VAT_ACCOUNT_CODE = '1150';
export const OUTPUT_VAT_ACCOUNT_CODE = '2120';

/** VAT control account code for a bank line: inflow = output VAT, outflow = input VAT. */
export function defaultVatAccountCode(isInflow: boolean): string {
  return isInflow ? OUTPUT_VAT_ACCOUNT_CODE : INPUT_VAT_ACCOUNT_CODE;
}

export type BankAllocationLine = {
  account_id: number;
  debit: number;
  credit: number;
  memo?: string;
  counterparty?: string;
};

/**
 * Build the journal lines for a bank allocation.
 * - Inflow: Dr Bank gross, Cr income net, Cr VAT output.
 * - Outflow: Dr expense net, Dr VAT input, Cr Bank gross.
 * A tax amount above zero without a VAT account is refused: the gross is never posted silently.
 * A tax amount at or above the bank amount is refused too.
 */
export function buildBankAllocationLines(opts: {
  amount: number;
  taxAmount?: number | null;
  bankGlId: number;
  glAccountId: number;
  taxGlAccountId?: number | null;
  memo?: string | null;
  counterparty?: string | null;
}): { ok: true; lines: BankAllocationLine[]; net: number; tax: number } | { ok: false; error: string } {
  const amount = Number(opts.amount || 0);
  const abs = round2(Math.abs(amount));
  const tax = round2(Math.max(0, Number(opts.taxAmount || 0)));
  const isInflow = amount > 0;
  if (tax > 0 && tax >= abs) {
    return { ok: false, error: 'The VAT amount must be less than the bank amount. Check the VAT on this line.' };
  }
  if (tax > 0 && !opts.taxGlAccountId) {
    const code = defaultVatAccountCode(isInflow);
    return {
      ok: false,
      error:
        'This line carries VAT of ' + tax.toFixed(2) + ' but the VAT account ' + code +
        ' could not be found in the chart of accounts. Add ' + code + ' or pick the VAT account, then allocate again.',
    };
  }
  const net = round2(abs - tax);
  const memo = opts.memo || undefined;
  const counterparty = opts.counterparty || undefined;
  const lines: BankAllocationLine[] = [];
  if (isInflow) {
    lines.push({ account_id: opts.bankGlId, debit: abs, credit: 0, memo });
    lines.push({ account_id: Number(opts.glAccountId), debit: 0, credit: net, memo, counterparty });
    if (tax > 0) lines.push({ account_id: Number(opts.taxGlAccountId), debit: 0, credit: tax, memo: 'VAT' });
  } else {
    lines.push({ account_id: Number(opts.glAccountId), debit: net, credit: 0, memo, counterparty });
    if (tax > 0) lines.push({ account_id: Number(opts.taxGlAccountId), debit: tax, credit: 0, memo: 'VAT' });
    lines.push({ account_id: opts.bankGlId, debit: 0, credit: abs, memo });
  }
  return { ok: true, lines, net, tax };
}

/** Find the VAT control account in a loaded chart of accounts (used by the bank-reconciliation screen). */
export function vatAccountIdFromCoa(
  coa: Array<{ id: number | string; code?: string | null; is_header?: boolean | null }>,
  isInflow: boolean
): number | null {
  const code = defaultVatAccountCode(isInflow);
  const hit = coa.find((a) => String(a.code || '') === code && !a.is_header);
  return hit ? Number(hit.id) : null;
}

export type PoVatSplit = { exVat: number; vat: number; total: number; vatApplies: boolean };

/** True when a supplier VAT number looks like a South African VAT number (10 digits starting with 4). */
export function isVatRegisteredSupplier(vatNumber?: string | null): boolean {
  const digits = String(vatNumber || '').replace(/\D/g, '');
  return /^4\d{9}$/.test(digits);
}

/**
 * Split a purchase order into ex-VAT, VAT and total.
 * VAT applies only when the PO carries VAT (tax_amount above zero) and the supplier is VAT-registered.
 * Otherwise the PO books as before: the whole goods cost to inventory, VAT zero.
 */
export function poVatSplit(opts: {
  goodsExVat: number;
  poTaxAmount?: number | string | null;
  supplierVatNumber?: string | null;
}): PoVatSplit {
  const exVat = round2(Math.max(0, Number(opts.goodsExVat || 0)));
  const vat = round2(Math.max(0, Number(opts.poTaxAmount || 0)));
  const vatApplies = vat > 0 && isVatRegisteredSupplier(opts.supplierVatNumber);
  if (!vatApplies) return { exVat, vat: 0, total: exVat, vatApplies: false };
  return { exVat, vat, total: round2(exVat + vat), vatApplies: true };
}

export type BankVatLine = { id: string; amount: number; tax_amount: number | null; matched_journal_id: number | null; allocation_status?: string | null };
export type VatJournalLine = { journal_entry_id: number; account_code: string; debit: number; credit: number };

/**
 * Health check: allocated bank lines that carry a tax amount but whose journal has no
 * matching VAT control line (1150 for payments, 2120 for receipts) of at least that amount.
 */
export function bankLinesMissingVatPosting(bank: BankVatLine[], lines: VatJournalLine[]): BankVatLine[] {
  const byJournal = new Map<number, VatJournalLine[]>();
  for (const l of lines) {
    const list = byJournal.get(Number(l.journal_entry_id)) || [];
    list.push(l);
    byJournal.set(Number(l.journal_entry_id), list);
  }
  return bank.filter((b) => {
    const tax = round2(Number(b.tax_amount || 0));
    if (tax <= 0 || !b.matched_journal_id) return false;
    if (b.allocation_status && b.allocation_status !== 'allocated') return false;
    const inflow = Number(b.amount) > 0;
    const code = defaultVatAccountCode(inflow);
    const posted = (byJournal.get(Number(b.matched_journal_id)) || [])
      .filter((l) => l.account_code === code)
      .reduce((s, l) => s + (inflow ? Number(l.credit) - Number(l.debit) : Number(l.debit) - Number(l.credit)), 0);
    return round2(posted) + 0.01 < tax;
  });
}

/** The same health check as SQL, for reports and the Postgres CI test. Bind $1 to the company id. */
export const BANK_VAT_UNPOSTED_SQL = `
select b.id, b.amount, b.tax_amount, b.matched_journal_id
from public.bank_transactions b
where b.profile_id = $1
  and b.allocation_status = 'allocated'
  and coalesce(b.tax_amount, 0) > 0
  and b.matched_journal_id is not null
  and coalesce((
    select sum(case when b.amount > 0 then l.credit - l.debit else l.debit - l.credit end)
    from public.journal_lines l
    join public.chart_of_accounts a on a.id = l.account_id
    where l.journal_entry_id = b.matched_journal_id
      and a.code = case when b.amount > 0 then '2120' else '1150' end
  ), 0) + 0.01 < b.tax_amount
order by b.id`;
