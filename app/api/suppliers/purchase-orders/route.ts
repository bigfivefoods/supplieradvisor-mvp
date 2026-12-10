import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { assertCompanyMember, logActivity } from '@/lib/customers/access';
import {
  BUYER_PO_CANCEL_STATUSES,
  isSrmBuyerTransitionAllowed,
  normalizePoItems,
} from '@/lib/procurement/types';
import { requireCompanyAccess, legacyPrivyFrom, requireVerifiedUser } from '@/lib/auth/api-auth';
import { promptAfterPoDelivered } from '@/lib/ratings/create-prompt';
import {
  allocatePurchaseOrderCost,
  hasCostObject,
  normalizePoCostFields,
} from '@/lib/procurement/allocate-po-cost';
import { docNumber } from '@/lib/customers/documents';
import {
  computePoVat,
  defaultPoVatRate,
  parsePoVatRate,
  poMoneyColumns,
  poVatMetadata,
  poVatRateOf,
} from '@/lib/procurement/po-vat';
import { isVatRegisteredSupplier } from '@/lib/accounting/vat-capture';
import { isLegacyPoNumber, isRealPoNumber } from '@/lib/procurement/po-email';
import { hidePoPayee, isCompanyWalletReady } from '@/lib/business/company-wallet';
import { loadStoredCompanyWallet } from '@/lib/business/company-wallet-server';

/**
 * GET ?companyId=&privyUserId=&status=
 * List purchase orders raised by this buyer company (SRM).
 */
export async function GET(request: NextRequest) {
  try {
    const companyId = Number(request.nextUrl.searchParams.get('companyId'));
    const privyUserId = request.nextUrl.searchParams.get('privyUserId');
    const status = request.nextUrl.searchParams.get('status');
    const idFilter = Number(request.nextUrl.searchParams.get('id'));

    if (!Number.isFinite(companyId) || companyId <= 0) {
      return NextResponse.json({ error: 'companyId is required' }, { status: 400 });
    }

    const _gate = await requireCompanyAccess(request, companyId, {
      legacyPrivyUserId: privyUserId || legacyPrivyFrom(request),
    });
    if (!_gate.ok) return _gate.response;
    const member = await assertCompanyMember(_gate.userId, companyId);
    if (!member.ok) {
      return NextResponse.json({ error: member.error }, { status: member.status });
    }

    const supabase = getSupabaseServer();
    const poListCols =
      'id, po_number, status, total_amount, currency, buyer_profile_id, supplier_profile_id, supplier_id, seller_customer_id, created_at, updated_at, promised_date, actual_delivery_date, items, onchain_po_id, invoice_id, supplier_wallet, metadata, production_status, confirmed_qty';
    let q = supabase
      .from('purchase_orders')
      .select(poListCols)
      .eq('buyer_profile_id', companyId)
      .order('created_at', { ascending: false })
      .limit(200);
    if (status && status !== 'all') q = q.eq('status', status);
    if (Number.isFinite(idFilter) && idFilter > 0) q = q.eq('id', idFilter);

    let { data, error } = await q;
    if (error && /column|schema cache/i.test(error.message || '')) {
      let retryQ = supabase
        .from('purchase_orders')
        .select('*')
        .eq('buyer_profile_id', companyId)
        .order('created_at', { ascending: false })
        .limit(200);
      if (status && status !== 'all') retryQ = retryQ.eq('status', status);
      if (Number.isFinite(idFilter) && idFilter > 0) retryQ = retryQ.eq('id', idFilter);
      const retry = await retryQ;
      data = retry.data as typeof data;
      error = retry.error;
    }
    if (error) {
      console.error('GET suppliers purchase-orders:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const pos = data || [];
    const profileIds = [
      ...new Set(
        pos
          .map((p) => Number(p.supplier_profile_id))
          .filter((id) => Number.isFinite(id) && id > 0)
      ),
    ];
    const srmIds = [
      ...new Set(
        pos
          .flatMap((p) => {
            const meta =
              p.metadata &&
              typeof p.metadata === 'object' &&
              !Array.isArray(p.metadata)
                ? (p.metadata as Record<string, unknown>)
                : {};
            return [Number(p.supplier_id), Number(meta.srm_supplier_id)];
          })
          .filter((id) => Number.isFinite(id) && id > 0)
      ),
    ];
    const nameMap: Record<number, string> = {};
    const walletMap: Record<number, string | null> = {};
    const phoneBySrm: Record<number, string | null> = {};
    const contactBySrm: Record<number, string | null> = {};
    const emailBySrm: Record<number, string | null> = {};
    const nameBySrm: Record<number, string> = {};
    /** phone keyed by linked platform profile id (from srm book) */
    const phoneByLinkedProfile: Record<number, string | null> = {};

    if (profileIds.length) {
      const { data: profiles } = await supabase
        .from('profiles')
        .select('id, trading_name, wallet_address')
        .in('id', profileIds);
      for (const p of profiles || []) {
        nameMap[Number(p.id)] = p.trading_name || `Supplier ${p.id}`;
        walletMap[Number(p.id)] = p.wallet_address || null;
      }
    }

    if (srmIds.length) {
      const { data: srmRows } = await supabase
        .from('srm_suppliers')
        .select('id, trading_name, phone, contact_name, email, linked_profile_id')
        .in('id', srmIds);
      for (const s of srmRows || []) {
        const id = Number(s.id);
        nameBySrm[id] = s.trading_name || `Supplier ${id}`;
        phoneBySrm[id] = (s.phone as string) || null;
        contactBySrm[id] = (s.contact_name as string) || null;
        emailBySrm[id] = (s.email as string) || null;
        const lp = Number(s.linked_profile_id);
        if (lp > 0 && s.trading_name && !nameMap[lp]) {
          nameMap[lp] = s.trading_name;
        }
        if (lp > 0 && s.phone) {
          phoneByLinkedProfile[lp] = s.phone as string;
        }
      }
    }

    // Soft: invoice share state for invoiced POs (buyer awaiting-share UX)
    const poIds = pos.map((p) => Number(p.id)).filter((n) => Number.isFinite(n) && n > 0);
    const invByPoId = new Map<
      number,
      { id: number; visibility: string | null; invoice_number: string | null }
    >();
    if (poIds.length) {
      try {
        const { data: invRows } = await supabase
          .from('customer_invoices')
          .select('id, source_po_id, visibility, invoice_number, profile_id')
          .in('source_po_id', poIds.slice(0, 200))
          .limit(200);
        for (const inv of invRows || []) {
          const sp = Number(inv.source_po_id);
          if (!Number.isFinite(sp) || sp <= 0) continue;
          // Prefer shared row if multiple
          const prev = invByPoId.get(sp);
          const vis = String(inv.visibility || '');
          if (!prev || vis === 'shared') {
            invByPoId.set(sp, {
              id: Number(inv.id),
              visibility: inv.visibility ?? null,
              invoice_number: inv.invoice_number
                ? String(inv.invoice_number)
                : null,
            });
          }
        }
      } catch {
        /* soft — source_po_id column may be missing */
      }
    }

    const { extractHubMeta, remainingHubQty, parseOrderKind } = await import(
      '@/lib/procurement/hub-order'
    );

    const enriched = pos.map((p) => {
      const profileId = Number(p.supplier_profile_id);
      const meta =
        p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)
          ? (p.metadata as Record<string, unknown>)
          : {};
      const srmId =
        Number(meta.srm_supplier_id) > 0
          ? Number(meta.srm_supplier_id)
          : Number(p.supplier_id);
      const inv = invByPoId.get(Number(p.id));
      const invoiceId =
        Number(p.invoice_id) > 0
          ? Number(p.invoice_id)
          : inv?.id && Number(inv.id) > 0
            ? Number(inv.id)
            : null;
      const invoiceShared =
        inv != null
          ? String(inv.visibility || '').toLowerCase() === 'shared'
          : String(p.status || '').toLowerCase() === 'invoiced'
            ? false
            : null;
      const hub = extractHubMeta(p as Record<string, unknown>);
      const hidden = hidePoPayee(p);
      hidden.supplier_wallet_ready =
        hidden.supplier_wallet_ready || isCompanyWalletReady(walletMap[profileId] || null);
      return {
        ...hidden,
        supplier_name:
          nameMap[profileId] || nameBySrm[srmId] || null,
        supplier_phone:
          phoneBySrm[srmId] || phoneByLinkedProfile[profileId] || null,
        supplier_contact_name: contactBySrm[srmId] || null,
        supplier_email: emailBySrm[srmId] || null,
        invoice_id: invoiceId ?? p.invoice_id ?? null,
        invoice_number: inv?.invoice_number ?? null,
        invoice_shared: invoiceShared,
        order_kind: hub.order_kind,
        parent_po_id: hub.parent_po_id,
        call_off_window_end: hub.call_off_window_end,
        call_off_window_months: hub.call_off_window_months,
        hub_quantity: hub.hub_quantity,
        called_off_quantity: hub.called_off_quantity,
        remaining_quantity:
          hub.order_kind === 'hub' ? remainingHubQty(hub) : null,
      };
    });

    const countHead = (statusIn: string[]) =>
      supabase
        .from('purchase_orders')
        .select('id', { count: 'exact', head: true })
        .eq('buyer_profile_id', companyId)
        .in('status', statusIn);

    const [totalC, openC, completedC, invoicedC, cancelledC] = await Promise.all([
      supabase
        .from('purchase_orders')
        .select('id', { count: 'exact', head: true })
        .eq('buyer_profile_id', companyId),
      countHead(['sent', 'accepted', 'funded', 'invoiced']),
      countHead(['completed', 'paid']),
      countHead(['invoiced']),
      countHead(['cancelled']),
    ]);

    const counts = {
      total: totalC.count ?? enriched.length,
      draft: enriched.filter((p) => p.status === 'draft').length,
      open: openC.count ?? enriched.filter((p) =>
        ['sent', 'accepted', 'funded', 'invoiced'].includes(String(p.status))
      ).length,
      completed: completedC.count ?? enriched.filter((p) =>
        ['completed', 'paid'].includes(String(p.status))
      ).length,
      invoiced: invoicedC.count ?? enriched.filter((p) => String(p.status) === 'invoiced').length,
      awaiting_invoice_share: enriched.filter(
        (p) =>
          String(p.status) === 'invoiced' && p.invoice_shared === false
      ).length,
      onchain: enriched.filter((p) => p.onchain_po_id != null && p.onchain_po_id !== '').length,
      cancelled: cancelledC.count ?? enriched.filter((p) => p.status === 'cancelled').length,
      hubs: enriched.filter((p) => parseOrderKind(p.order_kind) === 'hub').length,
      call_offs: enriched.filter((p) => parseOrderKind(p.order_kind) === 'call_off')
        .length,
    };

    return NextResponse.json({ success: true, purchaseOrders: enriched, counts });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Error' },
      { status: 500 }
    );
  }
}

