import { NextRequest, NextResponse } from 'next/server';
import { requireCompanyPermission, legacyPrivyFrom } from '@/lib/auth/api-auth';
import { glReconciliation, stockAlerts } from '@/lib/inventory/allocation';

/**
 * GET /api/inventory/allocations?companyId=&view=alerts
 *   Stock alerts: negative on hand, short (back-ordered) order lines, ledger drift, allocations older than the
 *   company's stale_allocation_days (default 14).
 * GET /api/inventory/allocations?companyId=&view=reconciliation&month=YYYY-MM
 *   Monthly reconciliation: stock ledger units at month end x cost price vs the GL 1140 balance (report only).
 */
export async function GET(request: NextRequest) {
  const companyId = Number(request.nextUrl.searchParams.get('companyId'));
  const view = request.nextUrl.searchParams.get('view') || 'alerts';
  const gate = await requireCompanyPermission(request, companyId, view === 'reconciliation' ? 'accounting' : 'inventory', 'view', {
    legacyPrivyUserId: legacyPrivyFrom(request),
  });
  if (!gate.ok) return gate.response;

  if (view === 'reconciliation') {
    const month = request.nextUrl.searchParams.get('month') || new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return NextResponse.json({ error: 'month must be YYYY-MM' }, { status: 400 });
    const rows = await glReconciliation(companyId, month + '-01');
    if (!Array.isArray(rows)) return NextResponse.json({ error: rows.message, code: rows.code }, { status: rows.unavailable ? 503 : 500 });
    const total = rows.find((r) => r.productId == null) || null;
    return NextResponse.json({ month, glCode: '1140', total, lines: rows.filter((r) => r.productId != null) });
  }

  const alerts = await stockAlerts(companyId);
  if (!Array.isArray(alerts)) return NextResponse.json({ error: alerts.message, code: alerts.code }, { status: alerts.unavailable ? 503 : 500 });
  return NextResponse.json({ alerts });
}
