import { getSupabaseServer } from '@/lib/supabase/server-client';
import {
  findBooksTwin,
  resolveInvoiceMatchTarget,
  type CrmIdentityRow,
  type IdentityRow,
  type InvoiceMatchSource,
} from '@/lib/banking/invoice-match-identity';
import {
  decideQuotedShopInvoiceReceipt,
  decideSupplementaryShopInvoiceReceipt,
  directCogsAllocationBlocked,
  findExistingSettlementForReceipt,
  invoiceRefsInText,
  type SettlementCandidate,
} from '@/lib/accounting/one-sale-one-recognition';
import { invalidateLearnedPatterns } from '@/lib/banking/learning';
import { ALLOWED_PROFILE_ID as BFG_SHOP_PROFILE_ID } from '@/lib/bfg-shop-sync/config';
import { round2 } from '@/lib/accounting/server';
import { isPeriodLocked } from '@/lib/accounting/period-lock';
import {
  postBalancedJournal,
  reversePostedJournal,
  resolveCoaAccountIdByCode,
} from '@/lib/accounting/post-journal';
import { bankInflowCreditTarget } from '@/lib/accounting/contract-liability';
import { settlePaystackPayoutFromBankLine } from '@/lib/accounting/paystack-clearing-server';
import { buildBankAllocationLines, defaultVatAccountCode } from '@/lib/accounting/vat-capture';
import {
  isMemberArAccountCode,
  isSupplierApAccountCode,
  parseHyphenSubAccount,
  parseMemberArCustomerId,
  parseSupplierApSupplierId,
} from '@/lib/accounting/party-gl-accounts';

/**
 * Resolve the GL cash/bank account for a bank account.
 * Prefer bank_accounts.gl_account_id, else first active asset account with subtype bank/cash or code 1110.
 */

export async function resolveBankGlAccountId(
  profileId: number,
  bankAccountId: number
): Promise<number | null> {
  const supabase = getSupabaseServer();
  const { data: bank } = await supabase
    .from('bank_accounts')
    .select('id, gl_account_id')
    .eq('id', bankAccountId)
    .eq('profile_id', profileId)
    .maybeSingle();

  if (bank?.gl_account_id) return Number(bank.gl_account_id);

  const { data: coa } = await supabase
    .from('chart_of_accounts')
    .select('id, code, subtype, account_type, is_header, is_active')
    .eq('profile_id', profileId)
    .eq('is_active', true);

  const rows = (coa || []).filter((a) => !a.is_header);
  const byCode = rows.find((a) => a.code === '1110');
  if (byCode) return Number(byCode.id);
  const bySubtype = rows.find(
    (a) =>
      a.account_type === 'asset' &&
      ['bank', 'cash'].includes(String(a.subtype || '').toLowerCase())
  );
  if (bySubtype) return Number(bySubtype.id);
  const anyAsset = rows.find((a) => a.account_type === 'asset');
  return anyAsset ? Number(anyAsset.id) : null;
}

/**
 * Receipts for issued invoices must settle AR (Dr bank · Cr AR), not post
 * a second sale (Dr bank · Cr income).
 */
