import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServer } from '@/lib/supabase/server-client';
import {
  calcDocTotals,
  docNumber,
  normalizeItems,
  tierFromLifetime,
  LOYALTY_EARN_RATE,
  type DocLineItem,
} from '@/lib/customers/documents';
import {
  assertCustomersAccess,
  assertSellerCustomerNotSuspended,
} from '@/lib/customers/access';
import { requireCompanyAccess, legacyPrivyFrom, requireVerifiedUser } from '@/lib/auth/api-auth';
import { promptAfterInvoicePaid } from '@/lib/ratings/create-prompt';
import {
  canIssueQuote,
  canStartProcessing,
  parseTradeThread,
  statusForStage,
  writeTradeThread,
} from '@/lib/customers/trade-thread';
import {
  enquiryUidFromNumber,
  quoteUidWhenIssuing,
  resolveEnquiryUid,
} from '@/lib/customers/enquiry-uid';
import { missingSchemaColumn } from '@/lib/customers/schema-column';

async function booksFromCrm(
  companyId: number,
  row: Record<string, unknown> | null | undefined,
  createdBy?: string | null
) {
  if (!row?.id) return;
  try {
    const { syncCrmInvoiceToBooks } = await import(
      '@/lib/accounting/crm-invoice-gl'
    );
    const gl = await syncCrmInvoiceToBooks({
      profileId: companyId,
      crmInvoice: row,
      createdBy,
    });
    if (!gl.ok) console.warn('crm invoice books', gl.error);
  } catch (e) {
    console.warn('crm invoice books', e);
  }
}

type DocKind = 'quote' | 'order' | 'invoice';

const TABLES: Record<DocKind, string> = {
  quote: 'customer_quotes',
  order: 'sales_orders',
  invoice: 'customer_invoices',
};

const NUM_PREFIX: Record<DocKind, string> = {
  quote: 'QT',
  order: 'SO',
  invoice: 'INV',
};

const NUM_FIELD: Record<DocKind, string> = {
  quote: 'quote_number',
  order: 'order_number',
  invoice: 'invoice_number',
};

function kindOf(request: NextRequest, body?: Record<string, unknown>): DocKind {
  const t = String(
    body?.type || request.nextUrl.searchParams.get('type') || 'quote'
  ).toLowerCase();
  if (t === 'order' || t === 'orders') return 'order';
  if (t === 'invoice' || t === 'invoices') return 'invoice';
  return 'quote';
}

async function loadCustomer(
  supabase: ReturnType<typeof getSupabaseServer>,
  customerId: number | null
) {
  if (!customerId) return null;
  const { data } = await supabase.from('customers').select('*').eq('id', customerId).maybeSingle();
  return data;
}

function buildPayload(
  kind: DocKind,
  body: Record<string, unknown>,
  companyId: number,
  items: DocLineItem[],
  totals: ReturnType<typeof calcDocTotals>,
  customer: Record<string, unknown> | null
) {
  const now = new Date().toISOString();
  const numField = NUM_FIELD[kind];
  const base: Record<string, unknown> = {
    profile_id: companyId,
    customer_id: body.customer_id ? Number(body.customer_id) : null,
    opportunity_id: body.opportunity_id ? Number(body.opportunity_id) : null,
    [numField]: body[numField] || body.doc_number || docNumber(NUM_PREFIX[kind]),
    status: body.status || 'draft',
    currency: body.currency || 'ZAR',
    subtotal: totals.subtotal,
    tax_rate: totals.tax_rate,
    tax_amount: totals.tax_amount,
    total_amount: totals.total_amount,
    customer_name:
      body.customer_name ||
      customer?.trading_name ||
      customer?.legal_name ||
      customer?.company_name ||
      null,
    contact_name:
      body.contact_name || customer?.contact_name || customer?.name || null,
    contact_email:
      body.contact_email ||
      customer?.email ||
      customer?.contact_email ||
      customer?.billing_email ||
      null,
    contact_phone:
      body.contact_phone ||
      customer?.phone ||
      customer?.contact_phone ||
      customer?.contact_number ||
      null,
    notes: body.notes || null,
    items,
    updated_at: now,
  };

  const paymentTerms =
    body.payment_terms != null
      ? String(body.payment_terms).trim()
      : body.terms != null
        ? String(body.terms).trim()
        : customer?.payment_terms
          ? String(customer.payment_terms).trim()
          : '';

  if (kind === 'quote') {
    base.valid_until = body.valid_until || null;
    base.billing_address = body.billing_address || customer?.billing_address || null;
    base.terms =
      paymentTerms ||
      body.terms ||
      'Prices valid until the date shown. Subject to stock availability.';
    if (paymentTerms) base.payment_terms = paymentTerms;
    base.order_id = body.order_id || null;
    const thread = parseTradeThread(body.metadata, base.status);
    const currentNo = String(base[numField] || '');
    if (
      String(base.status || '') === 'enquiry' &&
      currentNo.toUpperCase().startsWith('QT-')
    ) {
      const swapped = enquiryUidFromNumber(currentNo);
      if (swapped) base[numField] = swapped;
    }
    const enquiryNumber =
      resolveEnquiryUid({
        quote_number: base[numField],
        status: base.status,
        metadata: body.metadata,
        enquiry_number: thread.enquiry_number,
      }) || enquiryUidFromNumber(base[numField]);
    if (enquiryNumber) {
      base.metadata = writeTradeThread(body.metadata, {
        ...thread,
        enquiry_number: enquiryNumber,
        enquiry_at: thread.enquiry_at || now,
      });
    }
  }
  if (kind === 'order') {
    base.quote_id = body.quote_id || null;
    base.promised_date = body.promised_date || null;
    base.shipped_date = body.shipped_date || null;
    base.shipping_address =
      body.shipping_address || customer?.shipping_address || customer?.billing_address || null;
    base.invoice_id = body.invoice_id || null;
    if (paymentTerms) base.payment_terms = paymentTerms;
  }
  if (kind === 'invoice') {
    base.order_id = body.order_id || null;
    base.quote_id = body.quote_id || null;
    base.issue_date = body.issue_date || now.slice(0, 10);
    base.due_date = body.due_date || null;
    base.amount_paid = body.amount_paid != null ? Number(body.amount_paid) : 0;
    base.paid_at = body.paid_at || null;
    base.billing_address = body.billing_address || customer?.billing_address || null;
    if (paymentTerms) {
      base.payment_terms = paymentTerms;
      base.terms = paymentTerms;
    }
    const referralPartner = Number(customer?.referral_partner_profile_id);
    if (
      body.referral_partner_profile_id === undefined &&
      Number.isFinite(referralPartner) &&
      referralPartner > 0
    ) {
      base.referral_partner_profile_id = referralPartner;
    }
    // fromPo: durable link for double-invoice guard (column may strip if migration not run)
    const sourcePo = body.source_po_id != null ? Number(body.source_po_id) : NaN;
    if (Number.isFinite(sourcePo) && sourcePo > 0) {
      base.source_po_id = sourcePo;
    }
  }
  return base;
}

