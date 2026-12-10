import { getSupabaseServer } from '@/lib/supabase/server-client';
import { parseHyphenSubAccount, parseSupplierApSupplierId } from '@/lib/accounting/party-gl-accounts';
import {
  planApDepositApplication,
  readSupplierP2p,
  round2,
  type KnownSupplier,
  type LedgerEntry,
} from '@/lib/accounting/purchase-to-pay';

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function toKnown(row: { id: number; trading_name?: string | null; legal_name?: string | null; metadata?: unknown }): KnownSupplier {
  const m = asRecord(row.metadata);
  const glId = Number(m.gl_account_id || 0);
  return {
    id: Number(row.id),
    name: String(row.trading_name || row.legal_name || 'Supplier'),
    glAccountId: glId > 0 ? glId : null,
    glAccountCode: m.gl_account_code ? String(m.gl_account_code) : null,
    p2p: readSupplierP2p(m),
  };
}

/** Suppliers set up for purchase-to-pay (srm_suppliers.metadata.p2p present). */
export async function loadKnownSuppliers(profileId: number): Promise<KnownSupplier[]> {
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('srm_suppliers')
    .select('id, trading_name, legal_name, status, metadata')
    .eq('profile_id', profileId)
    .limit(2000);
  return (data || [])
    .filter((r) => asRecord(r.metadata).p2p && !['archived', 'inactive', 'blocked'].includes(String(r.status || '').toLowerCase()))
    .map((r) => toKnown(r as { id: number; trading_name?: string | null; metadata?: unknown }));
}

/** The supplier behind a 2180-NNNNNNN leaf (by stamped gl_account_id, else by the code's supplier id). */
export async function supplierForApAccount(
  profileId: number,
  account: { id: number; code: string }
): Promise<KnownSupplier | null> {
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('srm_suppliers')
    .select('id, trading_name, legal_name, metadata')
    .eq('profile_id', profileId)
    .limit(2000);
  const rows = (data || []) as Array<{ id: number; trading_name?: string | null; legal_name?: string | null; metadata?: unknown }>;
  const byStamp = rows.find((r) => Number(asRecord(r.metadata).gl_account_id || 0) === Number(account.id));
  if (byStamp) return toKnown(byStamp);
  const sid = parseHyphenSubAccount(account.code)?.id || parseSupplierApSupplierId(account.code);
  const byId = sid ? rows.find((r) => Number(r.id) === Number(sid)) : null;
  return byId ? toKnown(byId) : null;
}

