-- Shared stock poster + PO goods receipts (SupplierAdvisor® + bigfivegroup.africa portal).
--
-- AWAITING APPROVAL. NOT APPLIED. Do not apply this file to the production
-- Supabase project (onkklullmgrdqoertngp) until Craig has approved it and a
-- backup has been taken. It is the ONE canonical migration for the shared
-- stock engine: the leadership portal builds against these signatures.
--
-- Rollout: (1) apply this file, (2) deploy SupplierAdvisor®, (3) the portal
-- switches its writes to these functions.
--
-- What it does
--   0. Preflight: aborts (nothing applied) if stock_levels has duplicates at
--      the new key, negative on-hand/reserved, or reserved > on-hand.
--   1. stock_movements: + idempotency_key, + reserved_delta, + reservation_key
--      (nullable, additive).
--   2. stock_levels: unique key (profile, product, coalesce(warehouse,0),
--      coalesce(lot,'')) and CHECKs on_hand >= 0, reserved >= 0,
--      reserved <= on_hand (NOT VALID, then VALIDATE). Existing rows are not
--      modified, including the NULL-warehouse row id=1.
--   3. public.bfg_post_stock(...)      one atomic post (delta / absolute / reserve / release)
--   4. public.bfg_transfer_stock(...)  two-leg warehouse transfer in one transaction
--   5. public.po_receipts / public.po_receipt_lines (goods received notes)
--   6. public.bfg_receive_po(...)      atomic receipt: lines + stock + PO totals/status
--   7. public.bfg_close_po_short(...)  close-short action
--   8. public.bfg_po_journal_timing()  'accept' for POs that exist when this is
--      applied (unchanged behaviour), 'receipt' for POs created afterwards
--   9. journal_entries: partial unique (profile_id, source, source_id) WHERE
--      source = 'po_receipt' so a receipt's 1140 journal can never post twice.
--
-- No journals are posted by SQL. No existing row, journal or PO is changed.
-- Every function is SECURITY DEFINER with a pinned search_path
-- (pg_catalog, public, pg_temp) and is executable by service_role only.
-- products.qty_on_hand needs no one-off resync: on 4 Dec 2026 it matched the
-- sum of stock_levels for every profile 102 product (read-only check).
--
-- Errors are raised with errcode P0001 and MESSAGE = one of:
--   BFG_INVALID_ARGUMENT, BFG_INVALID_MOVEMENT_TYPE, BFG_NOT_FOUND,
--   BFG_NEGATIVE_STOCK, BFG_INSUFFICIENT_AVAILABLE, BFG_RESERVED_NEGATIVE,
--   BFG_IDEMPOTENCY_CONFLICT, BFG_LOT_REQUIRED, BFG_PO_NOT_FOUND,
--   BFG_PO_NOT_RECEIVABLE, BFG_PO_LINE_INVALID, BFG_VARIANCE_REASON_REQUIRED
-- DETAIL carries a JSON object with the numbers.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────────
-- 0. preflight
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_dups bigint;
  v_bad bigint;
BEGIN
  SELECT count(*) INTO v_dups FROM (
    SELECT 1 FROM public.stock_levels
     GROUP BY profile_id, product_id, COALESCE(warehouse_id, 0), COALESCE(lot_number, '')
    HAVING count(*) > 1) d;
  SELECT count(*) INTO v_bad FROM public.stock_levels
   WHERE qty_on_hand < 0 OR COALESCE(qty_reserved, 0) < 0 OR COALESCE(qty_reserved, 0) > qty_on_hand;
  IF v_dups > 0 OR v_bad > 0 THEN
    RAISE EXCEPTION 'bfg_shared_stock_poster preflight failed: % duplicate level groups, % negative/over-reserved rows. Nothing applied.', v_dups, v_bad;
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. stock_movements: idempotency + reservation delta
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.stock_movements ADD COLUMN IF NOT EXISTS idempotency_key text;
ALTER TABLE public.stock_movements ADD COLUMN IF NOT EXISTS reserved_delta numeric;
COMMENT ON COLUMN public.stock_movements.idempotency_key IS
  'Caller key; a repeat bfg_post_stock call with the same (profile_id, key) returns the first movement.';
COMMENT ON COLUMN public.stock_movements.reserved_delta IS
  'Change to stock_levels.qty_reserved made by this movement (reserve/release, or an issue/sale that consumed a reservation).';

ALTER TABLE public.stock_movements ADD COLUMN IF NOT EXISTS reservation_key text;
COMMENT ON COLUMN public.stock_movements.reservation_key IS
  'Names the reservation (e.g. one website order line). release / sale with this key can only consume what reserve movements with the same key hold.';