export async function GET(request: NextRequest) {
  try {
    const companyId = Number(request.nextUrl.searchParams.get('companyId'));
    const kind = kindOf(request);
    const id = request.nextUrl.searchParams.get('id');
    const status = request.nextUrl.searchParams.get('status');
    const customerIdParam = Number(
      request.nextUrl.searchParams.get('customerId') || 0
    );
    const fromDay = String(request.nextUrl.searchParams.get('from') || '').slice(
      0,
      10
    );
    const toDay = String(request.nextUrl.searchParams.get('to') || '').slice(
      0,
      10
    );
    const limitRaw = Number(request.nextUrl.searchParams.get('limit') || 50);
    if (!Number.isFinite(companyId)) {
      return NextResponse.json({ error: 'companyId required' }, { status: 400 });
    }

    const _gate = await requireCompanyAccess(request, companyId, { legacyPrivyUserId: legacyPrivyFrom(request) });
    if (!_gate.ok) return _gate.response;
    const supabase = getSupabaseServer();
    const table = TABLES[kind];

    if (id) {
      const { data, error } = await supabase
        .from(table)
        .select('*')
        .eq('id', Number(id))
        .eq('profile_id', companyId)
        .maybeSingle();
      if (error) {
        return NextResponse.json({
          success: true,
          document: null,
          documents: [],
          warning: error.message,
          hint: 'Run 20260709_crm_sales_lifecycle.sql',
        });
      }
      return NextResponse.json({ success: true, document: data, type: kind });
    }

    const listCols =
      kind === 'invoice'
        ? 'id, status, invoice_number, customer_id, customer_name, total_amount, amount_paid, currency, due_date, created_at, contact_email, visibility, items'
        : kind === 'order'
          ? 'id, status, order_number, customer_id, customer_name, total_amount, currency, created_at, contact_email, visibility, items'
          : 'id, status, quote_number, customer_id, customer_name, total_amount, currency, created_at, contact_email, visibility, items, valid_until, metadata';
    const limit = Number.isFinite(limitRaw)
      ? Math.min(200, Math.max(1, Math.floor(limitRaw)))
      : 50;
    let q = supabase
      .from(table)
      .select(listCols)
      .eq('profile_id', companyId)
      .limit(limit);
    q =
      kind === 'quote' || kind === 'order' || kind === 'invoice'
        ? q
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
        : q.order('id', { ascending: false });
    if (status && status !== 'all') q = q.eq('status', status);
    if (Number.isFinite(customerIdParam) && customerIdParam > 0) {
      q = q.eq('customer_id', customerIdParam);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(fromDay)) {
      q = q.gte('created_at', `${fromDay}T00:00:00`);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(toDay)) {
      q = q.lte('created_at', `${toDay}T23:59:59.999`);
    }

    const first = await q;
    let error = first.error;
    let rows: unknown[] = (first.data || []) as unknown[];
    if (error && kind === 'quote' && /metadata|column|schema cache/i.test(error.message)) {
      let retry = supabase
        .from(table)
        .select(
          'id, status, quote_number, customer_id, customer_name, total_amount, currency, created_at, contact_email, visibility, items, valid_until'
        )
        .eq('profile_id', companyId)
        .limit(limit)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false });
      if (status && status !== 'all') retry = retry.eq('status', status);
      if (Number.isFinite(customerIdParam) && customerIdParam > 0) {
        retry = retry.eq('customer_id', customerIdParam);
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(fromDay)) {
        retry = retry.gte('created_at', `${fromDay}T00:00:00`);
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(toDay)) {
        retry = retry.lte('created_at', `${toDay}T23:59:59.999`);
      }
      const again = await retry;
      error = again.error;
      rows = (again.data || []) as unknown[];
    }
    if (error) {
      return NextResponse.json({
        success: true,
        documents: [],
        warning: error.message,
        hint: 'Run 20260709_crm_sales_lifecycle.sql',
      });
    }
    const documents = rows.map((row) => {
      if (kind !== 'quote' || !row || typeof row !== 'object') return row;
      const r = row as Record<string, unknown>;
      const enquiry_number = resolveEnquiryUid(r);
      return enquiry_number ? { ...r, enquiry_number } : r;
    });
    return NextResponse.json({ success: true, documents, type: kind });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const companyId = Number(body.companyId);
    const kind = kindOf(request, body);
    const action = body.action || 'create';

    if (!Number.isFinite(companyId)) {
      return NextResponse.json({ error: 'companyId required' }, { status: 400 });
    }

    const _gate = await requireCompanyAccess(request, companyId, { legacyPrivyUserId: legacyPrivyFrom(request) });
    if (!_gate.ok) return _gate.response;

    const supabase = getSupabaseServer();
    const table = TABLES[kind];
    const now = new Date().toISOString();

    // ── One-click invoice from accepted inbound PO ────────────────────────
    if (action === 'create_from_po') {
      const poId = Number(body.poId || body.source_po_id || 0);
      if (!Number.isFinite(poId) || poId <= 0) {
        return NextResponse.json({ error: 'poId required' }, { status: 400 });
      }

      // Double-invoice guard
      const { data: existingInv } = await supabase
        .from('customer_invoices')
        .select('id, invoice_number, status, source_po_id')
        .eq('profile_id', companyId)
        .eq('source_po_id', poId)
        .limit(1)
        .maybeSingle();
      if (existingInv?.id) {
        return NextResponse.json(
          {
            error: `Invoice already exists for PO #${poId}`,
            code: 'DUPLICATE_FROM_PO',
            existing: existingInv,
            document: existingInv,
          },
          { status: 409 }
        );
      }

      const { data: po, error: poErr } = await supabase
        .from('purchase_orders')
        .select('*')
        .eq('id', poId)
        .or(
          `supplier_profile_id.eq.${companyId},supplier_id.eq.${companyId}`
        )
        .maybeSingle();
      if (poErr || !po) {
        return NextResponse.json(
          { error: poErr?.message || 'PO not found or not assigned to you' },
          { status: 404 }
        );
      }
      const poSt = String(po.status || '').toLowerCase();
      if (!['accepted', 'funded', 'open', 'confirmed', 'invoiced'].includes(poSt)) {
        return NextResponse.json(
          {
            error: `PO status is ${poSt || 'unknown'} — accept the PO before invoicing`,
            code: 'PO_NOT_READY',
          },
          { status: 400 }
        );
      }

      const rawItems = Array.isArray(po.items) ? po.items : [];
      let items = normalizeItems(
        rawItems.map((it: Record<string, unknown>) => ({
          name: String(it.item_name || it.name || 'Line'),
          quantity: Number(it.quantity || 1),
          unit_price: Number(it.unit_price || 0),
          uom: it.uom || 'unit',
          line_total:
            Number(it.quantity || 1) * Number(it.unit_price || 0),
        }))
      );
      if (!items.length && Number(po.total_amount) > 0) {
        items = normalizeItems([
          {
            name: String(po.description || `PO #${poId}`),
            quantity: 1,
            unit_price: Number(po.total_amount),
            uom: 'lot',
            line_total: Number(po.total_amount),
          },
        ]);
      }
      if (!items.length) {
        return NextResponse.json(
          { error: 'PO has no line items to invoice' },
          { status: 400 }
        );
      }

      const taxRate = body.tax_rate != null ? Number(body.tax_rate) : 15;
      const totals = calcDocTotals(items, taxRate);

      // Resolve / create CRM customer from buyer profile
      let customerId: number | null =
        body.customer_id != null ? Number(body.customer_id) : null;
      const buyerProfileId = Number(
        body.buyerProfileId || po.buyer_profile_id || 0
      );
      if (!customerId && buyerProfileId > 0) {
        const { data: linked } = await supabase
          .from('customers')
          .select('id')
          .eq('profile_id', companyId)
          .eq('linked_profile_id', buyerProfileId)
          .limit(1)
          .maybeSingle();
        if (linked?.id) customerId = Number(linked.id);
      }
      if (!customerId && buyerProfileId > 0) {
        const { data: peer } = await supabase
          .from('profiles')
          .select('trading_name, legal_name, email, country')
          .eq('id', buyerProfileId)
          .maybeSingle();
        const name =
          peer?.trading_name ||
          peer?.legal_name ||
          po.buyer_name ||
          `Buyer #${buyerProfileId}`;
        const { data: created } = await supabase
          .from('customers')
          .insert({
            profile_id: companyId,
            trading_name: name,
            linked_profile_id: buyerProfileId,
            email: peer?.email || null,
            country: peer?.country || null,
            status: 'active',
            notes: `Auto from PO #${poId}`,
          })
          .select('id')
          .single();
        if (created?.id) {
          customerId = Number(created.id);
          const { ensureCustomerArLeaf } = await import(
            '@/lib/accounting/party-gl-accounts'
          );
          await ensureCustomerArLeaf({
            profileId: companyId,
            customerId,
            name: name || 'Customer',
          });
        }
      }

      const customer = await loadCustomer(supabase, customerId);
      if (customerId && body.forceCreditHold !== true) {
        try {
          const { checkCustomerCreditLimit } = await import(
            '@/lib/customers/credit-limit'
          );
          const credit = await checkCustomerCreditLimit(supabase, {
            companyId,
            customerId,
            additionalAmount: Number(totals.total_amount || 0),
          });
          if (!credit.ok) {
            if (credit.code === 'CREDIT_HOLD') {
              return NextResponse.json(
                {
                  error:
                    'Customer is on credit hold. Clear hold on the customer profile before invoicing from PO.',
                  code: 'CREDIT_HOLD',
                  creditHold: true,
                  overrideCount: credit.overrideCount,
                },
                { status: 409 }
              );
            }
            if (body.acknowledgeCredit !== true && body.forceCredit !== true) {
              return NextResponse.json(
                {
                  ...credit,
                  error: `Credit limit exceeded (limit ${credit.creditLimit}, projected ${credit.projected})`,
                  code: 'OVER_CREDIT_LIMIT',
                  hint: 'Collect payment, raise limit, or resubmit with acknowledgeCredit: true',
                },
                { status: 409 }
              );
            }
          }
        } catch {
          /* soft */
        }
      }

      const invBody = {
        companyId,
        type: 'invoice',
        customer_id: customerId,
        currency: po.currency || 'ZAR',
        tax_rate: taxRate,
        notes: `From purchase order #${poId}`,
        items,
        status: 'draft',
        source_po_id: poId,
        due_date: body.due_date || null,
      };
      const payload = buildPayload(
        'invoice',
        invBody,
        companyId,
        items,
        totals,
        customer
      );
      const inserted = await insertDocTolerant(
        supabase,
        'customer_invoices',
        payload
      );
      if (!inserted.ok) {
        return NextResponse.json(
          { error: inserted.error },
          { status: 500 }
        );
      }

      let documentOut = inserted.data as Record<string, unknown>;
      // Mark PO invoiced
      await supabase
        .from('purchase_orders')
        .update({ status: 'invoiced', updated_at: now })
        .eq('id', poId)
        .or(
          `supplier_profile_id.eq.${companyId},supplier_id.eq.${companyId}`
        );

      // Auto-share when customer linked
      if (customerId && documentOut.id) {
        try {
          const notSuspended = await assertSellerCustomerNotSuspended(
            companyId,
            customerId
          );
          if (notSuspended.ok) {
            const { data: shared } = await supabase
              .from('customer_invoices')
              .update({ visibility: 'shared', updated_at: now })
              .eq('id', Number(documentOut.id))
              .eq('profile_id', companyId)
              .select('*')
              .maybeSingle();
            if (shared) documentOut = shared as Record<string, unknown>;
          }
        } catch {
          /* soft */
        }
      }

      // Company preference: client should auto-email PDF (flag only — auth stays on client)
      let autoEmailOnFromPo = body.autoEmail === true;
      let autoEmailTo: string | null = null;
      try {
        const { data: prof } = await supabase
          .from('profiles')
          .select('settings')
          .eq('id', companyId)
          .maybeSingle();
        const s =
          prof?.settings && typeof prof.settings === 'object'
            ? (prof.settings as Record<string, unknown>)
            : {};
        if (s.autoEmailOnFromPo === true) autoEmailOnFromPo = true;
        if (autoEmailOnFromPo && documentOut.id) {
          const to = String(
            documentOut.contact_email ||
              (customer as { email?: string } | null)?.email ||
              ''
          ).trim();
          if (to.includes('@')) autoEmailTo = to;
        }
      } catch {
        /* soft */
      }

      return NextResponse.json({
        success: true,
        action: 'create_from_po',
        document: documentOut,
        type: 'invoice',
        poId,
        invoiceSharedToBuyer: String(documentOut.visibility || '') === 'shared',
        autoEmailOnFromPo,
        autoEmailTo,
      });
    }

    // ── Installment mark paid (table + notes + ledger) ───────────────────
    if (action === 'mark_installment_paid' && body.id) {
      if (kind !== 'invoice') {
        return NextResponse.json({ error: 'Invoice only' }, { status: 400 });
      }
      const { data: inv, error } = await supabase
        .from('customer_invoices')
        .select(
          'id, notes, amount_paid, total_amount, status, currency, customer_id'
        )
        .eq('id', Number(body.id))
        .eq('profile_id', companyId)
        .maybeSingle();
      if (error || !inv) {
        return NextResponse.json(
          { error: error?.message || 'Not found' },
          { status: 404 }
        );
      }
      const {
        markInstallmentPaid,
        installmentSummary,
        loadInstallmentsForInvoice,
      } = await import('@/lib/customers/installments');
      const loaded = await loadInstallmentsForInvoice(
        companyId,
        Number(inv.id),
        inv.notes as string
      );
      if (!loaded.rows.length) {
        return NextResponse.json(
          { error: 'No structured installments on this invoice' },
          { status: 400 }
        );
      }
      const idx =
        body.index != null
          ? Number(body.index)
          : loaded.rows.findIndex((r) => !r.paid);
      const result = await markInstallmentPaid({
        profileId: companyId,
        invoiceId: Number(inv.id),
        index: idx,
        paid: body.paid !== false,
        actorUserId: _gate.userId,
        notes: inv.notes as string,
        totalAmount: Number(inv.total_amount || 0),
        amountPaid: Number(inv.amount_paid || 0),
        currency: String(inv.currency || 'ZAR'),
        customerId: inv.customer_id ? Number(inv.customer_id) : null,
      });
      if (!result.ok) {
        return NextResponse.json(
          { error: result.error || 'Failed' },
          { status: 400 }
        );
      }
      const fullyPaid =
        Number(inv.total_amount || 0) > 0 &&
        result.amountPaid >= Number(inv.total_amount) - 0.01;
      const { data: updated, error: uErr } = await supabase
        .from('customer_invoices')
        .update({
          notes: result.notes,
          amount_paid: result.amountPaid,
          status: result.status,
          paid_at: fullyPaid ? now : null,
          updated_at: now,
        })
        .eq('id', inv.id)
        .eq('profile_id', companyId)
        .select('*')
        .single();
      if (uErr) {
        return NextResponse.json({ error: uErr.message }, { status: 500 });
      }
      await booksFromCrm(
        companyId,
        updated as Record<string, unknown>,
        _gate.userId || null
      );
      return NextResponse.json({
        success: true,
        action: 'mark_installment_paid',
        invoice: updated,
        installments: result.rows,
        summary: installmentSummary(result.rows),
        tableMissing: result.tableMissing,
      });
    }

    // ── Dunning send-now / skip level ─────────────────────────────────────
    if (
      (action === 'dunning_send_now' || action === 'dunning_skip') &&
      body.id
    ) {
      const { sendDunningForInvoice } = await import(
        '@/lib/customers/dunning-send'
      );
      const result = await sendDunningForInvoice({
        invoiceId: Number(body.id),
        companyId,
        force: action === 'dunning_send_now',
        skipLevel: action === 'dunning_skip',
      });
      if (!result.ok && result.reason === 'forbidden') {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      if (!result.ok) {
        return NextResponse.json(
          { error: result.reason || 'Dunning failed', ...result },
          { status: 400 }
        );
      }
      return NextResponse.json({ success: true, action, ...result });
    }

    // ── Dunning pause / resume ────────────────────────────────────────────
    if (
      (action === 'set_dunning_pause' || action === 'set_payment_plan') &&
      body.id
    ) {
      if (kind !== 'invoice') {
        return NextResponse.json(
          { error: 'Invoice only' },
          { status: 400 }
        );
      }
      const { data: inv, error } = await supabase
        .from('customer_invoices')
        .select('id, notes, status, customer_id, currency')
        .eq('id', Number(body.id))
        .eq('profile_id', companyId)
        .maybeSingle();
      if (error || !inv) {
        return NextResponse.json(
          { error: error?.message || 'Not found' },
          { status: 404 }
        );
      }
      let notes = inv.notes != null ? String(inv.notes) : '';
      if (action === 'set_dunning_pause') {
        const pause = body.pause !== false;
        if (pause) {
          if (!notes.includes('[dunning paused]')) {
            notes = notes
              ? `${notes}\n[dunning paused ${now.slice(0, 10)}]`
              : `[dunning paused ${now.slice(0, 10)}]`;
          }
        } else {
          notes = notes
            .split('\n')
            .filter((l) => !/\[dunning paused/.test(l))
            .join('\n');
          notes = notes
            ? `${notes}\n[dunning resumed ${now.slice(0, 10)}]`
            : `[dunning resumed ${now.slice(0, 10)}]`;
        }
      } else {
        // payment plan — free text and/or structured installments
        const plan = String(body.plan || body.notes || '').trim().slice(0, 500);
        let structured: Array<{ date: string; amount: number }> = [];
        if (Array.isArray(body.installments) && body.installments.length) {
          structured = body.installments
            .map((x: unknown) => {
              const row = x as { date?: string; amount?: number };
              const date = String(row.date || '').slice(0, 10);
              const amount = Number(row.amount);
              if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amount)) {
                return null;
              }
              return { date, amount };
            })
            .filter(Boolean) as Array<{ date: string; amount: number }>;
        }
        if (!plan && !structured.length) {
          return NextResponse.json(
            { error: 'plan text or installments[] required' },
            { status: 400 }
          );
        }
        const countHint =
          structured.length ||
          (body.installmentCount != null ? Number(body.installmentCount) : null);
        const line = `[payment plan ${now.slice(0, 10)}] ${
          plan || 'structured installments'
        }${countHint ? ` · ${countHint} installments` : ''}`;
        notes = notes ? `${notes}\n${line}` : line;
        let scheduleRows = structured;
        if (structured.length) {
          const { replaceInstallmentSchedule } = await import(
            '@/lib/customers/installments'
          );
          const replaced = await replaceInstallmentSchedule({
            profileId: companyId,
            invoiceId: Number(inv.id),
            customerId: inv.customer_id ? Number(inv.customer_id) : null,
            currency: String(inv.currency || 'ZAR'),
            notes,
            schedule: structured,
          });
          notes = replaced.notes;
          scheduleRows = replaced.rows.map((r) => ({
            date: r.date,
            amount: r.amount,
          }));
        }
        // Optional promise date from plan (first installment)
        const ptp = body.promise_to_pay_date
          ? String(body.promise_to_pay_date).slice(0, 10)
          : scheduleRows[0]?.date || null;
        if (ptp && /^\d{4}-\d{2}-\d{2}$/.test(ptp)) {
          const { error: pErr } = await supabase
            .from('customer_invoices')
            .update({
              notes,
              promise_to_pay_date: ptp,
              updated_at: now,
            })
            .eq('id', inv.id)
            .eq('profile_id', companyId);
          if (pErr && /promise_to_pay|column/i.test(pErr.message || '')) {
            await supabase
              .from('customer_invoices')
              .update({ notes, updated_at: now })
              .eq('id', inv.id);
          } else if (pErr) {
            return NextResponse.json({ error: pErr.message }, { status: 500 });
          }
          return NextResponse.json({
            success: true,
            action: 'set_payment_plan',
            promise_to_pay_date: ptp,
            installments: scheduleRows,
          });
        }
      }
      const { data: updated, error: uErr } = await supabase
        .from('customer_invoices')
        .update({ notes: notes || null, updated_at: now })
        .eq('id', inv.id)
        .eq('profile_id', companyId)
        .select('*')
        .single();
      if (uErr) {
        return NextResponse.json({ error: uErr.message }, { status: 500 });
      }
      return NextResponse.json({
        success: true,
        action,
        invoice: updated,
      });
    }

    // ── Issue quotation from a storefront enquiry ─────────────────────────
    if (action === 'issue_quote' && body.id) {
      const { data: quote, error } = await supabase
        .from('customer_quotes')
        .select('*')
        .eq('id', Number(body.id))
        .eq('profile_id', companyId)
        .maybeSingle();
      if (error || !quote) {
        return NextResponse.json(
          { error: error?.message || 'Enquiry not found' },
          { status: 404 }
        );
      }
      const thread = parseTradeThread(quote.metadata, quote.status);
      if (!canIssueQuote(thread, quote.status)) {
        return NextResponse.json(
          {
            error: 'This record is already a quotation (or converted).',
            stage: thread.stage,
          },
          { status: 409 }
        );
      }
      const enquiryNumber =
        resolveEnquiryUid(quote) ||
        enquiryUidFromNumber(quote.quote_number) ||
        String(quote.quote_number || docNumber('ENQ'));
      const currentNo = String(quote.quote_number || '');
      const quoteNumber = currentNo.toUpperCase().startsWith('QT-')
        ? currentNo
        : quoteUidWhenIssuing(enquiryNumber) || docNumber('QT');
      const nextThread = {
        ...thread,
        stage: 'quoted' as const,
        enquiry_number: enquiryNumber,
        quoted_at: now,
      };
      const updates: Record<string, unknown> = {
        status: statusForStage('quoted'),
        quote_number: quoteNumber,
        visibility: 'shared',
        terms:
          'Quotation issued from storefront enquiry. Accept on your customer portal with a PO number. A deposit is due before we process.',
        metadata: writeTradeThread(quote.metadata, nextThread),
        updated_at: now,
      };
      const { data: issued, error: uErr } = await supabase
        .from('customer_quotes')
        .update(updates)
        .eq('id', quote.id)
        .eq('profile_id', companyId)
        .select('*')
        .single();
      if (uErr) {
        const soft = { ...updates };
        delete soft.visibility;
        delete soft.terms;
        const retry = await supabase
          .from('customer_quotes')
          .update(soft)
          .eq('id', quote.id)
          .eq('profile_id', companyId)
          .select('*')
          .single();
        if (retry.error) {
          return NextResponse.json({ error: retry.error.message }, { status: 500 });
        }
        return NextResponse.json({
          success: true,
          action: 'issue_quote',
          quote: retry.data,
          email: true,
        });
      }
      return NextResponse.json({
        success: true,
        action: 'issue_quote',
        quote: issued,
        email: true,
      });
    }

    // ── Convert quote → order ──────────────────────────────────────────────
    if (action === 'convert_to_order' && body.id) {
      const { data: quote, error } = await supabase
        .from('customer_quotes')
        .select('*')
        .eq('id', Number(body.id))
        .eq('profile_id', companyId)
        .maybeSingle();
      if (error || !quote) {
        return NextResponse.json({ error: error?.message || 'Quote not found' }, { status: 404 });
      }
      const thread = parseTradeThread(quote.metadata, quote.status);
      if (!canStartProcessing(thread, quote.status)) {
        return NextResponse.json(
          {
            error:
              'Storefront enquiries need the customer to accept the quote (with a PO) and pay the deposit before processing.',
            code: 'THREAD_NOT_READY',
            stage: thread.stage,
          },
          { status: 409 }
        );
      }
      const items = normalizeItems(quote.items);
      const totals = calcDocTotals(items, Number(quote.tax_rate ?? 15));
      const orderPayload = {
        profile_id: companyId,
        customer_id: quote.customer_id,
        quote_id: quote.id,
        opportunity_id: quote.opportunity_id,
        order_number: docNumber('SO'),
        status: thread.deposit_paid_at ? 'processing' : 'confirmed',
        customer_po_number: thread.po_number || null,
        currency: quote.currency || 'ZAR',
        ...totals,
        customer_name: quote.customer_name,
        contact_name: quote.contact_name,
        contact_email: quote.contact_email,
        contact_phone: quote.contact_phone,
        shipping_address: quote.billing_address,
        notes: quote.notes,
        items,
        updated_at: now,
      };
      const orderIns = await insertDocTolerant(
        supabase,
        'sales_orders',
        orderPayload as Record<string, unknown>
      );
      if (!orderIns.ok) {
        return NextResponse.json({ error: orderIns.error }, { status: 500 });
      }
      const order = orderIns.data;
      const orderStock = await salesOrderStock(order as Record<string, unknown>, {
        companyId,
        previousStatus: null,
        actor: 'supplieradvisor:sales-order:' + String(_gate.userId || 'seller'),
      });

      await supabase
        .from('customer_quotes')
        .update({ status: 'converted', order_id: order.id, updated_at: now })
        .eq('id', quote.id);

      return NextResponse.json({
        success: true,
        order,
        type: 'order',
        action: 'convert_to_order',
        stock: orderStock,
      });
    }

    // ── Convert order → draft invoice (review + send from Invoices) ────────
    if (action === 'convert_to_invoice' && body.id) {
      const { data: order, error } = await supabase
        .from('sales_orders')
        .select('*')
        .eq('id', Number(body.id))
        .eq('profile_id', companyId)
        .maybeSingle();
      if (error || !order) {
        return NextResponse.json({ error: error?.message || 'Order not found' }, { status: 404 });
      }

      const returnExistingInvoice = (invoice: Record<string, unknown>) =>
        NextResponse.json({
          success: true,
          invoice,
          type: 'invoice',
          action: 'convert_to_invoice',
          already: true,
          preview: true,
        });

      const existingInvId = Number(order.invoice_id || 0);
      if (existingInvId > 0) {
        const { data: existing } = await supabase
          .from('customer_invoices')
          .select('*')
          .eq('id', existingInvId)
          .eq('profile_id', companyId)
          .maybeSingle();
        if (
          existing &&
          !['void', 'cancelled', 'canceled'].includes(
            String(existing.status || '').toLowerCase()
          )
        ) {
          return returnExistingInvoice(existing as Record<string, unknown>);
        }
      }

      const linkedLookup = await supabase
        .from('customer_invoices')
        .select('*')
        .eq('profile_id', companyId)
        .eq('order_id', order.id)
        .order('id', { ascending: false })
        .limit(8);
      if (!linkedLookup.error) {
        const linkedLive = (linkedLookup.data || []).find(
          (row) =>
            !['void', 'cancelled', 'canceled'].includes(
              String((row as { status?: string }).status || '').toLowerCase()
            )
        );
        if (linkedLive) {
          return returnExistingInvoice(linkedLive as Record<string, unknown>);
        }
      }

      const items = normalizeItems(order.items);
      const totals = calcDocTotals(items, Number(order.tax_rate ?? 15));
      // Credit hold blocks convert → invoice (same as create)
      const orderCustId = order.customer_id ? Number(order.customer_id) : 0;
      if (orderCustId > 0 && body.forceCreditHold !== true) {
        try {
          const { checkCustomerCreditLimit, recordCreditOverride } =
            await import('@/lib/customers/credit-limit');
          const credit = await checkCustomerCreditLimit(supabase, {
            companyId,
            customerId: orderCustId,
            additionalAmount: Number(totals.total_amount || 0),
          });
          if (!credit.ok) {
            if (credit.code === 'CREDIT_HOLD') {
              return NextResponse.json(
                {
                  error:
                    'Customer is on credit hold. Clear hold before converting to invoice.',
                  code: 'CREDIT_HOLD',
                  creditHold: true,
                },
                { status: 409 }
              );
            }
            const allow =
              body.forceCredit === true || body.acknowledgeCredit === true;
            if (!allow) {
              return NextResponse.json(
                {
                  ...credit,
                  error: `Credit limit exceeded (limit ${credit.creditLimit}, projected ${credit.projected})`,
                  code: 'OVER_CREDIT_LIMIT',
                },
                { status: 409 }
              );
            }
            await recordCreditOverride(supabase, {
              companyId,
              customerId: orderCustId,
            });
          }
        } catch {
          /* soft */
        }
      }
      const due = new Date();
      due.setDate(due.getDate() + 30);
      const invPayload = {
        profile_id: companyId,
        customer_id: order.customer_id,
        order_id: order.id,
        quote_id: order.quote_id,
        invoice_number: docNumber('INV'),
        // Draft until the seller reviews and sends from Invoices.
        status: 'draft',
        currency: order.currency || 'ZAR',
        ...totals,
        amount_paid: 0,
        issue_date: now.slice(0, 10),
        due_date: due.toISOString().slice(0, 10),
        customer_name: order.customer_name,
        contact_name: order.contact_name,
        contact_email: order.contact_email,
        contact_phone: order.contact_phone,
        billing_address: order.shipping_address,
        notes: order.notes,
        items,
        updated_at: now,
      };
      const invIns = await insertDocTolerant(
        supabase,
        'customer_invoices',
        invPayload as Record<string, unknown>
      );
      if (!invIns.ok) {
        return NextResponse.json(
          {
            error: invIns.error,
            hint: 'Run supabase/migrations/20260713_customer_invoices_contact_phone.sql',
          },
          { status: 500 }
        );
      }
      const invoice = invIns.data;

      await supabase
        .from('sales_orders')
        .update({ status: 'invoiced', invoice_id: invoice.id, updated_at: now })
        .eq('id', order.id);

      return NextResponse.json({
        success: true,
        invoice,
        type: 'invoice',
        action: 'convert_to_invoice',
        preview: true,
      });
    }

    // ── Promise-to-pay date (collections) ────────────────────────────────
    if (action === 'set_promise_to_pay' && body.id) {
      if (kind !== 'invoice') {
        return NextResponse.json(
          { error: 'Promise-to-pay applies to invoices only' },
          { status: 400 }
        );
      }
      type InvPtpRow = {
        id: number;
        status?: string | null;
        notes?: string | null;
        invoice_number?: string | null;
        promise_to_pay_date?: string | null;
      };
      const { data: inv, error } = await supabase
        .from('customer_invoices')
        .select('id, status, notes, promise_to_pay_date, invoice_number')
        .eq('id', Number(body.id))
        .eq('profile_id', companyId)
        .maybeSingle();
      // Soft if column missing on select
      let invRow: InvPtpRow | null = inv as InvPtpRow | null;
      if (error && /promise_to_pay|column|schema cache/i.test(error.message || '')) {
        const retry = await supabase
          .from('customer_invoices')
          .select('id, status, notes, invoice_number')
          .eq('id', Number(body.id))
          .eq('profile_id', companyId)
          .maybeSingle();
        if (retry.error || !retry.data) {
          return NextResponse.json(
            {
              error:
                'promise_to_pay_date column missing — run supabase/migrations/20260717_customer_invoices_promise_to_pay.sql',
              code: 'MIGRATION_REQUIRED',
            },
            { status: 503 }
          );
        }
        invRow = retry.data as InvPtpRow;
      } else if (error || !inv) {
        return NextResponse.json(
          { error: error?.message || 'Invoice not found' },
          { status: 404 }
        );
      }

      const clear = body.clear === true || body.promise_to_pay_date === null;
      const rawDate = clear
        ? null
        : String(body.promise_to_pay_date || body.date || '')
            .trim()
            .slice(0, 10);
      if (!clear && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate || '')) {
        return NextResponse.json(
          { error: 'promise_to_pay_date required as YYYY-MM-DD (or clear: true)' },
          { status: 400 }
        );
      }

      const st = String(invRow?.status || '').toLowerCase();
      if (['paid', 'void', 'cancelled'].includes(st)) {
        return NextResponse.json(
          { error: `Cannot set promise on ${st} invoice` },
          { status: 400 }
        );
      }

      const reason = body.reason != null ? String(body.reason).trim().slice(0, 280) : '';
      const prevPtp = invRow?.promise_to_pay_date
        ? String(invRow.promise_to_pay_date).slice(0, 10)
        : null;
      const todayIso = now.slice(0, 10);
      const wasBroken = Boolean(prevPtp && prevPtp < todayIso);
      const renegotiate = Boolean(
        !clear &&
          prevPtp &&
          rawDate &&
          prevPtp !== rawDate &&
          (wasBroken || body.renegotiate === true)
      );
      const line = clear
        ? `[promise cleared ${todayIso}]${reason ? ` reason=${reason}` : ''}`
        : renegotiate
          ? `[promise renegotiated ${prevPtp} → ${rawDate} on ${todayIso}]${
              reason ? ` reason=${reason}` : ''
            }`
          : `[promise ${rawDate} set ${todayIso}]${reason ? ` reason=${reason}` : ''}`;
      const prevNotes = invRow?.notes != null ? String(invRow.notes) : '';
      // Drop daily ptp_reminded markers when renegotiating so cron can fire again
      let notesBase = prevNotes;
      if (renegotiate) {
        notesBase = notesBase
          .split('\n')
          .filter((l) => !/\[ptp_reminded /.test(l))
          .join('\n');
      }
      const notesOut = notesBase ? `${notesBase}\n${line}` : line;

      let { data: updated, error: uErr } = await supabase
        .from('customer_invoices')
        .update({
          promise_to_pay_date: clear ? null : rawDate,
          notes: notesOut,
          updated_at: now,
        })
        .eq('id', Number(body.id))
        .eq('profile_id', companyId)
        .select('*')
        .single();

      if (uErr && /promise_to_pay|column|schema cache/i.test(uErr.message || '')) {
        return NextResponse.json(
          {
            error:
              'promise_to_pay_date column missing — run supabase/migrations/20260717_customer_invoices_promise_to_pay.sql',
            code: 'MIGRATION_REQUIRED',
          },
          { status: 503 }
        );
      }
      if (uErr) {
        return NextResponse.json({ error: uErr.message }, { status: 500 });
      }

      return NextResponse.json({
        success: true,
        action: 'set_promise_to_pay',
        invoice: updated,
        promise_to_pay_date: clear ? null : rawDate,
        renegotiated: renegotiate,
        reason: reason || null,
      });
    }

    // ── Mark invoice paid (full or partial) + loyalty earn ────────────────
    if (action === 'mark_paid' && body.id) {
      const { data: inv, error } = await supabase
        .from('customer_invoices')
        .select('*')
        .eq('id', Number(body.id))
        .eq('profile_id', companyId)
        .maybeSingle();
      if (error || !inv) {
        return NextResponse.json({ error: error?.message || 'Invoice not found' }, { status: 404 });
      }
      const total = Number(inv.total_amount || 0);
      const prevPaid = Number(inv.amount_paid || 0);
      // amount_paid = absolute total paid; amount_delta = add this payment
      let paid = Number(
        body.amount_paid != null
          ? body.amount_paid
          : body.amount_delta != null
            ? prevPaid + Number(body.amount_delta)
            : total
      );
      if (!Number.isFinite(paid) || paid < 0) paid = 0;
      if (total > 0 && paid > total * 1.001) paid = total;
      const eps = Math.max(0.01, total * 0.001);
      const fullyPaid = total <= 0 ? paid > 0 : paid >= total - eps;
      const nextStatus = fullyPaid
        ? 'paid'
        : paid > 0
          ? 'partial'
          : String(inv.status || 'sent');
      const paymentRef =
        body.payment_reference != null
          ? String(body.payment_reference).trim().slice(0, 200)
          : '';
      const thisPayment = Math.max(0, paid - prevPaid);
      // Audit trail: append payment line to notes (no migration required)
      let notesOut = inv.notes != null ? String(inv.notes) : '';
      if (paymentRef || thisPayment > 0) {
        const line = [
          `[payment ${now.slice(0, 10)}]`,
          thisPayment > 0
            ? `+${thisPayment.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
            : null,
          `total_paid=${paid.toLocaleString(undefined, { maximumFractionDigits: 2 })}`,
          paymentRef ? `ref=${paymentRef}` : null,
          nextStatus,
        ]
          .filter(Boolean)
          .join(' ');
        notesOut = notesOut ? `${notesOut}\n${line}` : line;
      }
      const updatePayload: Record<string, unknown> = {
        status: nextStatus,
        amount_paid: paid,
        paid_at: fullyPaid ? now : inv.paid_at || null,
        updated_at: now,
        notes: notesOut || null,
      };
      if (paymentRef) {
        updatePayload.payment_reference = paymentRef;
      }
      // Clear promise when fully paid
      if (fullyPaid) {
        updatePayload.promise_to_pay_date = null;
      }
      let { data: updated, error: uErr } = await supabase
        .from('customer_invoices')
        .update(updatePayload)
        .eq('id', inv.id)
        .select('*')
        .single();
      // Soft: optional columns may be absent
      if (
        uErr &&
        /payment_reference|promise_to_pay|column|schema cache/i.test(
          uErr.message || ''
        )
      ) {
        delete updatePayload.payment_reference;
        delete updatePayload.promise_to_pay_date;
        const retry = await supabase
          .from('customer_invoices')
          .update(updatePayload)
          .eq('id', inv.id)
          .select('*')
          .single();
        updated = retry.data;
        uErr = retry.error;
      }
      if (uErr) return NextResponse.json({ error: uErr.message }, { status: 500 });

      // First-class AR ledger row + multi-currency FX snapshot (soft if migrations missing)
      if (thisPayment > 0) {
        try {
          const { recordArPayment } = await import('@/lib/customers/ar-ledger');
          const payCcy = String(inv.currency || 'ZAR').toUpperCase();
          let amountBase: number | null = null;
          let baseCurrency: string | null = null;
          let fxRate: number | null = null;
          try {
            const { data: prof } = await supabase
              .from('profiles')
              .select('primary_currency')
              .eq('id', companyId)
              .maybeSingle();
            baseCurrency = String(
              prof?.primary_currency || 'ZAR'
            ).toUpperCase();
            if (baseCurrency === payCcy) {
              amountBase = thisPayment;
              fxRate = 1;
            } else {
              const { convertAmount } = await import('@/lib/fx/types');
              const fxRes = await fetch(
                'https://api.frankfurter.dev/v1/latest?base=USD',
                { next: { revalidate: 900 } }
              ).catch(() => null);
              let rates: Record<string, number> = {
                USD: 1,
                ZAR: 18.5,
                EUR: 0.92,
                GBP: 0.79,
              };
              if (fxRes?.ok) {
                const jd = (await fxRes.json()) as {
                  rates?: Record<string, number>;
                };
                rates = { USD: 1 };
                for (const [k, v] of Object.entries(jd.rates || {})) {
                  rates[k.toUpperCase()] = Number(v);
                }
              }
              const conv = convertAmount(
                thisPayment,
                payCcy,
                baseCurrency,
                rates
              );
              if (conv != null) {
                amountBase = Math.round(conv * 100) / 100;
                const one = convertAmount(1, payCcy, baseCurrency, rates);
                fxRate = one != null ? Math.round(one * 1e8) / 1e8 : null;
              }
            }
          } catch {
            /* soft FX */
          }
          await recordArPayment({
            profile_id: companyId,
            invoice_id: Number(inv.id),
            customer_id: inv.customer_id ? Number(inv.customer_id) : null,
            amount: thisPayment,
            currency: payCcy,
            paid_at: now,
            method: body.payment_method
              ? String(body.payment_method).slice(0, 40)
              : 'manual',
            reference: paymentRef || null,
            proof_url: body.proof_url
              ? String(body.proof_url).slice(0, 500)
              : null,
            notes: body.payment_notes
              ? String(body.payment_notes).slice(0, 500)
              : null,
            created_by: _gate.userId || null,
            amount_base: amountBase,
            base_currency: baseCurrency,
            fx_rate: fxRate,
            fx_as_of: now.slice(0, 10),
          });
          try {
            const { syncCrmInvoiceToBooks } = await import(
              '@/lib/accounting/crm-invoice-gl'
            );
            const books = await syncCrmInvoiceToBooks({
              profileId: companyId,
              crmInvoice: {
                ...(inv as Record<string, unknown>),
                amount_paid: paid,
                status: nextStatus,
              },
              createdBy: _gate.userId || null,
            });
            if (books.ok && books.financeInvoiceId) {
              const { data: twin } = await supabase
                .from('invoices')
                .select('*')
                .eq('id', books.financeInvoiceId)
                .eq('profile_id', companyId)
                .maybeSingle();
              if (twin) {
                const { settleInvoicePayment } = await import(
                  '@/lib/accounting/invoice-gl'
                );
                await settleInvoicePayment({
                  profileId: companyId,
                  invoice: twin as Record<string, unknown>,
                  paymentId: Date.now(),
                  amount: thisPayment,
                  paidAt: now,
                  createdBy: _gate.userId || null,
                });
              }
            }
          } catch (e) {
            console.warn('mark_paid GL settle', e);
          }
        } catch {
          /* ledger optional */
        }
      }

      // Loyalty points on this payment only (deposits / part payments must not re-earn the total)
      if (inv.customer_id && thisPayment > 0) {
        const points = Math.floor(thisPayment * LOYALTY_EARN_RATE);
        if (points > 0) {
          let { data: acct } = await supabase
            .from('loyalty_accounts')
            .select('*')
            .eq('profile_id', companyId)
            .eq('customer_id', inv.customer_id)
            .maybeSingle();
          if (!acct) {
            const created = await supabase
              .from('loyalty_accounts')
              .insert({
                profile_id: companyId,
                customer_id: inv.customer_id,
                points_balance: 0,
                lifetime_earned: 0,
                lifetime_redeemed: 0,
                tier: 'bronze',
              })
              .select('*')
              .single();
            acct = created.data;
          }
          if (acct) {
            const balance = Number(acct.points_balance || 0) + points;
            const lifetime = Number(acct.lifetime_earned || 0) + points;
            const tier = tierFromLifetime(lifetime);
            await supabase
              .from('loyalty_accounts')
              .update({
                points_balance: balance,
                lifetime_earned: lifetime,
                tier,
                updated_at: now,
              })
              .eq('id', acct.id);
            await supabase.from('loyalty_transactions').insert({
              profile_id: companyId,
              loyalty_account_id: acct.id,
              customer_id: inv.customer_id,
              txn_type: 'earn',
              points,
              balance_after: balance,
              reference_type: 'invoice',
              reference_id: String(inv.id),
              notes: `Earn on ${inv.invoice_number}`,
            });
          }
        }
      }

      // Soft-fail mutual rating prompts only when fully paid (not partial)
      let buyerProfileId: number | null = null;
      if (
        fullyPaid &&
        String(inv.status || '').toLowerCase() !== 'paid' &&
        inv.customer_id
      ) {
        const customer = await loadCustomer(supabase, Number(inv.customer_id));
        const linked = Number(customer?.linked_profile_id);
        buyerProfileId =
          Number.isFinite(linked) && linked > 0 ? linked : null;
        void promptAfterInvoicePaid({
          sellerProfileId: companyId,
          customerLinkedProfileId: buyerProfileId,
          customerName:
            inv.customer_name ||
            customer?.trading_name ||
            customer?.legal_name ||
            customer?.company_name ||
            null,
          invoiceId: Number(inv.id),
          userId: null,
        }).catch(() => undefined);
      }

      // Soft: sync linked purchase order → paid only when fully paid
      let poMarkedPaid: number | null = null;
      if (fullyPaid) {
        try {
          const sourcePo = Number(
            (inv as { source_po_id?: unknown }).source_po_id
          );
          if (Number.isFinite(sourcePo) && sourcePo > 0) {
            const { error: poErr } = await supabase
              .from('purchase_orders')
              .update({ status: 'paid', updated_at: now })
              .eq('id', sourcePo)
              .or(
                `supplier_profile_id.eq.${companyId},supplier_id.eq.${companyId}`
              );
            if (!poErr) poMarkedPaid = sourcePo;
          } else {
            const { data: byInv } = await supabase
              .from('purchase_orders')
              .select('id')
              .eq('invoice_id', inv.id)
              .or(
                `supplier_profile_id.eq.${companyId},supplier_id.eq.${companyId}`
              )
              .limit(1)
              .maybeSingle();
            if (byInv?.id) {
              const { error: poErr } = await supabase
                .from('purchase_orders')
                .update({ status: 'paid', updated_at: now })
                .eq('id', byInv.id);
              if (!poErr) poMarkedPaid = Number(byInv.id);
            }
          }
        } catch {
          /* soft */
        }
      }

      // Soft: notify on-platform buyer + rate CTAs (full pay only)
      if (buyerProfileId && fullyPaid) {
        void (async () => {
          try {
            const { data: sellerProf } = await supabase
              .from('profiles')
              .select('trading_name')
              .eq('id', companyId)
              .maybeSingle();
            const sellerName = sellerProf?.trading_name || 'Your supplier';
            const invNum = String(inv.invoice_number || inv.id);
            const { notifyInvoicePaidToBuyer } = await import(
              '@/lib/notifications/email-alerts'
            );
            await notifyInvoicePaidToBuyer({
              buyerProfileId,
              sellerName,
              sellerProfileId: companyId,
              invoiceId: Number(inv.id),
              invoiceNumber: invNum,
              totalAmount: paid,
              currency: String(inv.currency || 'ZAR'),
              poId: poMarkedPaid,
            });
            void supabase.from('notifications').insert({
              profile_id: buyerProfileId,
              type: 'invoice_paid',
              title: `Invoice ${invNum} marked paid`,
              body: `${sellerName} recorded payment — rate this partner to close the trust loop`,
              metadata: {
                invoiceId: inv.id,
                poId: poMarkedPaid,
                sellerProfileId: companyId,
                href: `/dashboard/suppliers/ratings?ratee=${companyId}${
                  poMarkedPaid ? `&fromPo=${poMarkedPaid}` : ''
                }`,
                docsHref: `/dashboard/buyer/documents?invoiceId=${inv.id}&supplierProfileId=${companyId}`,
                otifefHref: poMarkedPaid
                  ? `/dashboard/suppliers/po?po=${poMarkedPaid}`
                  : '/dashboard/suppliers/po',
              },
              read: false,
            });
            // Seller in-app rate nudge
            void supabase.from('notifications').insert({
              profile_id: companyId,
              type: 'rate_after_paid',
              title: `Rate buyer after invoice ${invNum}`,
              body: 'Payment recorded — leave a peer rating',
              metadata: {
                invoiceId: inv.id,
                href: buyerProfileId
                  ? `/dashboard/customers/ratings?ratee=${buyerProfileId}`
                  : '/dashboard/customers/ratings',
              },
              read: false,
            });
          } catch (e) {
            console.warn('mark_paid buyer notify soft-fail', e);
          }
        })();
      }

      await booksFromCrm(
        companyId,
        (updated || { ...inv, status: nextStatus, amount_paid: paid }) as Record<
          string,
          unknown
        >,
        _gate.userId || null
      );

      return NextResponse.json({
        success: true,
        invoice: updated,
        action: 'mark_paid',
        status: nextStatus,
        fullyPaid,
        amountPaid: paid,
        totalAmount: total,
        balanceDue: Math.max(0, total - paid),
        paymentReference: paymentRef || null,
        poMarkedPaid,
        ratingPrompted: Boolean(buyerProfileId && fullyPaid),
      });
    }

    // ── Revise invoice → new version (void previous unpaid original) ─────
    // Body: { action: 'revise_invoice', id: originalId, items, customer_id, ... }
    if (action === 'revise_invoice' && body.id) {
      if (kind !== 'invoice') {
        return NextResponse.json(
          { error: 'revise_invoice only applies to invoices' },
          { status: 400 }
        );
      }
      const originalId = Number(body.id);
      const { data: original, error: oErr } = await supabase
        .from('customer_invoices')
        .select('*')
        .eq('id', originalId)
        .eq('profile_id', companyId)
        .maybeSingle();
      if (oErr || !original) {
        return NextResponse.json(
          { error: oErr?.message || 'Original invoice not found' },
          { status: 404 }
        );
      }

      const st = String(original.status || '').toLowerCase();
      const paid = Number(original.amount_paid || 0);
      if (['paid', 'void', 'cancelled'].includes(st)) {
        return NextResponse.json(
          {
            error: `Cannot revise a ${st} invoice`,
            code: 'INVOICE_LOCKED',
          },
          { status: 409 }
        );
      }
      if (paid > 0.009) {
        return NextResponse.json(
          {
            error:
              'Cannot revise an invoice with payments recorded. Create a credit note or new invoice instead.',
            code: 'INVOICE_HAS_PAYMENTS',
            amount_paid: paid,
          },
          { status: 409 }
        );
      }

      const items = normalizeItems(body.items);
      if (!items.length) {
        return NextResponse.json(
          { error: 'Add at least one line item (product or service)' },
          { status: 400 }
        );
      }

      const taxRate = body.tax_rate != null ? Number(body.tax_rate) : 15;
      const totals = calcDocTotals(items, taxRate);
      const customer = await loadCustomer(
        supabase,
        body.customer_id != null
          ? Number(body.customer_id)
          : original.customer_id
            ? Number(original.customer_id)
            : null
      );

      const oldNum = String(original.invoice_number || `#${originalId}`);
      // Version suffix: INV-… → INV-…-R2 (or -R3 if already revised)
      const revMatch = /-R(\d+)$/i.exec(oldNum);
      const nextRev = revMatch ? Number(revMatch[1]) + 1 : 2;
      const baseNum = revMatch ? oldNum.replace(/-R\d+$/i, '') : oldNum;
      const newNumber = `${baseNum}-R${nextRev}`;

      const priorNotes =
        body.notes !== undefined
          ? body.notes
            ? String(body.notes)
            : null
          : original.notes
            ? String(original.notes)
            : null;
      const revisionNote = `[revision of ${oldNum} (#${originalId}) on ${now.slice(0, 10)}]`;
      const notesOut = priorNotes
        ? `${priorNotes}\n${revisionNote}`
        : revisionNote;

      // New version defaults to draft so seller can re-send; optional body.status
      const nextStatus =
        body.status != null
          ? String(body.status)
          : st === 'draft'
            ? 'draft'
            : 'draft';

      const reviseBody: Record<string, unknown> = {
        customer_id:
          body.customer_id !== undefined
            ? body.customer_id
            : original.customer_id,
        currency: body.currency || original.currency || 'ZAR',
        notes: notesOut,
        payment_terms:
          body.payment_terms !== undefined
            ? body.payment_terms
            : original.payment_terms,
        terms:
          body.terms !== undefined
            ? body.terms
            : body.payment_terms !== undefined
              ? body.payment_terms
              : original.terms || original.payment_terms,
        due_date:
          body.due_date !== undefined ? body.due_date : original.due_date,
        order_id: original.order_id,
        quote_id: original.quote_id,
        source_po_id: original.source_po_id,
        invoice_number: newNumber,
        status: nextStatus,
        amount_paid: 0,
      };

      const payload = buildPayload(
        'invoice',
        reviseBody,
        companyId,
        items,
        totals,
        customer
      );
      // Force our versioned number (buildPayload may regenerate)
      payload.invoice_number = newNumber;
      payload.status = nextStatus;
      payload.amount_paid = 0;
      payload.paid_at = null;

      const inserted = await insertDocTolerant(
        supabase,
        'customer_invoices',
        payload
      );
      if (!inserted.ok) {
        return NextResponse.json(
          {
            error: inserted.error,
            hint: 'Could not create revised invoice',
          },
          { status: 500 }
        );
      }
      const revision = inserted.data;
      const revId = Number(revision.id);

      // Void original and link to new version
      const voidLine = `[void — superseded by ${newNumber} (#${revId}) on ${now.slice(0, 10)}]`;
      const oldNotes = original.notes != null ? String(original.notes) : '';
      const voidNotes = oldNotes ? `${oldNotes}\n${voidLine}` : voidLine;
      await supabase
        .from('customer_invoices')
        .update({
          status: 'void',
          notes: voidNotes,
          updated_at: now,
        })
        .eq('id', originalId)
        .eq('profile_id', companyId);
      await booksFromCrm(
        companyId,
        { ...original, status: 'void' } as Record<string, unknown>,
        _gate.userId || null
      );
      await booksFromCrm(companyId, revision, _gate.userId || null);

      // Soft activity
      try {
        const { logActivity } = await import('@/lib/customers/access');
        await logActivity({
          profile_id: companyId,
          actor_user_id: _gate.userId || null,
          action: 'invoice.revised',
          entity_type: 'customer_invoices',
          entity_id: String(revId),
          summary: `Invoice ${oldNum} revised → ${newNumber}`,
          metadata: {
            original_id: originalId,
            revision_id: revId,
            original_number: oldNum,
            revision_number: newNumber,
          },
        });
      } catch {
        /* soft */
      }

      return NextResponse.json({
        success: true,
        action: 'revise_invoice',
        type: 'invoice',
        document: revision,
        original: {
          id: originalId,
          invoice_number: oldNum,
          status: 'void',
        },
        revision: {
          id: revId,
          invoice_number: newNumber,
          status: nextStatus,
        },
        message: `New invoice version ${newNumber} created. Previous ${oldNum} marked void.`,
      });
    }

    // ── Create ─────────────────────────────────────────────────────────────
    const items = normalizeItems(body.items);
    if (!items.length) {
      return NextResponse.json({ error: 'Add at least one line item (product or service)' }, { status: 400 });
    }

    // Double-invoice guard: same source PO → one invoice per company
    if (kind === 'invoice') {
      const sourcePoId = body.source_po_id != null ? Number(body.source_po_id) : NaN;
      if (Number.isFinite(sourcePoId) && sourcePoId > 0) {
        const { data: byCol } = await supabase
          .from('customer_invoices')
          .select('id, invoice_number, status, source_po_id, notes')
          .eq('profile_id', companyId)
          .eq('source_po_id', sourcePoId)
          .limit(1)
          .maybeSingle();
        if (byCol?.id) {
          return NextResponse.json(
            {
              error: `Invoice already exists for PO #${sourcePoId}`,
              code: 'DUPLICATE_FROM_PO',
              existing: byCol,
            },
            { status: 409 }
          );
        }
        // Fallback while source_po_id migration may not be applied: notes marker
        const marker = `From purchase order #${sourcePoId}`;
        const { data: byNotes } = await supabase
          .from('customer_invoices')
          .select('id, invoice_number, status, notes')
          .eq('profile_id', companyId)
          .ilike('notes', `%${marker}%`)
          .limit(1)
          .maybeSingle();
        if (byNotes?.id) {
          return NextResponse.json(
            {
              error: `Invoice already exists for PO #${sourcePoId}`,
              code: 'DUPLICATE_FROM_PO',
              existing: byNotes,
            },
            { status: 409 }
          );
        }
      }
    }

    const taxRate = body.tax_rate != null ? Number(body.tax_rate) : 15;
    const totals = calcDocTotals(items, taxRate);
    const customer = await loadCustomer(
      supabase,
      body.customer_id ? Number(body.customer_id) : null
    );

    // Soft credit limit for commercial docs (invoice / order / quote)
    const custIdForCredit = body.customer_id ? Number(body.customer_id) : NaN;
    if (
      Number.isFinite(custIdForCredit) &&
      custIdForCredit > 0 &&
      ['invoice', 'order', 'quote'].includes(kind)
    ) {
      try {
        const { checkCustomerCreditLimit, recordCreditOverride } = await import(
          '@/lib/customers/credit-limit'
        );
        const credit = await checkCustomerCreditLimit(supabase, {
          companyId,
          customerId: custIdForCredit,
          additionalAmount: Number(totals.total_amount || 0),
        });
        if (!credit.ok) {
          const isHold = credit.code === 'CREDIT_HOLD';
          const allowOverride =
            body.forceCredit === true || body.acknowledgeCredit === true;
          if (isHold && !body.forceCreditHold) {
            return NextResponse.json(
              {
                error: `Customer is on credit hold after repeated overrides. Clear hold on the customer profile before trading.`,
                code: 'CREDIT_HOLD',
                creditHold: true,
                overrideCount: credit.overrideCount,
              },
              { status: 409 }
            );
          }
          if (!allowOverride) {
            return NextResponse.json(
              {
                error: `Credit limit exceeded for ${credit.customerName || 'customer'} (limit ${credit.creditLimit.toLocaleString()}, open ${credit.openBalance.toLocaleString()}, this doc would reach ${credit.projected.toLocaleString()}).`,
                code: 'OVER_CREDIT_LIMIT',
                creditLimit: credit.creditLimit,
                openBalance: credit.openBalance,
                projected: credit.projected,
                overBy: credit.overBy,
                overrideCount: credit.overrideCount,
                hint: 'Raise the credit limit, collect payment, or resubmit with acknowledgeCredit: true to override (3 overrides → credit hold).',
              },
              { status: 409 }
            );
          }
          // Record override toward auto-hold
          await recordCreditOverride(supabase, {
            companyId,
            customerId: custIdForCredit,
          });
        }
      } catch (e) {
        console.warn('credit check soft-fail', e);
      }
    }

    const payload = buildPayload(kind, body, companyId, items, totals, customer);

    const inserted = await insertDocTolerant(supabase, table, payload);
    if (!inserted.ok) {
      return NextResponse.json(
        {
          error: inserted.error,
          hint:
            /contact_phone/i.test(inserted.error)
              ? 'Run supabase/migrations/20260713_customer_invoices_contact_phone.sql in Supabase SQL Editor'
              : 'Run 20260709_crm_sales_lifecycle.sql',
        },
        { status: 500 }
      );
    }

    const goldenPath = await import('@/lib/onboarding/checklist').then(
      ({ markOnboardingSteps }) => markOnboardingSteps(companyId, 'first_trade')
    );

    // fromPo create: mark purchase_orders status=invoiced + auto-share with buyer when possible
    let poMarkedInvoiced: number | null = null;
    let invoiceSharedToBuyer = false;
    let buyerNotified = false;
    let buyerEmailRecipients = 0;
    let documentOut = inserted.data as Record<string, unknown>;
    let orderStock: SoStockOutcomeLite | null = null;
    if (kind === 'order') {
      orderStock = await salesOrderStock(documentOut, {
        companyId,
        previousStatus: null,
        actor: 'supplieradvisor:sales-order:' + String(_gate.userId || 'seller'),
      });
    }
    if (kind === 'invoice') {
      const sourcePoId =
        body.source_po_id != null
          ? Number(body.source_po_id)
          : Number(documentOut?.source_po_id);
      if (Number.isFinite(sourcePoId) && sourcePoId > 0) {
        try {
          const invId = Number(documentOut?.id);
          const patch: Record<string, unknown> = {
            status: 'invoiced',
            updated_at: now,
          };
          // invoice_id on PO is optional — strip if column missing via soft retry
          if (Number.isFinite(invId) && invId > 0) {
            patch.invoice_id = invId;
          }
          let { error: poErr } = await supabase
            .from('purchase_orders')
            .update(patch)
            .eq('id', sourcePoId)
            .or(
              `supplier_profile_id.eq.${companyId},supplier_id.eq.${companyId}`
            );
          if (poErr && /invoice_id|column/i.test(poErr.message || '')) {
            const retry = await supabase
              .from('purchase_orders')
              .update({ status: 'invoiced', updated_at: now })
              .eq('id', sourcePoId)
              .or(
                `supplier_profile_id.eq.${companyId},supplier_id.eq.${companyId}`
              );
            poErr = retry.error;
          }
          if (!poErr) poMarkedInvoiced = sourcePoId;

          // Auto-share so buyer can open ?invoiceId= (still draft until seller emails)
          const custId = Number(
            documentOut?.customer_id ?? body.customer_id ?? 0
          );
          if (Number.isFinite(invId) && invId > 0 && custId > 0) {
            try {
              const notSuspended = await assertSellerCustomerNotSuspended(
                companyId,
                custId
              );
              if (notSuspended.ok) {
                const { data: sharedRow, error: shareErr } = await supabase
                  .from('customer_invoices')
                  .update({ visibility: 'shared', updated_at: now })
                  .eq('id', invId)
                  .eq('profile_id', companyId)
                  .select('*')
                  .maybeSingle();
                if (!shareErr && sharedRow) {
                  invoiceSharedToBuyer = true;
                  documentOut = sharedRow as Record<string, unknown>;
                } else if (shareErr && /visibility|column/i.test(shareErr.message || '')) {
                  /* column missing — soft */
                }
              }
            } catch {
              /* soft */
            }
          }

          // Notify buyer that PO was invoiced (await so API can report status)
          if (poMarkedInvoiced) {
            try {
              const { data: poRow } = await supabase
                .from('purchase_orders')
                .select('id, buyer_profile_id')
                .eq('id', sourcePoId)
                .maybeSingle();
              const buyerId = Number(poRow?.buyer_profile_id);
              if (Number.isFinite(buyerId) && buyerId > 0) {
                const { data: sellerProf } = await supabase
                  .from('profiles')
                  .select('trading_name')
                  .eq('id', companyId)
                  .maybeSingle();
                const inv = documentOut;
                const invIdNotify = Number(inv?.id) || invId || null;
                const { notifyPoInvoiced } = await import(
                  '@/lib/notifications/email-alerts'
                );
                const mail = await notifyPoInvoiced({
                  buyerProfileId: buyerId,
                  supplierName: sellerProf?.trading_name || null,
                  supplierProfileId: companyId,
                  poId: sourcePoId,
                  invoiceId: invIdNotify,
                  invoiceNumber: inv?.invoice_number
                    ? String(inv.invoice_number)
                    : null,
                  totalAmount:
                    inv?.total_amount != null
                      ? Number(inv.total_amount)
                      : null,
                  currency: inv?.currency ? String(inv.currency) : null,
                  shared: invoiceSharedToBuyer,
                });
                buyerNotified = true;
                buyerEmailRecipients = mail.recipients;
                void supabase.from('notifications').insert({
                  profile_id: buyerId,
                  type: 'po_invoiced',
                  title: `Invoice raised for PO #${sourcePoId}`,
                  body: invoiceSharedToBuyer
                    ? `${sellerProf?.trading_name || 'Supplier'} invoiced your PO — open shared documents`
                    : `${sellerProf?.trading_name || 'Supplier'} invoiced your purchase order`,
                  metadata: {
                    poId: sourcePoId,
                    invoiceId: invIdNotify,
                    shared: invoiceSharedToBuyer,
                    emailed: mail.emailed,
                    supplierProfileId: companyId,
                    href: invIdNotify
                      ? `/dashboard/buyer/documents?invoiceId=${invIdNotify}&supplierProfileId=${companyId}`
                      : `/dashboard/buyer/documents?supplierProfileId=${companyId}`,
                    otifefHref: `/dashboard/suppliers/po?po=${sourcePoId}`,
                    rateHref: `/dashboard/suppliers/ratings?ratee=${companyId}&fromPo=${sourcePoId}`,
                  },
                  read: false,
                });
                void import('@/lib/push/web-push').then(({ notifyPoInvoicedPush }) =>
                  notifyPoInvoicedPush({
                    buyerProfileId: buyerId,
                    supplierName: sellerProf?.trading_name || null,
                    poId: sourcePoId,
                    invoiceId: invIdNotify,
                    invoiceNumber: inv?.invoice_number
                      ? String(inv.invoice_number)
                      : null,
                  })
                );
              }
            } catch (e) {
              console.warn('PO invoiced notify soft-fail', e);
            }
          }
        } catch {
          /* soft */
        }
      }
    }

    if (kind === 'invoice') {
      await booksFromCrm(
        companyId,
        documentOut,
        _gate.userId || null
      );
    }

    return NextResponse.json({
      success: true,
      document: documentOut,
      type: kind,
      goldenPath,
      poMarkedInvoiced,
      invoiceSharedToBuyer,
      buyerNotified,
      buyerEmailRecipients,
      ...(kind === 'order' ? { stock: orderStock } : {}),
    });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Error' }, { status: 500 });
  }
}

type DocWriteResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string };

/** Drop a column PostgREST does not know yet, then retry. */
function stripMissingColumn(
  row: Record<string, unknown>,
  message: string
): boolean {
  const column = missingSchemaColumn(message);
  if (!column || row[column] === undefined) return false;
  delete row[column];
  return true;
}

/** Insert; on missing-column schema errors strip the column and retry (up to 6 times). */
async function insertDocTolerant(
  supabase: ReturnType<typeof getSupabaseServer>,
  table: string,
  payload: Record<string, unknown>
): Promise<DocWriteResult> {
  let row = { ...payload };
  let lastError = '';

  for (let attempt = 0; attempt < 6; attempt++) {
    const { data, error } = await supabase
      .from(table)
      .insert(row)
      .select('*')
      .single();

    if (!error && data) {
      return { ok: true, data: data as Record<string, unknown> };
    }

    lastError = error?.message || 'Insert failed';
    if (stripMissingColumn(row, lastError)) continue;
    break;
  }

  return { ok: false, error: lastError };
}

export async function PATCH(request: NextRequest) {
  try {
    const body = await request.json();
    const kind = kindOf(request, body);
    const docId = Number(body.id);
    const companyId = Number(body.companyId);
    if (!Number.isFinite(companyId) || companyId <= 0 || !Number.isFinite(docId) || docId <= 0) {
      return NextResponse.json({ error: 'companyId and id required' }, { status: 400 });
    }
    const _gate = await requireCompanyAccess(request, companyId, {
      legacyPrivyUserId: legacyPrivyFrom(request, body),
    });
    if (!_gate.ok) return _gate.response;

    const supabase = getSupabaseServer();
    const table = TABLES[kind];
    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (body.status !== undefined) {
      updates.status = body.status;
      // Credit hold blocks marking invoice sent
      if (
        kind === 'invoice' &&
        String(body.status).toLowerCase() === 'sent' &&
        body.forceCreditHold !== true
      ) {
        const custId = Number(
          body.customer_id || updates.customer_id || 0
        );
        let resolveCust = custId;
        if (
          !Number.isFinite(resolveCust) || resolveCust <= 0
        ) {
          const { data: invRow } = await supabase
            .from('customer_invoices')
            .select('customer_id')
            .eq('id', docId)
            .eq('profile_id', companyId)
            .maybeSingle();
          resolveCust = Number(invRow?.customer_id || 0);
        }
        if (Number.isFinite(resolveCust) && resolveCust > 0) {
          try {
            const { checkCustomerCreditLimit } = await import(
              '@/lib/customers/credit-limit'
            );
            const credit = await checkCustomerCreditLimit(supabase, {
              companyId,
              customerId: resolveCust,
              additionalAmount: 0,
            });
            if (!credit.ok && credit.code === 'CREDIT_HOLD') {
              return NextResponse.json(
                {
                  error:
                    'Customer is on credit hold — clear hold before marking the invoice sent.',
                  code: 'CREDIT_HOLD',
                  creditHold: true,
                },
                { status: 409 }
              );
            }
          } catch {
            /* soft */
          }
        }
      }
    }
    const runShareChecklist =
      kind === 'invoice' &&
      body.status !== undefined &&
      String(body.status).toLowerCase() === 'sent';
    if (body.notes !== undefined) updates.notes = body.notes;
    if (body.customer_id !== undefined) {
      updates.customer_id =
        body.customer_id === null || body.customer_id === ''
          ? null
          : Number(body.customer_id);
    }
    if (body.currency !== undefined) updates.currency = String(body.currency || 'ZAR');
    if (body.valid_until !== undefined) updates.valid_until = body.valid_until || null;
    if (body.promised_date !== undefined) updates.promised_date = body.promised_date || null;
    if (body.due_date !== undefined) updates.due_date = body.due_date || null;
    if (body.terms !== undefined) updates.terms = body.terms;
    if (body.payment_terms !== undefined) {
      updates.payment_terms = body.payment_terms;
      // Keep commercial terms in sync for quotes when payment_terms is the source of truth
      if (kind === 'quote' && body.terms === undefined) {
        updates.terms = body.payment_terms;
      }
    }
    if (body.customer_name !== undefined) updates.customer_name = body.customer_name;
    if (body.contact_name !== undefined) updates.contact_name = body.contact_name;
    if (body.contact_email !== undefined) updates.contact_email = body.contact_email;
    if (body.contact_phone !== undefined) updates.contact_phone = body.contact_phone;
    if (body.billing_address !== undefined) updates.billing_address = body.billing_address;
    if (body.tax_rate !== undefined && body.items === undefined) {
      updates.tax_rate = Number(body.tax_rate) || 0;
    }

    // Full document edit (quote lines / totals) — block after convert
    if (body.items !== undefined || body.action === 'update') {
      const { data: existingDoc } = await supabase
        .from(table)
        .select('id, status, profile_id, customer_id')
        .eq('id', docId)
        .eq('profile_id', companyId)
        .maybeSingle();
      if (!existingDoc) {
        return NextResponse.json({ error: 'Document not found for this company' }, { status: 404 });
      }
      const st = String(existingDoc.status || '').toLowerCase();
      if (kind === 'quote' && ['converted', 'accepted'].includes(st)) {
        return NextResponse.json(
          {
            error: `Cannot edit a ${st} quotation. Create a new quote or convert from draft/sent only.`,
            code: 'QUOTE_LOCKED',
          },
          { status: 409 }
        );
      }
      if (kind === 'invoice' && ['paid', 'void', 'cancelled'].includes(st)) {
        return NextResponse.json(
          { error: `Cannot edit a ${st} invoice`, code: 'INVOICE_LOCKED' },
          { status: 409 }
        );
      }

      // Refresh customer display fields when customer_id changes
      if (body.customer_id !== undefined) {
        const cid = Number(body.customer_id);
        if (Number.isFinite(cid) && cid > 0) {
          const customer = await loadCustomer(supabase, cid);
          if (customer) {
            if (body.customer_name === undefined) {
              updates.customer_name =
                customer.trading_name || customer.legal_name || customer.company_name || null;
            }
            if (body.contact_name === undefined) {
              updates.contact_name = customer.contact_name || customer.name || null;
            }
            if (body.contact_email === undefined) {
              updates.contact_email =
                customer.email || customer.contact_email || customer.billing_email || null;
            }
            if (body.contact_phone === undefined) {
              updates.contact_phone =
                customer.phone || customer.contact_phone || customer.contact_number || null;
            }
            if (body.billing_address === undefined && kind === 'quote') {
              updates.billing_address = customer.billing_address || null;
            }
            if (kind === 'invoice' && body.referral_partner_profile_id === undefined) {
              const referralPartner = Number(customer.referral_partner_profile_id);
              if (Number.isFinite(referralPartner) && referralPartner > 0) {
                updates.referral_partner_profile_id = referralPartner;
              }
            }
          }
        }
      }
    }

    if (body.items !== undefined) {
      const items = normalizeItems(body.items);
      const taxRate = body.tax_rate != null ? Number(body.tax_rate) : 15;
      const totals = calcDocTotals(items, taxRate);
      updates.items = items;
      Object.assign(updates, totals);
    }

    // Share-related fields: visibility and/or customer reassignment while shared.
    // New share + reassignment while shared → membership + suspend check.
    // Unshare (seller_only) always allowed without suspend gate.
    const changingVisibility = body.visibility !== undefined;
    const changingCustomer = body.customer_id !== undefined;

    if (changingVisibility || changingCustomer) {
      const { data: existing, error: loadErr } = await supabase
        .from(table)
        .select('id, profile_id, customer_id, visibility')
        .eq('id', docId)
        .eq('profile_id', companyId)
        .maybeSingle();
      if (loadErr) {
        return NextResponse.json({ error: loadErr.message }, { status: 500 });
      }
      if (!existing) {
        return NextResponse.json({ error: 'Document not found for this company' }, { status: 404 });
      }

      const wasShared = (existing.visibility || 'seller_only') === 'shared';
      const nextVisibility = changingVisibility
        ? body.visibility === 'shared' || body.visibility === true
          ? 'shared'
          : 'seller_only'
        : wasShared
          ? 'shared'
          : 'seller_only';
      // Prefer body.customer_id when present (align with contracts share path)
      const nextCustomerId = Number(
        body.customer_id !== undefined ? body.customer_id : existing.customer_id
      );
      const customerChanged =
        changingCustomer &&
        Number(body.customer_id || 0) !== Number(existing.customer_id || 0);
      const willBeShared = nextVisibility === 'shared';

      // Auth when becoming shared, re-asserting shared, or reassigning customer while shared
      const needsShareAuth =
        willBeShared &&
        (changingVisibility || // explicit visibility write to shared (or re-assert)
          (wasShared && customerChanged));

      if (needsShareAuth) {
        const member = await assertCustomersAccess(_gate.userId, companyId, 'write');
        if (!member.ok) {
          return NextResponse.json({ error: member.error }, { status: member.status });
        }
        if (!Number.isFinite(nextCustomerId) || nextCustomerId <= 0) {
          return NextResponse.json(
            { error: 'Assign a customer before sharing this document with the buyer' },
            { status: 400 }
          );
        }
        const notSuspended = await assertSellerCustomerNotSuspended(companyId, nextCustomerId);
        if (!notSuspended.ok) {
          return NextResponse.json(
            { error: notSuspended.error },
            { status: notSuspended.status }
          );
        }
        // Credit hold blocks share (unless forceCreditHold)
        if (kind === 'invoice' && body.forceCreditHold !== true) {
          try {
            const { checkCustomerCreditLimit } = await import(
              '@/lib/customers/credit-limit'
            );
            const credit = await checkCustomerCreditLimit(supabase, {
              companyId,
              customerId: nextCustomerId,
              additionalAmount: 0,
            });
            if (!credit.ok && credit.code === 'CREDIT_HOLD') {
              return NextResponse.json(
                {
                  error:
                    'Customer is on credit hold — clear hold before sharing invoices with the buyer.',
                  code: 'CREDIT_HOLD',
                  creditHold: true,
                },
                { status: 409 }
              );
            }
          } catch {
            /* soft */
          }
        }
      } else if (changingVisibility && nextVisibility === 'seller_only') {
        // Unshare: membership allowed while suspended
        const member = await assertCustomersAccess(_gate.userId, companyId, 'write');
        if (!member.ok) {
          return NextResponse.json({ error: member.error }, { status: member.status });
        }
      }

      if (changingVisibility) {
        updates.visibility = nextVisibility;
      }
    }

    // Sales orders: shipping posts the stock issue first, and is refused when the goods are not there.
    let priorOrder: Record<string, unknown> | null = null;
    let orderStock: SoStockOutcomeLite | null = null;
    const soActor = 'supplieradvisor:sales-order:' + String(_gate.userId || 'seller');
    if (kind === 'order') {
      const { data: prior } = await supabase
        .from('sales_orders')
        .select('*')
        .eq('id', docId)
        .eq('profile_id', companyId)
        .maybeSingle();
      priorOrder = (prior as Record<string, unknown> | null) || null;
      if (priorOrder && updates.status !== undefined) {
        const { salesOrderPhase, dispatchRefusedMessage } = await import('@/lib/inventory/sales-order-allocation');
        const nextOrder = { ...priorOrder, ...updates };
        if (salesOrderPhase(updates.status) === 'dispatch' && salesOrderPhase(priorOrder.status) !== 'dispatch') {
          if (body.skipStockDeduction === true) {
            // Goods left before stock was tracked: give any holds back, post no issue.
            orderStock = await salesOrderStock(nextOrder, { companyId, previousStatus: String(priorOrder.status || ''), actor: soActor, deleting: true });
          } else {
            orderStock = await salesOrderStock(nextOrder, { companyId, previousStatus: String(priorOrder.status || ''), actor: soActor });
            if (orderStock && orderStock.failures.length) {
              return NextResponse.json(
                { error: dispatchRefusedMessage(orderStock, nextOrder as never), code: 'STOCK_NOT_AVAILABLE', stock: orderStock },
                { status: 409 }
              );
            }
          }
        }
      }
    }

    let data: Record<string, unknown> | null = null;
    let errorMessage = '';
    for (let attempt = 0; attempt < 6; attempt++) {
      const result = await supabase
        .from(table)
        .update(updates)
        .eq('id', docId)
        .eq('profile_id', companyId)
        .select('*')
        .single();
      if (!result.error && result.data) {
        data = result.data as Record<string, unknown>;
        errorMessage = '';
        break;
      }
      errorMessage = result.error?.message || 'Update failed';
      if (!stripMissingColumn(updates, errorMessage)) break;
    }
    if (!data) {
      return NextResponse.json({ error: errorMessage || 'Update failed' }, { status: 500 });
    }

    if (kind === 'order' && priorOrder && !orderStock && (updates.status !== undefined || updates.items !== undefined)) {
      orderStock = await salesOrderStock(data, { companyId, previousStatus: String(priorOrder.status || ''), actor: soActor });
    }

    if (kind === 'invoice' && data) {
      await booksFromCrm(
        Number(data.profile_id || body.companyId),
        data as Record<string, unknown>,
        null
      );
    }

    let shareChecklist: unknown = null;
    if (runShareChecklist) {
      try {
        const { ensureInvoiceSharedForBuyer } = await import(
          '@/lib/customers/share-checklist'
        );
        shareChecklist = await ensureInvoiceSharedForBuyer({
          companyId,
          invoiceId: docId,
          actorUserId: String(_gate.userId || 'seller'),
        });
      } catch {
        shareChecklist = null;
      }
    }

    return NextResponse.json({
      success: true,
      document: data,
      type: kind,
      shareChecklist,
      ...(kind === 'order' ? { stock: orderStock } : {}),
    });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Error' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const kind = kindOf(request);
    const companyId = Number(request.nextUrl.searchParams.get('companyId'));
    const id = Number(request.nextUrl.searchParams.get('id'));
    if (!Number.isFinite(companyId) || companyId <= 0) {
      return NextResponse.json({ error: 'companyId required' }, { status: 400 });
    }
    if (!Number.isFinite(id) || id <= 0) {
      return NextResponse.json({ error: 'id required' }, { status: 400 });
    }
    const _gate = await requireCompanyAccess(request, companyId, {
      legacyPrivyUserId: legacyPrivyFrom(request),
    });
    if (!_gate.ok) return _gate.response;
    const supabase = getSupabaseServer();
    if (kind === 'order') {
      const { data: doomed } = await supabase
        .from('sales_orders')
        .select('*')
        .eq('id', id)
        .eq('profile_id', companyId)
        .maybeSingle();
      if (doomed) {
        await salesOrderStock(doomed as Record<string, unknown>, {
          companyId,
          previousStatus: String((doomed as Record<string, unknown>).status || ''),
          actor: 'supplieradvisor:sales-order:' + String(_gate.userId || 'seller'),
          deleting: true,
        });
      }
    }
    const { error } = await supabase
      .from(TABLES[kind])
      .delete()
      .eq('id', id)
      .eq('profile_id', companyId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ success: true });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Error' }, { status: 500 });
  }
}

