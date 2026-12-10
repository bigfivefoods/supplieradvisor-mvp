import { NextRequest, NextResponse } from 'next/server';
import { withRequestTiming } from '@/lib/observability/request-timing-server';
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { requireCompanyAccess, legacyPrivyFrom, requireVerifiedUser } from '@/lib/auth/api-auth';
import { warehouseAtLabel } from '@/lib/inventory/types';

/** GET live stock — levels + totals + by location + by product */
export async function GET(request: NextRequest) {
  return withRequestTiming('/api/inventory/stock', request, () => stockGet(request));
}

async function stockGet(request: NextRequest) {
  try {
    const companyId = Number(request.nextUrl.searchParams.get('companyId'));
    const warehouseIdFilter = request.nextUrl.searchParams.get('warehouseId');
    const productIdFilter = request.nextUrl.searchParams.get('productId');
    const productType = request.nextUrl.searchParams.get('productType');
    const q = (request.nextUrl.searchParams.get('q') || '').trim().toLowerCase();
    const includeZero = request.nextUrl.searchParams.get('includeZero') === '1';

    if (!Number.isFinite(companyId)) {
      return NextResponse.json({ error: 'companyId required' }, { status: 400 });
    }

    const _gate = await requireCompanyAccess(request, companyId, { legacyPrivyUserId: legacyPrivyFrom(request) });
    if (!_gate.ok) return _gate.response;
    const supabase = getSupabaseServer();
    const asOf = new Date().toISOString();

    // All company warehouses (for empty-location cards + labels)
    const { data: allWarehouses } = await supabase
      .from('warehouses')
      .select('id, name, code, owner_type, partner_name, city, warehouse_type, status, is_default, metadata')
      .eq('profile_id', companyId)
      .order('name');

    let levelsQuery = supabase
      .from('stock_levels')
      .select(
        'id, profile_id, product_id, warehouse_id, qty_on_hand, qty_reserved, reorder_level, lot_number, expiry_date, bin_location, updated_at'
      )
      .eq('profile_id', companyId)
      .order('updated_at', { ascending: false })
      .limit(2000);

    if (warehouseIdFilter === 'none') {
      levelsQuery = levelsQuery.is('warehouse_id', null);
    } else if (warehouseIdFilter && warehouseIdFilter !== 'all') {
      levelsQuery = levelsQuery.eq('warehouse_id', Number(warehouseIdFilter));
    }
    if (productIdFilter) {
      levelsQuery = levelsQuery.eq('product_id', Number(productIdFilter));
    }

    const { data, error } = await levelsQuery;

    if (error) {
      return NextResponse.json({
        success: true,
        levels: [],
        byLocation: [],
        byProduct: [],
        summary: emptySummary(asOf),
        warehouses: allWarehouses || [],
        warning: error.message,
      });
    }

    let levelsRaw = data || [];
    if (!includeZero) {
      levelsRaw = levelsRaw.filter((l) => Number(l.qty_on_hand || 0) !== 0);
    }

    const productIds = [...new Set(levelsRaw.map((d) => d.product_id).filter(Boolean))];
    // Also load all products for complete catalogue view when includeZero/all requested
    const [{ data: products }, { data: allProducts }] = await Promise.all([
      productIds.length
        ? supabase
            .from('products')
            .select(
              'id, name, sku, uom, public_id, product_type, category, status, reorder_level, cost_price, sell_price, base_currency, primary_image_url'
            )
            .in('id', productIds)
        : Promise.resolve({ data: [] as Record<string, unknown>[] }),
      supabase
        .from('products')
        .select(
          'id, name, sku, uom, product_type, category, status, reorder_level, warehouse_id, metadata, primary_image_url, cost_price, sell_price, base_currency, public_id'
        )
        .eq('profile_id', companyId)
        .eq('status', 'active'),
    ]);

    const whList = allWarehouses || [];
    const pMap = Object.fromEntries(
      [...(allProducts || []), ...(products || [])].map((p) => [p.id, p])
    );
    const wMap = Object.fromEntries(whList.map((w) => [w.id, w]));
    if (includeZero) {
      const have = new Set(
        levelsRaw.map((l) => `${l.warehouse_id}:${l.product_id}`)
      );
      for (const p of allProducts || []) {
        const whCol = Number(
          (p as { warehouse_id?: number }).warehouse_id
        );
        if (!Number.isFinite(whCol) || whCol <= 0) continue;
        const key = `${whCol}:${p.id}`;
        if (have.has(key)) continue;
        have.add(key);
        levelsRaw.push({
          id: -(Number(p.id) * 1000 + whCol),
          profile_id: companyId,
          product_id: Number(p.id),
          warehouse_id: whCol,
          qty_on_hand: 0,
          qty_reserved: 0,
          reorder_level: null,
          lot_number: null,
          expiry_date: null,
          bin_location: null,
          updated_at: asOf,
        } as (typeof levelsRaw)[number]);
      }
    }

    // Back-orders (stock_allocations.qty_short, 20261211_stock_allocation.sql): available = on hand - allocated - short.
    // Soft: before the migration is applied the table is absent and short is 0.
    const shortMap = new Map<string, number>();
    if (productIds.length) {
      const { data: shorts, error: shortErr } = await supabase
        .from('stock_allocations')
        .select('product_id, warehouse_id, qty_short')
        .eq('profile_id', companyId)
        .eq('status', 'open')
        .gt('qty_short', 0);
      if (!shortErr) {
        for (const r of (shorts || []) as Array<{ product_id: number; warehouse_id: number; qty_short: number }>) {
          const k = r.product_id + ':' + r.warehouse_id;
          shortMap.set(k, (shortMap.get(k) || 0) + Number(r.qty_short || 0));
        }
      }
    }

    let levels = levelsRaw.map((l) => {
      const product = pMap[l.product_id] || null;
      const warehouse = l.warehouse_id ? wMap[l.warehouse_id] || null : null;
      const qty = Number(l.qty_on_hand || 0);
      const reserved = Number(l.qty_reserved || 0);
      const reorder =
        l.reorder_level != null
          ? Number(l.reorder_level)
          : Number((product as { reorder_level?: number } | null)?.reorder_level || 0);
      return {
        ...l,
        qty_on_hand: qty,
        qty_reserved: reserved,
        qty_short: l.lot_number ? 0 : shortMap.get(l.product_id + ':' + l.warehouse_id) || 0,
        qty_available: qty - reserved - (l.lot_number ? 0 : shortMap.get(l.product_id + ':' + l.warehouse_id) || 0),
        reorder_level: reorder,
        is_low: qty <= reorder,
        product,
        warehouse,
        location_key: l.warehouse_id != null ? String(l.warehouse_id) : 'unassigned',
        location_name: warehouse
          ? warehouseAtLabel(
              warehouse as {
                name?: string | null;
                owner_type?: string | null;
                partner_name?: string | null;
              }
            )
          : 'at us',
      };
    });

    // Filters that need joined product data
    if (productType && productType !== 'all') {
      levels = levels.filter(
        (l) => (l.product as { product_type?: string } | null)?.product_type === productType
      );
    }
    if (q) {
      levels = levels.filter((l) => {
        const p = l.product as { name?: string; sku?: string; category?: string } | null;
        const w = l.warehouse as { name?: string; partner_name?: string; code?: string } | null;
        const hay = [
          p?.name,
          p?.sku,
          p?.category,
          w?.name,
          w?.partner_name,
          w?.code,
          l.lot_number,
          l.bin_location,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });
    }

    // In-transit from open transfer orders
    let inTransitUnits = 0;
    let inTransitLines = 0;
    const { data: openTransfers } = await supabase
      .from('stock_transfer_orders')
      .select('id, status, transfer_number, from_warehouse_id, to_warehouse_id, from_warehouse_name, to_warehouse_name')
      .eq('profile_id', companyId)
      .in('status', ['shipped', 'in_transit', 'partially_received']);

    const openIds = (openTransfers || []).map((t) => t.id);
    let transitByProduct: Record<number, number> = {};
    let transitByToWh: Record<number, number> = {};
    if (openIds.length) {
      const { data: tLines } = await supabase
        .from('stock_transfer_lines')
        .select('transfer_id, product_id, qty_shipped, qty_received, qty_requested')
        .in('transfer_id', openIds);
      const tMap = Object.fromEntries((openTransfers || []).map((t) => [t.id, t]));
      for (const line of tLines || []) {
        const shipped = Number(line.qty_shipped || line.qty_requested || 0);
        const received = Number(line.qty_received || 0);
        const open = Math.max(0, shipped - received);
        if (open <= 0) continue;
        inTransitUnits += open;
        inTransitLines += 1;
        const pid = Number(line.product_id);
        transitByProduct[pid] = (transitByProduct[pid] || 0) + open;
        const toWh = Number(tMap[line.transfer_id]?.to_warehouse_id);
        if (toWh) transitByToWh[toWh] = (transitByToWh[toWh] || 0) + open;
      }
    }

    // Container inventory (outlets)
    const { data: containerInv } = await supabase
      .from('container_inventory')
      .select('id, container_id, product_name, sku, qty_on_hand, reorder_level, unit')
      .eq('profile_id', companyId);

    const { data: containers } = await supabase
      .from('containers')
      .select('id, name, container_code, city, status')
      .eq('profile_id', companyId);

    const cMap = Object.fromEntries((containers || []).map((c) => [c.id, c]));
    const containerLines = (containerInv || [])
      .filter((c) => includeZero || Number(c.qty_on_hand || 0) !== 0)
      .map((c) => {
        const ctr = cMap[c.container_id];
        const qty = Number(c.qty_on_hand || 0);
        const reorder = Number(c.reorder_level || 0);
        return {
          id: `c-${c.id}`,
          source: 'container' as const,
          container_id: c.container_id,
          product_name: c.product_name,
          sku: c.sku,
          qty_on_hand: qty,
          reorder_level: reorder,
          is_low: qty <= reorder,
          uom: c.unit || 'unit',
          location_name: ctr
            ? `${ctr.name}${ctr.container_code ? ` (${ctr.container_code})` : ''}`
            : `Container #${c.container_id}`,
          city: ctr?.city || null,
        };
      });

    const containerUnits = containerLines.reduce((s, l) => s + l.qty_on_hand, 0);

    // ── By location ─────────────────────────────────────────────────────────
    type LocAgg = {
      warehouse_id: number | null;
      location_key: string;
      name: string;
      code?: string | null;
      owner_type?: string | null;
      partner_name?: string | null;
      city?: string | null;
      warehouse_type?: string | null;
      lines: number;
      units: number;
      reserved: number;
      available: number;
      low_stock: number;
      skus: number;
      in_transit_inbound: number;
    };

    const locMap: Record<string, LocAgg & { productIds: Set<number> }> = {};

    for (const l of levels) {
      const key = l.location_key;
      if (!locMap[key]) {
        const w = l.warehouse as {
          id?: number;
          name?: string;
          code?: string;
          owner_type?: string;
          partner_name?: string;
          city?: string;
          warehouse_type?: string;
        } | null;
        locMap[key] = {
          warehouse_id: l.warehouse_id ?? null,
          location_key: key,
          name: l.location_name,
          code: w?.code || null,
          owner_type: w?.owner_type || (key === 'unassigned' ? 'own' : 'own'),
          partner_name: w?.partner_name || null,
          city: w?.city || null,
          warehouse_type: w?.warehouse_type || null,
          lines: 0,
          units: 0,
          reserved: 0,
          available: 0,
          low_stock: 0,
          skus: 0,
          in_transit_inbound: 0,
          productIds: new Set(),
        };
      }
      const agg = locMap[key];
      agg.lines += 1;
      agg.units += Number(l.qty_on_hand);
      agg.reserved += Number(l.qty_reserved || 0);
      agg.available += Number(l.qty_available || 0);
      if (l.is_low) agg.low_stock += 1;
      if (l.product_id) agg.productIds.add(Number(l.product_id));
    }

    // Include warehouses with zero stock so network is visible
    for (const w of whList) {
      const key = String(w.id);
      if (!locMap[key]) {
        locMap[key] = {
          warehouse_id: w.id,
          location_key: key,
          name: warehouseAtLabel(w),
          code: w.code,
          owner_type: w.owner_type || 'own',
          partner_name: w.partner_name,
          city: w.city,
          warehouse_type: w.warehouse_type,
          lines: 0,
          units: 0,
          reserved: 0,
          available: 0,
          low_stock: 0,
          skus: 0,
          in_transit_inbound: transitByToWh[w.id] || 0,
          productIds: new Set(),
        };
      } else {
        locMap[key].in_transit_inbound = transitByToWh[w.id] || 0;
      }
    }

    const byLocation = Object.values(locMap)
      .map(({ productIds, ...rest }) => ({
        ...rest,
        skus: productIds.size,
      }))
      .sort((a, b) => b.units - a.units || a.name.localeCompare(b.name));

    // ── By product (network total) ──────────────────────────────────────────
    type ProdAgg = {
      product_id: number;
      name: string;
      sku?: string | null;
      uom?: string | null;
      product_type?: string | null;
      category?: string | null;
      status?: string | null;
      total_on_hand: number;
      total_reserved: number;
      total_available: number;
      locations: number;
      low_locations: number;
      reorder_level: number;
      is_low: boolean;
      in_transit: number;
      by_location: Array<{
        warehouse_id: number | null;
        location_name: string;
        qty_on_hand: number;
        lot_number?: string | null;
      }>;
    };

    const prodMap: Record<number, ProdAgg> = {};
    for (const l of levels) {
      const pid = Number(l.product_id);
      if (!pid) continue;
      const p = l.product as {
        name?: string;
        sku?: string;
        uom?: string;
        product_type?: string;
        category?: string;
        status?: string;
        reorder_level?: number;
      } | null;
      if (!prodMap[pid]) {
        prodMap[pid] = {
          product_id: pid,
          name: p?.name || `Product #${pid}`,
          sku: p?.sku,
          uom: p?.uom,
          product_type: p?.product_type,
          category: p?.category,
          status: p?.status,
          total_on_hand: 0,
          total_reserved: 0,
          total_available: 0,
          locations: 0,
          low_locations: 0,
          reorder_level: Number(p?.reorder_level || 0),
          is_low: false,
          in_transit: transitByProduct[pid] || 0,
          by_location: [],
        };
      }
      const agg = prodMap[pid];
      agg.total_on_hand += Number(l.qty_on_hand);
      agg.total_reserved += Number(l.qty_reserved || 0);
      agg.total_available += Number(l.qty_available || 0);
      agg.locations += 1;
      if (l.is_low) agg.low_locations += 1;
      agg.by_location.push({
        warehouse_id: l.warehouse_id ?? null,
        location_name: l.location_name,
        qty_on_hand: Number(l.qty_on_hand),
        lot_number: l.lot_number,
      });
    }
    for (const agg of Object.values(prodMap)) {
      // Product is low if total across network is at/below product reorder
      agg.is_low =
        agg.total_on_hand <= agg.reorder_level || agg.low_locations > 0;
    }

    const byProduct = Object.values(prodMap).sort(
      (a, b) => b.total_on_hand - a.total_on_hand || a.name.localeCompare(b.name)
    );

    const totalUnits = levels.reduce((s, l) => s + Number(l.qty_on_hand), 0);
    const totalReserved = levels.reduce((s, l) => s + Number(l.qty_reserved || 0), 0);
    const lowLines = levels.filter((l) => l.is_low).length;
    const locationsWithStock = byLocation.filter((l) => l.units > 0 || l.lines > 0).length;

    const typeBreakdown = {
      raw_material: byProduct
        .filter((p) => p.product_type === 'raw_material')
        .reduce((s, p) => s + p.total_on_hand, 0),
      finished_good: byProduct
        .filter((p) => p.product_type === 'finished_good')
        .reduce((s, p) => s + p.total_on_hand, 0),
      other: byProduct
        .filter((p) => p.product_type !== 'raw_material' && p.product_type !== 'finished_good')
        .reduce((s, p) => s + p.total_on_hand, 0),
    };

    const ownerBreakdown = {
      own: byLocation
        .filter((l) => (l.owner_type || 'own') === 'own')
        .reduce((s, l) => s + l.units, 0),
      supplier: byLocation
        .filter((l) => l.owner_type === 'supplier')
        .reduce((s, l) => s + l.units, 0),
      customer: byLocation
        .filter((l) => l.owner_type === 'customer')
        .reduce((s, l) => s + l.units, 0),
      unassigned: byLocation
        .filter((l) => l.location_key === 'unassigned')
        .reduce((s, l) => s + l.units, 0),
    };

    return NextResponse.json({
      success: true,
      asOf,
      levels,
      byLocation,
      byProduct,
      containerLines,
      openTransfers: openTransfers || [],
      warehouses: whList,
      products: allProducts || [],
      summary: {
        asOf,
        stockLines: levels.length,
        totalUnits,
        totalReserved,
        totalAvailable: totalUnits - totalReserved,
        lowStockLines: lowLines,
        skusWithStock: byProduct.length,
        locations: whList.length,
        locationsWithStock,
        inTransitUnits,
        inTransitLines,
        containerUnits,
        containerLines: containerLines.length,
        networkUnits: totalUnits + containerUnits + inTransitUnits,
        typeBreakdown,
        ownerBreakdown,
      },
    });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Error' }, { status: 500 });
  }
}

function emptySummary(asOf: string) {
  return {
    asOf,
    stockLines: 0,
    totalUnits: 0,
    totalReserved: 0,
    totalAvailable: 0,
    lowStockLines: 0,
    skusWithStock: 0,
    locations: 0,
    locationsWithStock: 0,
    inTransitUnits: 0,
    inTransitLines: 0,
    containerUnits: 0,
    containerLines: 0,
    networkUnits: 0,
    typeBreakdown: { raw_material: 0, finished_good: 0, other: 0 },
    ownerBreakdown: { own: 0, supplier: 0, customer: 0, unassigned: 0 },
  };
}

/**
 * POST movement — receive | issue | sale | transfer | adjustment | count | reserve | release
 * Body: { companyId, productId, warehouseId, quantity, movement_type, notes?, toWarehouseId?,
 *         absolute?, lot_number?, reference?, release_reserved?, idempotency_key?, reservation_key? }
 * Every post goes through bfg_post_stock / bfg_transfer_stock (lib/inventory/post-stock.ts).
 */
export async function POST(request: NextRequest) {
  return withRequestTiming('/api/inventory/stock', request, () => stockPost(request));
}

async function stockPost(request: NextRequest) {
  try {
    const body = await request.json();
    const companyId = Number(body.companyId);
    const productId = Number(body.productId);
    const warehouseId = Number(body.warehouseId);
    const qty = Number(body.quantity);
    const type = body.movement_type || body.action || 'adjustment';

    if (!Number.isFinite(companyId) || !Number.isFinite(productId) || !Number.isFinite(qty)) {
      return NextResponse.json(
        { error: 'companyId, productId, and quantity required' },
        { status: 400 }
      );
    }
    const gate = await requireCompanyAccess(request, companyId, {
      legacyPrivyUserId: legacyPrivyFrom(request),
    });
    if (!gate.ok) return gate.response;

    const { postStock, transferStock, STOCK_MOVEMENT_TYPES } = await import(
      '@/lib/inventory/post-stock'
    );
    const actor = String(gate.userId || body.created_by || '').trim() || null;
    const idempotencyKey =
      String(body.idempotency_key || request.headers.get('idempotency-key') || '').trim() || null;

    // Two-leg transfer: both legs commit together in bfg_transfer_stock.
    if (type === 'transfer' && body.toWarehouseId) {
      const moved = await transferStock({
        profileId: companyId,
        productId,
        fromWarehouseId: Number.isFinite(warehouseId) ? warehouseId : 0,
        toWarehouseId: Number(body.toWarehouseId),
        quantity: Math.abs(qty),
        unitCost: body.unit_cost != null ? Number(body.unit_cost) : null,
        reference: body.reference || null,
        referenceType: body.reference_type || 'stock_transfer',
        referenceId: body.reference_id || null,
        lotNumber: body.lot_number || null,
        expiryDate: body.expiry_date || null,
        notes: body.notes || null,
        createdBy: actor,
        idempotencyKey,
      });
      if (!moved.ok) {
        return NextResponse.json(
          { error: moved.error, code: moved.code, detail: moved.detail },
          { status: moved.status }
        );
      }
      return NextResponse.json({
        success: true,
        qty_on_hand: moved.from.qty_on_hand,
        qty_available: moved.from.qty_available,
        to_qty_on_hand: moved.to.qty_on_hand,
        idempotent_replay: moved.idempotent_replay,
      });
    }

    const moveType =
      type === 'transfer' ? 'transfer_issue' : type === 'sale' ? 'issue' : type;
    if (!(STOCK_MOVEMENT_TYPES as readonly string[]).includes(String(moveType))) {
      return NextResponse.json(
        { error: `Unknown movement type "${moveType}"`, code: 'BFG_INVALID_MOVEMENT_TYPE' },
        { status: 400 }
      );
    }
    const mode =
      moveType === 'reserve' || moveType === 'release' ? moveType : undefined;
    const fromHit = await postStock({
      profileId: companyId,
      productId,
      warehouseId: Number.isFinite(warehouseId) ? warehouseId : 0,
      movementType: moveType,
      mode,
      quantity: qty,
      absoluteQty:
        (type === 'count' || type === 'adjustment') && body.absolute
          ? qty
          : undefined,
      unitCost: body.unit_cost != null ? Number(body.unit_cost) : null,
      reference: body.reference || null,
      referenceType: body.reference_type || null,
      referenceId: body.reference_id || null,
      lotNumber: body.lot_number || null,
      expiryDate: body.expiry_date || null,
      fromWarehouseId: type === 'transfer' ? warehouseId : null,
      notes: body.notes || null,
      releaseReserved: Boolean(body.release_reserved),
      reservationKey: body.reservation_key != null ? String(body.reservation_key) : null,
      createdBy: actor,
      idempotencyKey,
    });
    if (!fromHit.ok) {
      return NextResponse.json(
        { error: fromHit.error, code: fromHit.code, detail: fromHit.detail },
        { status: fromHit.status }
      );
    }
    return NextResponse.json({
      success: true,
      qty_on_hand: fromHit.qty_on_hand,
      qty_reserved: fromHit.qty_reserved,
      qty_available: fromHit.qty_available,
      movement_id: fromHit.movement_id,
      idempotent_replay: fromHit.idempotent_replay,
    });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Error' }, { status: 500 });
  }
}
