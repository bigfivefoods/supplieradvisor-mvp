import { getSupabaseServer } from '@/lib/supabase/server-client';
import type { AccountingSettings, InvoiceLineItem } from './types';
import { DEFAULT_CHART_OF_ACCOUNTS, DEFAULT_TAX_RATES } from './coa';
import { overlayLedgerFiscalYear } from '@/lib/accounting/fiscal';
import { readCompanyFiscalYearStart } from '@/lib/accounting/fiscal-year-sync';
import { formatDocumentNumber } from '@/lib/accounting/document-number';
import {
  highestJournalSuffix,
  insertJournalWithNumberRetry,
  safeNextJournalNumber,
  type JournalInsertResult,
} from '@/lib/accounting/journal-number';

export { formatDocumentNumber } from '@/lib/accounting/document-number';

export function parseCompanyId(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

const DEFAULT_LEDGER_SETTINGS = {
  base_currency: 'ZAR',
  fiscal_year_start_month: 3,
  default_tax_rate: 15,
  invoice_prefix_ar: 'INV',
  invoice_prefix_ap: 'BILL',
  journal_prefix: 'JE',
  next_ar_number: 1001,
  next_ap_number: 1001,
  next_journal_number: 1,
  require_balanced_journals: true,
} as const;

function isUniqueViolation(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: string }).code || '')
      : '';
  const msg =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: string }).message || '')
      : '';
  return code === '23505' || /duplicate key|unique constraint/i.test(msg);
}

export async function getOrCreateSettings(profileId: number): Promise<AccountingSettings> {
  const supabase = getSupabaseServer();
  const { data: existing } = await supabase
    .from('accounting_settings')
    .select('*')
    .eq('profile_id', profileId)
    .maybeSingle();

  const companyFy = await readCompanyFiscalYearStart(profileId);

  if (existing) {
    return overlayLedgerFiscalYear(
      existing as AccountingSettings,
      companyFy
    );
  }

  const { data: created, error } = await supabase
    .from('accounting_settings')
    .insert({
      profile_id: profileId,
      ...DEFAULT_LEDGER_SETTINGS,
      fiscal_year_start_month: companyFy ?? 3,
    })
    .select('*')
    .single();

  if (error && isUniqueViolation(error)) {
    const { data: raced } = await supabase
      .from('accounting_settings')
      .select('*')
      .eq('profile_id', profileId)
      .maybeSingle();
    if (raced) {
      return overlayLedgerFiscalYear(raced as AccountingSettings, companyFy);
    }
  }

  if (error || !created) {
    return overlayLedgerFiscalYear({
      profile_id: profileId,
      ...DEFAULT_LEDGER_SETTINGS,
    }, companyFy);
  }
  return overlayLedgerFiscalYear(created as AccountingSettings, companyFy);
}

/** Highest numeric journal suffix in use for this company and prefix (0 when none). */
async function highestExistingJournalSuffix(profileId: number, prefix: string): Promise<number> {
  const supabase = getSupabaseServer();
  // Newest rows by id, and the highest by text, so a counter left behind by SQL inserts or imports is found either way.
  const [byId, byNumber] = await Promise.all([
    supabase
      .from('journal_entries')
      .select('entry_number')
      .eq('profile_id', profileId)
      .like('entry_number', `${prefix}-%`)
      .order('id', { ascending: false })
      .limit(200),
    supabase
      .from('journal_entries')
      .select('entry_number')
      .eq('profile_id', profileId)
      .like('entry_number', `${prefix}-%`)
      .order('entry_number', { ascending: false })
      .limit(200),
  ]);
  const numbers = [...(byId.data || []), ...(byNumber.data || [])].map(
    (r) => (r as { entry_number: string | null }).entry_number
  );
  return highestJournalSuffix(prefix, numbers);
}

/**
 * Self-heal: move accounting_settings.next_journal_number above the highest journal number in use.
 * Never lowers the counter. Returns the counter after the resync.
 */