// ── Sales orders ↔ stock allocation (see lib/inventory/sales-order-allocation.ts) ──
type SoStockOutcomeLite = Awaited<ReturnType<typeof import('@/lib/inventory/sales-order-allocation').syncSalesOrderStock>>;
async function salesOrderStock(
  order: Record<string, unknown>,
  opts: { companyId: number; previousStatus: string | null; actor: string; deleting?: boolean }
): Promise<SoStockOutcomeLite | null> {
  try {
    const [{ syncSalesOrderStock }, { createSalesOrderStockPort }] = await Promise.all([
      import('@/lib/inventory/sales-order-allocation'),
      import('@/lib/inventory/sales-order-allocation-port'),
    ]);
    const outcome = await syncSalesOrderStock(createSalesOrderStockPort(), order as never, {
      profileId: opts.companyId,
      previousStatus: opts.previousStatus,
      actor: opts.actor,
      deleting: opts.deleting,
    });
    if (outcome.shortText) {
      void getSupabaseServer().from('notifications').insert({
        profile_id: opts.companyId,
        type: 'stock_short',
        title: 'Order accepted short of stock: ' + String(order.order_number || 'SO-' + String(order.id)),
        body: outcome.shortText,
        metadata: { salesOrderId: Number(order.id), shorts: outcome.shorts, href: '/dashboard/inventory/stock' },
        read: false,
      });
    }
    return outcome;
  } catch (e) {
    console.warn('sales order stock soft-fail', e);
    return null;
  }
}
