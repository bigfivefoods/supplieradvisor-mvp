import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { hashMovement } from '@/lib/inventory/hash';
import {
  requireCompanyAccess,
  legacyPrivyFrom,
} from '@/lib/auth/api-auth';
import { hasQaHold, qaHoldErrorPayload } from '@/lib/quality/holds';

/**
 * POST — auto-sync transfer between warehouse stock and container inventory
 * Body: {
 *   companyId,
 *   direction: 'warehouse_to_container' | 'container_to_warehouse',
 *   productId?, product_name?, sku?,
 *   quantity,
 *   warehouseId?,
 *   containerId,
 *   lot_number?, notes?,
 *   overrideQaHold?
 * }
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const companyId = Number(body.companyId);
    const containerId = Number(body.containerId);
    const qty = Math.abs(Number(body.quantity || 0));
    const direction = body.direction || 'warehouse_to_container';

    if (!Number.isFinite(companyId) || !Number.isFinite(containerId) || qty <= 0) {
      return NextResponse.json(
        { error: 'companyId, containerId, and positive quantity required' },
        { status: 400 }
      );
    }

    const gate = await requireCompanyAccess(request, companyId, {
      legacyPrivyUserId: legacyPrivyFrom(request) || body.privyUserId,
    });
    if (!gate.ok) return gate.response;

    // QA hold — same gate as warehouse ship when a lot is specified
    const lotNumber = body.lot_number ? String(body.lot_number).trim() : '';
    if (lotNumber) {
      const qa = await hasQaHold(companyId, [lotNumber]);
      if (qa.blocked) {
        const lots = [...new Set(qa.holds.map((h) => h.lot_number))];
        if (body.overrideQaHold) {
          const { getCompanyMembership } = await import('@/lib/business/access');
          const { normalizeTeamRole } = await import('@/lib/business/permissions');
          const mem = await getCompanyMembership(gate.userId, companyId);
          const role = mem.ok ? normalizeTeamRole(mem.role) : null;
          if (!role || !['owner', 'admin'].includes(role)) {
            return NextResponse.json(
              {
                error:
                  'QA hold override requires owner or admin role. Clear inspections first.',
                code: 'QA_OVERRIDE_FORBIDDEN',
                holds: qa.holds,
              },
              { status: 403 }
            );
          }
          void import('@/lib/audit/log').then(({ auditLog }) =>
            auditLog({
              companyId,
              actorUserId: gate.userId,
              action: 'override.qa_hold',
              entityType: 'inventory_sync_transfer',
              entityId: containerId,
              summary: `QA hold override on container sync — lot(s) ${lots.join(', ')}`,
              metadata: { holds: qa.holds, direction },
            })
          );
        } else {
          void import('@/lib/audit/log').then(({ auditLog }) =>
            auditLog({
              companyId,
              actorUserId: gate.userId,
              action: 'qa.hold.ship_blocked',
              entityType: 'inventory_sync_transfer',
              entityId: containerId,
              summary: `Container sync blocked by QA hold on lot(s) ${lots.join(', ')}`,
              metadata: { holds: qa.holds, direction },
            })
          );
          return NextResponse.json(
            {
              ...qaHoldErrorPayload(qa.holds),
              error: `QA hold: lot(s) ${lots.join(', ')} have open or failed inspections. Clear Quality → Inspections before container sync.`,
            },
            { status: 409 }
          );
        }
      }
    }

    const supabase = getSupabaseServer();
    const now = new Date().toISOString();
    const { postStock, recordContainerMovement, defaultWarehouseId } = await import(
      '@/lib/inventory/post-stock'
    );
    let warehouseId = body.warehouseId != null ? Number(body.warehouseId) : null;
    if (!warehouseId || !Number.isFinite(warehouseId)) {
      warehouseId = await defaultWarehouseId(companyId);
    }
    const idempotencyKey = String(body.idempotency_key || '').trim() || null;

    /** Warehouse leg through the shared poster; container-only movement when no product. */
    async function warehouseLeg(signedQty: number) {
      if (!productId) {
        const movement = await recordContainerMovement({
          profileId: companyId,
          productId: null,
          containerId,
          movementType: 'transfer',
          quantity: Math.abs(signedQty),
          notes: body.notes || (signedQty < 0 ? 'Warehouse → container sync' : 'Container → warehouse sync'),
          lotNumber: body.lot_number || null,
          onchainHash,
          createdBy: gate.ok ? gate.userId : null,
        });
        return { ok: true as const, movement };
      }
      if (!warehouseId) {
        return {
          ok: false as const,
          response: NextResponse.json(
            { error: 'warehouseId required (company has no warehouse)', code: 'BFG_INVALID_ARGUMENT' },
            { status: 400 }
          ),
        };
      }
      const posted = await postStock({
        profileId: companyId,
        productId,
        warehouseId,
        movementType: 'transfer',
        quantity: signedQty,
        containerId,
        reference: `c:${containerId}`,
        referenceType: 'container_sync',
        lotNumber: body.lot_number || null,
        notes: body.notes || (signedQty < 0 ? 'Warehouse → container sync' : 'Container → warehouse sync'),
        createdBy: gate.ok ? gate.userId : null,
        idempotencyKey: idempotencyKey ? `${idempotencyKey}:${direction}` : null,
      });
      if (!posted.ok) {
        return {
          ok: false as const,
          response: NextResponse.json(
            { error: posted.error, code: posted.code, detail: posted.detail },
            { status: posted.status }
          ),
        };
      }
      return { ok: true as const, movement: { id: posted.movement_id, qty_on_hand: posted.qty_on_hand }, replay: posted.idempotent_replay };
    }

    // Resolve product
    let productId = body.productId != null ? Number(body.productId) : null;
    let productName = body.product_name ? String(body.product_name) : null;
    let sku = body.sku || null;
    let uom = 'unit';

    if (productId) {
      const { data: p } = await supabase
        .from('products')
        .select('*')
        .eq('id', productId)
        .maybeSingle();
      if (p) {
        productName = p.name;
        sku = p.sku;
        uom = p.uom || 'unit';
      }
    } else if (productName) {
      const { data: p } = await supabase
        .from('products')
        .select('*')
        .eq('profile_id', companyId)
        .ilike('name', productName)
        .maybeSingle();
      if (p) {
        productId = p.id;
        sku = p.sku;
        uom = p.uom || 'unit';
      }
    }

    if (!productName) {
      return NextResponse.json({ error: 'productId or product_name required' }, { status: 400 });
    }

    const onchainHash = hashMovement({
      profileId: companyId,
      productId: productId || productName,
      movementType: direction,
      quantity: qty,
      at: now,
      reference: `c:${containerId}`,
    });

    if (direction === 'warehouse_to_container') {
      // Decrement warehouse (shared poster; refuses negative stock)
      const leg = await warehouseLeg(-qty);
      if (!leg.ok) return leg.response;
      const movement = leg.movement;
      if ('replay' in leg && leg.replay) {
        return NextResponse.json({ success: true, direction, movement, idempotent_replay: true });
      }

      // Increment container
      const { data: cInv } = await supabase
        .from('container_inventory')
        .select('*')
        .eq('container_id', containerId)
        .eq('product_name', productName)
        .maybeSingle();

      let containerInventoryId: number | null = null;
      if (cInv) {
        await supabase
          .from('container_inventory')
          .update({
            qty_on_hand: Number(cInv.qty_on_hand || 0) + qty,
            last_received_at: now,
            updated_at: now,
            sku: sku || cInv.sku,
          })
          .eq('id', cInv.id);
        containerInventoryId = cInv.id;
      } else {
        const { data: created } = await supabase
          .from('container_inventory')
          .insert({
            profile_id: companyId,
            container_id: containerId,
            product_name: productName,
            sku,
            qty_on_hand: qty,
            unit: uom,
            last_received_at: now,
          })
          .select('id')
          .single();
        containerInventoryId = created?.id ?? null;
      }

      const { data: transfer } = await supabase
        .from('inventory_transfers')
        .insert({
          profile_id: companyId,
          product_id: productId,
          product_name: productName,
          sku,
          quantity: qty,
          from_type: 'warehouse',
          from_id: warehouseId,
          to_type: 'container',
          to_id: containerId,
          lot_number: body.lot_number || null,
          status: 'completed',
          onchain_hash: onchainHash,
          notes: body.notes || null,
          created_by: body.created_by || null,
        })
        .select('*')
        .single();

      return NextResponse.json({
        success: true,
        direction,
        transfer,
        movement,
        container_inventory_id: containerInventoryId,
        onchain_hash: onchainHash,
      });
    }

    // container_to_warehouse
    const { data: cInv } = await supabase
      .from('container_inventory')
      .select('*')
      .eq('container_id', containerId)
      .eq('product_name', productName)
      .maybeSingle();

    if (!cInv || Number(cInv.qty_on_hand || 0) < qty) {
      return NextResponse.json(
        {
          error: `Insufficient container stock (have ${cInv?.qty_on_hand ?? 0})`,
        },
        { status: 409 }
      );
    }

    // Warehouse first: if the shared poster refuses, the container is untouched.
    const leg = await warehouseLeg(qty);
    if (!leg.ok) return leg.response;
    const movement = leg.movement;
    if ('replay' in leg && leg.replay) {
      return NextResponse.json({ success: true, direction, movement, idempotent_replay: true });
    }

    await supabase
      .from('container_inventory')
      .update({
        qty_on_hand: Number(cInv.qty_on_hand) - qty,
        updated_at: now,
      })
      .eq('id', cInv.id);

    const { data: transfer } = await supabase
      .from('inventory_transfers')
      .insert({
        profile_id: companyId,
        product_id: productId,
        product_name: productName,
        sku,
        quantity: qty,
        from_type: 'container',
        from_id: containerId,
        to_type: 'warehouse',
        to_id: warehouseId,
        lot_number: body.lot_number || null,
        status: 'completed',
        onchain_hash: onchainHash,
        notes: body.notes || null,
      })
      .select('*')
      .single();

    return NextResponse.json({
      success: true,
      direction,
      transfer,
      movement,
      onchain_hash: onchainHash,
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Transfer failed' },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  try {
    const companyId = Number(request.nextUrl.searchParams.get('companyId'));
    if (!Number.isFinite(companyId)) {
      return NextResponse.json({ error: 'companyId required' }, { status: 400 });
    }

    const _gate = await requireCompanyAccess(request, companyId, { legacyPrivyUserId: legacyPrivyFrom(request) });
    if (!_gate.ok) return _gate.response;
    const supabase = getSupabaseServer();
    const { data, error } = await supabase
      .from('inventory_transfers')
      .select('*')
      .eq('profile_id', companyId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) {
      return NextResponse.json({ success: true, transfers: [], warning: error.message });
    }
    return NextResponse.json({ success: true, transfers: data || [] });
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Error' }, { status: 500 });
  }
}