export async function resyncJournalCounter(profileId: number): Promise<number> {
  const settings = await getOrCreateSettings(profileId);
  const prefix = String(settings.journal_prefix || 'JE').trim() || 'JE';
  const highest = await highestExistingJournalSuffix(profileId, prefix);
  const target = safeNextJournalNumber(settings.next_journal_number, highest);
  if (target > Number(settings.next_journal_number || 0)) {
    const supabase = getSupabaseServer();
    await supabase
      .from('accounting_settings')
      .update({ next_journal_number: target, updated_at: new Date().toISOString() })
      .eq('profile_id', profileId)
      .or(`next_journal_number.is.null,next_journal_number.lt.${target}`);
    const { invalidateAccountingReads } = await import('@/lib/accounting/read-cache');
    invalidateAccountingReads(profileId);
  }
  return target;
}

/**
 * Insert a journal_entries header with an auto-numbered entry_number. When the number collides
 * (uq_je_profile_entry_number) the counter is resynced above the highest number in use and the insert is retried
 * (3 attempts). A caller-supplied explicitNumber is tried once and never replaced.
 */
export async function insertJournalEntryWithNumber<T>(
  profileId: number,
  attempt: (entryNumber: string) => Promise<JournalInsertResult<T>>,
  explicitNumber?: string | null
) {
  return insertJournalWithNumberRetry<T>({
    allocate: () => nextDocumentNumber(profileId, 'journal'),
    resync: async () => {
      await resyncJournalCounter(profileId);
    },
    attempt,
    explicitNumber,
  });
}

export async function nextDocumentNumber(
  profileId: number,
  kind: 'ar' | 'ap' | 'journal'
): Promise<string> {
  const supabase = getSupabaseServer();
  const rpc = await supabase.rpc('sa_next_document_number', {
    p_company_id: profileId,
    p_kind: kind,
  });
  if (!rpc.error && typeof rpc.data === 'string' && rpc.data.trim()) {
    return rpc.data.trim();
  }

  const settings = await getOrCreateSettings(profileId);
  const bump = async (patch: Record<string, unknown>) => {
    await supabase
      .from('accounting_settings')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('profile_id', profileId);
    const { invalidateAccountingReads } = await import(
      '@/lib/accounting/read-cache'
    );
    invalidateAccountingReads(profileId);
  };

  if (kind === 'ar') {
    const n = Number(settings.next_ar_number || 1001);
    const prefix = settings.invoice_prefix_ar || 'INV';
    await bump({ next_ar_number: n + 1 });
    return formatDocumentNumber(prefix, n);
  }
  if (kind === 'ap') {
    const n = Number(settings.next_ap_number || 1001);
    const prefix = settings.invoice_prefix_ap || 'BILL';
    await bump({ next_ap_number: n + 1 });
    return formatDocumentNumber(prefix, n);
  }
  const prefix = settings.journal_prefix || 'JE';
  // Never hand out a number that journal_entries already holds (counter left behind by SQL inserts or imports).
  const n = safeNextJournalNumber(
    settings.next_journal_number,
    await highestExistingJournalSuffix(profileId, String(prefix).trim() || 'JE')
  );
  await bump({ next_journal_number: n + 1 });
  return formatDocumentNumber(prefix, n);
}

