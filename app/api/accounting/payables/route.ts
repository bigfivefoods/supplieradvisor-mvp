import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { parseCompanyId, round2 } from '@/lib/accounting/server';
import { requireCompanyPermission, legacyPrivyFrom } from '@/lib/auth/api-auth';
import { ageSupplierLedger, buildSupplierStatement, readSupplierP2p } from '@/lib/accounting/purchase-to-pay';
import { loadSupplierLedgers } from '@/lib/accounting/purchase-to-pay-server';

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * GET ?companyId=&view=aged|statement&supplierId=&asOf=YYYY-MM-DD
 *  - aged: every supplier account (2180-NNNNNNN) aged FIFO from the GL, with prepayments shown separately
 *  - statement: one supplier's account, oldest first with running balance, plus their POs and deposits
 */
export async function GET(request: NextRequest) {
  try {
    const sp = request.nextUrl.searchParams;
    const companyId = parseCompanyId(sp.get('companyId'));
    if (!Number.isFinite(companyId)) {
      return NextResponse.json({ error: 'companyId required' }, { status: 400 });
    }
    const gate = await requireCompanyPermission(request, companyId, 'accounting', 'view', {
      legacyPrivyUserId: legacyPrivyFrom(request),
    });
    if (!gate.ok) return gate.response;

    const view = sp.get('view') === 'statement' ? 'statement' : 'aged';
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(sp.get('asOf') || ''))
      ? String(sp.get('asOf'))
      : new Date().toISOString().slice(0, 10);
    const supabase = getSupabaseServer();

    const [{ data: accts }, { data: sups }] = await Promise.all([
      supabase
        .from('chart_of_accounts')
        .select('id, code, name, is_active')
        .eq('profile_id', companyId)
        .like('code', '2180-%'),
      supabase
        .from('srm_suppliers')
        .select('id, trading_name, legal_name, status, payment_terms, vat_number, metadata')
        .eq('profile_id', companyId)
        .limit(2000),
    ]);
    const supByAcct = new Map<number, Record<string, unknown>>();
    for (const s of sups || []) {
      const acc = Number(asRecord(s.metadata).gl_account_id || 0);
      if (acc > 0) supByAcct.set(acc, s as Record<string, unknown>);
    }
    const accounts = (accts || []).map((a) => {
      const s = supByAcct.get(Number(a.id)) || null;
      const p2p = readSupplierP2p(s?.metadata);
      return {
        accountId: Number(a.id),
        code: String(a.code),
        name: s ? String(s.trading_name || s.legal_name || '') : String(a.name || '').replace(/^AP\s+[—-]\s+/i, ''),
        supplierId: s ? Number(s.id) : null,
        group: p2p.group,
        defaultCostAccount: p2p.defaultCostAccount,
        vatStatus: p2p.vatStatus,
        flags: p2p.flags,
      };
    });

    if (view === 'statement') {
      const supplierId = Number(sp.get('supplierId') || 0);
      const acct = accounts.find((a) => a.supplierId === supplierId) ||
        accounts.find((a) => a.accountId === Number(sp.get('accountId') || 0));
      if (!acct) return NextResponse.json({ error: 'Supplier account not found' }, { status: 404 });
      const ledgers = await loadSupplierLedgers(companyId, [acct.accountId]);
      const entries = (ledgers.get(acct.accountId) || []).filter((e) => e.date <= asOf);
      const statement = buildSupplierStatement(entries);
      const aged = ageSupplierLedger(entries, asOf);
      const supName = acct.name;
      const { data: pos } = await supabase
        .from('purchase_orders')
        .select('id, po_number, status, total_amount, amount_paid, payment_status, supplier_id, supplier_name, created_at')
        .eq('buyer_profile_id', companyId)
        .order('created_at', { ascending: false })
        .limit(200);
      const mine = (pos || []).filter(
        (p) =>
          (acct.supplierId && Number(p.supplier_id) === acct.supplierId) ||
          (!p.supplier_id && String(p.supplier_name || '').trim().toLowerCase() === supName.trim().toLowerCase())
      );
      const poIds = mine.map((p) => Number(p.id));
      const { data: deps } = poIds.length
        ? await supabase
            .from('supplier_payments')
            .select('id, po_id, amount, payment_date, reference, status, metadata')
            .eq('company_id', companyId)
            .in('po_id', poIds)
            .neq('status', 'void')
        : { data: [] as Array<Record<string, unknown>> };
      const deposits = (deps || []).map((d) => {
        const m = asRecord(d.metadata);
        return {
          id: d.id,
          poId: Number(d.po_id),
          amount: round2(Number(d.amount || 0)),
          date: String(d.payment_date || '').slice(0, 10),
          reference: d.reference || null,
          kind: String(m.kind || 'payment'),
          applied: round2(Number(m.applied_amount || 0)),
          unapplied: round2(Number(d.amount || 0) - Number(m.applied_amount || 0)),
        };
      });
      return NextResponse.json({ view, asOf, account: acct, statement, aged, purchaseOrders: mine, deposits });
    }

    const ledgers = await loadSupplierLedgers(companyId, accounts.map((a) => a.accountId));
    const rows = accounts
      .map((a) => {
        const entries = ledgers.get(a.accountId) || [];
        return { ...a, lines: entries.length, ...ageSupplierLedger(entries, asOf) };
      })
      .filter((r) => r.lines > 0 || r.supplierId != null)
      .sort((x, y) => y.balance - x.balance || x.name.localeCompare(y.name));
    const totals = rows.reduce(
      (t, r) => ({
        current: round2(t.current + r.current),
        d31_60: round2(t.d31_60 + r.d31_60),
        d61_90: round2(t.d61_90 + r.d61_90),
        d90_plus: round2(t.d90_plus + r.d90_plus),
        owing: round2(t.owing + r.owing),
        prepaid: round2(t.prepaid + r.prepaid),
        balance: round2(t.balance + r.balance),
      }),
      { current: 0, d31_60: 0, d61_90: 0, d90_plus: 0, owing: 0, prepaid: 0, balance: 0 }
    );
    return NextResponse.json({ view, asOf, rows, totals });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Error' }, { status: 500 });
  }
}