CREATE INDEX IF NOT EXISTS idx_stock_movements_reservation_key
  ON public.stock_movements (profile_id, product_id, reservation_key)
  WHERE reservation_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_profile_idempotency_uq
  ON public.stock_movements (profile_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stock_movements_reference
  ON public.stock_movements (profile_id, reference_type, reference_id);

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. stock_levels: one row per (profile, product, warehouse, lot); no negatives
-- ─────────────────────────────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS stock_levels_profile_product_wh_lot_uq
  ON public.stock_levels (
    profile_id,
    product_id,
    (COALESCE(warehouse_id, 0)),
    (COALESCE(lot_number, ''))
  );

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_levels_qty_on_hand_nonneg') THEN
    ALTER TABLE public.stock_levels
      ADD CONSTRAINT stock_levels_qty_on_hand_nonneg CHECK (qty_on_hand >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_levels_qty_reserved_nonneg') THEN
    ALTER TABLE public.stock_levels
      ADD CONSTRAINT stock_levels_qty_reserved_nonneg CHECK (qty_reserved >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_levels_reserved_within_on_hand') THEN
    ALTER TABLE public.stock_levels
      ADD CONSTRAINT stock_levels_reserved_within_on_hand CHECK (qty_reserved <= qty_on_hand) NOT VALID;
  END IF;
END $$;

ALTER TABLE public.stock_levels VALIDATE CONSTRAINT stock_levels_qty_on_hand_nonneg;
ALTER TABLE public.stock_levels VALIDATE CONSTRAINT stock_levels_qty_reserved_nonneg;
ALTER TABLE public.stock_levels VALIDATE CONSTRAINT stock_levels_reserved_within_on_hand;

-- ─────────────────────────────────────────────────────────────────────────────
-- helpers
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.bfg__raise(p_code text, p_detail jsonb DEFAULT '{}'::jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = p_code, DETAIL = COALESCE(p_detail, '{}'::jsonb)::text;
END;
$$;

CREATE OR REPLACE FUNCTION public.bfg__try_numeric(p text)
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p IS NULL OR btrim(p) = '' THEN RETURN NULL; END IF;
  RETURN btrim(p)::numeric;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. bfg_post_stock
-- ─────────────────────────────────────────────────────────────────────────────
-- p_mode:
--   'delta'    p_qty is the movement. Outbound types (issue, sale, consume,
--              transfer_issue, transfer_ship) always reduce on-hand, inbound
--              types (receive, return, produce, transfer_receive) always add;
--              adjustment / count / transfer / transfer_cancel use the sign given.
--   'absolute' p_qty is the counted on-hand (types count | adjustment). The
--              delta is computed under the row lock.
--   'reserve'  p_qty > 0 moves into qty_reserved (type 'reserve'). On-hand unchanged.
--   'release'  p_qty > 0 moves out of qty_reserved (type 'release'). On-hand unchanged.
-- p_release_reserved (outbound only): consume up to |delta| of the reservation
--   in the same post, so issuing/selling an approved order leaves no phantom hold.
-- p_movement_meta (optional jsonb keys): from_warehouse_id, to_warehouse_id,
--   container_id, serial_number, gtin14, scan_raw, manufactured_date, batch_number.
-- p_reservation_key: names a reservation (e.g. 'bfg-order-item:<uuid>').
--   reserve  → the hold is recorded under the key;
--   release  → frees only what that key still holds (0 if it never reserved:
--              a no-op, so it cannot free another order's hold);
--   outbound → consumes up to |qty| of that key's hold (implies p_release_reserved).
-- Limits: |p_qty| <= 1 000 000 000, p_reason <= 500 chars, lot <= 120 chars.
-- The warehouse must belong to the profile, be active, and allow stock.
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
  INSERT INTO public.stock_levels (profile_id, product_id, warehouse_id, lot_number, qty_on_hand, qty_reserved, qty_available, expiry_date, updated_at)
  VALUES (p_profile_id, p_product_id, p_warehouse_id, v_lot, 0, 0, 0, p_expiry_date, v_now)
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
         qty_available = v_next_on_hand - v_next_reserved,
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

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. bfg_transfer_stock: both legs in one transaction
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.bfg_transfer_stock(
  p_profile_id bigint,
  p_product_id bigint,
  p_from_warehouse_id bigint,
  p_to_warehouse_id bigint,
  p_qty numeric,
  p_actor text,
  p_lot_number text DEFAULT NULL,
  p_reference text DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_unit_cost numeric DEFAULT NULL,
  p_reference_type text DEFAULT 'stock_transfer',
  p_reference_id text DEFAULT NULL,
  p_expiry_date date DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_release_reserved boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_key text := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_meta jsonb;
  v_out jsonb;
  v_in jsonb;
BEGIN
  IF p_from_warehouse_id IS NULL OR p_to_warehouse_id IS NULL OR p_from_warehouse_id = p_to_warehouse_id THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'from and to warehouses are required and must differ'));
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'transfer qty must be positive'));
  END IF;
  v_meta := jsonb_build_object('from_warehouse_id', p_from_warehouse_id, 'to_warehouse_id', p_to_warehouse_id);

  v_out := public.bfg_post_stock(
    p_profile_id => p_profile_id, p_product_id => p_product_id, p_warehouse_id => p_from_warehouse_id,
    p_qty => p_qty, p_movement_type => 'transfer_issue', p_actor => p_actor,
    p_lot_number => p_lot_number, p_reference => p_reference, p_reason => p_reason,
    p_unit_cost => p_unit_cost, p_reference_type => p_reference_type, p_reference_id => p_reference_id,
    p_idempotency_key => CASE WHEN v_key IS NULL THEN NULL ELSE v_key || ':issue' END,
    p_release_reserved => p_release_reserved, p_movement_meta => v_meta);

  v_in := public.bfg_post_stock(
    p_profile_id => p_profile_id, p_product_id => p_product_id, p_warehouse_id => p_to_warehouse_id,
    p_qty => p_qty, p_movement_type => 'transfer_receive', p_actor => p_actor,
    p_lot_number => p_lot_number, p_reference => p_reference, p_reason => p_reason,
    p_unit_cost => p_unit_cost, p_reference_type => p_reference_type, p_reference_id => p_reference_id,
    p_expiry_date => p_expiry_date,
    p_idempotency_key => CASE WHEN v_key IS NULL THEN NULL ELSE v_key || ':receive' END,
    p_movement_meta => v_meta);

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent_replay', COALESCE((v_out->>'idempotent_replay')::boolean, false) AND COALESCE((v_in->>'idempotent_replay')::boolean, false),
    'issue_movement_id', (v_out->>'movement_id')::bigint,
    'receive_movement_id', (v_in->>'movement_id')::bigint,
    'from', v_out,
    'to', v_in
  );
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. PO goods receipts
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.po_receipts (
  id bigserial PRIMARY KEY,
  profile_id bigint NOT NULL REFERENCES public.profiles(id),
  po_id bigint NOT NULL REFERENCES public.purchase_orders(id),
  receipt_ref text NOT NULL,
  warehouse_id bigint NOT NULL REFERENCES public.warehouses(id),
  received_at timestamptz NOT NULL DEFAULT now(),
  received_by text NOT NULL,
  notes text,
  idempotency_key text,
  source text NOT NULL DEFAULT 'supplieradvisor',
  journal_timing text NOT NULL CHECK (journal_timing IN ('accept', 'receipt')),
  journal_status text NOT NULL DEFAULT 'not_required'
    CHECK (journal_status IN ('not_required', 'pending', 'posted')),
  journal_entry_id bigint REFERENCES public.journal_entries(id),
  total_qty numeric NOT NULL DEFAULT 0,
  total_cost numeric NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT po_receipts_po_ref_uq UNIQUE (po_id, receipt_ref)
);
COMMENT ON TABLE public.po_receipts IS
  'Goods received notes against purchase_orders. Written only by bfg_receive_po(). journal_status=pending means the receipt-time 1140/AP journal is still owed.';

CREATE UNIQUE INDEX IF NOT EXISTS po_receipts_profile_idempotency_uq
  ON public.po_receipts (profile_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_po_receipts_po ON public.po_receipts (po_id, received_at);
CREATE INDEX IF NOT EXISTS idx_po_receipts_journal_pending
  ON public.po_receipts (profile_id) WHERE journal_status = 'pending';

CREATE TABLE IF NOT EXISTS public.po_receipt_lines (
  id bigserial PRIMARY KEY,
  receipt_id bigint NOT NULL REFERENCES public.po_receipts(id),
  profile_id bigint NOT NULL,
  po_id bigint NOT NULL REFERENCES public.purchase_orders(id),
  line_index integer NOT NULL CHECK (line_index >= 0),
  product_id bigint NOT NULL REFERENCES public.products(id),
  item_name text,
  ordered_qty numeric NOT NULL,
  prior_received_qty numeric NOT NULL DEFAULT 0,
  received_qty numeric NOT NULL CHECK (received_qty >= 0),
  variance_qty numeric NOT NULL DEFAULT 0,
  variance_reason text,
  lot_number text,
  production_date date,
  expiry_date date,
  unit_cost numeric NOT NULL DEFAULT 0,
  line_cost numeric NOT NULL DEFAULT 0,
  stock_movement_id bigint REFERENCES public.stock_movements(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON COLUMN public.po_receipt_lines.variance_qty IS
  'received_qty minus the qty still open on the line before this receipt (negative = short, positive = over).';

CREATE UNIQUE INDEX IF NOT EXISTS po_receipt_lines_receipt_line_lot_uq
  ON public.po_receipt_lines (receipt_id, line_index, (COALESCE(lot_number, '')));
CREATE INDEX IF NOT EXISTS idx_po_receipt_lines_po_line ON public.po_receipt_lines (po_id, line_index);

-- Same RLS pattern as purchase_orders / journal_entries: the apps use the
-- service role behind their own company checks; anon and authenticated see nothing.
ALTER TABLE public.po_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.po_receipt_lines ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sa_deny_anon ON public.po_receipts;
DROP POLICY IF EXISTS sa_deny_authenticated ON public.po_receipts;
CREATE POLICY sa_deny_anon ON public.po_receipts FOR ALL TO anon USING (false) WITH CHECK (false);
CREATE POLICY sa_deny_authenticated ON public.po_receipts FOR ALL TO authenticated USING (false) WITH CHECK (false);
DROP POLICY IF EXISTS sa_deny_anon ON public.po_receipt_lines;
DROP POLICY IF EXISTS sa_deny_authenticated ON public.po_receipt_lines;
CREATE POLICY sa_deny_anon ON public.po_receipt_lines FOR ALL TO anon USING (false) WITH CHECK (false);
CREATE POLICY sa_deny_authenticated ON public.po_receipt_lines FOR ALL TO authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.po_receipts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.po_receipt_lines FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.po_receipts TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.po_receipt_lines TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.po_receipts_id_seq TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.po_receipt_lines_id_seq TO service_role;

-- One receipt-time 1140/AP journal per receipt, ever.
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_po_receipt_source_uq
  ON public.journal_entries (profile_id, source, source_id)
  WHERE source = 'po_receipt';

-- ─────────────────────────────────────────────────────────────────────────────
-- 8. Journal timing: POs that exist when this migration runs keep the
--    accept-time journal; POs created afterwards (by either app) book 1140 on
--    goods received. The cut-off is the highest purchase_orders.id at apply time.
-- ─────────────────────────────────────────────────────────────────────────────
-- Created once: re-running this file never moves the cut-off (that would
-- silently turn new POs back into accept-time POs).
DO $do$
DECLARE
  v_cutoff bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'bfg_po_journal_timing'
             AND pronamespace = 'public'::regnamespace) THEN
    RAISE NOTICE 'bfg_po_journal_timing already exists; cut-off unchanged';
    RETURN;
  END IF;
  SELECT COALESCE(max(id), 0) INTO v_cutoff FROM public.purchase_orders;
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION public.bfg_po_journal_timing(p_po_id bigint)
    RETURNS text
    LANGUAGE sql
    IMMUTABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, public, pg_temp
    AS $body$ SELECT CASE WHEN p_po_id > %s THEN 'receipt' ELSE 'accept' END $body$
  $f$, v_cutoff);
  EXECUTE format(
    'COMMENT ON FUNCTION public.bfg_po_journal_timing(bigint) IS %L',
    'Legacy cut-off purchase_orders.id = ' || v_cutoff ||
    ' (captured when 20261204_bfg_shared_stock_poster was applied). <= cut-off: 1140 on accept (unchanged). > cut-off: 1140 per goods receipt.');
  RAISE NOTICE 'bfg_po_journal_timing legacy cut-off = %', v_cutoff;
END
$do$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 6. bfg_receive_po
-- ─────────────────────────────────────────────────────────────────────────────
-- p_lines: [{ "line_index": 0, "received_qty": 480, "product_id": 2?,
--             "lot_number": "L123"?, "production_date": "2026-12-01"?,
--             "expiry_date": "2027-12-01"?, "variance_reason": "..."? }, ...]
-- product_id defaults to items[line_index].product_id and must be the buyer's product.
-- A line may appear more than once with different lots. received_qty may be 0
-- (records a short line) and is never capped at the ordered qty.
CREATE OR REPLACE FUNCTION public.bfg_receive_po(
  p_profile_id bigint,
  p_po_id bigint,
  p_receipt_ref text,
  p_lines jsonb,
  p_actor text,
  p_warehouse_id bigint DEFAULT NULL,
  p_received_at timestamptz DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_source text DEFAULT 'supplieradvisor',
  p_dry_run boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_po public.purchase_orders;
  v_ref text := NULLIF(btrim(COALESCE(p_receipt_ref, '')), '');
  v_key text := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_actor text := NULLIF(btrim(COALESCE(p_actor, '')), '');
  -- 'completed' / 'delivered': the PO desk's OTIFEF step can complete a PO before
  -- the goods receipt is captured; the status is then left as is (receipt_status in metadata).
  v_receivable constant text[] := ARRAY['sent','accepted','funded','invoiced','paid','completed','delivered',
                                        'partially_received','received','over_received'];
  v_status_settable constant text[] := ARRAY['sent','accepted','partially_received','received','over_received'];
  v_existing public.po_receipts;
  v_receipt public.po_receipts;
  v_wh bigint;
  v_items jsonb;
  v_line jsonb;
  v_item jsonb;
  v_idx integer;
  v_qty numeric;
  v_product bigint;
  v_track_lot boolean;
  v_lot text;
  v_ordered numeric;
  v_prior numeric;
  v_open numeric;
  v_unit numeric;
  v_reason text;
  v_line_id bigint;
  v_post jsonb;
  v_timing text;
  v_total_qty numeric := 0;
  v_total_cost numeric := 0;
  v_lines_out jsonb := '[]'::jsonb;
  v_any_under boolean := false;
  v_any_over boolean := false;
  v_any_received boolean := false;
  v_receipt_status text;
  v_by_line jsonb := '{}'::jsonb;
  v_new_status text;
  v_result jsonb;
  v_n integer;
  v_seen_in_batch jsonb := '{}'::jsonb;
BEGIN
  IF p_profile_id IS NULL OR p_po_id IS NULL OR v_ref IS NULL OR v_actor IS NULL THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'profile, po, receipt_ref and actor are required'));
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'p_lines must be a non-empty array'));
  END IF;

  SELECT * INTO v_po FROM public.purchase_orders
    WHERE id = p_po_id AND buyer_profile_id = p_profile_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.bfg__raise('BFG_PO_NOT_FOUND', jsonb_build_object('po_id', p_po_id));
  END IF;

  -- replay: same idempotency key, or same receipt_ref on this PO
  SELECT * INTO v_existing FROM public.po_receipts
    WHERE (v_key IS NOT NULL AND profile_id = p_profile_id AND idempotency_key = v_key)
       OR (po_id = p_po_id AND receipt_ref = v_ref)
    ORDER BY id LIMIT 1;
  IF FOUND THEN
    IF v_existing.po_id <> p_po_id OR v_existing.receipt_ref <> v_ref THEN
      PERFORM public.bfg__raise('BFG_IDEMPOTENCY_CONFLICT', jsonb_build_object('idempotency_key', v_key, 'receipt_id', v_existing.id));
    END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'dry_run', false,
      'receipt_id', v_existing.id,
      'receipt_ref', v_existing.receipt_ref,
      'po_id', v_existing.po_id,
      'po_number', v_po.po_number,
      'warehouse_id', v_existing.warehouse_id,
      'journal_timing', v_existing.journal_timing,
      'journal_status', v_existing.journal_status,
      'journal_entry_id', v_existing.journal_entry_id,
      'total_qty', v_existing.total_qty,
      'total_cost', v_existing.total_cost,
      'po_status', v_po.status,
      'receipt_status', v_po.metadata->>'receipt_status',
      'lines', COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM public.po_receipt_lines l WHERE l.receipt_id = v_existing.id), '[]'::jsonb)
    );
  END IF;

  IF NOT (lower(COALESCE(v_po.status, '')) = ANY (v_receivable)) THEN
    PERFORM public.bfg__raise('BFG_PO_NOT_RECEIVABLE', jsonb_build_object('po_id', p_po_id, 'status', v_po.status));
  END IF;
  IF lower(COALESCE(v_po.order_kind, 'standard')) = 'hub' THEN
    PERFORM public.bfg__raise('BFG_PO_NOT_RECEIVABLE', jsonb_build_object('po_id', p_po_id, 'reason', 'hub (blanket) orders are received through call-offs'));
  END IF;

  v_items := CASE WHEN jsonb_typeof(v_po.items) = 'array' THEN v_po.items ELSE '[]'::jsonb END;
  IF jsonb_array_length(v_items) = 0 THEN
    PERFORM public.bfg__raise('BFG_PO_LINE_INVALID', jsonb_build_object('reason', 'PO has no line items'));
  END IF;

  -- warehouse: chosen, else the supplier's DC (metadata.srm_supplier_id), else default, else first
  v_wh := p_warehouse_id;
  IF v_wh IS NULL AND (v_po.metadata->>'srm_supplier_id') IS NOT NULL THEN
    SELECT id INTO v_wh FROM public.warehouses
      WHERE profile_id = p_profile_id AND metadata->>'srm_supplier_id' = v_po.metadata->>'srm_supplier_id'
      ORDER BY id LIMIT 1;
  END IF;
  IF v_wh IS NULL THEN
    SELECT id INTO v_wh FROM public.warehouses WHERE profile_id = p_profile_id
      ORDER BY is_default DESC NULLS LAST, id LIMIT 1;
  END IF;
  PERFORM 1 FROM public.warehouses WHERE id = v_wh AND profile_id = p_profile_id;
  IF v_wh IS NULL OR NOT FOUND THEN
    PERFORM public.bfg__raise('BFG_NOT_FOUND', jsonb_build_object('warehouse_id', v_wh));
  END IF;

  v_timing := public.bfg_po_journal_timing(p_po_id);

  -- the receipt header first (lines reference it); dry runs roll back below
  BEGIN
    INSERT INTO public.po_receipts (profile_id, po_id, receipt_ref, warehouse_id, received_at, received_by,
                                    notes, idempotency_key, source, journal_timing)
    VALUES (p_profile_id, p_po_id, v_ref, v_wh, COALESCE(p_received_at, now()), v_actor,
            p_notes, v_key, COALESCE(NULLIF(btrim(p_source), ''), 'supplieradvisor'), v_timing)
    RETURNING * INTO v_receipt;

    FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
      v_idx := public.bfg__try_numeric(v_line->>'line_index')::integer;
      IF v_idx IS NULL OR v_idx < 0 OR v_idx >= jsonb_array_length(v_items) THEN
        PERFORM public.bfg__raise('BFG_PO_LINE_INVALID', jsonb_build_object('line_index', v_line->'line_index'));
      END IF;
      v_qty := public.bfg__try_numeric(v_line->>'received_qty');
      IF v_qty IS NULL OR v_qty < 0 THEN
        PERFORM public.bfg__raise('BFG_PO_LINE_INVALID', jsonb_build_object('line_index', v_idx, 'reason', 'received_qty must be zero or more'));
      END IF;
      v_item := v_items->v_idx;
      v_product := COALESCE(public.bfg__try_numeric(v_line->>'product_id'), public.bfg__try_numeric(v_item->>'product_id'))::bigint;
      SELECT COALESCE(track_lot, false) INTO v_track_lot FROM public.products
        WHERE id = v_product AND profile_id = p_profile_id;
      IF NOT FOUND THEN
        PERFORM public.bfg__raise('BFG_NOT_FOUND', jsonb_build_object('line_index', v_idx, 'product_id', v_product));
      END IF;
      v_lot := NULLIF(btrim(COALESCE(v_line->>'lot_number', '')), '');
      IF v_track_lot AND v_lot IS NULL AND v_qty > 0 THEN
        PERFORM public.bfg__raise('BFG_LOT_REQUIRED', jsonb_build_object('line_index', v_idx, 'product_id', v_product));
      END IF;

      v_ordered := COALESCE(public.bfg__try_numeric(v_item->>'quantity'), 0);
      v_unit := COALESCE(public.bfg__try_numeric(v_item->>'unit_price'),
                         public.bfg__try_numeric(v_item->>'unit_cost'),
                         public.bfg__try_numeric(v_item->>'cost_price'), 0);
      SELECT COALESCE(sum(received_qty), 0) INTO v_prior FROM public.po_receipt_lines
        WHERE po_id = p_po_id AND line_index = v_idx;
      v_open := GREATEST(v_ordered - v_prior, 0);
      v_reason := NULLIF(btrim(COALESCE(v_line->>'variance_reason', '')), '');
      IF v_prior + v_qty > v_ordered AND v_reason IS NULL THEN
        PERFORM public.bfg__raise('BFG_VARIANCE_REASON_REQUIRED', jsonb_build_object(
          'line_index', v_idx, 'ordered_qty', v_ordered, 'prior_received_qty', v_prior, 'received_qty', v_qty));
      END IF;

      INSERT INTO public.po_receipt_lines (receipt_id, profile_id, po_id, line_index, product_id, item_name,
        ordered_qty, prior_received_qty, received_qty, variance_qty, variance_reason, lot_number,
        production_date, expiry_date, unit_cost, line_cost)
      VALUES (v_receipt.id, p_profile_id, p_po_id, v_idx, v_product,
        COALESCE(v_item->>'item_name', v_item->>'name'),
        v_ordered, v_prior, v_qty, v_qty - v_open, v_reason, v_lot,
        (NULLIF(v_line->>'production_date', ''))::date, (NULLIF(v_line->>'expiry_date', ''))::date,
        v_unit, round(v_qty * v_unit, 2))
      RETURNING id INTO v_line_id;

      IF v_qty > 0 THEN
        v_post := public.bfg_post_stock(
          p_profile_id => p_profile_id, p_product_id => v_product, p_warehouse_id => v_wh,
          p_qty => v_qty, p_movement_type => 'receive', p_actor => v_actor,
          p_lot_number => v_lot, p_reference => COALESCE(v_po.po_number, 'PO-' || p_po_id),
          p_reason => 'GRN ' || v_ref, p_unit_cost => v_unit,
          p_reference_type => 'purchase_order', p_reference_id => p_po_id::text,
          p_expiry_date => (NULLIF(v_line->>'expiry_date', ''))::date,
          p_idempotency_key => 'po_receipt_line:' || v_line_id,
          p_movement_meta => jsonb_build_object('manufactured_date', NULLIF(v_line->>'production_date', '')));
        UPDATE public.po_receipt_lines SET stock_movement_id = (v_post->>'movement_id')::bigint WHERE id = v_line_id;
      ELSE
        v_post := NULL;
      END IF;

      v_total_qty := v_total_qty + v_qty;
      v_total_cost := v_total_cost + round(v_qty * v_unit, 2);
      v_lines_out := v_lines_out || jsonb_build_object(
        'receipt_line_id', v_line_id, 'line_index', v_idx, 'product_id', v_product,
        'ordered_qty', v_ordered, 'prior_received_qty', v_prior, 'received_qty', v_qty,
        'variance_qty', v_qty - v_open, 'variance_reason', v_reason, 'lot_number', v_lot,
        'production_date', NULLIF(v_line->>'production_date', ''), 'unit_cost', v_unit,
        'line_cost', round(v_qty * v_unit, 2),
        'movement_id', v_post->'movement_id', 'qty_on_hand', v_post->'qty_on_hand');
    END LOOP;

    -- PO totals and receipt status across every line of the PO
    v_n := jsonb_array_length(v_items);
    FOR v_idx IN 0 .. v_n - 1 LOOP
      v_ordered := COALESCE(public.bfg__try_numeric(v_items->v_idx->>'quantity'), 0);
      SELECT COALESCE(sum(received_qty), 0) INTO v_prior FROM public.po_receipt_lines
        WHERE po_id = p_po_id AND line_index = v_idx;
      v_by_line := v_by_line || jsonb_build_object(v_idx::text, jsonb_build_object('ordered', v_ordered, 'received', v_prior));
      IF v_prior > 0 THEN v_any_received := true; END IF;
      IF v_prior < v_ordered THEN v_any_under := true; END IF;
      IF v_prior > v_ordered THEN v_any_over := true; END IF;
    END LOOP;
    v_receipt_status := CASE
      WHEN NOT v_any_received THEN NULL
      WHEN v_any_under THEN 'partially_received'
      WHEN v_any_over THEN 'over_received'
      ELSE 'received' END;
    v_new_status := CASE
      WHEN v_receipt_status IS NOT NULL AND lower(COALESCE(v_po.status, '')) = ANY (v_status_settable) THEN v_receipt_status
      ELSE v_po.status END;

    UPDATE public.po_receipts
       SET total_qty = v_total_qty,
           total_cost = v_total_cost,
           journal_status = CASE WHEN v_timing = 'receipt' AND v_total_cost > 0 THEN 'pending' ELSE 'not_required' END
     WHERE id = v_receipt.id
    RETURNING * INTO v_receipt;

    UPDATE public.purchase_orders
       SET status = v_new_status,
           delivered_quantity = (SELECT COALESCE(sum(received_qty), 0) FROM public.po_receipt_lines WHERE po_id = p_po_id),
           actual_delivery_date = COALESCE(actual_delivery_date, (v_receipt.received_at AT TIME ZONE 'Africa/Johannesburg')::date),
           metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
             'receipt_status', v_receipt_status,
             'received_by_line', v_by_line,
             'last_receipt_id', v_receipt.id,
             'last_receipt_ref', v_ref,
             'last_received_at', v_receipt.received_at,
             'receipt_count', (SELECT count(*) FROM public.po_receipts WHERE po_id = p_po_id),
             'inventory_warehouse_id', v_wh),
           updated_at = now()
     WHERE id = p_po_id;

    v_result := jsonb_build_object(
      'ok', true,
      'idempotent_replay', false,
      'dry_run', p_dry_run,
      'receipt_id', CASE WHEN p_dry_run THEN NULL ELSE v_receipt.id END,
      'receipt_ref', v_ref,
      'po_id', p_po_id,
      'po_number', v_po.po_number,
      'warehouse_id', v_wh,
      'journal_timing', v_timing,
      'journal_status', v_receipt.journal_status,
      'journal_entry_id', NULL,
      'total_qty', v_total_qty,
      'total_cost', v_total_cost,
      'po_status', v_new_status,
      'receipt_status', v_receipt_status,
      'received_by_line', v_by_line,
      'lines', v_lines_out
    );

    IF p_dry_run THEN
      RAISE EXCEPTION USING ERRCODE = 'BFGDR', MESSAGE = 'BFG_DRY_RUN';
    END IF;
  EXCEPTION WHEN SQLSTATE 'BFGDR' THEN
    -- dry run: everything above is rolled back; v_result keeps the plan
    NULL;
  END;

  RETURN v_result;
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 7. bfg_close_po_short
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.bfg_close_po_short(
  p_profile_id bigint,
  p_po_id bigint,
  p_actor text,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_po public.purchase_orders;
  v_items jsonb;
  v_short jsonb := '{}'::jsonb;
  v_ordered numeric;
  v_received numeric;
  v_n integer;
  v_idx integer;
BEGIN
  IF NULLIF(btrim(COALESCE(p_actor, '')), '') IS NULL OR NULLIF(btrim(COALESCE(p_reason, '')), '') IS NULL THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'actor and reason are required'));
  END IF;
  SELECT * INTO v_po FROM public.purchase_orders
    WHERE id = p_po_id AND buyer_profile_id = p_profile_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.bfg__raise('BFG_PO_NOT_FOUND', jsonb_build_object('po_id', p_po_id));
  END IF;
  IF lower(COALESCE(v_po.status, '')) = 'closed_short' THEN
    RETURN jsonb_build_object('ok', true, 'idempotent_replay', true, 'po_id', p_po_id,
      'po_status', v_po.status, 'short_by_line', v_po.metadata->'short_by_line');
  END IF;
  IF lower(COALESCE(v_po.status, '')) NOT IN ('sent', 'accepted', 'partially_received') THEN
    PERFORM public.bfg__raise('BFG_PO_NOT_RECEIVABLE', jsonb_build_object('po_id', p_po_id, 'status', v_po.status,
      'reason', 'close short is allowed from sent, accepted or partially_received'));
  END IF;

  v_items := CASE WHEN jsonb_typeof(v_po.items) = 'array' THEN v_po.items ELSE '[]'::jsonb END;
  v_n := jsonb_array_length(v_items);
  FOR v_idx IN 0 .. v_n - 1 LOOP
    v_ordered := COALESCE(public.bfg__try_numeric(v_items->v_idx->>'quantity'), 0);
    SELECT COALESCE(sum(received_qty), 0) INTO v_received FROM public.po_receipt_lines
      WHERE po_id = p_po_id AND line_index = v_idx;
    v_short := v_short || jsonb_build_object(v_idx::text, jsonb_build_object(
      'ordered', v_ordered, 'received', v_received, 'short', GREATEST(v_ordered - v_received, 0)));
  END LOOP;

  UPDATE public.purchase_orders
     SET status = 'closed_short',
         closed_at = now(),
         metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
           'status_before_close_short', v_po.status,
           'closed_short_at', now(),
           'closed_short_by', p_actor,
           'closed_short_reason', p_reason,
           'short_by_line', v_short),
         updated_at = now()
   WHERE id = p_po_id;

  RETURN jsonb_build_object('ok', true, 'idempotent_replay', false, 'po_id', p_po_id,
    'po_status', 'closed_short', 'short_by_line', v_short);
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- privileges: service_role only
-- ─────────────────────────────────────────────────────────────────────────────
-- internal helpers: no API role (service_role included) may call them directly
REVOKE ALL ON FUNCTION public.bfg__raise(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bfg__try_numeric(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bfg_post_stock(bigint, bigint, bigint, numeric, text, text, text, text, text, text, numeric, text, text, date, text, boolean, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bfg_transfer_stock(bigint, bigint, bigint, bigint, numeric, text, text, text, text, numeric, text, text, date, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bfg_receive_po(bigint, bigint, text, jsonb, text, bigint, timestamptz, text, text, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bfg_close_po_short(bigint, bigint, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bfg_po_journal_timing(bigint) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.bfg_post_stock(bigint, bigint, bigint, numeric, text, text, text, text, text, text, numeric, text, text, date, text, boolean, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.bfg_transfer_stock(bigint, bigint, bigint, bigint, numeric, text, text, text, text, numeric, text, text, date, text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.bfg_receive_po(bigint, bigint, text, jsonb, text, bigint, timestamptz, text, text, text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.bfg_close_po_short(bigint, bigint, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.bfg_po_journal_timing(bigint) TO service_role;

COMMIT;