/**
 * POST — raise PO against a supplier (book link or platform profile).
 * Body: companyId, privyUserId, supplierProfileId | srmSupplierId, items[], description?,
 *       promised_date?, useEscrow?, supplier_wallet?, currency?, payment_terms?, status?,
 *       business_unit_id?, work_center_id?, work_station_id?, asset_id?, cost_category?,
 *       cost_allocations? (optional multi-split [{…, pct}]),
 *       order_kind?: 'standard' | 'hub' | 'call_off',
 *       parent_po_id?: number (required for call_off),
 *       call_off_window_months?: number (hub only, default 3)
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const companyId = Number(body.companyId);
    const privyUserId = body.privyUserId;
    let supplierProfileId = body.supplierProfileId
      ? Number(body.supplierProfileId)
      : null;
    const srmSupplierId = body.srmSupplierId ? Number(body.srmSupplierId) : null;

    if (!Number.isFinite(companyId) || companyId <= 0) {
      return NextResponse.json({ error: 'companyId is required' }, { status: 400 });
    }

    const _gate = await requireCompanyAccess(request, companyId, { legacyPrivyUserId: legacyPrivyFrom(request) });
    if (!_gate.ok) return _gate.response;
    const member = await assertCompanyMember(privyUserId, companyId);
    if (!member.ok) {
      return NextResponse.json({ error: member.error }, { status: member.status });
    }

    const supabase = getSupabaseServer();
    let srmId: number | null = null;
    let supplierWallet: string | null = null;
    let srmVatNumber: string | null = null;

    if (srmSupplierId && Number.isFinite(srmSupplierId)) {
      const { data: srm } = await supabase
        .from('srm_suppliers')
        .select('id, linked_profile_id, trading_name, wallet_address, invite_status, status, vat_number')
        .eq('id', srmSupplierId)
        .eq('profile_id', companyId)
        .maybeSingle();
      if (!srm) {
        return NextResponse.json({ error: 'Supplier not found in your book' }, { status: 404 });
      }
      if (srm.status === 'blocked') {
        return NextResponse.json({ error: 'Supplier is blocked' }, { status: 403 });
      }
      const { assertSupplierPortalParty } = await import(
        '@/lib/portals/assert-supplier-portal-party'
      );
      const gate = await assertSupplierPortalParty(companyId, srmSupplierId);
      if (!gate.ok) {
        return NextResponse.json({ error: gate.error }, { status: gate.status });
      }
      srmId = Number(srm.id);
      srmVatNumber = (srm as { vat_number?: string | null }).vat_number ?? null;
      if (srm.linked_profile_id) supplierProfileId = Number(srm.linked_profile_id);
    }

    // Book-only (not yet linked) allowed for draft/standard PO; escrow still needs a linked profile
    let bookOnlyName: string | null = null;
    if (!supplierProfileId || !Number.isFinite(supplierProfileId)) {
      if (!srmId) {
        return NextResponse.json(
          {
            error:
              'supplierProfileId or a srmSupplierId is required (add the supplier to your book first)',
          },
          { status: 400 }
        );
      }
      if (body.useEscrow === true) {
        return NextResponse.json(
          {
            error:
              'On-chain escrow requires a platform-linked supplier. Invite them to connect first.',
          },
          { status: 400 }
        );
      }
      // Load trading name for off-platform book PO
      const { data: srmRow } = await supabase
        .from('srm_suppliers')
        .select('trading_name, email, phone, contact_name')
        .eq('id', srmId)
        .eq('profile_id', companyId)
        .maybeSingle();
      bookOnlyName = srmRow?.trading_name || null;
      supplierProfileId = null;
    }

    // Prefer accepted connection in either direction; allow book-only with linked profile
    let conn: { id?: number; status?: string; metadata?: unknown } | null = null;
    if (supplierProfileId) {
      const { data: connRows } = await supabase
        .from('business_connections')
        .select('id, status, metadata, connection_type')
        .or(
          `and(requester_profile_id.eq.${companyId},requestee_profile_id.eq.${supplierProfileId}),and(requester_profile_id.eq.${supplierProfileId},requestee_profile_id.eq.${companyId})`
        )
        .eq('status', 'accepted')
        .limit(1);
      conn = connRows?.[0] || null;

      const meta =
        conn?.metadata && typeof conn.metadata === 'object' && !Array.isArray(conn.metadata)
          ? (conn.metadata as Record<string, unknown>)
          : {};
      if (meta.suspended === true || meta.suspended === 'true') {
        return NextResponse.json(
          { error: 'Connection is suspended — cannot raise new POs' },
          { status: 403 }
        );
      }
    }

    let normalized = normalizePoItems(body.items);
    if ('error' in normalized) {
      return NextResponse.json({ error: normalized.error }, { status: 400 });
    }
    {
      const { priceSupplierPoItems } = await import('@/lib/commercial/po-price');
      const priced = await priceSupplierPoItems({
        profileId: companyId,
        supplierId: srmId,
        items: normalized.items,
      });
      if (!priced.ok) {
        return NextResponse.json({ error: priced.error }, { status: 400 });
      }
      normalized = { items: priced.items, total: priced.total };
    }

    // VAT: line prices are ex VAT. VAT-registered South African suppliers default to 15%; each line can be
    // zero-rated or exempt. total_amount is the amount payable, including VAT.
    const rateParse = parsePoVatRate(body.vatRate ?? body.vat_rate);
    if (!rateParse.ok) {
      return NextResponse.json({ error: rateParse.error }, { status: 400 });
    }
    if (rateParse.rate && !isVatRegisteredSupplier(srmVatNumber)) {
      return NextResponse.json(
        {
          error:
            'This supplier has no VAT number in your book. Add it on the supplier profile to charge VAT, or raise the PO without VAT.',
          code: 'SUPPLIER_VAT_NUMBER_REQUIRED',
        },
        { status: 400 }
      );
    }
    // On-chain escrow amounts stay as the goods total (no VAT split on chain).
    const vatRate =
      body.useEscrow === true ? 0 : (rateParse.rate ?? defaultPoVatRate(srmVatNumber));
    const vatTotals = computePoVat(normalized.items, vatRate);
    normalized = { items: vatTotals.items, total: vatTotals.total };

    // Sum quantities for OTIFEF order_quantity baseline
    const orderQty = normalized.items.reduce((s, i) => s + Number(i.quantity || 0), 0);
    const now = new Date().toISOString();
    const initialStatus =
      body.status === 'draft' ? 'draft' : body.status === 'sent' ? 'sent' : 'sent';

    if (body.useEscrow === true) {
      if (!supplierProfileId) {
        return NextResponse.json(
          { error: 'On-chain escrow requires a platform-linked supplier.' },
          { status: 400 }
        );
      }
      supplierWallet = await loadStoredCompanyWallet(supplierProfileId);
      if (!supplierWallet) {
        return NextResponse.json(
          {
            error:
              'This supplier has not set a payout wallet on SupplierAdvisor®. Escrow cannot be opened.',
          },
          { status: 400 }
        );
      }
    }

    const costNorm = normalizePoCostFields(body as Record<string, unknown>);
    if (costNorm.error) {
      return NextResponse.json({ error: costNorm.error }, { status: 400 });
    }
    const costFields = costNorm.fields;
    const hasAlloc =
      hasCostObject(costFields as Parameters<typeof hasCostObject>[0]) ||
      (Array.isArray(costFields.cost_allocations) &&
        (costFields.cost_allocations as unknown[]).length > 0);

    // ── Hub / call-off order kind ─────────────────────────────────────────
    const {
      parseOrderKind,
      extractHubMeta,
      remainingHubQty,
      isHubWindowOpen,
      addMonths,
    } = await import('@/lib/procurement/hub-order');
    const orderKind = parseOrderKind(body.order_kind);
    let parentPoId: number | null =
      body.parent_po_id != null ? Number(body.parent_po_id) : null;
    let hubWindowMonths = Math.min(
      24,
      Math.max(1, Number(body.call_off_window_months) || 3)
    );
    let hubWindowStart: string | null = null;
    let hubWindowEnd: string | null = null;
    let hubQuantity: number | null = null;
    let parentHubRow: Record<string, unknown> | null = null;
    let parentMetaAfterCallOff: Record<string, unknown> | null = null;

    if (orderKind === 'hub') {
      if (body.useEscrow === true) {
        return NextResponse.json(
          {
            error:
              'Hub (blanket) orders are off-chain commitments. Raise call-offs as standard or escrow POs.',
          },
          { status: 400 }
        );
      }
      hubWindowStart = now.slice(0, 10);
      hubWindowEnd = addMonths(hubWindowStart, hubWindowMonths);
      hubQuantity = orderQty;
    }

    if (orderKind === 'call_off') {
      if (!parentPoId || !Number.isFinite(parentPoId) || parentPoId <= 0) {
        return NextResponse.json(
          { error: 'parent_po_id is required for call-off orders' },
          { status: 400 }
        );
      }
      const { data: parent, error: parentErr } = await supabase
        .from('purchase_orders')
        .select('*')
        .eq('id', parentPoId)
        .eq('buyer_profile_id', companyId)
        .maybeSingle();
      if (parentErr || !parent) {
        return NextResponse.json(
          { error: 'Hub order not found' },
          { status: 404 }
        );
      }
      parentHubRow = parent as Record<string, unknown>;
      const hub = extractHubMeta(parentHubRow);
      if (hub.order_kind !== 'hub') {
        return NextResponse.json(
          { error: 'Parent is not a hub order — cannot call off' },
          { status: 400 }
        );
      }
      if (['cancelled', 'completed'].includes(String(parent.status || '').toLowerCase())) {
        return NextResponse.json(
          { error: 'Hub order is closed — no further call-offs' },
          { status: 400 }
        );
      }
      if (!isHubWindowOpen(hub)) {
        return NextResponse.json(
          {
            error: `Call-off window ended${hub.call_off_window_end ? ` on ${hub.call_off_window_end}` : ''}`,
          },
          { status: 400 }
        );
      }
      const remaining = remainingHubQty(hub);
      if (orderQty <= 0) {
        return NextResponse.json(
          { error: 'Call-off quantity must be greater than zero' },
          { status: 400 }
        );
      }
      if (orderQty > remaining + 1e-9) {
        return NextResponse.json(
          {
            error: `Call-off qty ${orderQty} exceeds remaining hub qty ${remaining}`,
            remaining,
            hub_quantity: hub.hub_quantity,
            called_off_quantity: hub.called_off_quantity,
          },
          { status: 400 }
        );
      }
      // Inherit supplier from hub when not provided
      if (!supplierProfileId && parent.supplier_profile_id) {
        supplierProfileId = Number(parent.supplier_profile_id);
      }
      const newCalled = (hub.called_off_quantity || 0) + orderQty;
      const parentMeta =
        parent.metadata && typeof parent.metadata === 'object' && !Array.isArray(parent.metadata)
          ? { ...(parent.metadata as Record<string, unknown>) }
          : {};
      parentMetaAfterCallOff = {
        ...parentMeta,
        order_kind: 'hub',
        hub_quantity: hub.hub_quantity,
        called_off_quantity: newCalled,
        call_off_window_months: hub.call_off_window_months,
        call_off_window_start: hub.call_off_window_start,
        call_off_window_end: hub.call_off_window_end,
      };
    }

    const clientPoNumber = String(body.po_number || '').trim();
    const assignedPoNumber = isRealPoNumber(clientPoNumber) ? clientPoNumber : docNumber('PO');

    const payload: Record<string, unknown> = {
      buyer_profile_id: companyId,
      supplier_profile_id: supplierProfileId,
      supplier_name: bookOnlyName || body.supplier_name || null,
      po_number: assignedPoNumber,
      total_amount: normalized.total,
      subtotal: vatTotals.subtotal,
      tax_amount: vatTotals.vat,
      currency: body.currency ? String(body.currency) : 'ZAR',
      description: body.description ? String(body.description) : null,
      items: normalized.items,
      status: initialStatus,
      payment_terms: body.payment_terms ? String(body.payment_terms) : null,
      incoterms: body.incoterms ? String(body.incoterms) : null,
      promised_date: body.promised_date ? String(body.promised_date).slice(0, 10) : null,
      order_quantity: orderQty,
      supplier_wallet: supplierWallet,
      source: 'srm',
      order_kind: orderKind,
      parent_po_id: orderKind === 'call_off' ? parentPoId : null,
      call_off_window_months: orderKind === 'hub' ? hubWindowMonths : null,
      call_off_window_start: orderKind === 'hub' ? hubWindowStart : null,
      call_off_window_end: orderKind === 'hub' ? hubWindowEnd : null,
      hub_quantity: orderKind === 'hub' ? hubQuantity : null,
      called_off_quantity: orderKind === 'hub' ? 0 : null,
      ...costFields,
      metadata: {
        srm: true,
        srm_supplier_id: srmId,
        ...poVatMetadata(vatRate),
        book_only: !supplierProfileId,
        connection_id: conn?.id ?? null,
        use_escrow: body.useEscrow === true,
        related_invoice_number: body.related_invoice_number
          ? String(body.related_invoice_number).trim()
          : null,
        related_invoice_id:
          body.related_invoice_id != null &&
          Number.isFinite(Number(body.related_invoice_id)) &&
          Number(body.related_invoice_id) > 0
            ? Number(body.related_invoice_id)
            : null,
        order_kind: orderKind,
        parent_po_id: orderKind === 'call_off' ? parentPoId : null,
        call_off_window_months: orderKind === 'hub' ? hubWindowMonths : null,
        call_off_window_start: orderKind === 'hub' ? hubWindowStart : null,
        call_off_window_end: orderKind === 'hub' ? hubWindowEnd : null,
        hub_quantity: orderKind === 'hub' ? hubQuantity : null,
        called_off_quantity: orderKind === 'hub' ? 0 : null,
        cost_object: hasAlloc
          ? {
              business_unit_id: costFields.business_unit_id,
              work_center_id: costFields.work_center_id,
              work_station_id: costFields.work_station_id,
              asset_id: costFields.asset_id,
              cost_category: costFields.cost_category,
              cost_allocations: costFields.cost_allocations,
            }
          : null,
      },
      created_at: now,
      updated_at: now,
    };

    let { data, error } = await supabase
      .from('purchase_orders')
      .insert(payload)
      .select('*')
      .single();

    if (error && /column|schema cache|does not exist/i.test(error.message)) {
      console.warn('SRM PO insert retry without hub columns:', error.message);
      // Retry with metadata-only hub fields (pre-migration DBs)
      const {
        order_kind: _ok,
        parent_po_id: _pp,
        call_off_window_months: _cm,
        call_off_window_start: _cs,
        call_off_window_end: _ce,
        hub_quantity: _hq,
        called_off_quantity: _cq,
        ...rest
      } = payload;
      const soft = { ...rest, updated_at: now };
      let retry = await supabase.from('purchase_orders').insert(soft).select('*').single();
      if (retry.error && /column|schema cache|does not exist/i.test(retry.error.message)) {
        const minimal = {
          buyer_profile_id: companyId,
          supplier_profile_id: supplierProfileId,
          total_amount: normalized.total,
          description: payload.description,
          items: normalized.items,
          status: initialStatus,
          supplier_wallet: supplierWallet,
          metadata: payload.metadata,
          updated_at: now,
        };
        retry = await supabase.from('purchase_orders').insert(minimal).select('*').single();
      }
      data = retry.data;
      error = retry.error;
    }

    if (error && /23503|foreign key/i.test(error.message || '')) {
      const { supplier_id: _sid, ...rest } = payload;
      const fkRetry = await supabase
        .from('purchase_orders')
        .insert(rest)
        .select('*')
        .single();
      data = fkRetry.data;
      error = fkRetry.error;
    }

    if (error) {
      console.error('POST suppliers purchase-orders:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // Update hub remaining after successful call-off
    if (
      orderKind === 'call_off' &&
      parentPoId &&
      parentMetaAfterCallOff &&
      data?.id
    ) {
      const newCalled = Number(parentMetaAfterCallOff.called_off_quantity) || 0;
      const hubUpdate: Record<string, unknown> = {
        called_off_quantity: newCalled,
        metadata: parentMetaAfterCallOff,
        updated_at: now,
      };
      // Mark hub completed when fully called off
      const hubQty = Number(parentMetaAfterCallOff.hub_quantity) || 0;
      if (hubQty > 0 && newCalled >= hubQty - 1e-9) {
        hubUpdate.status = 'completed';
        hubUpdate.closed_at = now;
        (parentMetaAfterCallOff as { fully_called_off?: boolean }).fully_called_off =
          true;
        hubUpdate.metadata = parentMetaAfterCallOff;
      }
      const { error: hubErr } = await supabase
        .from('purchase_orders')
        .update(hubUpdate)
        .eq('id', parentPoId)
        .eq('buyer_profile_id', companyId);
      if (hubErr && /column|schema cache|does not exist/i.test(hubErr.message)) {
        await supabase
          .from('purchase_orders')
          .update({ metadata: parentMetaAfterCallOff, updated_at: now })
          .eq('id', parentPoId)
          .eq('buyer_profile_id', companyId);
      }
    }

    await logActivity({
      profile_id: companyId,
      actor_user_id: member.userId,
      action:
        orderKind === 'hub'
          ? 'po.created.hub'
          : orderKind === 'call_off'
            ? 'po.created.call_off'
            : 'po.created.srm',
      entity_type: 'purchase_order',
      entity_id: data?.id != null ? String(data.id) : undefined,
      summary:
        orderKind === 'hub'
          ? `Hub PO #${data?.id ?? '?'} (${hubWindowMonths}mo window · qty ${orderQty})`
          : orderKind === 'call_off'
            ? `Call-off PO #${data?.id ?? '?'} against hub #${parentPoId}`
            : `SRM PO #${data?.id ?? '?'} raised against supplier ${supplierProfileId}`,
      metadata: {
        supplier_profile_id: supplierProfileId,
        srm_supplier_id: srmId,
        total_amount: normalized.total,
        use_escrow: body.useEscrow === true,
        order_kind: orderKind,
        parent_po_id: parentPoId,
      },
    });

    // Soft notify supplier (never blocks create). Skip book-only POs (no platform supplier).
    if (
      data?.id &&
      initialStatus !== 'draft' &&
      supplierProfileId != null &&
      Number.isFinite(supplierProfileId) &&
      supplierProfileId > 0
    ) {
      const notifySupplierId = supplierProfileId;
      void (async () => {
        try {
          const { data: buyerProf } = await supabase
            .from('profiles')
            .select('trading_name')
            .eq('id', companyId)
            .maybeSingle();
          const { notifyInboundPo } = await import(
            '@/lib/notifications/email-alerts'
          );
          const buyerName = buyerProf?.trading_name || null;
          await notifyInboundPo({
            supplierProfileId: notifySupplierId,
            buyerProfileId: companyId,
            buyerName,
            poId: Number(data.id),
            totalAmount: Number(data.total_amount ?? normalized.total),
            currency: String(data.currency || body.currency || 'ZAR'),
            lineCount: normalized.items.length,
            source: 'srm',
          });
          const { notifyInboundPoPush } = await import('@/lib/push/web-push');
          await notifyInboundPoPush({
            supplierProfileId: notifySupplierId,
            buyerName,
            poId: Number(data.id),
            totalAmount: Number(data.total_amount ?? normalized.total),
            currency: String(data.currency || body.currency || 'ZAR'),
          });
        } catch (e) {
          console.warn('inbound PO notify soft-fail', e);
        }
      })();
    }

    const goldenPath = await import('@/lib/onboarding/checklist').then(
      ({ markOnboardingSteps }) => markOnboardingSteps(companyId, 'first_trade')
    );

    return NextResponse.json(
      {
        success: true,
        purchaseOrder:
          body.useEscrow === true
            ? data
            : hidePoPayee((data || {}) as Record<string, unknown>),
        goldenPath,
      },
      { status: 201 }
    );
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Error' },
      { status: 500 }
    );
  }
}

/**
 * PATCH — status transitions + OTIFEF delivery capture + receive stock + cost allocation.
 * Body: companyId, privyUserId, id, status?, promised_date?, actual_delivery_date?,
 *       delivered_quantity?, damaged_quantity?, order_quantity?, supplier_wallet?,
 *       business_unit_id?, work_center_id?, work_station_id?, asset_id?, cost_category?,
 *       cost_allocations?,
 *       action?: 'receive_inventory' | 'close_short' | 'allocate_cost' | 'post_accept_books', warehouseId?
 *       receive_inventory: lines?[{line_index, received_qty, lot_number?, production_date?,
 *         expiry_date?, variance_reason?, product_id?}], receipt_ref?, received_at?, notes?,
 *         idempotency_key? (or Idempotency-Key header), dry_run?
 *       close_short: reason
 *       related_invoice_number?: string (links an already-issued sale for COGS on accept)
 */