async function recomputePoPaid(profileId: number, poId: number) {
  const supabase = getSupabaseServer();
  const [{ data: po }, { data: pays }] = await Promise.all([
    supabase.from('purchase_orders').select('total_amount').eq('id', poId).eq('buyer_profile_id', profileId).maybeSingle(),
    supabase.from('supplier_payments').select('amount, status').eq('po_id', poId).eq('company_id', profileId).neq('status', 'void'),
  ]);
  const paid = round2((pays || []).reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const total = Number(po?.total_amount || 0);
  const status = paid <= 0.009 ? 'unpaid' : total > 0 && paid >= total - 0.01 ? 'paid' : 'partial';
  await supabase
    .from('purchase_orders')
    .update({ amount_paid: paid, payment_status: status, updated_at: new Date().toISOString() })
    .eq('id', poId)
    .eq('buyer_profile_id', profileId);
  return { paid, total, status };
}

/**
 * Record a bank payment allocated to the supplier's 2180 account as a deposit on a PO:
 * one supplier_payments row per bank line (idempotent), PO amount_paid / payment_status refreshed.
 */
export async function recordPoDepositFromBank(opts: {
  profileId: number;
  poId: number;
  bankTxnId: string | number;
  journalId: number;
  amount: number;
  date: string;
  reference?: string | null;
  supplierId: number | null;
  createdBy?: string | null;
}): Promise<{ ok: true; paymentId: number | string; duplicate: boolean } | { ok: false; error: string }> {
  const supabase = getSupabaseServer();
  const { data: existing } = await supabase
    .from('supplier_payments')
    .select('id')
    .eq('company_id', opts.profileId)
    .eq('po_id', opts.poId)
    .contains('metadata', { bank_transaction_id: String(opts.bankTxnId) })
    .neq('status', 'void')
    .limit(1);
  if (existing && existing.length) {
    await recomputePoPaid(opts.profileId, opts.poId);
    return { ok: true, paymentId: existing[0].id as number, duplicate: true };
  }
  const { data, error } = await supabase
    .from('supplier_payments')
    .insert({
      company_id: opts.profileId,
      po_id: opts.poId,
      amount: round2(Math.abs(opts.amount)),
      currency: 'ZAR',
      payment_date: String(opts.date).slice(0, 10),
      reference: opts.reference ? String(opts.reference).slice(0, 200) : null,
      method: 'eft',
      status: 'paid',
      share_with_supplier: false,
      notes: 'Deposit from bank feed, allocated to the supplier account',
      created_by: opts.createdBy || null,
      metadata: {
        kind: 'deposit',
        source: 'bank_allocation',
        bank_transaction_id: String(opts.bankTxnId),
        journal_id: opts.journalId,
        supplier_id: opts.supplierId,
        applied_amount: 0,
        applications: [],
      },
    })
    .select('id')
    .single();
  if (error || !data) return { ok: false, error: error?.message || 'Could not record the deposit' };
  await recomputePoPaid(opts.profileId, opts.poId);
  return { ok: true, paymentId: data.id as number, duplicate: false };
}

/**
 * When a supplier bill for a PO is recognised on the supplier's 2180 leaf, offset that PO's
 * unapplied bank deposits against it. The deposit (Dr 2180) and the bill (Cr 2180) already net on the
 * same account, so this only updates the bill's amount_paid / status and marks the deposits applied.
 */
export async function applyApDepositsToBill(opts: {
  profileId: number;
  invoice: Record<string, unknown>;
}): Promise<{ applied: number; balanceOwing: number } | null> {
  const inv = opts.invoice;
  if (String(inv.direction || '') !== 'payable') return null;
  const meta = asRecord(inv.metadata);
  const poId = Number(inv.po_id || meta.po_id || meta.source_po_id || 0);
  if (!(poId > 0)) return null;
  if (!(Number(inv.supplier_id || 0) > 0)) return null;
  if (Array.isArray(meta.deposit_applications) && (meta.deposit_applications as unknown[]).length) return null;
  const supabase = getSupabaseServer();
  const { data: deps } = await supabase
    .from('supplier_payments')
    .select('id, amount, status, metadata')
    .eq('company_id', opts.profileId)
    .eq('po_id', poId)
    .neq('status', 'void')
    .order('payment_date', { ascending: true });
  const deposits = (deps || [])
    .filter((d) => String(asRecord(d.metadata).kind || '') === 'deposit')
    // Only deposits that sit on the same supplier account as the bill can be offset.
    .filter((d) => {
      const sid = Number(asRecord(d.metadata).supplier_id || 0);
      return !sid || sid === Number(inv.supplier_id || 0);
    })
    .map((d) => ({ id: d.id as number, amount: Number(d.amount || 0), applied: Number(asRecord(d.metadata).applied_amount || 0), meta: asRecord(d.metadata) }));
  if (!deposits.length) return null;
  const plan = planApDepositApplication({
    billTotal: Number(inv.total_amount || 0),
    alreadyPaid: Number(inv.amount_paid || 0),
    deposits,
  });
  if (plan.applied <= 0) return { applied: 0, balanceOwing: plan.balanceOwing };
  for (const a of plan.applications) {
    const d = deposits.find((x) => x.id === a.depositId)!;
    const apps = Array.isArray(d.meta.applications) ? [...(d.meta.applications as unknown[])] : [];
    apps.push({ invoice_id: inv.id, amount: a.amount, at: new Date().toISOString() });
    await supabase
      .from('supplier_payments')
      .update({ metadata: { ...d.meta, applied_amount: round2(d.applied + a.amount), applications: apps }, updated_at: new Date().toISOString() })
      .eq('id', d.id)
      .eq('company_id', opts.profileId);
  }
  await supabase
    .from('invoices')
    .update({
      amount_paid: plan.newPaid,
      status: plan.status,
      paid_at: plan.status === 'paid' ? new Date().toISOString() : (inv.paid_at as string | null) ?? null,
      metadata: {
        ...meta,
        deposit_applied: plan.applied,
        deposit_applications: plan.applications,
      },
      updated_at: new Date().toISOString(),
    })
    .eq('id', Number(inv.id))
    .eq('profile_id', opts.profileId);
  return { applied: plan.applied, balanceOwing: plan.balanceOwing };
}

/** Posted lines on the given supplier leaves, as ledger entries per account id. */
export async function loadSupplierLedgers(
  profileId: number,
  accountIds: number[]
): Promise<Map<number, LedgerEntry[]>> {
  const out = new Map<number, LedgerEntry[]>();
  const ids = [...new Set(accountIds.filter((n) => n > 0))];
  if (!ids.length) return out;
  const supabase = getSupabaseServer();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('journal_lines')
      .select('account_id, debit, credit, memo, purchase_order_id, journal_entries!inner(entry_number, entry_date, status, source)')
      .eq('profile_id', profileId)
      .in('account_id', ids)
      .eq('journal_entries.status', 'posted')
      .range(from, from + pageSize - 1);
    if (error || !data) break;
    for (const raw of data as unknown as Array<Record<string, unknown>>) {
      const je = asRecord(Array.isArray(raw.journal_entries) ? (raw.journal_entries as unknown[])[0] : raw.journal_entries);
      const acc = Number(raw.account_id);
      const list = out.get(acc) || [];
      list.push({
        date: String(je.entry_date || '').slice(0, 10),
        debit: Number(raw.debit || 0),
        credit: Number(raw.credit || 0),
        ref: je.entry_number ? String(je.entry_number) : null,
        memo: raw.memo ? String(raw.memo) : null,
        source: je.source ? String(je.source) : null,
        purchaseOrderId: raw.purchase_order_id ? Number(raw.purchase_order_id) : null,
      });
      out.set(acc, list);
    }
    if (data.length < pageSize) break;
  }
  return out;
}