async function allocateInflowToInvoiceIfRecognised(opts: {
  profileId: number;
  bankTxnId: number | string;
  glAccountId: number;
  amount: number;
  memo: string;
  privyUserId?: string | null;
}): Promise<{ ok: true; journalId: number; entryNumber: string } | null> {
  const supabase = getSupabaseServer();
  const { data: acct } = await supabase
    .from('chart_of_accounts')
    .select('id, code, account_type')
    .eq('id', opts.glAccountId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  const type = String(acct?.account_type || '').toLowerCase();
  const code = String(acct?.code || '');
  if (isMemberArAccountCode(code)) return null;
  const isRevenue =
    type === 'revenue' ||
    type === 'income' ||
    type === 'sales' ||
    (code.startsWith('4') && type !== 'asset');
  if (!isRevenue) return null;

  const { soleOpenInvoiceForBankLine } = await import(
    '@/lib/accounting/dedupe-invoice-books'
  );
  const { data: invoices } = await supabase
    .from('invoices')
    .select('id, invoice_number, total_amount, amount_paid, issue_date, status, counterparty_name')
    .eq('profile_id', opts.profileId)
    .eq('direction', 'receivable')
    .not('status', 'in', '("draft","void","cancelled","canceled","paid")')
    .limit(400);
  const hit = soleOpenInvoiceForBankLine({
    memo: opts.memo,
    amount: opts.amount,
    invoices: (invoices || []).map((inv) => ({
      id: Number(inv.id),
      invoice_number: inv.invoice_number != null ? String(inv.invoice_number) : null,
      total_amount: Number(inv.total_amount || 0),
      amount_paid: Number(inv.amount_paid || 0),
      status: inv.status != null ? String(inv.status) : null,
      counterparty_name:
        inv.counterparty_name != null ? String(inv.counterparty_name) : null,
    })),
  });
  if (!hit) return null;

  const matched = await matchBankToInvoice({
    profileId: opts.profileId,
    bankTxnId: opts.bankTxnId,
    invoiceId: Number(hit.id),
    privyUserId: opts.privyUserId,
  });
  if (!matched.ok) return null;
  const { data: txn } = await supabase
    .from('bank_transactions')
    .select('matched_journal_id')
    .eq('id', opts.bankTxnId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  return {
    ok: true,
    journalId: Number(txn?.matched_journal_id || 0),
    entryNumber: 'AR-SETTLE',
  };
}

/**
 * Receipt coded to 1180-/4400-NNNNNNN: settle that person's open invoice when
 * the amount matches, otherwise fall through to Dr bank · Cr their AR leaf.
 */
async function matchBankInflowToMemberAccount(opts: {
  profileId: number;
  bankTxnId: number | string;
  glAccountId: number;
  glCode: string;
  amount: number;
  privyUserId?: string | null;
}): Promise<{ ok: true; journalId: number; entryNumber: string } | null> {
  const customerId =
    parseHyphenSubAccount(opts.glCode)?.id || parseMemberArCustomerId(opts.glCode);
  if (!customerId) return null;
  const supabase = getSupabaseServer();
  const want = round2(opts.amount);
  const { data: invoices } = await supabase
    .from('invoices')
    .select('id, total_amount, amount_paid, status, customer_id')
    .eq('profile_id', opts.profileId)
    .eq('direction', 'receivable')
    .eq('customer_id', customerId)
    .limit(50);
  const open = (invoices || []).filter((inv) => {
    const st = String(inv.status || '').toLowerCase();
    if (['paid', 'void', 'cancelled', 'canceled', 'draft'].includes(st)) {
      return false;
    }
    const due = round2(Number(inv.total_amount || 0) - Number(inv.amount_paid || 0));
    return Math.abs(due - want) < 0.05 || Math.abs(Number(inv.total_amount || 0) - want) < 0.05;
  });
  const invoiceId = open[0] ? Number(open[0].id) : 0;
  if (!invoiceId) {
    const { data: crm } = await supabase
      .from('customer_invoices')
      .select('id, total_amount, amount_paid, status, customer_id')
      .eq('profile_id', opts.profileId)
      .eq('customer_id', customerId)
      .limit(50);
    const crmOpen = (crm || []).filter((inv) => {
      const st = String(inv.status || '').toLowerCase();
      if (['paid', 'void', 'cancelled', 'canceled', 'draft'].includes(st)) {
        return false;
      }
      const due = round2(Number(inv.total_amount || 0) - Number(inv.amount_paid || 0));
      return Math.abs(due - want) < 0.05 || Math.abs(Number(inv.total_amount || 0) - want) < 0.05;
    });
    if (crmOpen[0]?.id) {
      const matched = await matchBankToInvoice({
        profileId: opts.profileId,
        bankTxnId: opts.bankTxnId,
        invoiceId: Number(crmOpen[0].id),
        privyUserId: opts.privyUserId,
      });
      if (!matched.ok) return null;
      return { ok: true, journalId: 0, entryNumber: 'AR-SETTLE' };
    }
    return null;
  }
  const matched = await matchBankToInvoice({
    profileId: opts.profileId,
    bankTxnId: opts.bankTxnId,
    invoiceId,
    privyUserId: opts.privyUserId,
  });
  if (!matched.ok) return null;
  const { data: txn } = await supabase
    .from('bank_transactions')
    .select('matched_journal_id')
    .eq('id', opts.bankTxnId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  return {
    ok: true,
    journalId: Number(txn?.matched_journal_id || 0),
    entryNumber: 'AR-SETTLE',
  };
}

/**
 * Payment coded to an expense account: settle the one open supplier bill with
 * the same balance instead of debiting the expense again.
 */
async function allocateOutflowToBillIfRecognised(opts: {
  profileId: number;
  bankTxnId: number | string;
  glAccountId: number;
  amount: number;
  memo: string;
  privyUserId?: string | null;
}): Promise<{ ok: true; journalId: number; entryNumber: string } | null> {
  const supabase = getSupabaseServer();
  const { data: acct } = await supabase
    .from('chart_of_accounts')
    .select('id, code, account_type')
    .eq('id', opts.glAccountId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  const type = String(acct?.account_type || '').toLowerCase();
  if (type !== 'expense' && type !== 'cogs') return null;
  const { soleOpenInvoiceForBankLine } = await import(
    '@/lib/accounting/dedupe-invoice-books'
  );
  const { data: invoices } = await supabase
    .from('invoices')
    .select('id, invoice_number, total_amount, amount_paid, status, counterparty_name')
    .eq('profile_id', opts.profileId)
    .eq('direction', 'payable')
    .not('status', 'in', '("draft","void","cancelled","canceled","paid")')
    .limit(400);
  const hit = soleOpenInvoiceForBankLine({
    memo: opts.memo,
    amount: Math.abs(opts.amount),
    invoices: (invoices || []).map((inv) => ({
      id: Number(inv.id),
      invoice_number: inv.invoice_number != null ? String(inv.invoice_number) : null,
      total_amount: Number(inv.total_amount || 0),
      amount_paid: Number(inv.amount_paid || 0),
      status: inv.status != null ? String(inv.status) : null,
      counterparty_name:
        inv.counterparty_name != null ? String(inv.counterparty_name) : null,
    })),
  });
  if (!hit) return null;
  const matched = await matchBankToInvoice({
    profileId: opts.profileId,
    bankTxnId: opts.bankTxnId,
    invoiceId: hit.id,
    privyUserId: opts.privyUserId,
  });
  if (!matched.ok) return null;
  const { data: txn } = await supabase
    .from('bank_transactions')
    .select('matched_journal_id')
    .eq('id', opts.bankTxnId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  return {
    ok: true,
    journalId: Number(txn?.matched_journal_id || 0),
    entryNumber: 'AP-SETTLE',
  };
}

/**
 * Payment coded to 2180-NNNNNNN: settle that supplier's open bill when the
 * amount matches, otherwise fall through to Dr their AP leaf · Cr bank.
 */
async function matchBankOutflowToSupplierAccount(opts: {
  profileId: number;
  bankTxnId: number | string;
  glCode: string;
  amount: number;
  privyUserId?: string | null;
}): Promise<{ ok: true; journalId: number; entryNumber: string } | null> {
  const supplierId =
    parseHyphenSubAccount(opts.glCode)?.id || parseSupplierApSupplierId(opts.glCode);
  if (!supplierId) return null;
  const supabase = getSupabaseServer();
  const want = round2(Math.abs(opts.amount));
  const { data: invoices } = await supabase
    .from('invoices')
    .select('id, total_amount, amount_paid, status, supplier_id')
    .eq('profile_id', opts.profileId)
    .eq('direction', 'payable')
    .eq('supplier_id', supplierId)
    .limit(50);
  const open = (invoices || []).filter((inv) => {
    const st = String(inv.status || '').toLowerCase();
    if (['paid', 'void', 'cancelled', 'canceled', 'draft'].includes(st)) {
      return false;
    }
    const due = round2(Number(inv.total_amount || 0) - Number(inv.amount_paid || 0));
    return Math.abs(due - want) < 0.05 || Math.abs(Number(inv.total_amount || 0) - want) < 0.05;
  });
  const invoiceId = open[0] ? Number(open[0].id) : 0;
  if (!invoiceId) return null;
  const matched = await matchBankToInvoice({
    profileId: opts.profileId,
    bankTxnId: opts.bankTxnId,
    invoiceId,
    privyUserId: opts.privyUserId,
  });
  if (!matched.ok) return null;
  const { data: txn } = await supabase
    .from('bank_transactions')
    .select('matched_journal_id')
    .eq('id', opts.bankTxnId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  return {
    ok: true,
    journalId: Number(txn?.matched_journal_id || 0),
    entryNumber: 'AP-SETTLE',
  };
}


const SETTLEMENT_SOURCES = ['invoice_settlement', 'bfg_shop_payment'];

function shiftDate(date: string, days: number): string {
  const t = Date.parse(String(date).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(t)) return String(date).slice(0, 10);
  return new Date(t + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Finance number <-> shop tax-invoice number aliases for shop sales, via the
 * sync link (shop_sa_links) and the shop order reference. Best effort: any
 * missing table or column just yields fewer aliases.
 */
async function invoiceNumberAliases(opts: {
  financeNumbers: string[];
  shopNumbers: string[];
}): Promise<Map<string, Set<string>>> {
  const supabase = getSupabaseServer();
  const out = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    if (!a || !b) return;
    if (!out.has(a)) out.set(a, new Set());
    if (!out.has(b)) out.set(b, new Set());
    out.get(a)!.add(b);
    out.get(b)!.add(a);
  };
  try {
    const refByFinance = new Map<string, string>();
    if (opts.financeNumbers.length) {
      const { data } = await supabase
        .from('shop_sa_links')
        .select('shop_reference, sa_invoice_number')
        .in('sa_invoice_number', opts.financeNumbers.slice(0, 200));
      for (const r of data || []) {
        if (r.shop_reference && r.sa_invoice_number) {
          refByFinance.set(String(r.sa_invoice_number), String(r.shop_reference));
        }
      }
    }
    const shopByRef = new Map<string, string[]>();
    const refByShop = new Map<string, string>();
    const refs = [...new Set(refByFinance.values())];
    const { data: orders } = refs.length
      ? await supabase.from('shop_orders').select('id, reference').in('reference', refs)
      : { data: [] as Array<{ id: string; reference: string }> };
    const refByOrder = new Map<string, string>();
    for (const o of orders || []) refByOrder.set(String(o.id), String(o.reference));
    const orderIds = [...refByOrder.keys()];
    const shopQuery = supabase.from('shop_invoices').select('number, order_id, status');
    const { data: shopRows } =
      orderIds.length || opts.shopNumbers.length
        ? orderIds.length
          ? await shopQuery.in('order_id', orderIds)
          : await shopQuery.in('number', opts.shopNumbers.slice(0, 200))
        : { data: [] as Array<{ number: string; order_id: string; status: string }> };
    for (const s of shopRows || []) {
      const ref = refByOrder.get(String(s.order_id));
      if (!ref) continue;
      shopByRef.set(ref, [...(shopByRef.get(ref) || []), String(s.number)]);
      refByShop.set(String(s.number), ref);
    }
    for (const [fin, ref] of refByFinance) {
      for (const shop of shopByRef.get(ref) || []) add(fin, shop);
    }
  } catch {
    /* aliases are optional */
  }
  return out;
}

/**
 * Settlement journals (Dr bank) already in the books near this date, with every
 * invoice number they settle.
 */
async function loadSettlementCandidates(opts: {
  profileId: number;
  bankGlId: number;
  date: string;
}): Promise<SettlementCandidate[]> {
  const supabase = getSupabaseServer();
  const { data: entries } = await supabase
    .from('journal_entries')
    .select('id, entry_number, entry_date, source, metadata, status')
    .eq('profile_id', opts.profileId)
    .in('source', SETTLEMENT_SOURCES)
    .gte('entry_date', shiftDate(opts.date, -31))
    .lte('entry_date', shiftDate(opts.date, 31))
    .limit(500);
  const live = (entries || []).filter((e) => {
    const meta = (e.metadata || {}) as Record<string, unknown>;
    return String(e.status || 'posted') === 'posted' && !meta.reversed_by_journal_id;
  });
  if (!live.length) return [];
  const ids = live.map((e) => Number(e.id));
  const [{ data: lines }, { data: linked }] = await Promise.all([
    supabase
      .from('journal_lines')
      .select('journal_entry_id, debit')
      .in('journal_entry_id', ids)
      .eq('account_id', opts.bankGlId),
    supabase
      .from('bank_transactions')
      .select('matched_journal_id')
      .eq('profile_id', opts.profileId)
      .in('matched_journal_id', ids),
  ]);
  const bankDebit = new Map<number, number>();
  for (const l of lines || []) {
    const id = Number(l.journal_entry_id);
    bankDebit.set(id, round2((bankDebit.get(id) || 0) + Number(l.debit || 0)));
  }
  const reconciled = new Set((linked || []).map((r) => Number(r.matched_journal_id)));

  const financeIds = live
    .filter((e) => e.source === 'invoice_settlement')
    .map((e) => Number(((e.metadata || {}) as Record<string, unknown>).invoice_id))
    .filter((n) => Number.isFinite(n) && n > 0);
  const { data: invs } = financeIds.length
    ? await supabase
        .from('invoices')
        .select('id, invoice_number')
        .eq('profile_id', opts.profileId)
        .in('id', financeIds)
    : { data: [] as Array<{ id: number; invoice_number: string }> };
  const numberById = new Map<number, string>();
  for (const i of invs || []) numberById.set(Number(i.id), String(i.invoice_number || ''));

  const refsByJournal = new Map<number, string[]>();
  for (const e of live) {
    const meta = (e.metadata || {}) as Record<string, unknown>;
    const n =
      e.source === 'invoice_settlement'
        ? numberById.get(Number(meta.invoice_id)) || ''
        : String(meta.invoice_number || '');
    refsByJournal.set(Number(e.id), n ? [n] : []);
  }
  const all = [...refsByJournal.values()].flat();
  const aliases = await invoiceNumberAliases({
    financeNumbers: all.filter((n) => /^INV-\d{8}-/i.test(n)),
    shopNumbers: all.filter((n) => /^INV-\d{4}-\d+$/i.test(n)),
  });

  return live
    .map((e) => {
      const id = Number(e.id);
      const own = refsByJournal.get(id) || [];
      const refs = new Set(own);
      for (const n of own) for (const a of aliases.get(n) || []) refs.add(a);
      return {
        journalId: id,
        entryNumber: e.entry_number != null ? String(e.entry_number) : null,
        date: String(e.entry_date || '').slice(0, 10),
        amount: bankDebit.get(id) || 0,
        invoiceRefs: [...refs],
        alreadyReconciled: reconciled.has(id),
      };
    })
    .filter((c) => c.amount > 0);
}

/**
 * A receipt the books already hold through a settlement journal is linked to
 * that journal. Nothing new is posted, so bank and revenue are not counted twice.
 */
async function reconcileInflowToExistingSettlement(opts: {
  profileId: number;
  txn: Record<string, unknown>;
  bankGlId: number;
  amount: number;
  memo: string;
  privyUserId?: string | null;
}): Promise<{ ok: true; journalId: number; entryNumber: string } | null> {
  const date =
    (opts.txn.txn_date as string | null) ||
    (opts.txn.tx_date ? String(opts.txn.tx_date).slice(0, 10) : '') ||
    new Date().toISOString().slice(0, 10);
  const candidates = await loadSettlementCandidates({
    profileId: opts.profileId,
    bankGlId: opts.bankGlId,
    date,
  });
  const hit = findExistingSettlementForReceipt({
    memo: opts.memo,
    amount: opts.amount,
    date,
    candidates,
  });
  if (!hit) return null;
  const supabase = getSupabaseServer();
  const prevMeta =
    opts.txn.metadata && typeof opts.txn.metadata === 'object'
      ? (opts.txn.metadata as Record<string, unknown>)
      : {};
  const { error } = await supabase
    .from('bank_transactions')
    .update({
      allocation_status: 'allocated',
      matched_journal_id: hit.journalId,
      allocated_at: new Date().toISOString(),
      allocated_by: opts.privyUserId || null,
      status: 'reconciled',
      metadata: {
        ...prevMeta,
        reconciled_to_existing_settlement: {
          journal_id: hit.journalId,
          entry_number: hit.entryNumber,
          invoice_refs: hit.invoiceRefs,
        },
      },
      updated_at: new Date().toISOString(),
    })
    .eq('id', opts.txn.id as string | number)
    .eq('profile_id', opts.profileId);
  if (error) return null;
  invalidateLearnedPatterns(opts.profileId);
  return { ok: true, journalId: hit.journalId, entryNumber: hit.entryNumber || 'SETTLED' };
}

type QuotedShopInvoice = {
  shopNumber: string;
  shopStatus: string;
  exVat: number;
  vat: number;
  total: number;
  issueDate: string;
  /** SupplierAdvisor® CRM copy linked to the same shop order, if any. */
  crm: { id: number; invoiceNumber: string; status: string; voidReason: string; financeInvoiceId: number } | null;
  /** Live journal that already recognises this sale (correction or portal ledger), if any. */
  liveRecognition: string | null;
  shopInvoiceId: string;
  /** Set when this shop invoice supplements another shop invoice. */
  supplementsInvoiceId: string | null;
};

/**
 * Shop tax invoices (INV-YYYY-NNNN) quoted in a receipt, with their SupplierAdvisor® copy and whether the sale is
 * already recognised elsewhere. Profile 102 only.
 */
async function quotedShopInvoices(profileId: number, memo: string): Promise<QuotedShopInvoice[]> {
  if (profileId !== BFG_SHOP_PROFILE_ID) return [];
  const shop = invoiceRefsInText(memo).filter((q) => /^INV-\d{4}-\d{4}$/.test(q));
  if (!shop.length) return [];
  const supabase = getSupabaseServer();
  const { data: rows } = await supabase
    .from('shop_invoices')
    .select('id, number, status, order_id, supplements_invoice_id, subtotal_ex_vat_cents, vat_cents, total_inc_vat_cents, issue_date')
    .in('number', shop);
  const out: QuotedShopInvoice[] = [];
  for (const si of rows || []) {
    if (['draft', 'void'].includes(String(si.status || '').toLowerCase())) continue;
    // Supplementary shop invoices have no order_id (they point at the invoice they supplement).
    const { data: order } = si.order_id
      ? await supabase.from('shop_orders').select('reference').eq('id', si.order_id).maybeSingle()
      : { data: null };
    const ref = order?.reference ? String(order.reference) : '';
    let crm: QuotedShopInvoice['crm'] = null;
    if (ref) {
      const { data: crmRows } = await supabase
        .from('customer_invoices')
        .select('id, invoice_number, status, metadata')
        .eq('profile_id', profileId)
        .eq('metadata->>shop_order_ref', ref)
        .order('id', { ascending: true })
        .limit(5);
      const list = crmRows || [];
      const pick = list.find((c) => String(c.status) !== 'void') || list[0];
      if (pick) {
        const m = (pick.metadata || {}) as Record<string, unknown>;
        crm = {
          id: Number(pick.id),
          invoiceNumber: String(pick.invoice_number || ''),
          status: String(pick.status || ''),
          voidReason: String(m.shop_void_reason || ''),
          financeInvoiceId: Number(m.finance_invoice_id || 0),
        };
      }
    }
    let liveRecognition: string | null = null;
    const { data: corr } = await supabase
      .from('journal_entries')
      .select('id, entry_number, metadata, status')
      .eq('profile_id', profileId)
      .eq('source', 'correction')
      .eq('metadata->>shop_invoice_number', String(si.number))
      .limit(20);
    for (const j of corr || []) {
      const m = (j.metadata || {}) as Record<string, unknown>;
      if (String(j.status || 'posted') === 'posted' && !m.reversed_by_journal_id && String(m.direction || '') === 'receivable') {
        liveRecognition = String(j.entry_number || j.id);
      }
    }
    if (!liveRecognition) {
      const { data: portal } = await supabase
        .from('journal_entries')
        .select('id, entry_number, source, metadata, status')
        .eq('profile_id', profileId)
        .in('source', ['bfg_shop_invoice', 'bfg_shop_invoice_void'])
        .eq('source_id', String(si.id))
        .limit(10);
      const voided = (portal || []).some((j) => j.source === 'bfg_shop_invoice_void');
      for (const j of portal || []) {
        const m = (j.metadata || {}) as Record<string, unknown>;
        if (j.source === 'bfg_shop_invoice' && !voided && String(j.status || 'posted') === 'posted' && !m.reversed_by_journal_id) {
          liveRecognition = String(j.entry_number || j.id);
        }
      }
    }
    out.push({
      shopNumber: String(si.number),
      shopStatus: String(si.status || ''),
      exVat: round2(Number(si.subtotal_ex_vat_cents || 0) / 100),
      vat: round2(Number(si.vat_cents || 0) / 100),
      total: round2(Number(si.total_inc_vat_cents || 0) / 100),
      issueDate: String(si.issue_date || '').slice(0, 10),
      crm,
      liveRecognition,
      shopInvoiceId: String(si.id),
      supplementsInvoiceId: si.supplements_invoice_id ? String(si.supplements_invoice_id) : null,
    });
  }
  return out;
}

/**
 * Receipt quotes one unpaid supplementary shop tax invoice that nothing has recognised yet.
 * Post the receipt as the recognition itself: Dr bank (gross), Cr the chosen sales account (ex VAT),
 * Cr output VAT. Then record the payment on the shop invoice. Returns null to fall back to review.
 */
async function recogniseSupplementaryShopInvoiceFromReceipt(opts: {
  profileId: number;
  txn: Record<string, unknown>;
  bankGlId: number;
  glAccountId: number;
  amount: number;
  quoted: QuotedShopInvoice;
  exVat: number;
  vat: number;
  privyUserId?: string | null;
  markReconciled?: boolean;
}): Promise<{ ok: true; journalId: number; entryNumber: string } | null> {
  const supabase = getSupabaseServer();
  const txn = opts.txn;
  const entryDate =
    (txn.txn_date as string | null) ||
    (txn.tx_date ? String(txn.tx_date).slice(0, 10) : null) ||
    new Date().toISOString().slice(0, 10);
  const lock = await isPeriodLocked(opts.profileId, entryDate);
  if (lock.locked) return null;

  const salesId = Number(opts.glAccountId);
  const vatId = opts.vat > 0 ? await resolveCoaAccountIdByCode(opts.profileId, defaultVatAccountCode(true)) : null;
  if (opts.vat > 0 && !vatId) return null;

  // Never recognise the same supplementary invoice twice from the bank.
  const { data: prior } = await supabase
    .from('journal_entries')
    .select('id, status, metadata')
    .eq('profile_id', opts.profileId)
    .eq('source', 'bank_allocation')
    .eq('metadata->>recognises_supplementary_shop_invoice', opts.quoted.shopNumber)
    .limit(10);
  if ((prior || []).some((j) => String(j.status || 'posted') === 'posted' && !((j.metadata || {}) as Record<string, unknown>).reversed_by_journal_id)) {
    return null;
  }

  const memo = 'Bank receipt ' + opts.quoted.shopNumber + ' (supplementary shop tax invoice): ' + String(txn.description || '');
  const lines: Array<{ accountId: number; debit: number; credit: number; memo: string }> = [
    { accountId: opts.bankGlId, debit: round2(opts.amount), credit: 0, memo },
    { accountId: salesId, debit: 0, credit: opts.exVat, memo },
  ];
  if (opts.vat > 0 && vatId) lines.push({ accountId: vatId, debit: 0, credit: opts.vat, memo });

  const posted = await postBalancedJournal({
    profileId: opts.profileId,
    entryDate,
    memo,
    source: 'bank_allocation',
    sourceId: String(txn.id),
    currency: (txn.currency as string) || 'ZAR',
    createdBy: opts.privyUserId || null,
    metadata: {
      bank_transaction_id: txn.id,
      bank_account_id: txn.bank_account_id,
      recognises_supplementary_shop_invoice: opts.quoted.shopNumber,
      shop_invoice_id: opts.quoted.shopInvoiceId,
      supplements_invoice_id: opts.quoted.supplementsInvoiceId,
      ex_vat: opts.exVat,
      vat: opts.vat,
    },
    lines,
  });
  if (!posted.ok) return null;

  const { error: upErr } = await supabase
    .from('bank_transactions')
    .update({
      allocation_status: 'allocated',
      gl_account_id: salesId,
      matched_journal_id: posted.journalId,
      allocated_at: new Date().toISOString(),
      allocated_by: opts.privyUserId || null,
      tax_code: opts.vat > 0 ? 'VAT15' : null,
      tax_amount: opts.vat,
      status: opts.markReconciled !== false ? 'reconciled' : txn.status,
      updated_at: new Date().toISOString(),
    })
    .eq('id', txn.id as string)
    .eq('profile_id', opts.profileId);
  if (upErr) return null;

  // Record the receipt on the shop invoice so it no longer shows unpaid. Best effort: the ledger is already posted.
  try {
    const paidAt = entryDate + 'T12:00:00.000Z';
    await supabase.from('shop_invoice_payments').insert({
      invoice_id: opts.quoted.shopInvoiceId,
      amount_cents: Math.round(round2(opts.amount) * 100),
      method: 'eft',
      reference: (txn.reference as string) || null,
      paid_at: paidAt,
      note: 'Bank receipt ' + String(txn.description || '') + ' posted from bank reconciliation (' + posted.entryNumber + ')',
      recorded_by: opts.privyUserId || null,
    });
    await supabase
      .from('shop_invoices')
      .update({ status: 'paid', amount_paid_cents: Math.round(round2(opts.amount) * 100), paid_at: paidAt })
      .eq('id', opts.quoted.shopInvoiceId)
      .eq('status', 'unpaid');
  } catch {
    /* shop invoice status is secondary to the ledger posting */
  }

  invalidateLearnedPatterns(opts.profileId);
  return { ok: true, journalId: posted.journalId, entryNumber: posted.entryNumber };
}

/** Invoice numbers quoted in a narrative that are issued (not draft or void). */
async function recognisedRefsQuoted(profileId: number, memo: string): Promise<string[]> {
  const quoted = invoiceRefsInText(memo);
  if (!quoted.length) return [];
  const supabase = getSupabaseServer();
  const finance = quoted.filter((q) => /^INV-\d{8}-/.test(q));
  const shop = quoted.filter((q) => /^INV-\d{4}-\d{4}$/.test(q));
  const found: string[] = [];
  if (finance.length) {
    const { data } = await supabase
      .from('invoices')
      .select('invoice_number, status')
      .eq('profile_id', profileId)
      .eq('direction', 'receivable')
      .in('invoice_number', finance);
    for (const r of data || []) {
      if (!['draft', 'void', 'cancelled', 'canceled'].includes(String(r.status || '').toLowerCase())) {
        found.push(String(r.invoice_number));
      }
    }
  }
  if (shop.length && profileId === BFG_SHOP_PROFILE_ID) {
    const { data } = await supabase.from('shop_invoices').select('number, status').in('number', shop);
    for (const r of data || []) {
      if (!['draft', 'void'].includes(String(r.status || '').toLowerCase())) found.push(String(r.number));
    }
  }
  return found;
}

/** True when this company relieves stock to COGS on each sale. */
async function usesPerpetualCogs(profileId: number): Promise<boolean> {
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('profile_id', profileId)
    .eq('source', 'invoice_cogs')
    .limit(1);
  return Boolean(data && data.length);
}

async function financeControlAccount(profileId: number, financeInvoiceId: number): Promise<number | null> {
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('invoices')
    .select('id, customer_id, metadata')
    .eq('id', financeInvoiceId)
    .eq('profile_id', profileId)
    .maybeSingle();
  if (!data) return null;
  const m = (data.metadata || {}) as Record<string, unknown>;
  const stamped = Number(m.control_account_id || 0);
  if (stamped > 0) return stamped;
  const { resolvePartyControlAccountId } = await import('@/lib/accounting/party-gl-accounts');
  const id = await resolvePartyControlAccountId({
    profileId,
    kind: 'ar',
    partyId: Number(data.customer_id || 0),
  });
  return id || null;
}

/**
 * Receipt quotes a shop tax invoice whose SupplierAdvisor® copy was voided by the shop's expiry (or is still open).
 * Reinstate the copy if needed (same number), recognise it if nothing else has, then settle the receipt against its AR
 * through the existing matchBankToInvoice path (Dr bank, Cr AR). Returns null to fall back to "flag for review".
 */
async function reinstateCopyAndSettle(opts: {
  profileId: number;
  bankTxnId: number | string;
  quoted: QuotedShopInvoice;
  reinstate: boolean;
  privyUserId?: string | null;
}): Promise<{ ok: true; journalId: number; entryNumber: string } | null> {
  const crm = opts.quoted.crm;
  if (!crm || !crm.financeInvoiceId) return null;
  const supabase = getSupabaseServer();
  if (opts.reinstate) {
    const { data: crmRow } = await supabase
      .from('customer_invoices')
      .select('id, metadata')
      .eq('id', crm.id)
      .eq('profile_id', opts.profileId)
      .maybeSingle();
    const crmMeta = (crmRow?.metadata || {}) as Record<string, unknown>;
    await supabase
      .from('customer_invoices')
      .update({
        status: 'sent',
        metadata: { ...crmMeta, reinstated_at: new Date().toISOString(), reinstated_reason: 'bank_receipt_after_expired_unpaid' },
        updated_at: new Date().toISOString(),
      })
      .eq('id', crm.id)
      .eq('profile_id', opts.profileId)
      .eq('status', 'void');
    await supabase
      .from('invoices')
      .update({ status: 'sent', updated_at: new Date().toISOString() })
      .eq('id', crm.financeInvoiceId)
      .eq('profile_id', opts.profileId)
      .eq('status', 'void');
  }
  const { data: fin } = await supabase
    .from('invoices')
    .select('*')
    .eq('id', crm.financeInvoiceId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  if (!fin || String(fin.status) === 'void') return null;
  const { recognizeInvoiceIfNeeded } = await import('@/lib/accounting/invoice-gl');
  const rec = await recognizeInvoiceIfNeeded({
    profileId: opts.profileId,
    invoice: fin as Record<string, unknown>,
    createdBy: opts.privyUserId || null,
  });
  if (!rec.ok) return null;
  const matched = await matchBankToInvoice({
    profileId: opts.profileId,
    bankTxnId: opts.bankTxnId,
    invoiceId: crm.financeInvoiceId,
    privyUserId: opts.privyUserId,
  });
  if (!matched.ok) return null;
  const { data: txn } = await supabase
    .from('bank_transactions')
    .select('matched_journal_id')
    .eq('id', opts.bankTxnId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  return { ok: true, journalId: Number(txn?.matched_journal_id || 0), entryNumber: 'AR-SETTLE' };
}

export type AllocateParams = {
  profileId: number;
  bankTxnId: number | string;
  glAccountId: number;
  privyUserId?: string | null;
  taxAmount?: number;
  taxGlAccountId?: number | null;
  memo?: string | null;
  counterparty?: string | null;
  /** If true, also mark bank status reconciled */
  markReconciled?: boolean;
  taxCode?: string | null;
  /** Book a receipt to revenue even though it quotes an issued invoice. */
  confirmNotInvoiced?: boolean;
  /** Post a payment straight to a COGS account on a company that relieves COGS per sale. */
  allowDirectCogs?: boolean;
};

/**
 * Post double-entry journal from a bank transaction allocation:
 *  Income (+amount): Dr Bank, Cr Income (net), Cr VAT output 2120 when the line carries VAT
 *  Expense (−amount): Dr Expense (net), Dr VAT input 1150 when the line carries VAT, Cr Bank
 *  A tax amount without a resolvable VAT account is refused (422), never posted gross.
 *
 * amount is signed: +in, −out
 */
export async function allocateBankTransaction(params: AllocateParams): Promise<
  | { ok: true; journalId: number; entryNumber: string }
  | { ok: false; error: string; status: number }
> {
  const supabase = getSupabaseServer();
  const { data: txn, error: txnErr } = await supabase
    .from('bank_transactions')
    .select('*')
    .eq('id', params.bankTxnId)
    .eq('profile_id', params.profileId)
    .maybeSingle();

  if (txnErr || !txn) {
    return { ok: false, error: 'Bank transaction not found', status: 404 };
  }
  if (txn.allocation_status === 'allocated' && txn.matched_journal_id) {
    return { ok: false, error: 'Transaction already allocated', status: 400 };
  }
  if (txn.allocation_status === 'excluded') {
    return { ok: false, error: 'Transaction is excluded', status: 400 };
  }

  const amount = round2(Number(txn.amount || 0));
  let settledToAr = false;
  let settleExistingRecognition: { shopInvoice: string; recognisedBy: string } | null = null;
  if (amount === 0) {
    return { ok: false, error: 'Zero-amount transaction cannot be allocated', status: 400 };
  }

  let bankAccountId = Number(txn.bank_account_id);
  if (!Number.isFinite(bankAccountId) || bankAccountId <= 0) {
    // Legacy rows without bank_account_id: use company default / first bank
    const { data: fallbackBank } = await supabase
      .from('bank_accounts')
      .select('id')
      .eq('profile_id', params.profileId)
      .order('is_default', { ascending: false })
      .limit(1)
      .maybeSingle();
    bankAccountId = fallbackBank ? Number(fallbackBank.id) : 0;
  }

  const bankGlId = await resolveBankGlAccountId(params.profileId, bankAccountId);
  if (!bankGlId) {
    return {
      ok: false,
      error:
        'No bank GL account found. Open Chart of Accounts and seed defaults, or set a GL cash account on the bank account.',
      status: 400,
    };
  }
  if (Number(params.glAccountId) === bankGlId) {
    return {
      ok: false,
      error: 'Choose an income/expense account, not the bank account itself',
      status: 400,
    };
  }

  if (amount > 0) {
    // Paystack payout on the FNB statement: move the receipt from Paystack clearing (1115) to 1110, net of the fee.
    const payout = await settlePaystackPayoutFromBankLine({
      profileId: params.profileId,
      txn,
      bankGlId,
      amount,
      privyUserId: params.privyUserId,
    });
    if (payout) return payout;
    const { data: glAcct } = await supabase
      .from('chart_of_accounts')
      .select('id, code, account_type, subtype')
      .eq('id', Number(params.glAccountId))
      .eq('profile_id', params.profileId)
      .maybeSingle();
    const glCode = String(glAcct?.code || '');
    const hyphen = parseHyphenSubAccount(glCode);
    const receivable =
      String(glAcct?.subtype || '').toLowerCase() === 'receivable' ||
      (hyphen && String(glAcct?.account_type || '').toLowerCase() === 'asset');
    if (isMemberArAccountCode(glCode) || (hyphen && receivable)) {
      const memberMatch = await matchBankInflowToMemberAccount({
        profileId: params.profileId,
        bankTxnId: params.bankTxnId,
        glAccountId: Number(params.glAccountId),
        glCode,
        amount,
        privyUserId: params.privyUserId,
      });
      if (memberMatch) return memberMatch;
    } else {
      const glType = String(glAcct?.account_type || '').toLowerCase();
      const toRevenue =
        glType === 'revenue' || glType === 'income' || glType === 'sales' ||
        (glCode.startsWith('4') && glType !== 'asset');
      const narrative = [params.memo, txn.description, txn.reference]
        .filter(Boolean)
        .join(' ');
      if (toRevenue) {
        const settled = await reconcileInflowToExistingSettlement({
          profileId: params.profileId,
          txn,
          bankGlId,
          amount,
          memo: narrative,
          privyUserId: params.privyUserId,
        });
        if (settled) return settled;
      }
      const matched = await allocateInflowToInvoiceIfRecognised({
        profileId: params.profileId,
        bankTxnId: params.bankTxnId,
        glAccountId: Number(params.glAccountId),
        amount,
        memo: String(params.memo || txn.description || ''),
        privyUserId: params.privyUserId,
      });
      if (matched) return matched;
      if (toRevenue && !params.confirmNotInvoiced) {
        const shopQuoted = await quotedShopInvoices(params.profileId, narrative);
        if (shopQuoted.length) {
          const decision = decideQuotedShopInvoiceReceipt({
            amount,
            invoices: shopQuoted.map((x) => ({
              shopNumber: x.shopNumber,
              total: x.total,
              crm: x.crm ? { status: x.crm.status, voidReason: x.crm.voidReason, financeInvoiceId: x.crm.financeInvoiceId } : null,
              liveRecognition: x.liveRecognition,
            })),
          });
          const qi = shopQuoted[0];
          if (decision.action === 'reinstate_and_settle' || decision.action === 'recognise_copy_and_settle') {
            const done = await reinstateCopyAndSettle({
              profileId: params.profileId,
              bankTxnId: params.bankTxnId,
              quoted: qi,
              reinstate: decision.action === 'reinstate_and_settle',
              privyUserId: params.privyUserId,
            });
            if (done) return done;
          } else if (decision.action === 'settle_against_existing_recognition' && qi.crm?.financeInvoiceId) {
            const arId = await financeControlAccount(params.profileId, qi.crm.financeInvoiceId);
            if (arId) {
              // The receipt's own journal becomes the settlement: Dr bank, Cr AR. No second recognition.
              params = { ...params, glAccountId: arId };
              settleExistingRecognition = { shopInvoice: qi.shopNumber, recognisedBy: decision.recognisedBy };
              settledToAr = true;
            }
          }
          if (!settledToAr) {
            const supp = decideSupplementaryShopInvoiceReceipt({
              amount,
              invoices: shopQuoted.map((x) => ({
                shopNumber: x.shopNumber,
                shopStatus: x.shopStatus,
                isSupplementary: !!x.supplementsInvoiceId,
                total: x.total,
                exVat: x.exVat,
                vat: x.vat,
                liveRecognition: x.liveRecognition,
              })),
            });
            if (supp.action === 'recognise_supplement_from_receipt') {
              const done = await recogniseSupplementaryShopInvoiceFromReceipt({
                profileId: params.profileId,
                txn,
                bankGlId,
                glAccountId: Number(params.glAccountId),
                amount,
                quoted: qi,
                exVat: supp.exVat,
                vat: supp.vat,
                privyUserId: params.privyUserId,
                markReconciled: params.markReconciled,
              });
              if (done) return done;
            }
          }
          if (!settledToAr) {
            const why = decision.action === 'review' ? ' (' + decision.reason + ')' : '';
            return {
              ok: false,
              error:
                'This receipt quotes ' + shopQuoted.map((x) => x.shopNumber).join(', ') +
                ', a shop tax invoice' + why + '. Coding it to sales would count the sale twice (and include VAT). Review it and match it to the invoice or its receivable.',
              status: 409,
            };
          }
        }
        const quoted = await recognisedRefsQuoted(params.profileId, narrative);
        if (quoted.length && !settledToAr) {
          return {
            ok: false,
            error: 'This receipt quotes ' + quoted.join(', ') + ', which is already invoiced. Coding it to sales would count the sale twice (and include VAT). Match it to the invoice or its existing payment instead.',
            status: 409,
          };
        }
      }
    }
    const target = bankInflowCreditTarget({
      hasIssuedInvoice: false,
      gl: {
        code: glCode,
        accountType: glAcct?.account_type != null ? String(glAcct.account_type) : null,
        subtype: glAcct?.subtype != null ? String(glAcct.subtype) : null,
      },
    });
    if (target === 'deposit' && !settledToAr) {
      const depositId = await resolveCoaAccountIdByCode(params.profileId, '2140');
      if (depositId) {
        params = { ...params, glAccountId: depositId };
      }
    }
  } else if (amount < 0) {
    const { data: glAcct } = await supabase
      .from('chart_of_accounts')
      .select('id, code, account_type, subtype')
      .eq('id', Number(params.glAccountId))
      .eq('profile_id', params.profileId)
      .maybeSingle();
    const glCode = String(glAcct?.code || '');
    const hyphen = parseHyphenSubAccount(glCode);
    const payable =
      String(glAcct?.subtype || '').toLowerCase() === 'payable' ||
      (hyphen && String(glAcct?.account_type || '').toLowerCase() === 'liability');
    if (isSupplierApAccountCode(glCode) || (hyphen && payable)) {
      const supplierMatch = await matchBankOutflowToSupplierAccount({
        profileId: params.profileId,
        bankTxnId: params.bankTxnId,
        glCode,
        amount,
        privyUserId: params.privyUserId,
      });
      if (supplierMatch) return supplierMatch;
    } else {
      if (
        directCogsAllocationBlocked({
          accountType: glAcct?.account_type != null ? String(glAcct.account_type) : null,
          perpetualCogs: await usesPerpetualCogs(params.profileId),
          override: params.allowDirectCogs,
        })
      ) {
        return {
          ok: false,
          error: 'Cost of goods sold is booked from stock on each sale here, so a stock payment coded straight to COGS would count the cost twice. Code supplier and co-packer payments to the supplier\'s payables account (2180-…) or to Inventory 1140.',
          status: 409,
        };
      }
      const billed = await allocateOutflowToBillIfRecognised({
        profileId: params.profileId,
        bankTxnId: params.bankTxnId,
        glAccountId: Number(params.glAccountId),
        amount,
        memo: String(params.memo || txn.description || ''),
        privyUserId: params.privyUserId,
      });
      if (billed) return billed;
    }
  }

  const entryDate =
    (txn.txn_date as string | null) ||
    (txn.tx_date ? String(txn.tx_date).slice(0, 10) : null) ||
    new Date().toISOString().slice(0, 10);
  const lock = await isPeriodLocked(params.profileId, entryDate);
  if (lock.locked) {
    return {
      ok: false,
      error: `Period ${lock.period_key} is locked — cannot allocate`,
      status: 409,
    };
  }

  const isInflow = amount > 0;
  // VAT: the bank line's tax amount, unless the caller passed one. It always posts to the
  // VAT control account (1150 input on payments, 2120 output on receipts), never into the gross.
  const tax = round2(
    Number(params.taxAmount != null ? params.taxAmount : txn.tax_amount || 0)
  );
  let taxGlAccountId = params.taxGlAccountId ? Number(params.taxGlAccountId) : null;
  if (tax > 0 && !taxGlAccountId) {
    taxGlAccountId = await resolveCoaAccountIdByCode(params.profileId, defaultVatAccountCode(isInflow));
  }
  const memo =
    params.memo ||
    txn.description ||
    `Bank ${isInflow ? 'receipt' : 'payment'} ${txn.reference || ''}`.trim();
  const counterparty = params.counterparty || txn.counterparty_name || null;
  const built = buildBankAllocationLines({
    amount,
    taxAmount: tax,
    bankGlId,
    glAccountId: Number(params.glAccountId),
    taxGlAccountId,
    memo,
    counterparty,
  });
  if (!built.ok) {
    return { ok: false, error: built.error, status: 422 };
  }
  const lines = built.lines;

  const posted = await postBalancedJournal({
    profileId: params.profileId,
    entryDate,
    memo: String(memo || 'Bank allocation'),
    source: 'bank_allocation',
    sourceId: String(txn.id),
    currency: txn.currency || 'ZAR',
    createdBy: params.privyUserId || null,
    metadata: {
      bank_transaction_id: txn.id,
      bank_account_id: txn.bank_account_id,
      ...(settleExistingRecognition
        ? {
            settles_shop_invoice: settleExistingRecognition.shopInvoice,
            recognised_by: settleExistingRecognition.recognisedBy,
            settlement_of_existing_recognition: true,
          }
        : {}),
    },
    lines: lines.map((l) => ({
      accountId: l.account_id,
      debit: l.debit,
      credit: l.credit,
      memo: l.memo,
      counterparty: l.counterparty,
    })),
  });
  if (!posted.ok) {
    return { ok: false, error: posted.error, status: 400 };
  }
  const entry = { id: posted.journalId };
  const entryNumber = posted.entryNumber;

  const patch: Record<string, unknown> = {
    allocation_status: 'allocated',
    gl_account_id: Number(params.glAccountId),
    matched_journal_id: entry.id,
    allocated_at: new Date().toISOString(),
    allocated_by: params.privyUserId || null,
    tax_amount: tax,
    counterparty_name: counterparty,
    status: params.markReconciled !== false ? 'reconciled' : txn.status,
    updated_at: new Date().toISOString(),
  };
  if (params.memo) patch.notes = params.memo;
  if (params.taxCode) patch.tax_code = String(params.taxCode).slice(0, 32);

  const { error: upErr } = await supabase
    .from('bank_transactions')
    .update(patch)
    .eq('id', txn.id)
    .eq('profile_id', params.profileId);

  if (upErr) {
    return { ok: false, error: upErr.message, status: 400 };
  }

  invalidateLearnedPatterns(params.profileId);
  return { ok: true, journalId: entry.id, entryNumber };
}

/**
 * Undo a bank allocation:
 * - Void the linked allocation journal (if still posted)
 * - Reset bank line to unallocated so it can be re-coded / re-VAT'd
 */
export async function unallocateBankTransaction(params: {
  profileId: number;
  bankTxnId: number | string;
  privyUserId?: string | null;
  /** Also clear tax_code / tax_amount so VAT can be re-picked */
  clearTax?: boolean;
}): Promise<
  | { ok: true; voidedJournalId: number | null }
  | { ok: false; error: string; status: number }
> {
  const supabase = getSupabaseServer();
  const { data: txn, error: txnErr } = await supabase
    .from('bank_transactions')
    .select('*')
    .eq('id', params.bankTxnId)
    .eq('profile_id', params.profileId)
    .maybeSingle();

  if (txnErr || !txn) {
    return { ok: false, error: 'Bank transaction not found', status: 404 };
  }

  const status = String(txn.allocation_status || 'unallocated');
  if (status === 'unallocated') {
    return { ok: false, error: 'Transaction is already unallocated', status: 400 };
  }
  if (status === 'excluded') {
    return {
      ok: false,
      error: 'Transaction is excluded — use Unexclude first',
      status: 400,
    };
  }

  let voidedJournalId: number | null = null;
  const journalId = txn.matched_journal_id ? Number(txn.matched_journal_id) : null;

  type UndoJe = { id: number; status: string | null; source: string | null; source_id: string | null; entry_number: string | null; metadata: unknown };
  let je: UndoJe | null = null;
  if (journalId && Number.isFinite(journalId)) {
    const { data: jeRow } = await supabase
      .from('journal_entries')
      .select('id, status, source, source_id, entry_number, metadata')
      .eq('id', journalId)
      .eq('profile_id', params.profileId)
      .maybeSingle();
    je = (jeRow as UndoJe | null) ?? null;

    if (je && String(je.status) === 'posted') {
      const reversed = await reversePostedJournal({
        profileId: params.profileId,
        journalId,
        createdBy: params.privyUserId || null,
        memo: `Reversal of bank allocation ${journalId}`,
        metadata: { unallocate: true },
      });
      if (!reversed.ok) {
        return {
          ok: false,
          error: reversed.error || 'Could not reverse allocation journal',
          status: /lock/i.test(reversed.error || '') ? 409 : 400,
        };
      }
      voidedJournalId = reversed.journalId;
    }
  }
  // A receipt that recognised a supplementary shop invoice also marked that shop invoice paid: undo that too.
  const jeMeta = (je?.metadata || {}) as Record<string, unknown>;
  const suppShopInvoiceId = jeMeta.shop_invoice_id ? String(jeMeta.shop_invoice_id) : '';
  if (voidedJournalId && jeMeta.recognises_supplementary_shop_invoice && suppShopInvoiceId) {
    try {
      let del = supabase.from('shop_invoice_payments').delete().eq('invoice_id', suppShopInvoiceId);
      if (je?.entry_number) del = del.like('note', '%(' + String(je.entry_number) + ')%');
      await del;
      await supabase
        .from('shop_invoices')
        .update({ status: 'unpaid', amount_paid_cents: 0, paid_at: null })
        .eq('id', suppShopInvoiceId)
        .eq('status', 'paid');
    } catch {
      /* ledger reversal already posted */
    }
  }

  const patch: Record<string, unknown> = {
    allocation_status: 'unallocated',
    gl_account_id: null,
    matched_journal_id: null,
    matched_invoice_id: null,
    matched_payment_id: null,
    allocated_at: null,
    allocated_by: null,
    status: 'unreconciled',
    updated_at: new Date().toISOString(),
  };
  if (params.clearTax) {
    patch.tax_code = null;
    patch.tax_amount = 0;
  }

  const { error: upErr } = await supabase
    .from('bank_transactions')
    .update(patch)
    .eq('id', txn.id)
    .eq('profile_id', params.profileId);

  if (upErr) {
    return { ok: false, error: upErr.message, status: 400 };
  }

  invalidateLearnedPatterns(params.profileId);
  return { ok: true, voidedJournalId };
}

/**
 * Match bank receipt/payment to an invoice and record a payment.
 * Inflow → AR invoice; Outflow → AP bill.
 */
export async function matchBankToInvoice(params: {
  profileId: number;
  bankTxnId: number | string;
  invoiceId: number;
  privyUserId?: string | null;
  method?: string;
  /**
   * Which invoice table `invoiceId` belongs to. Auto-match suggestions and the
   * CRM money hub send this so `invoices.id` and `customer_invoices.id` can
   * never be cross-wired. Omitted = legacy behaviour (invoices first).
   */
  invoiceSource?: InvoiceMatchSource | null;
  /** Optional invoice number of the intended invoice, verified before settling. */
  invoiceNumber?: string | null;
}): Promise<
  | { ok: true; paymentId: number }
  | { ok: false; error: string; status: number }
> {
  const supabase = getSupabaseServer();
  const { data: txn } = await supabase
    .from('bank_transactions')
    .select('*')
    .eq('id', params.bankTxnId)
    .eq('profile_id', params.profileId)
    .maybeSingle();
  if (!txn) return { ok: false, error: 'Bank transaction not found', status: 404 };
  if (
    txn.allocation_status === 'matched_invoice' ||
    txn.allocation_status === 'excluded' ||
    (txn.allocation_status === 'allocated' && txn.matched_journal_id)
  ) {
    return { ok: false, error: 'Transaction already allocated', status: 400 };
  }
  const txnDate =
    (txn.txn_date as string | null) ||
    (txn.tx_date ? String(txn.tx_date).slice(0, 10) : null) ||
    new Date().toISOString().slice(0, 10);

  const { data: booksById } = await supabase
    .from('invoices')
    .select('*')
    .eq('id', params.invoiceId)
    .eq('profile_id', params.profileId)
    .maybeSingle();

  const source = params.invoiceSource ?? null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let inv = booksById as any;

  // Resolve the id inside the table it came from. `invoices.id` and
  // `customer_invoices.id` are independent sequences and can collide.
  if (source === 'customer_invoices' || (!source && !booksById) || (!source && params.invoiceNumber)) {
    const { data: crmById } = await supabase
      .from('customer_invoices')
      .select('*')
      .eq('id', params.invoiceId)
      .eq('profile_id', params.profileId)
      .maybeSingle();
    let crmTwin: Record<string, unknown> | null = null;
    if (crmById) {
      crmTwin = await findBooksTwinForCrm(params.profileId, crmById as Record<string, unknown>);
    }
    const target = resolveInvoiceMatchTarget({
      invoiceId: params.invoiceId,
      source,
      invoiceNumber: params.invoiceNumber ?? null,
      books: (booksById as IdentityRow | null) ?? null,
      crm: (crmById as CrmIdentityRow | null) ?? null,
      crmTwin: (crmTwin as IdentityRow | null) ?? null,
    });
    if (!target.ok) return target;
    if (target.source === 'customer_invoices') {
      return matchBankToCrmInvoice(params, txn, txnDate);
    }
    if (crmTwin && Number(crmTwin.id) === target.id) {
      inv = crmTwin;
    } else if (booksById && Number((booksById as { id: number }).id) === target.id) {
      inv = booksById as Record<string, unknown>;
    } else {
      inv = null;
    }
  } else {
    const target = resolveInvoiceMatchTarget({
      invoiceId: params.invoiceId,
      source,
      invoiceNumber: params.invoiceNumber ?? null,
      books: (booksById as IdentityRow | null) ?? null,
      crm: null,
    });
    if (!target.ok) return target;
    inv = booksById as Record<string, unknown> | null;
  }

  // CRM AR path: customer_invoices (trade-loop receivables) — legacy only
  if (!inv) {
    if (source === 'invoices') {
      return { ok: false, error: 'Invoice not found', status: 404 };
    }
    const crm = await matchBankToCrmInvoice(params, txn, txnDate);
    return crm;
  }

  const amount = round2(Math.abs(Number(txn.amount || 0)));
  const isInflow = Number(txn.amount) > 0;
  const expectedDir = isInflow ? 'receivable' : 'payable';
  if (inv.direction !== expectedDir) {
    return {
      ok: false,
      error: `Invoice direction is ${inv.direction}; bank amount is ${isInflow ? 'inflow (AR)' : 'outflow (AP)'}`,
      status: 400,
    };
  }
  const { settledToDate } = await import('@/lib/accounting/invoice-gl');
  const { settlementExceedsInvoice } = await import('@/lib/accounting/ledger-guards');
  const gate = settlementExceedsInvoice({
    invoiceTotal: Number(inv.total_amount || 0),
    settledToDate: await settledToDate(params.profileId, Number(inv.id)),
    amount,
  });
  if (gate.blocked) {
    return { ok: false, error: gate.message || 'Settlement exceeds the invoice', status: 400 };
  }

  const payDir = isInflow ? 'inbound' : 'outbound';
  const { data: payment, error: payErr } = await supabase
    .from('payments')
    .insert({
      profile_id: params.profileId,
      invoice_id: inv.id,
      direction: payDir,
      amount,
      currency: txn.currency || inv.currency || 'ZAR',
      method: params.method || 'eft',
      reference: txn.reference || null,
      paid_at: `${txnDate}T12:00:00.000Z`,
      status: 'completed',
      counterparty_name: inv.counterparty_name || txn.counterparty_name || null,
      bank_account_id: txn.bank_account_id,
      notes: txn.description || null,
      metadata: { bank_transaction_id: txn.id },
    })
    .select('*')
    .single();

  if (payErr || !payment) {
    return { ok: false, error: payErr?.message || 'Payment failed', status: 400 };
  }

  const newPaid = round2(Number(inv.amount_paid || 0) + amount);
  const total = Number(inv.total_amount || 0);
  let status = inv.status;
  if (newPaid >= total - 0.005) status = 'paid';
  else if (newPaid > 0) status = 'partial';

  await supabase
    .from('invoices')
    .update({
      amount_paid: newPaid,
      status,
      paid_at: status === 'paid' ? new Date().toISOString() : inv.paid_at,
      updated_at: new Date().toISOString(),
    })
    .eq('id', inv.id);

  await supabase
    .from('bank_transactions')
    .update({
      allocation_status: 'matched_invoice',
      matched_invoice_id: inv.id,
      matched_payment_id: payment.id,
      status: 'reconciled',
      counterparty_name: inv.counterparty_name || txn.counterparty_name,
      allocated_at: new Date().toISOString(),
      allocated_by: params.privyUserId || null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', txn.id);

  try {
    const {
      isIssuedInvoiceStatus,
      recognizeInvoiceIfNeeded,
      settleInvoicePayment,
    } = await import('@/lib/accounting/invoice-gl');
    const originalStatus = String(inv.status || '');
    const gl = await settleInvoicePayment({
      profileId: params.profileId,
      invoice: inv,
      paymentId: Number(payment.id),
      amount,
      paidAt: txnDate,
      bankAccountId: txn.bank_account_id ? Number(txn.bank_account_id) : null,
      createdBy: params.privyUserId || null,
    });
    if (!gl.ok) {
      console.warn('invoice settlement GL', gl.error);
    }
    if (
      isIssuedInvoiceStatus(status) &&
      !isIssuedInvoiceStatus(originalStatus)
    ) {
      await recognizeInvoiceIfNeeded({
        profileId: params.profileId,
        invoice: { ...inv, status, amount_paid: newPaid },
        createdBy: params.privyUserId || null,
      });
    }
  } catch (e) {
    console.warn('invoice settlement GL', e);
  }

  return { ok: true, paymentId: payment.id };
}

/**
 * Books (`invoices`) twin of a CRM customer_invoices row, if any.
 */
async function findBooksTwinForCrm(
  profileId: number,
  crm: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('invoices')
    .select('*')
    .eq('profile_id', profileId)
    .eq('direction', 'receivable');
  const rows = (data || []) as Record<string, unknown>[];
  return findBooksTwin(crm as CrmIdentityRow, rows as unknown as IdentityRow[]) as
    | Record<string, unknown>
    | null;
}

/**
 * Apply bank inflow to CRM customer_invoices (trade-loop AR) + ledger.
 */
async function matchBankToCrmInvoice(
  params: {
    profileId: number;
    bankTxnId: number | string;
    invoiceId: number;
    privyUserId?: string | null;
    method?: string;
  },
  txn: Record<string, unknown>,
  txnDate: string
): Promise<
  | { ok: true; paymentId: number }
  | { ok: false; error: string; status: number }
> {
  const supabase = getSupabaseServer();
  const amount = round2(Math.abs(Number(txn.amount || 0)));
  const isInflow = Number(txn.amount) > 0;
  if (!isInflow) {
    return {
      ok: false,
      error: 'CRM customer invoices only match bank inflows (receipts)',
      status: 400,
    };
  }

  const { data: inv } = await supabase
    .from('customer_invoices')
    .select('*')
    .eq('id', params.invoiceId)
    .eq('profile_id', params.profileId)
    .maybeSingle();
  if (!inv) {
    return { ok: false, error: 'Invoice not found', status: 404 };
  }
  const st = String(inv.status || '').toLowerCase();
  if (['paid', 'void', 'cancelled', 'draft'].includes(st)) {
    return {
      ok: false,
      error: `CRM invoice is ${st}`,
      status: 400,
    };
  }

  const paidAt = `${txnDate}T12:00:00.000Z`;
  const { recordArPayment, sumLedgerPaid } = await import(
    '@/lib/customers/ar-ledger'
  );
  const ledger = await recordArPayment({
    profile_id: params.profileId,
    invoice_id: Number(inv.id),
    customer_id: inv.customer_id ? Number(inv.customer_id) : null,
    amount,
    currency: String(
      (txn.currency as string) || inv.currency || 'ZAR'
    ),
    paid_at: paidAt,
    method: params.method || 'bank_match',
    reference: txn.reference ? String(txn.reference) : null,
    notes: txn.description
      ? `Bank: ${String(txn.description).slice(0, 200)}`
      : `Bank txn ${params.bankTxnId}`,
    created_by: params.privyUserId || null,
  });
  if (!ledger.ok) {
    return { ok: false, error: ledger.error, status: 500 };
  }

  let nextPaid = Number(inv.amount_paid || 0) + amount;
  const sum = await sumLedgerPaid(params.profileId, Number(inv.id));
  if (sum.total != null && !sum.tableMissing) nextPaid = sum.total;
  const total = Number(inv.total_amount || 0);
  const fullyPaid = total <= 0 ? nextPaid > 0 : nextPaid >= total - 0.01;
  const nextStatus = fullyPaid ? 'paid' : nextPaid > 0 ? 'partial' : st;
  const now = new Date().toISOString();

  await supabase
    .from('customer_invoices')
    .update({
      amount_paid: nextPaid,
      status: nextStatus,
      paid_at: fullyPaid ? now : inv.paid_at || null,
      updated_at: now,
    })
    .eq('id', inv.id);

  try {
    const { syncCrmInvoiceToBooks } = await import(
      '@/lib/accounting/crm-invoice-gl'
    );
    const books = await syncCrmInvoiceToBooks({
      profileId: params.profileId,
      crmInvoice: {
        ...(inv as Record<string, unknown>),
        amount_paid: nextPaid,
        status: nextStatus,
      },
      createdBy: params.privyUserId || null,
    });
    if (books.ok && books.financeInvoiceId) {
      const { data: twin } = await supabase
        .from('invoices')
        .select('*')
        .eq('id', books.financeInvoiceId)
        .eq('profile_id', params.profileId)
        .maybeSingle();
      if (twin) {
        const { settleInvoicePayment } = await import(
          '@/lib/accounting/invoice-gl'
        );
        const settled = await settleInvoicePayment({
          profileId: params.profileId,
          invoice: twin as Record<string, unknown>,
          paymentId: ledger.entry?.id
            ? Number(ledger.entry.id)
            : Number(inv.id),
          amount,
          paidAt: txnDate,
          bankAccountId: txn.bank_account_id
            ? Number(txn.bank_account_id)
            : null,
          createdBy: params.privyUserId || null,
        });
        if (!settled.ok) {
          return {
            ok: false,
            error:
              settled.error ||
              'SupplierAdvisor® cannot settle more than the outstanding invoice amount.',
            status: 400,
          };
        }
      }
    } else if (!books.ok) {
      console.warn('CRM invoice books on bank match', books.error);
    }
  } catch (e) {
    console.warn('CRM invoice books on bank match', e);
  }

  // Soft: mark bank line reconciled (matched_invoice_id may be CRM id)
  try {
    await supabase
      .from('bank_transactions')
      .update({
        allocation_status: 'matched_invoice',
        matched_invoice_id: inv.id,
        status: 'reconciled',
        counterparty_name:
          inv.customer_name || txn.counterparty_name || null,
        allocated_at: now,
        allocated_by: params.privyUserId || null,
        updated_at: now,
        notes: `CRM AR match inv ${inv.invoice_number || inv.id}`,
      })
      .eq('id', txn.id);
  } catch {
    /* soft column set */
    try {
      await supabase
        .from('bank_transactions')
        .update({
          allocation_status: 'matched_invoice',
          status: 'reconciled',
          updated_at: now,
        })
        .eq('id', txn.id);
    } catch {
      /* soft */
    }
  }

  return {
    ok: true,
    paymentId: ledger.entry?.id ? Number(ledger.entry.id) : Number(inv.id),
  };
}
