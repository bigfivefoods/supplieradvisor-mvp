-- Fix: bfg_post_stock must not write generated stock_levels.qty_available.
--
-- AWAITING APPROVAL. NOT APPLIED. Do not apply this file to the production
-- Supabase project (onkklullmgrdqoertngp) until Craig has approved it.
--
-- In production, stock_levels.qty_available is GENERATED ALWAYS AS
-- (qty_on_hand - qty_reserved) STORED (20260709_world_class_schema). The
-- 20261204_bfg_shared_stock_poster body both INSERTed and UPDATEd that
-- column, so every bfg_post_stock call fails with SQLSTATE 428C9.
--
-- This migration CREATE OR REPLACEs public.bfg_post_stock only (the one
-- function that wrote qty_available). bfg_transfer_stock and bfg_receive_po
-- post stock only by calling bfg_post_stock; bfg_close_po_short does not
-- touch stock_levels. The signature, SECURITY DEFINER, search_path
-- (pg_catalog, public, pg_temp) and service_role-only EXECUTE grants are
-- unchanged. Return jsonb still reports qty_available (computed, or read
-- from the generated column after the row is written). No tables, columns
-- or rows are changed.

BEGIN;

CREATE OR REPLACE FUNCTION public.bfg_post_stock(
  p_profile_id bigint,
  p_product_id bigint,
  p_warehouse_id bigint,
  p_qty numeric,
  p_movement_type text,
  p_actor text,
  p_mode text DEFAULT 'delta',
  p_lot_number text DEFAULT NULL,
  p_reference text DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_unit_cost numeric DEFAULT NULL,
  p_reference_type text DEFAULT NULL,
  p_reference_id text DEFAULT NULL,
  p_expiry_date date DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_release_reserved boolean DEFAULT false,
  p_movement_meta jsonb DEFAULT NULL,
  p_reservation_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_type text := lower(btrim(COALESCE(p_movement_type, '')));
  v_mode text := lower(btrim(COALESCE(p_mode, 'delta')));
  v_lot text := NULLIF(btrim(COALESCE(p_lot_number, '')), '');
  v_key text := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_actor text := NULLIF(btrim(COALESCE(p_actor, '')), '');
  v_meta jsonb := COALESCE(p_movement_meta, '{}'::jsonb);
  v_outbound constant text[] := ARRAY['issue','sale','consume','transfer_issue','transfer_ship'];
  v_inbound constant text[] := ARRAY['receive','return','produce','transfer_receive'];
  v_signed constant text[] := ARRAY['adjustment','count','transfer','transfer_cancel'];
  v_existing public.stock_movements;
  v_level public.stock_levels;
  v_delta numeric := 0;
  v_res_delta numeric := 0;
  v_next_on_hand numeric;
  v_next_reserved numeric;
  v_unit_cost numeric;
  v_now timestamptz := clock_timestamp();
  v_hash text;
  v_movement_id bigint;
  v_product_total numeric;
  v_lot_id bigint;
  v_res_key text := NULLIF(btrim(COALESCE(p_reservation_key, '')), '');
  v_release boolean := COALESCE(p_release_reserved, false);
  v_held numeric;
BEGIN
  -- arguments
  IF p_profile_id IS NULL OR p_product_id IS NULL OR p_warehouse_id IS NULL OR p_qty IS NULL THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'profile, product, warehouse and qty are required'));
  END IF;
  IF v_actor IS NULL THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'p_actor is required'));
  END IF;
  IF v_mode NOT IN ('delta','absolute','reserve','release') THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'p_mode must be delta | absolute | reserve | release', 'mode', v_mode));
  END IF;
  IF NOT (v_type = ANY (v_outbound || v_inbound || v_signed || ARRAY['reserve','release'])) THEN
    PERFORM public.bfg__raise('BFG_INVALID_MOVEMENT_TYPE', jsonb_build_object('movement_type', v_type));
  END IF;
  IF v_mode = 'absolute' AND v_type NOT IN ('count','adjustment') THEN
    PERFORM public.bfg__raise('BFG_INVALID_MOVEMENT_TYPE', jsonb_build_object('reason', 'absolute mode needs count or adjustment', 'movement_type', v_type));
  END IF;
  IF v_mode IN ('reserve','release') AND v_type <> v_mode THEN
    PERFORM public.bfg__raise('BFG_INVALID_MOVEMENT_TYPE', jsonb_build_object('reason', 'reserve/release mode needs the matching movement type', 'movement_type', v_type));
  END IF;
  IF v_mode = 'delta' AND v_type IN ('reserve','release') THEN
    PERFORM public.bfg__raise('BFG_INVALID_MOVEMENT_TYPE', jsonb_build_object('reason', 'reserve/release need p_mode reserve/release', 'movement_type', v_type));
  END IF;
  IF v_mode = 'absolute' AND p_qty < 0 THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'counted qty must be zero or more'));
  END IF;
  IF v_mode IN ('reserve','release') AND p_qty <= 0 THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'reserve/release qty must be positive'));
  END IF;
  IF v_mode = 'delta' AND p_qty = 0 THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'qty must not be zero'));
  END IF;
  IF v_release AND NOT (v_type = ANY (v_outbound)) THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'p_release_reserved is only for outbound types'));
  END IF;
  IF v_res_key IS NOT NULL AND NOT (v_type = ANY (v_outbound || ARRAY['reserve','release'])) THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'p_reservation_key is only for reserve, release and outbound types'));
  END IF;
  IF v_res_key IS NOT NULL AND v_type = ANY (v_outbound) THEN
    v_release := true;
  END IF;
  IF abs(p_qty) > 1000000000 THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'qty out of range (max 1 000 000 000)'));
  END IF;
  IF length(COALESCE(p_reason, '')) > 500 THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'p_reason longer than 500 characters'));
  END IF;
  IF length(COALESCE(v_lot, '')) > 120 THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'lot number longer than 120 characters'));
  END IF;

  -- tenant checks: product and warehouse must belong to the profile.
  -- Locking the product row serialises every post for this product, so the
  -- products.qty_on_hand roll-up below is always computed after the others commit.
  PERFORM 1 FROM public.products WHERE id = p_product_id AND profile_id = p_profile_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.bfg__raise('BFG_NOT_FOUND', jsonb_build_object('product_id', p_product_id));
  END IF;
  PERFORM 1 FROM public.warehouses
    WHERE id = p_warehouse_id AND profile_id = p_profile_id
      AND COALESCE(is_active, true)
      AND lower(COALESCE(status, 'active')) NOT IN ('inactive', 'archived', 'closed', 'disabled')
      AND COALESCE(allow_stock, true);
  IF NOT FOUND THEN
    PERFORM public.bfg__raise('BFG_NOT_FOUND', jsonb_build_object('warehouse_id', p_warehouse_id,
      'reason', 'warehouse not found for this profile, inactive, or does not allow stock'));
  END IF;

  -- idempotent replay (checked after the product lock, so a concurrent
  -- first call with the same key has already committed)
  IF v_key IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.stock_movements
      WHERE profile_id = p_profile_id AND idempotency_key = v_key;
    IF FOUND THEN
      IF v_existing.product_id IS DISTINCT FROM p_product_id
         OR v_existing.warehouse_id IS DISTINCT FROM p_warehouse_id
         OR v_existing.movement_type IS DISTINCT FROM v_type
         OR COALESCE(v_existing.lot_number, '') <> COALESCE(v_lot, '') THEN
        PERFORM public.bfg__raise('BFG_IDEMPOTENCY_CONFLICT', jsonb_build_object('idempotency_key', v_key, 'movement_id', v_existing.id));
      END IF;
      SELECT * INTO v_level FROM public.stock_levels
        WHERE profile_id = p_profile_id AND product_id = p_product_id
          AND COALESCE(warehouse_id, 0) = p_warehouse_id
          AND COALESCE(lot_number, '') = COALESCE(v_lot, '');
      RETURN jsonb_build_object(
        'ok', true,
        'idempotent_replay', true,
        'movement_id', v_existing.id,
        'movement_type', v_existing.movement_type,
        'movement_qty', v_existing.quantity,
        'reserved_delta', COALESCE(v_existing.reserved_delta, 0),
        'level_id', v_level.id,
        'warehouse_id', p_warehouse_id,
        'lot_number', v_lot,
        'qty_on_hand', COALESCE(v_level.qty_on_hand, 0),
        'qty_reserved', COALESCE(v_level.qty_reserved, 0),
        'qty_available', COALESCE(v_level.qty_on_hand, 0) - COALESCE(v_level.qty_reserved, 0)
      );
    END IF;
  END IF;

  -- lock or create the level row
  -- qty_available is GENERATED ALWAYS AS (qty_on_hand - qty_reserved) STORED; do not write it.
  INSERT INTO public.stock_levels (profile_id, product_id, warehouse_id, lot_number, qty_on_hand, qty_reserved, expiry_date, updated_at)
  VALUES (p_profile_id, p_product_id, p_warehouse_id, v_lot, 0, 0, p_expiry_date, v_now)
  ON CONFLICT (profile_id, product_id, (COALESCE(warehouse_id, 0)), (COALESCE(lot_number, ''))) DO NOTHING;

  SELECT * INTO v_level FROM public.stock_levels
    WHERE profile_id = p_profile_id AND product_id = p_product_id
      AND COALESCE(warehouse_id, 0) = p_warehouse_id
      AND COALESCE(lot_number, '') = COALESCE(v_lot, '')
    FOR UPDATE;

  -- what this reservation key still holds on this level (row is locked)
  IF v_res_key IS NOT NULL THEN
    SELECT GREATEST(COALESCE(sum(reserved_delta), 0), 0) INTO v_held
      FROM public.stock_movements
     WHERE profile_id = p_profile_id AND product_id = p_product_id
       AND reservation_key = v_res_key
       AND warehouse_id = p_warehouse_id
       AND COALESCE(lot_number, '') = COALESCE(v_lot, '');
  END IF;

  -- compute
  IF v_mode = 'absolute' THEN
    v_delta := p_qty - v_level.qty_on_hand;
  ELSIF v_mode = 'reserve' THEN
    v_res_delta := p_qty;
  ELSIF v_mode = 'release' THEN
    IF v_res_key IS NOT NULL THEN
      v_res_delta := -LEAST(p_qty, v_held);
    ELSE
      v_res_delta := -p_qty;
    END IF;
  ELSIF v_type = ANY (v_outbound) THEN
    v_delta := -abs(p_qty);
    IF v_res_key IS NOT NULL THEN
      v_res_delta := -LEAST(v_level.qty_reserved, abs(p_qty), v_held);
    ELSIF v_release THEN
      v_res_delta := -LEAST(v_level.qty_reserved, abs(p_qty));
    END IF;
  ELSIF v_type = ANY (v_inbound) THEN
    v_delta := abs(p_qty);
  ELSE
    v_delta := p_qty;
  END IF;

  v_next_on_hand := v_level.qty_on_hand + v_delta;
  v_next_reserved := v_level.qty_reserved + v_res_delta;

  IF v_next_on_hand < 0 THEN
    PERFORM public.bfg__raise('BFG_NEGATIVE_STOCK', jsonb_build_object(
      'product_id', p_product_id, 'warehouse_id', p_warehouse_id, 'lot_number', v_lot,
      'qty_on_hand', v_level.qty_on_hand, 'requested', abs(v_delta),
      'on_hand', v_level.qty_on_hand, 'change', v_delta));
  END IF;
  IF v_next_reserved < 0 THEN
    PERFORM public.bfg__raise('BFG_RESERVED_NEGATIVE', jsonb_build_object(
      'product_id', p_product_id, 'warehouse_id', p_warehouse_id, 'lot_number', v_lot,
      'qty_reserved', v_level.qty_reserved, 'requested', abs(v_res_delta)));
  END IF;
  IF v_next_reserved > v_next_on_hand THEN
    PERFORM public.bfg__raise('BFG_INSUFFICIENT_AVAILABLE', jsonb_build_object(
      'product_id', p_product_id, 'warehouse_id', p_warehouse_id, 'lot_number', v_lot,
      'qty_on_hand', v_level.qty_on_hand, 'qty_reserved', v_level.qty_reserved,
      'qty_available', v_level.qty_on_hand - v_level.qty_reserved,
      'requested', GREATEST(abs(v_delta), abs(v_res_delta)),
      'kind', CASE WHEN v_mode = 'reserve' THEN 'reserve' ELSE 'reserved_floor' END,
      'available', v_level.qty_on_hand - v_level.qty_reserved, 'needed', GREATEST(abs(v_delta), abs(v_res_delta)),
      'on_hand', v_level.qty_on_hand, 'reserved', v_level.qty_reserved, 'change', v_delta));
  END IF;

  UPDATE public.stock_levels
     SET qty_on_hand = v_next_on_hand,
         qty_reserved = v_next_reserved,
         expiry_date = COALESCE(p_expiry_date, expiry_date),
         updated_at = v_now
   WHERE id = v_level.id
  RETURNING * INTO v_level;

  -- unit cost: explicit positive cost, else the product cost price, else 0
  IF p_unit_cost IS NOT NULL AND p_unit_cost > 0 THEN
    v_unit_cost := p_unit_cost;
  ELSE
    SELECT COALESCE(cost_price, 0) INTO v_unit_cost FROM public.products WHERE id = p_product_id;
    v_unit_cost := COALESCE(v_unit_cost, 0);
  END IF;

  v_hash := encode(sha256(convert_to(concat_ws('|',
      p_profile_id::text, p_product_id::text, v_type, v_delta::text,
      to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      COALESCE(p_reference_id, p_reference, '')), 'UTF8')), 'hex');

  INSERT INTO public.stock_movements (
    profile_id, product_id, warehouse_id, from_warehouse_id, to_warehouse_id, container_id,
    movement_type, quantity, reserved_delta, unit_cost, reference, reference_type, reference_id,
    notes, lot_number, batch_number, serial_number, expiry_date, gtin14, scan_raw,
    created_by, onchain_hash, idempotency_key, reservation_key, created_at
  ) VALUES (
    p_profile_id, p_product_id, p_warehouse_id,
    public.bfg__try_numeric(v_meta->>'from_warehouse_id')::bigint,
    public.bfg__try_numeric(v_meta->>'to_warehouse_id')::bigint,
    public.bfg__try_numeric(v_meta->>'container_id')::bigint,
    v_type, v_delta, NULLIF(v_res_delta, 0), v_unit_cost, p_reference, p_reference_type, p_reference_id,
    p_reason, v_lot, NULLIF(v_meta->>'batch_number', ''), NULLIF(v_meta->>'serial_number', ''),
    p_expiry_date, NULLIF(v_meta->>'gtin14', ''), NULLIF(v_meta->>'scan_raw', ''),
    v_actor, v_hash, v_key, v_res_key, v_now
  ) RETURNING id INTO v_movement_id;

  -- lot ledger (on-hand moves only)
  IF v_lot IS NOT NULL AND v_delta <> 0 THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('bfg_lot:' || p_profile_id || ':' || p_product_id || ':' || v_lot, 0));
    SELECT id INTO v_lot_id FROM public.inventory_lots
      WHERE profile_id = p_profile_id AND product_id = p_product_id AND lot_number = v_lot
      ORDER BY id LIMIT 1 FOR UPDATE;
    IF v_lot_id IS NOT NULL THEN
      UPDATE public.inventory_lots
         SET qty_on_hand = GREATEST(0, qty_on_hand + v_delta),
             warehouse_id = CASE WHEN v_delta > 0 THEN p_warehouse_id ELSE warehouse_id END,
             expiry_date = COALESCE(p_expiry_date, expiry_date),
             manufactured_date = COALESCE((NULLIF(v_meta->>'manufactured_date', ''))::date, manufactured_date),
             updated_at = v_now
       WHERE id = v_lot_id;
    ELSE
      INSERT INTO public.inventory_lots (profile_id, product_id, lot_number, warehouse_id, qty_on_hand,
                                         expiry_date, manufactured_date, status, updated_at)
      VALUES (p_profile_id, p_product_id, v_lot, p_warehouse_id, GREATEST(0, v_delta),
              p_expiry_date, (NULLIF(v_meta->>'manufactured_date', ''))::date, 'active', v_now);
    END IF;
  END IF;

  -- product roll-up
  IF v_delta <> 0 THEN
    SELECT COALESCE(sum(qty_on_hand), 0) INTO v_product_total FROM public.stock_levels
      WHERE profile_id = p_profile_id AND product_id = p_product_id;
    UPDATE public.products SET qty_on_hand = v_product_total, updated_at = v_now
      WHERE id = p_product_id AND profile_id = p_profile_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'movement_id', v_movement_id,
    'movement_type', v_type,
    'movement_qty', v_delta,
    'reserved_delta', v_res_delta,
    'level_id', v_level.id,
    'warehouse_id', p_warehouse_id,
    'lot_number', v_lot,
    'qty_on_hand', v_level.qty_on_hand,
    'qty_reserved', v_level.qty_reserved,
    'qty_available', v_level.qty_on_hand - v_level.qty_reserved
  );
END;
$$;

-- Re-assert privileges (CREATE OR REPLACE keeps the existing ACL; this
-- restates the contract so a future default-privilege change cannot reopen
-- the functions to anon/authenticated).
REVOKE ALL ON FUNCTION public.bfg_post_stock(bigint, bigint, bigint, numeric, text, text, text, text, text, text, numeric, text, text, date, text, boolean, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bfg_post_stock(bigint, bigint, bigint, numeric, text, text, text, text, text, text, numeric, text, text, date, text, boolean, jsonb, text) TO service_role;

COMMIT;
