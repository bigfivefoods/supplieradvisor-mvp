/**
 * IAS 2 sold-then-buy: when a purchase order is accepted, stock cost is known.
 *
 * Applies ONLY to POs that existed when 20261204_bfg_shared_stock_poster was
 * applied (bfg_po_journal_timing = 'accept'). POs created afterwards, by
 * SupplierAdvisor® or the leadership portal, book Dr 1140 · Cr AP per goods
 * receipt instead (lib/procurement/po-receipts.ts) and this function skips them.
 *
 * 1) Dr 1140 Inventory (ex-VAT) · Dr 1150 VAT input (when the PO carries VAT and
 *    the supplier is VAT-registered) · Cr supplier AP (2180-* / 2110) for the total
 * 2) Stock is no longer auto-received on accept: goods are received through
 *    a goods receipt (bfg_receive_po), which records the actual qty and lots
 * 3) If the PO covers an already-issued sale, Dr 5100 · Cr 1140 so COGS
 *    equals the PO amount (not a catalogue list price)
 *
 * Hub (blanket) orders do not post. Idempotent on source po_inventory /
 * invoice_cogs. Catalogue cost_price is never used.
 */
import { getSupabaseServer } from '@/lib/supabase/server-client';
import {
  postBalancedJournal,
  resolveCoaAccountIdByCode,
  type JournalLineInput,
} from '@/lib/accounting/post-journal';
import { round2 } from '@/lib/accounting/server';
import {
  COGS_CODE,
  COGS_SOURCE,
  INVENTORY_CODE,
  cogsJournalLines,
  isCogsManuallyReversed,
  parseInvoiceCogsLines,
} from '@/lib/accounting/inventory-cogs';
import { resolvePartyControlAccountId } from '@/lib/accounting/party-gl-accounts';
import { capPoCogsAmount } from '@/lib/accounting/ledger-guards';
import { INPUT_VAT_ACCOUNT_CODE, poVatSplit } from '@/lib/accounting/vat-capture';

export const PO_INVENTORY_SOURCE = 'po_inventory';

const ACCEPTED_STATUSES = new Set([
  'accepted',
  'funded',
  'invoiced',
  'paid',
  'completed',
  'delivered',
  // goods receipt statuses (a legacy PO received before it was accepted
  // still books its one accept-time journal)
  'partially_received',
  'received',
  'over_received',
]);

/** Accept-time 1140 applies only to POs on the legacy ('accept') timing. */
export function acceptTimeBooksApply(timing: 'accept' | 'receipt'): boolean {
  return timing !== 'receipt';
}

const ISSUED_AR = new Set([
  'sent',
  'partial',
  'paid',
  'overdue',
  'issued',
  'viewed',
  'unpaid',
]);

