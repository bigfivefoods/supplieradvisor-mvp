import { NextRequest, NextResponse } from 'next/server';
import { requireCompanyPermission, legacyPrivyFrom } from '@/lib/auth/api-auth';
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { decideCount, submitCount } from '@/lib/inventory/allocation';

/**
 * Cycle counts with approval. A count changes nothing until it is approved; a variance needs a reason.
 * GET  ?companyId=                     pending count lines
 * POST { companyId, action: 'submit', productId, warehouseId, countedQty, reason?, countRef? }   (inventory write)
 * POST { companyId, action: 'approve' | 'reject', countLineId, note? }                          (inventory admin)
 */
export async function GET(request: NextRequest) {
  const companyId = Number(request.nextUrl.searchParams.get('companyId'));
  const gate = await requireCompanyPermission(request, companyId, 'inventory', 'view', { legacyPrivyUserId: legacyPrivyFrom(request) });
  if (!gate.ok) return gate.response;
  const { data, error } = await getSupabaseServer()
    .from('stock_count_lines')
    .select('id, product_id, warehouse_id, count_ref, counted_qty, system_qty, variance, reason, status, counted_by, counted_at')
    .eq('profile_id', companyId)
    .eq('status', 'pending')
    .order('counted_at', { ascending: true });
  if (error) return NextResponse.json({ error: 'Cycle counts are not enabled yet' }, { status: 503 });
  return NextResponse.json({ pending: data || [] });
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const companyId = Number(body.companyId);
  const action = String(body.action || '');
  const need = action === 'submit' ? 'write' : 'admin';
  const gate = await requireCompanyPermission(request, companyId, 'inventory', need, { legacyPrivyUserId: legacyPrivyFrom(request) });
  if (!gate.ok) return gate.response;
  const actor = 'user:' + gate.userId;

  if (action === 'submit') {
    const productId = Number(body.productId);
    const warehouseId = Number(body.warehouseId);
    const countedQty = Number(body.countedQty);
    if (!(productId > 0) || !(warehouseId > 0) || !Number.isFinite(countedQty) || countedQty < 0) {
      return NextResponse.json({ error: 'productId, warehouseId and countedQty >= 0 are required' }, { status: 400 });
    }
    const res = await submitCount({ profileId: companyId, productId, warehouseId, countedQty, actor, reason: body.reason ? String(body.reason) : null, countRef: body.countRef ? String(body.countRef) : null });
    return NextResponse.json(res, { status: res.ok ? 200 : 400 });
  }
  if (action === 'approve' || action === 'reject') {
    const countLineId = Number(body.countLineId);
    if (!(countLineId > 0)) return NextResponse.json({ error: 'countLineId is required' }, { status: 400 });
    const { data: line } = await getSupabaseServer().from('stock_count_lines').select('profile_id').eq('id', countLineId).maybeSingle();
    if (!line || Number((line as { profile_id: number }).profile_id) !== companyId) {
      return NextResponse.json({ error: 'Count line not found' }, { status: 404 });
    }
    const res = await decideCount({ countLineId, approve: action === 'approve', actor, note: body.note ? String(body.note) : null });
    return NextResponse.json(res, { status: res.ok ? 200 : 400 });
  }
  return NextResponse.json({ error: 'action must be submit, approve or reject' }, { status: 400 });
}
