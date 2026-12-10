import { NextRequest, NextResponse } from 'next/server';
import { requireCompanyAccess, legacyPrivyFrom } from '@/lib/auth/api-auth';
import { productAvailability } from '@/lib/inventory/allocation';
import { getSupabaseServer } from '@/lib/supabase/server-client';

/**
 * GET /api/inventory/availability?companyId=
 * Per product: on hand, allocated (held for confirmed orders), short (back-ordered) and available
 * (= on hand - allocated - short; negative means "short by"). The figure the shop, quotes, the reorder plan and the
 * stock desk should use. Before the allocation migration is applied it answers on hand - reserved with short 0.
 */
export async function GET(request: NextRequest) {
  const companyId = Number(request.nextUrl.searchParams.get('companyId'));
  const gate = await requireCompanyAccess(request, companyId, { legacyPrivyUserId: legacyPrivyFrom(request) });
  if (!gate.ok) return gate.response;
  const rows = await productAvailability(companyId);
  if (Array.isArray(rows)) return NextResponse.json({ allocation: 'enabled', products: rows });
  if (!rows.unavailable) return NextResponse.json({ error: rows.message }, { status: 500 });
  const { data, error } = await getSupabaseServer()
    .from('stock_levels')
    .select('product_id, qty_on_hand, qty_reserved')
    .eq('profile_id', companyId);
  if (error) return NextResponse.json({ error: 'Could not load stock' }, { status: 500 });
  const by = new Map<number, { onHand: number; reserved: number }>();
  for (const r of (data || []) as Array<{ product_id: number; qty_on_hand: number; qty_reserved: number }>) {
    const cur = by.get(Number(r.product_id)) || { onHand: 0, reserved: 0 };
    cur.onHand += Number(r.qty_on_hand || 0);
    cur.reserved += Number(r.qty_reserved || 0);
    by.set(Number(r.product_id), cur);
  }
  return NextResponse.json({
    allocation: 'not_enabled',
    products: [...by.entries()].map(([productId, v]) => ({
      productId,
      qtyOnHand: v.onHand,
      qtyAllocated: v.reserved,
      qtyShort: 0,
      qtyAvailable: v.onHand - v.reserved,
      shortBy: Math.max(v.reserved - v.onHand, 0),
    })),
  });
}