function asMeta(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

export type PoCostLine = {
  product_id?: number | null;
  sku?: string | null;
  item_name?: string | null;
  quantity: number;
  unit_price: number;
};

export function parsePoCostLines(items: unknown): PoCostLine[] {
  if (!Array.isArray(items)) return [];
  const out: PoCostLine[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const qty = Number(row.quantity);
    const price = Number(row.unit_price ?? row.unit_cost ?? row.cost_price);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    if (!Number.isFinite(price) || price < 0) continue;
    out.push({
      product_id: row.product_id != null ? Number(row.product_id) : null,
      sku:
        row.sku != null && String(row.sku).trim()
          ? String(row.sku).trim()
          : null,
      item_name:
        row.item_name != null
          ? String(row.item_name)
          : row.name != null
            ? String(row.name)
            : null,
      quantity: qty,
      unit_price: price,
    });
  }
  return out;
}

export function poInventoryAmount(po: Record<string, unknown>): number {
  const lines = parsePoCostLines(po.items);
  if (lines.length) {
    return round2(lines.reduce((s, l) => s + l.quantity * l.unit_price, 0));
  }
  return round2(Number(po.subtotal ?? po.total_amount ?? 0));
}

export function poAcceptsInventoryBooks(po: Record<string, unknown>): boolean {
  const meta = asMeta(po.metadata);
  const kind = String(po.order_kind || meta.order_kind || 'standard').toLowerCase();
  if (kind === 'hub') return false;
  const status = String(po.status || '').toLowerCase();
  if (status === 'cancelled' || status === 'canceled' || status === 'draft') {
    return false;
  }
  return true;
}

export function poStatusPostsAcceptBooks(status?: string | null): boolean {
  return ACCEPTED_STATUSES.has(String(status || '').toLowerCase());
}

export function poRelatedInvoiceRefs(po: Record<string, unknown>): {
  invoiceId: number | null;
  invoiceNumber: string | null;
} {
  const meta = asMeta(po.metadata);
  const id = Number(
    meta.related_invoice_id ||
      meta.sales_invoice_id ||
      meta.cogs_invoice_id ||
      0
  );
  const num = String(
    meta.related_invoice_number ||
      meta.sales_invoice_number ||
      meta.cogs_invoice_number ||
      ''
  )
    .trim();
  return {
    invoiceId: Number.isFinite(id) && id > 0 ? id : null,
    invoiceNumber: num || null,
  };
}

export function overlappingPoCost(
  poLines: PoCostLine[],
  invoiceItems: unknown
): number {
  const inv = parseInvoiceCogsLines(invoiceItems);
  const ids = new Set(
    inv.map((l) => Number(l.product_id || 0)).filter((n) => n > 0)
  );
  const skus = new Set(
    inv
      .map((l) => String(l.sku || '').trim().toLowerCase())
      .filter(Boolean)
  );
  let sum = 0;
  for (const line of poLines) {
    const pid = Number(line.product_id || 0);
    const sku = String(line.sku || '').trim().toLowerCase();
    const hit =
      (pid > 0 && ids.has(pid)) || (Boolean(sku) && skus.has(sku));
    if (hit) sum += line.quantity * line.unit_price;
  }
  return round2(sum);
}

/**
 * Explicitly linked sale → whole PO is that sale's cost.
 * Otherwise only overlapping product lines (auto-match).
 */
export function cogsAmountForAcceptedPo(opts: {
  poAmount: number;
  explicitlyLinked: boolean;
  overlappingLineAmount: number;
}): number {
  if (opts.explicitlyLinked) return round2(Math.max(0, opts.poAmount));
  return round2(Math.max(0, opts.overlappingLineAmount));
}

export function poInventoryJournalLines(opts: {
  inventoryAccountId: number;
  apAccountId: number;
  amount: number;
  memo?: string;
  counterparty?: string | null;
  purchaseOrderId?: number | null;
  /** Input VAT on the goods (VAT-registered supplier, PO carries VAT). Dr 1150, AP credited for the total. */
  vat?: number | null;
  vatAccountId?: number | null;
}): JournalLineInput[] {
  const amount = round2(Math.abs(Number(opts.amount) || 0));
  const vat = round2(Math.max(0, Number(opts.vat) || 0));
  const withVat = vat > 0 && Boolean(opts.vatAccountId);
  const memo = opts.memo || 'PO inventory';
  const lines: JournalLineInput[] = [
    {
      accountId: opts.inventoryAccountId,
      debit: amount,
      credit: 0,
      memo,
      counterparty: opts.counterparty || null,
      purchaseOrderId: opts.purchaseOrderId || null,
    },
  ];
  if (withVat) {
    lines.push({
      accountId: Number(opts.vatAccountId),
      debit: vat,
      credit: 0,
      memo: `Input VAT · ${memo}`.slice(0, 500),
      counterparty: opts.counterparty || null,
      purchaseOrderId: opts.purchaseOrderId || null,
    });
  }
  lines.push({
    accountId: opts.apAccountId,
    debit: 0,
    credit: withVat ? round2(amount + vat) : amount,
    memo,
    counterparty: opts.counterparty || null,
    purchaseOrderId: opts.purchaseOrderId || null,
  });
  return lines;
}

/**
 * PO metadata key set by a correction when the PO's input VAT was already claimed in earlier
 * journals (for example the co-packer bank-payment catch-up, which moved 15/115 of the gross
 * payments out of supplier payables into 1150). Value: { journals: string[], tag: string }.
 */
export const PO_INPUT_VAT_ALREADY_CLAIMED_KEY = 'input_vat_already_claimed';

/**
 * True when the PO says its input VAT was already claimed. Receipts and accept-time books then post
 * no 1150 line: Dr 1140 goods ex VAT, Cr supplier payables goods ex VAT. The supplier payments already
 * sit in payables net of the claimed VAT, so this clears them without claiming the VAT a second time.
 */
export function poInputVatAlreadyClaimed(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const v = (metadata as Record<string, unknown>)[PO_INPUT_VAT_ALREADY_CLAIMED_KEY];
  if (v === true) return true;
  if (v && typeof v === 'object') {
    const journals = (v as Record<string, unknown>).journals;
    return Array.isArray(journals) ? journals.length > 0 : true;
  }
  return false;
}

/** Input VAT for a PO amount (the whole PO on accept, or a goods receipt's share).
 * Applies only when the PO carries VAT and the supplier is VAT-registered; otherwise 0.
 */
export function poVatForAmount(opts: {
  amount: number;
  poGoodsExVat: number;
  poTaxAmount?: number | string | null;
  supplierVatNumber?: string | null;
  /** The PO's input VAT was already claimed elsewhere (see poInputVatAlreadyClaimed): post no 1150. */
  inputVatAlreadyClaimed?: boolean;
}): number {
  if (opts.inputVatAlreadyClaimed) return 0;
  const split = poVatSplit({
    goodsExVat: opts.poGoodsExVat,
    poTaxAmount: opts.poTaxAmount,
    supplierVatNumber: opts.supplierVatNumber,
  });
  if (!split.vatApplies || split.exVat < 0.005) return 0;
  const share = Math.min(1, Math.max(0, Number(opts.amount) || 0) / split.exVat);
  return round2(split.vat * share);
}

/** Supplier VAT number from the SRM supplier on the PO (null when unknown). */
export async function poSupplierVatNumber(companyId: number, po: Record<string, unknown>): Promise<string | null> {
  const srmId = srmSupplierIdFromPo(po);
  if (!srmId) return null;
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('srm_suppliers')
    .select('vat_number')
    .eq('id', srmId)
    .eq('profile_id', companyId)
    .maybeSingle();
  const v = data?.vat_number != null ? String(data.vat_number).trim() : '';
  return v || null;
}

export type PoAcceptBooksResult = {
  ok: boolean;
  skipped?: boolean;
  inventoryJournalId?: number;
  cogsJournalIds?: number[];
  cogsApplied?: number;
  received?: boolean;
  invoiceNumbers?: string[];
  error?: string;
};

async function liveJournals(opts: {
  profileId: number;
  source: string;
  sourceId: string;
}): Promise<Array<{ id: number; amount: number }>> {
  const supabase = getSupabaseServer();
  const { data: existing } = await supabase
    .from('journal_entries')
    .select('id, metadata, status, source, source_id')
    .eq('profile_id', opts.profileId)
    .eq('source', opts.source)
    .eq('source_id', opts.sourceId)
    .eq('status', 'posted');
  const ids = (existing || []).map((j) => Number(j.id)).filter((n) => n > 0);
  const reversed = new Set<number>();
  if (ids.length) {
    const { data: revs } = await supabase
      .from('journal_entries')
      .select('source_id, metadata')
      .eq('profile_id', opts.profileId)
      .eq('source', 'reversal')
      .in('source_id', ids.map(String));
    for (const r of revs || []) {
      const rid = Number(
        r.source_id || asMeta(r.metadata).reverses_journal_id
      );
      if (rid > 0) reversed.add(rid);
    }
  }
  return (existing || [])
    .filter((j) => {
      const id = Number(j.id);
      return !asMeta(j.metadata).reversed_by_journal_id && !reversed.has(id);
    })
    .map((j) => ({
      id: Number(j.id),
      amount: round2(
        Number(asMeta(j.metadata).cogs_amount || asMeta(j.metadata).amount || 0)
      ),
    }))
    .filter((j) => j.id > 0)
    .sort((a, b) => a.id - b.id);
}

async function postedDebitSum(profileId: number, journalIds: number[]): Promise<number> {
  if (!journalIds.length) return 0;
  const supabase = getSupabaseServer();
  const { data } = await supabase
    .from('journal_lines')
    .select('debit')
    .in('journal_entry_id', journalIds);
  return round2((data || []).reduce((sum, line) => sum + Number(line.debit || 0), 0));
}

function srmSupplierIdFromPo(po: Record<string, unknown>): number | null {
  const meta = asMeta(po.metadata);
  const n = Number(meta.srm_supplier_id || po.srm_supplier_id || 0);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function stampPoMeta(
  profileId: number,
  poId: number,
  prev: Record<string, unknown>,
  patch: Record<string, unknown>
) {
  const supabase = getSupabaseServer();
  await supabase
    .from('purchase_orders')
    .update({
      metadata: { ...prev, ...patch },
      updated_at: new Date().toISOString(),
    })
    .eq('id', poId)
    .eq('buyer_profile_id', profileId);
}

async function stampInvoiceCogs(
  profileId: number,
  invoice: Record<string, unknown>,
  patch: Record<string, unknown>
) {
  const supabase = getSupabaseServer();
  const invId = Number(invoice.id || 0);
  const number = String(invoice.invoice_number || '').trim();
  const meta = { ...asMeta(invoice.metadata), ...patch };
  if (invId > 0) {
    await supabase
      .from('invoices')
      .update({ metadata: meta, updated_at: new Date().toISOString() })
      .eq('id', invId)
      .eq('profile_id', profileId);
  }
  if (number) {
    await supabase
      .from('customer_invoices')
      .update({ metadata: meta, updated_at: new Date().toISOString() })
      .eq('profile_id', profileId)
      .eq('invoice_number', number);
    if (!(invId > 0)) {
      await supabase
        .from('invoices')
        .update({ metadata: meta, updated_at: new Date().toISOString() })
        .eq('profile_id', profileId)
        .eq('invoice_number', number);
    }
  }
  invoice.metadata = meta;
}

function invoiceNeedsPoCogs(inv: Record<string, unknown>): boolean {
  const meta = asMeta(inv.metadata);
  if (Number(meta.cogs_from_po_id || 0) > 0 && Number(meta.cogs_journal_id || 0) > 0) {
    return false;
  }
  if (isCogsManuallyReversed(meta)) return true;
  const skipped = String(meta.cogs_skipped || '');
  if (skipped === 'no_cost' || skipped === 'no_product') return true;
  if (!(Number(meta.cogs_journal_id || 0) > 0)) return true;
  return false;
}

async function loadRelatedSaleInvoices(opts: {
  profileId: number;
  po: Record<string, unknown>;
  poAmount: number;
}): Promise<Array<{ invoice: Record<string, unknown>; amount: number; explicit: boolean }>> {
  const supabase = getSupabaseServer();
  const refs = poRelatedInvoiceRefs(opts.po);
  const poLines = parsePoCostLines(opts.po.items);
  const out: Array<{
    invoice: Record<string, unknown>;
    amount: number;
    explicit: boolean;
  }> = [];

  async function consider(
    inv: Record<string, unknown> | null | undefined,
    explicit: boolean
  ) {
    if (!inv || !inv.id) return;
    if (String(inv.direction || '') === 'payable') return;
    if (!ISSUED_AR.has(String(inv.status || '').toLowerCase()) && !explicit) {
      return;
    }
    const overlap = overlappingPoCost(poLines, inv.items);
    const amount = cogsAmountForAcceptedPo({
      poAmount: opts.poAmount,
      explicitlyLinked: explicit,
      overlappingLineAmount: overlap,
    });
    if (amount < 0.005) return;
    if (!explicit && !invoiceNeedsPoCogs(inv) && overlap < 0.005) return;
    if (!explicit && !invoiceNeedsPoCogs(inv)) return;
    out.push({ invoice: inv, amount, explicit });
  }

  if (refs.invoiceId) {
    const { data } = await supabase
      .from('invoices')
      .select('*')
      .eq('id', refs.invoiceId)
      .eq('profile_id', opts.profileId)
      .maybeSingle();
    await consider((data || null) as Record<string, unknown> | null, true);
  }
  if (refs.invoiceNumber && !out.length) {
    const { data } = await supabase
      .from('invoices')
      .select('*')
      .eq('profile_id', opts.profileId)
      .eq('invoice_number', refs.invoiceNumber)
      .maybeSingle();
    if (data) {
      await consider(data as Record<string, unknown>, true);
    } else {
      const { data: crm } = await supabase
        .from('customer_invoices')
        .select('*')
        .eq('profile_id', opts.profileId)
        .eq('invoice_number', refs.invoiceNumber)
        .maybeSingle();
      if (crm) {
        const financeId = Number(asMeta(crm.metadata).finance_invoice_id || 0);
        if (financeId > 0) {
          const { data: fin } = await supabase
            .from('invoices')
            .select('*')
            .eq('id', financeId)
            .eq('profile_id', opts.profileId)
            .maybeSingle();
          if (fin) {
            await consider(fin as Record<string, unknown>, true);
          } else {
            await consider(
              {
                ...(crm as Record<string, unknown>),
                direction: 'receivable',
              },
              true
            );
          }
        } else {
          await consider(
            {
              ...(crm as Record<string, unknown>),
              direction: 'receivable',
            },
            true
          );
        }
      }
    }
  }

  if (out.length) return out;

  const { data: recent } = await supabase
    .from('invoices')
    .select('*')
    .eq('profile_id', opts.profileId)
    .neq('direction', 'payable')
    .order('id', { ascending: false })
    .limit(40);
  const voided: Record<string, unknown>[] = [];
  for (const row of recent || []) {
    const inv = row as Record<string, unknown>;
    if (!ISSUED_AR.has(String(inv.status || '').toLowerCase())) continue;
    if (!invoiceNeedsPoCogs(inv)) continue;
    const overlap = overlappingPoCost(poLines, inv.items);
    if (overlap > 0.005) {
      out.push({
        invoice: inv,
        amount: cogsAmountForAcceptedPo({
          poAmount: opts.poAmount,
          explicitlyLinked: false,
          overlappingLineAmount: overlap,
        }),
        explicit: false,
      });
    } else if (isCogsManuallyReversed(inv.metadata)) {
      voided.push(inv);
    }
  }
  if (!out.length && voided.length === 1) {
    out.push({
      invoice: voided[0],
      amount: cogsAmountForAcceptedPo({
        poAmount: opts.poAmount,
        explicitlyLinked: true,
        overlappingLineAmount: 0,
      }),
      explicit: true,
    });
  }
  return out;
}

/**
 * Post inventory + AP on PO accept, then COGS for linked / matching sales.
 * Safe to call more than once.
 */
export async function applyPoAcceptBooks(opts: {
  companyId: number;
  poId: number;
  createdBy?: string | null;
  force?: boolean;
}): Promise<PoAcceptBooksResult> {
  const supabase = getSupabaseServer();
  const { data: poRow, error } = await supabase
    .from('purchase_orders')
    .select('*')
    .eq('id', opts.poId)
    .eq('buyer_profile_id', opts.companyId)
    .maybeSingle();
  if (error || !poRow) {
    return { ok: false, error: error?.message || 'Purchase order not found' };
  }
  const po = poRow as Record<string, unknown>;
  if (!poAcceptsInventoryBooks(po)) {
    return { ok: true, skipped: true, error: 'hub_or_not_applicable' };
  }
  if (!opts.force && !poStatusPostsAcceptBooks(String(po.status || ''))) {
    return { ok: true, skipped: true, error: 'not_accepted' };
  }
  {
    const { poJournalTiming } = await import('@/lib/procurement/po-receipts');
    const timing = await poJournalTiming(opts.poId);
    if (!acceptTimeBooksApply(timing)) {
      // New PO: 1140 posts per goods receipt, never on accept (Craig, 4 Dec 2026).
      return { ok: true, skipped: true, error: 'books_on_receipt' };
    }
  }

  const amount = poInventoryAmount(po);
  if (amount < 0.005) {
    return { ok: true, skipped: true, error: 'zero_amount' };
  }

  const meta = asMeta(po.metadata);
  const liveInv = await liveJournals({
    profileId: opts.companyId,
    source: PO_INVENTORY_SOURCE,
    sourceId: String(opts.poId),
  });
  let inventoryJournalId = liveInv[0]?.id;

  if (!inventoryJournalId) {
    const inventoryId = await resolveCoaAccountIdByCode(
      opts.companyId,
      INVENTORY_CODE
    );
    const partyAp = await resolvePartyControlAccountId({
      profileId: opts.companyId,
      kind: 'ap',
      partyId: srmSupplierIdFromPo(po),
      counterpartyName: po.supplier_name ? String(po.supplier_name) : null,
    });
    const apId =
      partyAp || (await resolveCoaAccountIdByCode(opts.companyId, '2110'));
    if (!inventoryId || !apId) {
      return {
        ok: false,
        error: 'COA missing Inventory (1140) or AP — seed Chart of Accounts',
      };
    }
    const supplierName = po.supplier_name ? String(po.supplier_name) : null;
    const vat = poVatForAmount({
      amount,
      poGoodsExVat: amount,
      poTaxAmount: po.tax_amount as number | string | null,
      supplierVatNumber: await poSupplierVatNumber(opts.companyId, po),
      inputVatAlreadyClaimed: poInputVatAlreadyClaimed(meta),
    });
    const vatAccountId = vat > 0 ? await resolveCoaAccountIdByCode(opts.companyId, INPUT_VAT_ACCOUNT_CODE) : null;
    if (vat > 0 && !vatAccountId) {
      return { ok: false, error: 'COA missing VAT input (1150) — this PO carries VAT. Seed Chart of Accounts.' };
    }
    const memo = `PO #${opts.poId} inventory${supplierName ? ` · ${supplierName}` : ''}`.slice(
      0,
      500
    );
    const entryDate = String(
      po.promised_date || po.updated_at || new Date().toISOString()
    ).slice(0, 10);
    const posted = await postBalancedJournal({
      profileId: opts.companyId,
      entryDate,
      memo,
      source: PO_INVENTORY_SOURCE,
      sourceId: String(opts.poId),
      currency: String(po.currency || 'ZAR'),
      createdBy: opts.createdBy || null,
      metadata: {
        ias2: true,
        po_inventory: true,
        purchase_order_id: opts.poId,
        amount,
        vat,
        total_inc_vat: round2(amount + vat),
        ...(poInputVatAlreadyClaimed(meta) ? { input_vat_already_claimed: meta[PO_INPUT_VAT_ALREADY_CLAIMED_KEY] } : {}),
        supplier_name: supplierName,
      },
      lines: poInventoryJournalLines({
        inventoryAccountId: inventoryId,
        apAccountId: apId,
        amount,
        memo,
        counterparty: supplierName,
        purchaseOrderId: opts.poId,
        vat,
        vatAccountId,
      }),
    });
    if (!posted.ok) return { ok: false, error: posted.error };
    inventoryJournalId = posted.journalId;
    await stampPoMeta(opts.companyId, opts.poId, meta, {
      inventory_journal_id: posted.journalId,
      inventory_journal_number: posted.entryNumber,
      ap_allocated_journal_id: posted.journalId,
      inventory_posted_at: new Date().toISOString(),
      inventory_amount: amount,
    });
    meta.inventory_journal_id = posted.journalId;
    meta.ap_allocated_journal_id = posted.journalId;
  }

  // Accept no longer receives stock: goods are received through a goods receipt.
  const received = Boolean(meta.inventory_received_at) || Number(meta.receipt_count || 0) > 0;

  const related = await loadRelatedSaleInvoices({
    profileId: opts.companyId,
    po,
    poAmount: amount,
  });
  const cogsJournalIds: number[] = [];
  const invoiceNumbers: string[] = [];
  let cogsApplied = 0;

  const cogsId = await resolveCoaAccountIdByCode(opts.companyId, COGS_CODE);
  const invGlId = await resolveCoaAccountIdByCode(opts.companyId, INVENTORY_CODE);

  for (const row of related) {
    const inv = row.invoice;
    const invId = Number(inv.id || 0);
    const liveCogs =
      invId > 0
        ? await liveJournals({
            profileId: opts.companyId,
            source: COGS_SOURCE,
            sourceId: String(invId),
          })
        : [];
    if (liveCogs.length) {
      cogsJournalIds.push(liveCogs[0].id);
      let known = round2(liveCogs.reduce((sum, journal) => sum + journal.amount, 0));
      if (known < 0.005) {
        known = await postedDebitSum(
          opts.companyId,
          liveCogs.map((journal) => journal.id)
        );
      }
      cogsApplied = round2(cogsApplied + known);
      continue;
    }
    if (!cogsId || !invGlId) {
      return {
        ok: false,
        inventoryJournalId,
        error: 'COA missing 5100 or 1140 — seed Chart of Accounts',
      };
    }
    // Cost relieved across every invoice for this PO stops at the PO cost.
    const cogsAmount = capPoCogsAmount({
      poCost: amount,
      alreadyRelieved: cogsApplied,
      requested: row.amount,
    });
    if (cogsAmount < 0.005) break;
    const invNumber = String(inv.invoice_number || inv.id || '');
    const memo = `COGS ${invNumber} from PO #${opts.poId}`.slice(0, 500);
    const entryDate = String(
      inv.issue_date || po.updated_at || new Date().toISOString()
    ).slice(0, 10);
    const posted = await postBalancedJournal({
      profileId: opts.companyId,
      entryDate,
      memo,
      source: COGS_SOURCE,
      sourceId: invId > 0 ? String(invId) : `po-${opts.poId}`,
      currency: String(inv.currency || po.currency || 'ZAR'),
      createdBy: opts.createdBy || null,
      metadata: {
        ias2: true,
        invoice_id: inv.id,
        invoice_number: inv.invoice_number || null,
        purchase_order_id: opts.poId,
        cogs_amount: cogsAmount,
        from_po_accept: true,
      },
      lines: cogsJournalLines({
        cogsAccountId: cogsId,
        inventoryAccountId: invGlId,
        amount: cogsAmount,
        memo,
      }),
    });
    if (!posted.ok) return { ok: false, inventoryJournalId, error: posted.error };
    cogsJournalIds.push(posted.journalId);
    cogsApplied = round2(cogsApplied + cogsAmount);
    if (invNumber) invoiceNumbers.push(invNumber);
    await stampInvoiceCogs(opts.companyId, inv, {
      cogs_journal_id: posted.journalId,
      cogs_amount: cogsAmount,
      cogs_posted_at: new Date().toISOString(),
      cogs_skipped: null,
      cogs_voided: false,
      cogs_from_po_id: opts.poId,
      cogs_from_po_amount: cogsAmount,
    });
  }

  if (cogsJournalIds.length) {
    await stampPoMeta(opts.companyId, opts.poId, asMeta(po.metadata), {
      ...meta,
      cogs_journal_ids: cogsJournalIds,
      cogs_posted_at: new Date().toISOString(),
      cogs_amount: cogsApplied,
      related_invoice_numbers: invoiceNumbers,
    });
  }

  return {
    ok: true,
    inventoryJournalId,
    cogsJournalIds,
    cogsApplied,
    received,
    invoiceNumbers,
  };
}