export function calcInvoiceTotals(
  items: InvoiceLineItem[] | null | undefined,
  taxRateFallback = 15
): { subtotal: number; tax_amount: number; total_amount: number; tax_rate: number } {
  const lines = Array.isArray(items) ? items : [];
  let subtotal = 0;
  let tax = 0;
  for (const line of lines) {
    const qty = Number(line.quantity ?? 1);
    const price = Number(line.unit_price ?? line.amount ?? 0);
    const amount = line.amount != null ? Number(line.amount) : qty * price;
    const rate = line.tax_rate != null ? Number(line.tax_rate) : taxRateFallback;
    subtotal += amount;
    tax += (amount * rate) / 100;
  }
  if (lines.length === 0) {
    return { subtotal: 0, tax_amount: 0, total_amount: 0, tax_rate: taxRateFallback };
  }
  return {
    subtotal: round2(subtotal),
    tax_amount: round2(tax),
    total_amount: round2(subtotal + tax),
    tax_rate: taxRateFallback,
  };
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function linesAreBalanced(
  lines: Array<{ debit?: number | null; credit?: number | null }>
): { ok: boolean; debit: number; credit: number } {
  let debit = 0;
  let credit = 0;
  for (const l of lines) {
    debit += Number(l.debit || 0);
    credit += Number(l.credit || 0);
  }
  debit = round2(debit);
  credit = round2(credit);
  return { ok: Math.abs(debit - credit) < 0.005, debit, credit };
}

/** Seed default CoA + tax rates if empty for this company. No party-GL backfill. */
export async function ensureDefaultCoa(profileId: number): Promise<{ seeded: number; warning?: string }> {
  const supabase = getSupabaseServer();
  const { data: existing, error } = await supabase
    .from('chart_of_accounts')
    .select('id')
    .eq('profile_id', profileId)
    .limit(1);

  if (error) {
    return { seeded: 0, warning: error.message };
  }
  if (existing && existing.length > 0) {
    const { data: have } = await supabase
      .from('chart_of_accounts')
      .select('code')
      .eq('profile_id', profileId);
    const codes = new Set((have || []).map((r) => String(r.code)));
    const missing = DEFAULT_CHART_OF_ACCOUNTS.filter((a) => !codes.has(a.code));
    if (!missing.length) return { seeded: 0 };
    const rows = missing.map((a, i) => ({
      profile_id: profileId,
      code: a.code,
      name: a.name,
      account_type: a.account_type,
      subtype: a.subtype || null,
      is_active: true,
      is_system: true,
      is_header: a.is_header || false,
      normal_balance: a.normal_balance,
      description: a.description || null,
      currency: 'ZAR',
      sort_order: 800 + i,
    }));
    const { data, error: fillErr } = await supabase
      .from('chart_of_accounts')
      .insert(rows)
      .select('id');
    return {
      seeded: data?.length || 0,
      warning: fillErr?.message,
    };
  }

  const rows = DEFAULT_CHART_OF_ACCOUNTS.map((a, i) => ({
    profile_id: profileId,
    code: a.code,
    name: a.name,
    account_type: a.account_type,
    subtype: a.subtype || null,
    is_active: true,
    is_system: true,
    is_header: a.is_header || false,
    normal_balance: a.normal_balance,
    description: a.description || null,
    currency: 'ZAR',
    sort_order: i,
  }));

  const { data, error: insErr } = await supabase.from('chart_of_accounts').insert(rows).select('id');
  if (insErr) {
    return { seeded: 0, warning: insErr.message };
  }

  // Seed tax rates if empty
  const { data: taxExisting } = await supabase
    .from('tax_rates')
    .select('id')
    .eq('profile_id', profileId)
    .limit(1);
  if (!taxExisting || taxExisting.length === 0) {
    await supabase.from('tax_rates').insert(
      DEFAULT_TAX_RATES.map((t) => ({
        profile_id: profileId,
        code: t.code,
        name: t.name,
        rate: t.rate,
        tax_type: t.tax_type,
        is_default: t.is_default,
        is_recoverable: t.is_recoverable !== false,
        country: t.country,
        category: t.category || 'standard',
        status: 'active',
        metadata: { category: t.category || 'standard' },
      }))
    );
  }

  // Ensure primary entity
  const { data: ent } = await supabase
    .from('accounting_entities')
    .select('id')
    .eq('profile_id', profileId)
    .limit(1);
  if (!ent || ent.length === 0) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('trading_name, legal_name, country')
      .eq('id', profileId)
      .maybeSingle();
    await supabase.from('accounting_entities').insert({
      profile_id: profileId,
      code: 'HQ',
      name: profile?.trading_name || profile?.legal_name || 'Primary entity',
      legal_name: profile?.legal_name || profile?.trading_name || null,
      country: profile?.country || 'ZA',
      currency: 'ZAR',
      is_primary: true,
      status: 'active',
    });
  }

  await getOrCreateSettings(profileId);

  return { seeded: data?.length || rows.length };
}

export function monthBounds(d = new Date()): { start: string; end: string } {
  const start = new Date(d.getFullYear(), d.getMonth(), 1);
  const end = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}