export async function PATCH(request: NextRequest) {
  try {
    const body = await request.json();
    const companyId = Number(body.companyId);
    const id = Number(body.id);
    const action = String(body.action || '').toLowerCase();

    if (!Number.isFinite(companyId) || companyId <= 0 || !Number.isFinite(id) || id <= 0) {
      return NextResponse.json({ error: 'companyId and id required' }, { status: 400 });
    }
    const _gate = await requireCompanyAccess(request, companyId, {
      legacyPrivyUserId: legacyPrivyFrom(request, body),
    });
    if (!_gate.ok) return _gate.response;
    const member = await assertCompanyMember(_gate.userId, companyId);
    if (!member.ok) {
      return NextResponse.json({ error: member.error }, { status: member.status });
    }

    const supabase = getSupabaseServer();
    const { data: po, error: loadErr } = await supabase
      .from('purchase_orders')
      .select('*')
      .eq('id', id)
      .eq('buyer_profile_id', companyId)
      .maybeSingle();

    if (loadErr) {
      return NextResponse.json({ error: loadErr.message }, { status: 500 });
    }
    if (!po) {
      return NextResponse.json({ error: 'Purchase order not found' }, { status: 404 });
    }

    // Receive PO lines into buyer warehouse
    if (action === 'receive_inventory' || action === 'receive_stock') {
      const { receivePurchaseOrderToInventory } = await import(
        '@/lib/procurement/receive-from-po'
      );
      const { parseReceiptLinesBody } = await import('@/lib/procurement/po-receipts');
      const parsedLines = parseReceiptLinesBody(body.lines);
      if (parsedLines.error) {
        return NextResponse.json({ error: parsedLines.error, code: 'BFG_INVALID_ARGUMENT' }, { status: 400 });
      }
      const result = await receivePurchaseOrderToInventory({
        companyId,
        poId: id,
        warehouseId: body.warehouseId != null ? Number(body.warehouseId) : null,
        createMissingProducts: body.createMissingProducts !== false,
        // Per-line actual quantities (goods receipt). Without lines: receive what is still open.
        lines: parsedLines.lines,
        deliveredQuantity:
          parsedLines.lines.length
            ? null
            : body.delivered_quantity != null
              ? Number(body.delivered_quantity)
              : null,
        receiptRef: body.receipt_ref != null ? String(body.receipt_ref) : null,
        receivedAt: body.received_at != null ? String(body.received_at) : null,
        notes: body.notes != null ? String(body.notes) : null,
        idempotencyKey:
          (body.idempotency_key != null ? String(body.idempotency_key) : null) ||
          request.headers.get('idempotency-key'),
        actor: member.userId ? String(member.userId) : null,
        source: 'supplieradvisor',
        dryRun: body.dry_run === true,
      });
      if (!result.ok && !result.alreadyReceived) {
        return NextResponse.json(
          {
            error: result.error || 'Receive failed',
            code: result.code,
            warnings: result.warnings,
            receivedLines: result.receivedLines,
            skippedLines: result.skippedLines,
            createdProducts: result.createdProducts,
          },
          { status: result.status && result.status >= 400 ? result.status : 400 }
        );
      }
      if (result.alreadyReceived) {
        return NextResponse.json(
          {
            error: 'ALREADY_RECEIVED',
            warnings: result.warnings,
            receive: result,
            purchaseOrder: hidePoPayee((po || {}) as Record<string, unknown>),
          },
          { status: 409 }
        );
      }
      if (result.receipt?.dry_run) {
        return NextResponse.json({ success: true, dry_run: true, receive: result });
      }
      await logActivity({
        profile_id: companyId,
        actor_user_id: member.userId,
        action: 'po.receive_inventory',
        entity_type: 'purchase_order',
        entity_id: String(id),
        summary: `Received ${result.receivedLines} PO lines into stock (qty ${result.qtyTotal})`,
        metadata: result,
      });
      // Soft: allocate cost objects → cost entries + GL when dims present
      let costAlloc: Awaited<ReturnType<typeof allocatePurchaseOrderCost>> | null =
        null;
      try {
        costAlloc = await allocatePurchaseOrderCost({
          companyId,
          poId: id,
          createdBy: member.userId || null,
        });
      } catch {
        /* soft */
      }
      const { data: refreshed } = await supabase
        .from('purchase_orders')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      let acceptBooks: Awaited<
        ReturnType<
          typeof import('@/lib/accounting/po-accept-books').applyPoAcceptBooks
        >
      > | null = null;
      try {
        const { applyPoAcceptBooks } = await import(
          '@/lib/accounting/po-accept-books'
        );
        acceptBooks = await applyPoAcceptBooks({
          companyId,
          poId: id,
          createdBy: member.userId || null,
        });
      } catch (e) {
        console.warn('PO receive accept-books soft-fail', e);
      }
      return NextResponse.json({
        success: true,
        receive: result,
        purchaseOrder: hidePoPayee((refreshed || po || {}) as Record<string, unknown>),
        costAllocation: costAlloc,
        acceptBooks,
      });
    }

    // Close a PO short: no more goods expected on open lines.
    if (action === 'close_short') {
      const { closePoShort } = await import('@/lib/procurement/po-receipts');
      const closed = await closePoShort({
        companyId,
        poId: id,
        actor: member.userId ? String(member.userId) : 'supplieradvisor:system',
        reason: String(body.reason || body.close_short_reason || ''),
      });
      if (!closed.ok) {
        return NextResponse.json(
          { error: closed.error, code: closed.code, detail: closed.detail },
          { status: closed.status || 400 }
        );
      }
      await logActivity({
        profile_id: companyId,
        actor_user_id: member.userId,
        action: 'po.close_short',
        entity_type: 'purchase_order',
        entity_id: String(id),
        summary: `Closed PO short: ${String(body.reason || body.close_short_reason || '').slice(0, 200)}`,
        metadata: closed,
      });
      const { data: refreshed } = await supabase
        .from('purchase_orders')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      return NextResponse.json({
        success: true,
        closeShort: closed,
        purchaseOrder: hidePoPayee((refreshed || po || {}) as Record<string, unknown>),
      });
    }

    if (action === 'post_accept_books' || action === 'post_inventory') {
      const { applyPoAcceptBooks } = await import(
        '@/lib/accounting/po-accept-books'
      );
      const acceptBooks = await applyPoAcceptBooks({
        companyId,
        poId: id,
        createdBy: member.userId || null,
        force: body.force === true,
      });
      if (!acceptBooks.ok) {
        return NextResponse.json(
          { error: acceptBooks.error || 'Accept books failed', acceptBooks },
          { status: 400 }
        );
      }
      const { data: refreshed } = await supabase
        .from('purchase_orders')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      return NextResponse.json({
        success: true,
        purchaseOrder: hidePoPayee((refreshed || po || {}) as Record<string, unknown>),
        acceptBooks,
      });
    }

    // Explicit cost allocation (or re-post with force)
    if (action === 'allocate_cost' || action === 'post_cost') {
      // Allow updating cost dims first if provided
      if (
        body.business_unit_id !== undefined ||
        body.work_center_id !== undefined ||
        body.work_station_id !== undefined ||
        body.asset_id !== undefined ||
        body.cost_category !== undefined ||
        body.cost_allocations !== undefined
      ) {
        const costNorm = normalizePoCostFields(body as Record<string, unknown>);
        if (costNorm.error) {
          return NextResponse.json({ error: costNorm.error }, { status: 400 });
        }
        await supabase
          .from('purchase_orders')
          .update({
            ...costNorm.fields,
            updated_at: new Date().toISOString(),
          })
          .eq('id', id)
          .eq('buyer_profile_id', companyId);
      }
      const costAlloc = await allocatePurchaseOrderCost({
        companyId,
        poId: id,
        createdBy: member.userId || null,
        force: body.force === true,
      });
      if (!costAlloc.ok) {
        return NextResponse.json(
          { error: costAlloc.error || 'Cost allocation failed' },
          { status: 400 }
        );
      }
      await logActivity({
        profile_id: companyId,
        actor_user_id: member.userId,
        action: 'po.allocate_cost',
        entity_type: 'purchase_order',
        entity_id: String(id),
        summary: `Allocated PO #${id} cost to manufacturing cost objects / GL`,
        metadata: costAlloc,
      });
      const { data: refreshed } = await supabase
        .from('purchase_orders')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      return NextResponse.json({
        success: true,
        purchaseOrder: hidePoPayee((refreshed || po || {}) as Record<string, unknown>),
        costAllocation: costAlloc,
      });
    }

    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };

    // Stamp a real po_number on legacy rows (digits-only, PO-\d+, or empty)
    if (isLegacyPoNumber(po.po_number as string | null | undefined)) {
      updates.po_number = docNumber('PO');
    }

    const nextStatus = body.status != null ? String(body.status).toLowerCase() : null;

    // Cost object updates on any PATCH
    if (
      body.business_unit_id !== undefined ||
      body.work_center_id !== undefined ||
      body.work_station_id !== undefined ||
      body.asset_id !== undefined ||
      body.cost_category !== undefined ||
      body.cost_allocations !== undefined
    ) {
      const costNorm = normalizePoCostFields(body as Record<string, unknown>);
      if (costNorm.error) {
        return NextResponse.json({ error: costNorm.error }, { status: 400 });
      }
      Object.assign(updates, costNorm.fields);
      const prevMeta =
        po.metadata && typeof po.metadata === 'object' && !Array.isArray(po.metadata)
          ? (po.metadata as Record<string, unknown>)
          : {};
      updates.metadata = {
        ...prevMeta,
        cost_object: {
          business_unit_id: costNorm.fields.business_unit_id,
          work_center_id: costNorm.fields.work_center_id,
          work_station_id: costNorm.fields.work_station_id,
          asset_id: costNorm.fields.asset_id,
          cost_category: costNorm.fields.cost_category,
          cost_allocations: costNorm.fields.cost_allocations,
        },
      };
    }

    if (
      body.related_invoice_number !== undefined ||
      body.related_invoice_id !== undefined
    ) {
      const prevMeta =
        (updates.metadata as Record<string, unknown>) ||
        (po.metadata && typeof po.metadata === 'object' && !Array.isArray(po.metadata)
          ? { ...(po.metadata as Record<string, unknown>) }
          : {});
      const relatedNumber =
        body.related_invoice_number != null
          ? String(body.related_invoice_number).trim()
          : '';
      const relatedId = Number(body.related_invoice_id || 0);
      updates.metadata = {
        ...prevMeta,
        related_invoice_number: relatedNumber || null,
        related_invoice_id:
          Number.isFinite(relatedId) && relatedId > 0 ? relatedId : null,
      };
    }

    if (nextStatus) {
      const from = String(po.status || 'draft').toLowerCase();
      if (nextStatus === 'cancelled') {
        if (!(BUYER_PO_CANCEL_STATUSES as readonly string[]).includes(from) && from !== 'accepted') {
          // allow cancel further for SRM except completed
          if (from === 'completed' || from === 'paid') {
            return NextResponse.json(
              { error: 'Cannot cancel a completed PO' },
              { status: 400 }
            );
          }
        }
      } else if (!isSrmBuyerTransitionAllowed(from, nextStatus)) {
        return NextResponse.json(
          { error: `Cannot transition from ${from} to ${nextStatus}` },
          { status: 400 }
        );
      }
      updates.status = nextStatus;
    }

    for (const f of [
      'promised_date',
      'actual_delivery_date',
      'payment_terms',
      'incoterms',
      'description',
    ] as const) {
      if (body[f] !== undefined) updates[f] = body[f];
    }
    for (const f of ['order_quantity', 'delivered_quantity', 'damaged_quantity'] as const) {
      if (body[f] !== undefined) {
        const n = Number(body[f]);
        if (!Number.isFinite(n) || n < 0) {
          return NextResponse.json({ error: `Invalid ${f}` }, { status: 400 });
        }
        updates[f] = n;
      }
    }

    const { priceSupplierPoItems, isOpenUnreceivedPo } = await import(
      '@/lib/commercial/po-price'
    );
    const { srmIdFromPo } = await import('@/lib/procurement/po-email');
    const sending = nextStatus === 'sent' || action === 'send';
    const patchItems = Array.isArray(body.items);
    const open = isOpenUnreceivedPo({
      status: po.status,
      metadata: po.metadata,
    });
    if ((patchItems || sending) && open) {
      const rawItems = patchItems ? body.items : po.items;
      const norm = normalizePoItems(rawItems);
      if ('error' in norm) {
        return NextResponse.json({ error: norm.error }, { status: 400 });
      }
      const priced = await priceSupplierPoItems({
        profileId: companyId,
        supplierId: srmIdFromPo(po),
        items: norm.items,
      });
      if (!priced.ok) {
        return NextResponse.json({ error: priced.error }, { status: 400 });
      }
      // Keep VAT on the PO: re-pricing changes the goods, never drops the VAT. The rate comes from the PO.
      const patchRate = parsePoVatRate(body.vatRate ?? body.vat_rate);
      if (!patchRate.ok) {
        return NextResponse.json({ error: patchRate.error }, { status: 400 });
      }
      const rate = patchRate.rate ?? poVatRateOf(po);
      const money = poMoneyColumns(computePoVat(priced.items, rate));
      updates.items = money.items;
      updates.subtotal = money.subtotal;
      updates.tax_amount = money.tax_amount;
      updates.total_amount = money.total_amount;
      updates.metadata = {
        ...(((updates.metadata as Record<string, unknown>) ?? (po.metadata && typeof po.metadata === 'object' ? po.metadata : {})) as Record<string, unknown>),
        ...poVatMetadata(rate),
      };
    }

    // Completing requires OTIFEF capture (delivery date + quantities)
    if (updates.status === 'completed') {
      if (!updates.actual_delivery_date && !po.actual_delivery_date) {
        updates.actual_delivery_date = new Date().toISOString().slice(0, 10);
      }
      const delivered =
        updates.delivered_quantity != null
          ? Number(updates.delivered_quantity)
          : po.delivered_quantity != null
            ? Number(po.delivered_quantity)
            : null;
      if (delivered == null || !Number.isFinite(delivered)) {
        return NextResponse.json(
          {
            error:
              'Record delivered quantity (OTIFEF) before completing this PO',
            code: 'OTIFEF_REQUIRED',
          },
          { status: 400 }
        );
      }
      // Default order_quantity from lines if still missing (in-full baseline)
      if (
        updates.order_quantity == null &&
        (po.order_quantity == null || !Number.isFinite(Number(po.order_quantity)))
      ) {
        const items = Array.isArray(po.items) ? po.items : [];
        const sum = items.reduce(
          (s: number, it: { quantity?: number }) => s + (Number(it?.quantity) || 0),
          0
        );
        if (sum > 0) updates.order_quantity = sum;
      }
      if (updates.damaged_quantity == null && po.damaged_quantity == null) {
        updates.damaged_quantity = 0;
      }
    }

    const { data, error } = await supabase
      .from('purchase_orders')
      .update(updates)
      .eq('id', id)
      .eq('buyer_profile_id', companyId)
      .select('*')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    await logActivity({
      profile_id: companyId,
      actor_user_id: member.userId,
      action: nextStatus ? `po.status.${nextStatus}` : 'po.updated.srm',
      entity_type: 'purchase_order',
      entity_id: String(id),
      summary: `SRM PO #${id} updated${nextStatus ? ` → ${nextStatus}` : ''}`,
      metadata: updates,
    });

    // Draft → sent: notify supplier (email + push)
    const prevStatus = String(po.status || '').toLowerCase();
    if (nextStatus === 'sent' && prevStatus === 'draft') {
      void (async () => {
        try {
          const supplierProfileId = Number(
            data?.supplier_profile_id ?? po.supplier_profile_id
          );
          if (!Number.isFinite(supplierProfileId) || supplierProfileId <= 0) return;
          const { data: buyerProf } = await supabase
            .from('profiles')
            .select('trading_name')
            .eq('id', companyId)
            .maybeSingle();
          const buyerName = buyerProf?.trading_name || null;
          const { notifyInboundPo } = await import(
            '@/lib/notifications/email-alerts'
          );
          await notifyInboundPo({
            supplierProfileId,
            buyerProfileId: companyId,
            buyerName,
            poId: id,
            totalAmount: Number(data?.total_amount ?? po.total_amount ?? 0),
            currency: String(data?.currency || po.currency || 'ZAR'),
            source: 'srm',
          });
          const { notifyInboundPoPush } = await import('@/lib/push/web-push');
          await notifyInboundPoPush({
            supplierProfileId,
            buyerName,
            poId: id,
            totalAmount: Number(data?.total_amount ?? po.total_amount ?? 0),
            currency: String(data?.currency || po.currency || 'ZAR'),
          });
        } catch (e) {
          console.warn('PO sent notify soft-fail', e);
        }
      })();
    }

    // Soft-fail rating prompt when PO is delivered / completed (buyer → supplier)
    const deliveredNow =
      Boolean(updates.actual_delivery_date) ||
      updates.status === 'completed' ||
      updates.status === 'delivered';
    const wasAlreadyDelivered =
      Boolean(po.actual_delivery_date) ||
      ['completed', 'delivered', 'paid'].includes(String(po.status || '').toLowerCase());
    if (deliveredNow && !wasAlreadyDelivered) {
      const supplierId = Number(
        data?.supplier_profile_id ?? data?.supplier_id ?? po.supplier_profile_id ?? po.supplier_id
      );
      // Buyer rates supplier
      void promptAfterPoDelivered({
        buyerProfileId: companyId,
        supplierProfileId: Number.isFinite(supplierId) ? supplierId : null,
        supplierName: data?.supplier_name || po.supplier_name || null,
        poId: id,
        userId: member.userId,
      }).catch(() => undefined);
      // Supplier rates buyer (customer role) after delivery confirmed
      if (Number.isFinite(supplierId) && supplierId > 0) {
        void import('@/lib/ratings/create-prompt').then(({ createRatingPrompt }) =>
          createRatingPrompt({
            profileId: supplierId,
            counterpartyProfileId: companyId,
            counterpartyName: null,
            rateeRole: 'customer',
            contextType: 'po',
            contextId: String(id),
            userId: member.userId,
          }).catch(() => undefined)
        );
      }
    }

    // Stock enters only through an explicit goods receipt (action
    // 'receive_inventory' or the signed portal route), with the actual qty
    // and lots. Status changes (completed / delivered) no longer auto-receive
    // the ordered qty. Kept in the response shape for older clients.
    const inventoryReceive: Awaited<
      ReturnType<
        typeof import('@/lib/procurement/receive-from-po').receivePurchaseOrderToInventory
      >
    > | null = null;

    // Auto-allocate to cost objects + GL when PO completes / paid
    let costAllocation: Awaited<
      ReturnType<typeof allocatePurchaseOrderCost>
    > | null = null;
    const shouldAllocate =
      nextStatus === 'completed' ||
      nextStatus === 'paid' ||
      nextStatus === 'delivered';
    if (shouldAllocate) {
      try {
        costAllocation = await allocatePurchaseOrderCost({
          companyId,
          poId: id,
          createdBy: member.userId || null,
        });
      } catch (e) {
        console.warn('PO cost allocate soft-fail', e);
      }
    }

    let acceptBooks: Awaited<
      ReturnType<
        typeof import('@/lib/accounting/po-accept-books').applyPoAcceptBooks
      >
    > | null = null;
    const shouldBooks =
      nextStatus === 'accepted' ||
      nextStatus === 'funded' ||
      nextStatus === 'completed' ||
      nextStatus === 'paid' ||
      nextStatus === 'delivered' ||
      nextStatus === 'invoiced';
    if (shouldBooks) {
      try {
        const { applyPoAcceptBooks } = await import(
          '@/lib/accounting/po-accept-books'
        );
        acceptBooks = await applyPoAcceptBooks({
          companyId,
          poId: id,
          createdBy: member.userId || null,
        });
      } catch (e) {
        console.warn('PO accept books soft-fail', e);
      }
    }

    // Refresh PO after stock/cost side effects
    const { data: finalPo } = await supabase
      .from('purchase_orders')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    return NextResponse.json({
      success: true,
      purchaseOrder: hidePoPayee((finalPo || data || {}) as Record<string, unknown>),
      inventoryReceive: inventoryReceive || undefined,
      costAllocation: costAllocation || undefined,
      acceptBooks: acceptBooks || undefined,
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Error' },
      { status: 500 }
    );
  }
}
