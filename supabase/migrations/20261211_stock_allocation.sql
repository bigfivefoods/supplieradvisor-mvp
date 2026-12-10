-- Stock allocation: on hand, allocated, short (back-ordered) and available, all from the stock ledger.
--
-- AWAITING APPROVAL. NOT APPLIED. Do not apply this file to the production Supabase project
-- (onkklullmgrdqoertngp) until Craig has approved it and a backup has been taken.
-- Apply AFTER 20261204_bfg_shared_stock_poster.sql and 20261204_bfg_post_stock_generated_qty_available.sql
-- (both already live). Then (separately approved) 20261211_stock_allocation_backfill.sql.
-- Rollback: supabase/rollbacks/20261211_stock_allocation_rollback.sql
--
-- Why (Craig, 10 Dec 2026 13:44 SAST: "build it in so we never have this problem again"): packed orders were treated
-- as shipped, sales never deducted stock, and on-hand drifted from the warehouse. This makes the stock ledger
-- (stock_movements) the ONLY way stock changes, and adds order allocations on top of it.
--
-- Rules
--   * Per product and warehouse: on hand (physical), allocated (= stock_levels.qty_reserved, held for confirmed order
--     lines), short (ordered but not covered by stock: a back-order) and available = on hand - allocated - short.
--     Available CAN be negative: it then says "short by". Shop, quotes, reorder plan and stock desk read available.
--   * Orders are NEVER blocked (Craig, 13:46: "people can order if there is no stock - that's for me to resolve with
--     production etc."). Whatever cannot be allocated is recorded as qty_short on the line and reported.
--   * Physical on hand can never go below zero (existing CHECK stock_levels_qty_on_hand_nonneg + bfg_post_stock), and
--     one order cannot ship another order's allocated stock (CHECK stock_levels_reserved_within_on_hand).
--   * Order confirmed -> allocate; dispatched/collected -> issue on hand and consume the allocation (once per line);
--     cancelled -> release; edited -> re-target; stock received/returned -> oldest short lines are filled first (FIFO);
--     count variance -> approved adjustment with a reason.
--   * stock_movements is append-only. stock_levels must equal the ledger at every COMMIT (deferred constraint trigger),
--     and every open allocation must equal what its reservation key holds in the ledger.
--   * Idempotent in the DB: one allocation row per (profile, source, order ref, line); one dispatch movement per
--     allocation (partial unique index); every reserve/release movement carries a versioned idempotency key.
--   * Concurrency: every allocation function locks the products row FOR UPDATE first (the same lock bfg_post_stock
--     takes), so two orders racing for the last unit are serialised: both are accepted, one allocated, one short.
--
-- No journals are posted. No existing row is changed by this file (the backfill is a separate file).
-- Every function is SECURITY DEFINER, search_path pinned (pg_catalog, public, pg_temp), EXECUTE for service_role only.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────────
-- 0. preflight: the ledger must already explain stock_levels (true on 10 Dec 2026, read-only check)
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE v_bad bigint;
BEGIN
  SELECT count(*) INTO v_bad
    FROM public.stock_levels sl
    LEFT JOIN (
      SELECT profile_id, product_id, warehouse_id, COALESCE(lot_number, '') AS lot,
             sum(quantity) AS q, sum(COALESCE(reserved_delta, 0)) AS r
        FROM public.stock_movements GROUP BY 1, 2, 3, 4
    ) m ON m.profile_id IS NOT DISTINCT FROM sl.profile_id AND m.product_id = sl.product_id
       AND m.warehouse_id IS NOT DISTINCT FROM sl.warehouse_id AND m.lot = COALESCE(sl.lot_number, '')
   WHERE sl.qty_on_hand <> COALESCE(m.q, 0) OR sl.qty_reserved <> COALESCE(m.r, 0);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'stock_allocation preflight failed: % stock_levels rows differ from the stock ledger. Nothing applied.', v_bad;
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. settings
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.stock_allocation_settings (
  profile_id bigint PRIMARY KEY,
  stale_allocation_days integer NOT NULL DEFAULT 14 CHECK (stale_allocation_days BETWEEN 1 AND 365),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.stock_allocation_settings IS
  'Per company: an open allocation older than stale_allocation_days (default 14) raises a stale_allocation alert.';

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. allocations: one row per order line
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.stock_allocations (
  id bigserial PRIMARY KEY,
  profile_id bigint NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('shop_order', 'sales_order', 'manual')),
  source_ref text NOT NULL CHECK (length(btrim(source_ref)) BETWEEN 1 AND 200),
  line_no integer NOT NULL CHECK (line_no >= 0),
  product_id bigint NOT NULL,
  warehouse_id bigint NOT NULL,
  order_number text,
  customer_label text,
  qty_ordered numeric NOT NULL CHECK (qty_ordered >= 0),
  qty_allocated numeric NOT NULL DEFAULT 0 CHECK (qty_allocated >= 0),
  qty_short numeric NOT NULL DEFAULT 0 CHECK (qty_short >= 0),
  qty_dispatched numeric NOT NULL DEFAULT 0 CHECK (qty_dispatched >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dispatched', 'released')),
  version integer NOT NULL DEFAULT 0,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_allocations_line_uq UNIQUE (profile_id, source_type, source_ref, line_no),
  CONSTRAINT stock_allocations_open_balanced CHECK (status <> 'open' OR qty_allocated + qty_short = qty_ordered),
  CONSTRAINT stock_allocations_closed_empty CHECK (status = 'open' OR (qty_allocated = 0 AND qty_short = 0))
);
CREATE INDEX IF NOT EXISTS idx_stock_allocations_open
  ON public.stock_allocations (profile_id, product_id, warehouse_id, confirmed_at, id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_stock_allocations_short
  ON public.stock_allocations (profile_id, product_id, warehouse_id, confirmed_at, id) WHERE status = 'open' AND qty_short > 0;
COMMENT ON TABLE public.stock_allocations IS
  'One row per confirmed order line. qty_allocated mirrors the ledger hold under reservation_key alloc:<id>; qty_short is the back-order. Written only by bfg_stock_* functions.';

-- one dispatch (outbound movement) per allocation, ever
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_alloc_dispatch_once_uq
  ON public.stock_movements (profile_id, reservation_key)
  WHERE reservation_key LIKE 'alloc:%' AND movement_type IN ('issue', 'sale', 'consume', 'transfer_issue', 'transfer_ship');

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. cycle counts: a variance posts only after approval, with a reason
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.stock_count_lines (
  id bigserial PRIMARY KEY,
  profile_id bigint NOT NULL,
  product_id bigint NOT NULL,
  warehouse_id bigint NOT NULL,
  count_ref text,
  counted_qty numeric NOT NULL CHECK (counted_qty >= 0),
  system_qty numeric NOT NULL,
  variance numeric GENERATED ALWAYS AS (counted_qty - system_qty) STORED,
  reason text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  counted_by text NOT NULL,
  counted_at timestamptz NOT NULL DEFAULT now(),
  decided_by text,
  decided_at timestamptz,
  decision_note text,
  self_approved boolean,
  movement_id bigint,
  CONSTRAINT stock_count_lines_decided CHECK (status = 'pending' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_stock_count_lines_pending ON public.stock_count_lines (profile_id, status, counted_at);

-- service role only (API routes check company access first)
ALTER TABLE public.stock_allocation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_count_lines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.stock_allocation_settings, public.stock_allocations, public.stock_count_lines FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.stock_allocation_settings TO service_role;
GRANT SELECT ON TABLE public.stock_allocations, public.stock_count_lines TO service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. ledger guards
-- ─────────────────────────────────────────────────────────────────────────────
-- 4a. stock_movements is append-only. Maintenance needs SET LOCAL bfg.ledger_maintenance = 'on' (owner only, approved).
CREATE OR REPLACE FUNCTION public.bfg__stock_movements_append_only()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF COALESCE(current_setting('bfg.ledger_maintenance', true), '') = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'BFG_LEDGER_APPEND_ONLY',
    DETAIL = jsonb_build_object('op', TG_OP, 'movement_id', OLD.id)::text,
    HINT = 'Post a correcting movement through bfg_post_stock instead.';
END $$;
DROP TRIGGER IF EXISTS stock_movements_append_only ON public.stock_movements;
CREATE TRIGGER stock_movements_append_only BEFORE UPDATE OR DELETE ON public.stock_movements
  FOR EACH ROW EXECUTE FUNCTION public.bfg__stock_movements_append_only();

-- 4b. at COMMIT every touched stock_levels row must equal the ledger (on hand and reserved)
CREATE OR REPLACE FUNCTION public.bfg__stock_level_matches_ledger()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v public.stock_levels; q numeric; r numeric;
BEGIN
  SELECT * INTO v FROM public.stock_levels WHERE id = NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT COALESCE(sum(quantity), 0), COALESCE(sum(COALESCE(reserved_delta, 0)), 0) INTO q, r
    FROM public.stock_movements
   WHERE profile_id IS NOT DISTINCT FROM v.profile_id AND product_id = v.product_id
     AND warehouse_id IS NOT DISTINCT FROM v.warehouse_id AND COALESCE(lot_number, '') = COALESCE(v.lot_number, '');
  IF v.qty_on_hand <> q OR v.qty_reserved <> r THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'BFG_LEDGER_DRIFT',
      DETAIL = jsonb_build_object('level_id', v.id, 'qty_on_hand', v.qty_on_hand, 'ledger_on_hand', q,
                                  'qty_reserved', v.qty_reserved, 'ledger_reserved', r)::text,
      HINT = 'stock_levels may only change through bfg_post_stock.';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS stock_levels_match_ledger ON public.stock_levels;
CREATE CONSTRAINT TRIGGER stock_levels_match_ledger AFTER INSERT OR UPDATE ON public.stock_levels
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.bfg__stock_level_matches_ledger();

-- 4c. at COMMIT every open allocation must equal what its reservation key holds
CREATE OR REPLACE FUNCTION public.bfg__allocation_matches_ledger()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v public.stock_allocations; held numeric;
BEGIN
  SELECT * INTO v FROM public.stock_allocations WHERE id = NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT COALESCE(sum(COALESCE(reserved_delta, 0)), 0) INTO held FROM public.stock_movements
   WHERE profile_id = v.profile_id AND reservation_key = 'alloc:' || v.id;
  IF held <> v.qty_allocated THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'BFG_ALLOCATION_DRIFT',
      DETAIL = jsonb_build_object('allocation_id', v.id, 'qty_allocated', v.qty_allocated, 'ledger_held', held)::text;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS stock_allocations_match_ledger ON public.stock_allocations;
CREATE CONSTRAINT TRIGGER stock_allocations_match_ledger AFTER INSERT OR UPDATE ON public.stock_allocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.bfg__allocation_matches_ledger();

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. internals
-- ─────────────────────────────────────────────────────────────────────────────
-- free = on hand - reserved for one level (caller holds the product lock)
CREATE OR REPLACE FUNCTION public.bfg__stock_free(p_profile_id bigint, p_product_id bigint, p_warehouse_id bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT COALESCE(sum(qty_on_hand - qty_reserved), 0) FROM public.stock_levels
   WHERE profile_id = p_profile_id AND product_id = p_product_id AND warehouse_id = p_warehouse_id AND lot_number IS NULL;
$$;

-- move qty between allocated and the ledger hold for one (locked) allocation row; returns the new row
CREATE OR REPLACE FUNCTION public.bfg__alloc_hold(p_alloc public.stock_allocations, p_qty numeric, p_actor text, p_why text)
RETURNS public.stock_allocations LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v public.stock_allocations := p_alloc;
BEGIN
  IF p_qty = 0 THEN RETURN v; END IF;
  v.version := v.version + 1;
  PERFORM public.bfg_post_stock(
    v.profile_id, v.product_id, v.warehouse_id, abs(p_qty),
    CASE WHEN p_qty > 0 THEN 'reserve' ELSE 'release' END, p_actor,
    CASE WHEN p_qty > 0 THEN 'reserve' ELSE 'release' END,
    NULL, COALESCE(v.order_number, v.source_ref), p_why, NULL, 'stock_allocation', v.id::text, NULL,
    'alloc:' || v.id || ':v' || v.version, false, NULL, 'alloc:' || v.id);
  v.qty_allocated := v.qty_allocated + p_qty;
  RETURN v;
END $$;

-- fill short lines from free stock, oldest confirmation first. Returns the number of units allocated.
CREATE OR REPLACE FUNCTION public.bfg__fill_shortfalls(p_profile_id bigint, p_product_id bigint, p_warehouse_id bigint, p_actor text)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a public.stock_allocations; free numeric; take numeric; total numeric := 0;
BEGIN
  PERFORM 1 FROM public.products WHERE id = p_product_id AND profile_id = p_profile_id FOR UPDATE;
  FOR a IN SELECT * FROM public.stock_allocations
            WHERE profile_id = p_profile_id AND product_id = p_product_id AND warehouse_id = p_warehouse_id
              AND status = 'open' AND qty_short > 0
            ORDER BY confirmed_at, id FOR UPDATE LOOP
    free := public.bfg__stock_free(p_profile_id, p_product_id, p_warehouse_id);
    EXIT WHEN free <= 0;
    take := LEAST(a.qty_short, free);
    a := public.bfg__alloc_hold(a, take, p_actor, 'back-order filled from stock');
    a.qty_short := a.qty_short - take;
    UPDATE public.stock_allocations SET qty_allocated = a.qty_allocated, qty_short = a.qty_short,
           version = a.version, updated_at = clock_timestamp() WHERE id = a.id;
    total := total + take;
  END LOOP;
  RETURN total;
END $$;

-- give back held stock from the NEWEST allocations (they become short) until free >= p_needed_free
CREATE OR REPLACE FUNCTION public.bfg__unallocate_newest(p_profile_id bigint, p_product_id bigint, p_warehouse_id bigint, p_needed_free numeric, p_actor text)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a public.stock_allocations; gap numeric; give numeric; total numeric := 0;
BEGIN
  FOR a IN SELECT * FROM public.stock_allocations
            WHERE profile_id = p_profile_id AND product_id = p_product_id AND warehouse_id = p_warehouse_id
              AND status = 'open' AND qty_allocated > 0
            ORDER BY confirmed_at DESC, id DESC FOR UPDATE LOOP
    gap := p_needed_free - public.bfg__stock_free(p_profile_id, p_product_id, p_warehouse_id);
    EXIT WHEN gap <= 0;
    give := LEAST(a.qty_allocated, gap);
    a := public.bfg__alloc_hold(a, -give, p_actor, 'allocation returned to back-order (stock count lower)');
    a.qty_short := a.qty_short + give;
    UPDATE public.stock_allocations SET qty_allocated = a.qty_allocated, qty_short = a.qty_short,
           version = a.version, updated_at = clock_timestamp() WHERE id = a.id;
    total := total + give;
  END LOOP;
  RETURN total;
END $$;

-- when stock comes in (receipt, return, positive adjustment, transfer in), fill back-orders automatically
CREATE OR REPLACE FUNCTION public.bfg__stock_movement_fill_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.quantity > 0 AND NEW.warehouse_id IS NOT NULL AND NEW.lot_number IS NULL AND EXISTS (
       SELECT 1 FROM public.stock_allocations
        WHERE profile_id = NEW.profile_id AND product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id
          AND status = 'open' AND qty_short > 0) THEN
    PERFORM public.bfg__fill_shortfalls(NEW.profile_id, NEW.product_id, NEW.warehouse_id, 'supplieradvisor:allocation');
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS stock_movements_fill_backorders ON public.stock_movements;
CREATE TRIGGER stock_movements_fill_backorders AFTER INSERT ON public.stock_movements
  FOR EACH ROW EXECUTE FUNCTION public.bfg__stock_movement_fill_trigger();

-- ─────────────────────────────────────────────────────────────────────────────
-- 6. public API (service_role)
-- ─────────────────────────────────────────────────────────────────────────────
-- Allocate (or re-target after an edit) one order line. NEVER blocks: what is not covered becomes qty_short.
-- Idempotent: calling again with the same qty changes nothing. A dispatched or released line is never reopened.
CREATE OR REPLACE FUNCTION public.bfg_stock_allocate_line(
  p_profile_id bigint, p_source_type text, p_source_ref text, p_line_no integer,
  p_product_id bigint, p_warehouse_id bigint, p_qty numeric, p_actor text,
  p_order_number text DEFAULT NULL, p_customer_label text DEFAULT NULL, p_confirmed_at timestamptz DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a public.stock_allocations; v_short_before numeric; cur numeric; need numeric; take numeric; drop_qty numeric;
BEGIN
  IF p_profile_id IS NULL OR p_product_id IS NULL OR p_warehouse_id IS NULL OR p_qty IS NULL OR p_qty < 0
     OR p_line_no IS NULL OR NULLIF(btrim(COALESCE(p_source_ref, '')), '') IS NULL OR NULLIF(btrim(COALESCE(p_actor, '')), '') IS NULL THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'profile, source, line, product, warehouse, qty >= 0 and actor are required'));
  END IF;
  -- serialise with every other post for this product
  PERFORM 1 FROM public.products WHERE id = p_product_id AND profile_id = p_profile_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM public.bfg__raise('BFG_NOT_FOUND', jsonb_build_object('product_id', p_product_id)); END IF;

  INSERT INTO public.stock_allocations (profile_id, source_type, source_ref, line_no, product_id, warehouse_id,
                                        order_number, customer_label, qty_ordered, qty_short, confirmed_at, created_by)
  VALUES (p_profile_id, p_source_type, btrim(p_source_ref), p_line_no, p_product_id, p_warehouse_id,
          p_order_number, p_customer_label, 0, 0, COALESCE(p_confirmed_at, clock_timestamp()), p_actor)
  ON CONFLICT (profile_id, source_type, source_ref, line_no) DO NOTHING;
  SELECT * INTO a FROM public.stock_allocations
   WHERE profile_id = p_profile_id AND source_type = p_source_type AND source_ref = btrim(p_source_ref) AND line_no = p_line_no
   FOR UPDATE;

  IF a.product_id <> p_product_id OR a.warehouse_id <> p_warehouse_id THEN
    PERFORM public.bfg__raise('BFG_IDEMPOTENCY_CONFLICT', jsonb_build_object('allocation_id', a.id,
      'reason', 'line already allocated to another product or warehouse; release it and allocate a new line'));
  END IF;
  IF a.status <> 'open' THEN
    RETURN jsonb_build_object('ok', true, 'allocation_id', a.id, 'status', a.status, 'changed', false,
      'qty_ordered', a.qty_ordered, 'qty_allocated', a.qty_allocated, 'qty_short', a.qty_short, 'short_added', 0);
  END IF;

  -- free stock goes to older back-orders before this line
  PERFORM public.bfg__fill_shortfalls(p_profile_id, p_product_id, p_warehouse_id, p_actor);
  SELECT * INTO a FROM public.stock_allocations WHERE id = a.id FOR UPDATE;
  v_short_before := a.qty_short;
  cur := a.qty_allocated + a.qty_short;

  IF p_qty > cur THEN
    need := p_qty - cur;
    take := LEAST(need, GREATEST(public.bfg__stock_free(p_profile_id, p_product_id, p_warehouse_id), 0));
    a := public.bfg__alloc_hold(a, take, p_actor, 'order confirmed: allocate');
    a.qty_short := a.qty_short + (need - take);
  ELSIF p_qty < cur THEN
    drop_qty := cur - p_qty;
    -- shrink the back-order first, then give back held stock
    IF a.qty_short >= drop_qty THEN
      a.qty_short := a.qty_short - drop_qty;
    ELSE
      drop_qty := drop_qty - a.qty_short;
      a.qty_short := 0;
      a := public.bfg__alloc_hold(a, -drop_qty, p_actor, 'order edited: release');
    END IF;
  END IF;

  UPDATE public.stock_allocations
     SET qty_ordered = p_qty, qty_allocated = a.qty_allocated, qty_short = a.qty_short, version = a.version,
         order_number = COALESCE(p_order_number, order_number), customer_label = COALESCE(p_customer_label, customer_label),
         updated_at = clock_timestamp()
   WHERE id = a.id RETURNING * INTO a;

  -- stock released by an edit goes to older back-orders
  IF p_qty < cur THEN PERFORM public.bfg__fill_shortfalls(p_profile_id, p_product_id, p_warehouse_id, p_actor); END IF;

  RETURN jsonb_build_object('ok', true, 'allocation_id', a.id, 'status', a.status, 'changed', p_qty <> cur,
    'qty_ordered', a.qty_ordered, 'qty_allocated', a.qty_allocated, 'qty_short', a.qty_short,
    'short_added', GREATEST(a.qty_short - v_short_before, 0));
END $$;

-- Cancel: release whatever the line holds; its back-order disappears. Idempotent. A dispatched line is not touched
-- (goods coming back are a 'return' movement).
CREATE OR REPLACE FUNCTION public.bfg_stock_release_line(
  p_profile_id bigint, p_source_type text, p_source_ref text, p_line_no integer, p_actor text, p_reason text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a public.stock_allocations; v_released numeric;
BEGIN
  SELECT * INTO a FROM public.stock_allocations
   WHERE profile_id = p_profile_id AND source_type = p_source_type AND source_ref = btrim(p_source_ref) AND line_no = p_line_no;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', true, 'status', 'none', 'changed', false); END IF;
  PERFORM 1 FROM public.products WHERE id = a.product_id AND profile_id = p_profile_id FOR UPDATE;
  SELECT * INTO a FROM public.stock_allocations WHERE id = a.id FOR UPDATE;
  IF a.status <> 'open' THEN
    RETURN jsonb_build_object('ok', true, 'allocation_id', a.id, 'status', a.status, 'changed', false);
  END IF;
  v_released := a.qty_allocated;
  a := public.bfg__alloc_hold(a, -a.qty_allocated, p_actor, COALESCE(NULLIF(p_reason, ''), 'order cancelled: release'));
  UPDATE public.stock_allocations SET qty_allocated = 0, qty_short = 0, version = a.version, status = 'released',
         closed_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = a.id;
  PERFORM public.bfg__fill_shortfalls(p_profile_id, a.product_id, a.warehouse_id, p_actor);
  RETURN jsonb_build_object('ok', true, 'allocation_id', a.id, 'status', 'released', 'changed', true, 'released', v_released);
END $$;

-- Dispatch / collection: ONE issue movement for the whole line, consuming its allocation. Allocates first if the
-- line was never allocated. Raises BFG_NEGATIVE_STOCK / BFG_INSUFFICIENT_AVAILABLE if the goods are not physically
-- there (or are held for another order): stock that is not there cannot ship. Idempotent per line.
-- p_legacy_issue_key: the PR #357 per-line issue key (shop:<ref>:l<n>:issue). If that movement exists the line is
-- marked dispatched without a second deduction.
CREATE OR REPLACE FUNCTION public.bfg_stock_dispatch_line(
  p_profile_id bigint, p_source_type text, p_source_ref text, p_line_no integer,
  p_product_id bigint, p_warehouse_id bigint, p_qty numeric, p_actor text,
  p_order_number text DEFAULT NULL, p_legacy_issue_key text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a public.stock_allocations; v_mv jsonb; v_legacy bigint;
BEGIN
  PERFORM public.bfg_stock_allocate_line(p_profile_id, p_source_type, p_source_ref, p_line_no, p_product_id,
                                         p_warehouse_id, p_qty, p_actor, p_order_number, NULL, NULL);
  SELECT * INTO a FROM public.stock_allocations
   WHERE profile_id = p_profile_id AND source_type = p_source_type AND source_ref = btrim(p_source_ref) AND line_no = p_line_no
   FOR UPDATE;
  IF a.status = 'dispatched' THEN
    RETURN jsonb_build_object('ok', true, 'allocation_id', a.id, 'status', 'dispatched', 'replay', true);
  END IF;
  IF a.status = 'released' THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('allocation_id', a.id, 'reason', 'line was cancelled'));
  END IF;

  IF NULLIF(btrim(COALESCE(p_legacy_issue_key, '')), '') IS NOT NULL THEN
    SELECT id INTO v_legacy FROM public.stock_movements WHERE profile_id = p_profile_id AND idempotency_key = btrim(p_legacy_issue_key);
  END IF;
  IF v_legacy IS NOT NULL THEN
    a := public.bfg__alloc_hold(a, -a.qty_allocated, p_actor, 'already issued under ' || p_legacy_issue_key);
  ELSE
    v_mv := public.bfg_post_stock(a.profile_id, a.product_id, a.warehouse_id, a.qty_ordered, 'issue', p_actor, 'delta',
      NULL, COALESCE(a.order_number, a.source_ref), 'dispatched / collected', NULL, 'stock_allocation', a.id::text, NULL,
      'alloc:' || a.id || ':dispatch', true, NULL, 'alloc:' || a.id);
    a.qty_allocated := a.qty_allocated + COALESCE((v_mv->>'reserved_delta')::numeric, 0);
    IF a.qty_allocated <> 0 THEN
      a := public.bfg__alloc_hold(a, -a.qty_allocated, p_actor, 'dispatch: release remainder');
    END IF;
  END IF;
  UPDATE public.stock_allocations SET qty_allocated = 0, qty_short = 0, qty_dispatched = qty_ordered, version = a.version,
         status = 'dispatched', closed_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = a.id;
  RETURN jsonb_build_object('ok', true, 'allocation_id', a.id, 'status', 'dispatched', 'replay', false,
    'movement_id', v_mv->>'movement_id', 'legacy_movement_id', v_legacy);
END $$;

-- Cycle count: record a count (system qty snapshotted under the product lock). Nothing posts until approved.
CREATE OR REPLACE FUNCTION public.bfg_stock_count_submit(
  p_profile_id bigint, p_product_id bigint, p_warehouse_id bigint, p_counted_qty numeric, p_actor text,
  p_reason text DEFAULT NULL, p_count_ref text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_sys numeric; v_id bigint;
BEGIN
  IF p_counted_qty IS NULL OR p_counted_qty < 0 OR NULLIF(btrim(COALESCE(p_actor, '')), '') IS NULL THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'counted qty >= 0 and actor are required'));
  END IF;
  PERFORM 1 FROM public.products WHERE id = p_product_id AND profile_id = p_profile_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM public.bfg__raise('BFG_NOT_FOUND', jsonb_build_object('product_id', p_product_id)); END IF;
  SELECT COALESCE(sum(qty_on_hand), 0) INTO v_sys FROM public.stock_levels
   WHERE profile_id = p_profile_id AND product_id = p_product_id AND warehouse_id = p_warehouse_id AND lot_number IS NULL;
  INSERT INTO public.stock_count_lines (profile_id, product_id, warehouse_id, count_ref, counted_qty, system_qty, reason, counted_by)
  VALUES (p_profile_id, p_product_id, p_warehouse_id, p_count_ref, p_counted_qty, v_sys, NULLIF(btrim(COALESCE(p_reason, '')), ''), p_actor)
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('ok', true, 'count_line_id', v_id, 'system_qty', v_sys, 'variance', p_counted_qty - v_sys);
END $$;

-- Approve or reject a count line. Approval posts the variance as ONE adjustment (idempotency key count:<id>) and needs
-- a reason when the variance is not zero. If the count is below what is allocated, the newest allocations become short.
CREATE OR REPLACE FUNCTION public.bfg_stock_count_decide(
  p_count_line_id bigint, p_approve boolean, p_actor text, p_note text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE c public.stock_count_lines; v_on_hand numeric; v_reserved numeric; v_mv jsonb; v_reason text;
BEGIN
  IF NULLIF(btrim(COALESCE(p_actor, '')), '') IS NULL OR p_approve IS NULL THEN
    PERFORM public.bfg__raise('BFG_INVALID_ARGUMENT', jsonb_build_object('reason', 'actor and decision are required'));
  END IF;
  SELECT * INTO c FROM public.stock_count_lines WHERE id = p_count_line_id;
  IF NOT FOUND THEN PERFORM public.bfg__raise('BFG_NOT_FOUND', jsonb_build_object('count_line_id', p_count_line_id)); END IF;
  PERFORM 1 FROM public.products WHERE id = c.product_id AND profile_id = c.profile_id FOR UPDATE;
  SELECT * INTO c FROM public.stock_count_lines WHERE id = p_count_line_id FOR UPDATE;
  IF c.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', true, 'count_line_id', c.id, 'status', c.status, 'replay', true, 'movement_id', c.movement_id);
  END IF;
  IF NOT p_approve THEN
    UPDATE public.stock_count_lines SET status = 'rejected', decided_by = p_actor, decided_at = clock_timestamp(),
           decision_note = p_note, self_approved = (p_actor = c.counted_by) WHERE id = c.id;
    RETURN jsonb_build_object('ok', true, 'count_line_id', c.id, 'status', 'rejected');
  END IF;
  v_reason := NULLIF(btrim(COALESCE(c.reason, p_note, '')), '');
  IF c.variance <> 0 AND v_reason IS NULL THEN
    PERFORM public.bfg__raise('BFG_VARIANCE_REASON_REQUIRED', jsonb_build_object('count_line_id', c.id, 'variance', c.variance));
  END IF;
  IF c.variance <> 0 THEN
    SELECT COALESCE(sum(qty_on_hand), 0), COALESCE(sum(qty_reserved), 0) INTO v_on_hand, v_reserved FROM public.stock_levels
     WHERE profile_id = c.profile_id AND product_id = c.product_id AND warehouse_id = c.warehouse_id AND lot_number IS NULL;
    IF c.variance < 0 AND v_on_hand + c.variance < v_reserved THEN
      PERFORM public.bfg__unallocate_newest(c.profile_id, c.product_id, c.warehouse_id, -c.variance, p_actor);
    END IF;
    v_mv := public.bfg_post_stock(c.profile_id, c.product_id, c.warehouse_id, c.variance, 'adjustment', p_actor, 'delta',
      NULL, COALESCE(c.count_ref, 'count ' || c.id), left('count variance: ' || v_reason, 500), NULL, 'stock_count_line', c.id::text,
      NULL, 'count:' || c.id, false, NULL, NULL);
  END IF;
  UPDATE public.stock_count_lines SET status = 'approved', decided_by = p_actor, decided_at = clock_timestamp(),
         decision_note = p_note, self_approved = (p_actor = c.counted_by),
         movement_id = (v_mv->>'movement_id')::bigint WHERE id = c.id;
  RETURN jsonb_build_object('ok', true, 'count_line_id', c.id, 'status', 'approved', 'variance', c.variance,
    'movement_id', v_mv->>'movement_id', 'self_approved', p_actor = c.counted_by);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 7. read models
-- ─────────────────────────────────────────────────────────────────────────────
-- per product and warehouse. available may be negative (= short by).
CREATE OR REPLACE VIEW public.stock_availability WITH (security_invoker = true) AS
SELECT sl.profile_id, sl.product_id, sl.warehouse_id,
       sum(sl.qty_on_hand) AS qty_on_hand,
       sum(sl.qty_reserved) AS qty_allocated,
       COALESCE(max(s.short), 0) AS qty_short,
       sum(sl.qty_on_hand) - sum(sl.qty_reserved) - COALESCE(max(s.short), 0) AS qty_available
  FROM public.stock_levels sl
  LEFT JOIN (SELECT profile_id, product_id, warehouse_id, sum(qty_short) AS short
               FROM public.stock_allocations WHERE status = 'open' GROUP BY 1, 2, 3) s
    ON s.profile_id = sl.profile_id AND s.product_id = sl.product_id AND s.warehouse_id = sl.warehouse_id
 WHERE sl.warehouse_id IS NOT NULL
 GROUP BY sl.profile_id, sl.product_id, sl.warehouse_id;

-- per product (all warehouses): what the shop, quotes, reorder plan and stock desk use.
-- reorder_demand = short (back-orders are demand) + max(reorder_level - available, 0) is left to the planner.
CREATE OR REPLACE VIEW public.product_availability WITH (security_invoker = true) AS
SELECT p.profile_id, p.id AS product_id, p.name, p.sku,
       COALESCE(sum(a.qty_on_hand), 0) AS qty_on_hand,
       COALESCE(sum(a.qty_allocated), 0) AS qty_allocated,
       COALESCE(sum(a.qty_short), 0) AS qty_short,
       COALESCE(sum(a.qty_available), 0) AS qty_available,
       GREATEST(-COALESCE(sum(a.qty_available), 0), 0) AS short_by
  FROM public.products p
  LEFT JOIN public.stock_availability a ON a.profile_id = p.profile_id AND a.product_id = p.id
 GROUP BY p.profile_id, p.id, p.name, p.sku;

REVOKE ALL ON public.stock_availability, public.product_availability FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.stock_availability, public.product_availability TO service_role;

-- Alerts: negative on hand, short lines, ledger drift (levels, allocations, product roll-up), stale allocations.
CREATE OR REPLACE FUNCTION public.bfg_stock_alerts(p_profile_id bigint)
RETURNS TABLE (kind text, product_id bigint, warehouse_id bigint, ref text, qty numeric, detail jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH cfg AS (
    SELECT COALESCE((SELECT stale_allocation_days FROM public.stock_allocation_settings WHERE profile_id = p_profile_id), 14) AS days
  ), led AS (
    SELECT product_id, warehouse_id, COALESCE(lot_number, '') lot, sum(quantity) q, sum(COALESCE(reserved_delta, 0)) r
      FROM public.stock_movements WHERE profile_id = p_profile_id GROUP BY 1, 2, 3
  )
  SELECT 'negative_on_hand', sl.product_id, sl.warehouse_id, NULL::text, sl.qty_on_hand, '{}'::jsonb
    FROM public.stock_levels sl WHERE sl.profile_id = p_profile_id AND sl.qty_on_hand < 0
  UNION ALL
  SELECT 'short', a.product_id, a.warehouse_id, COALESCE(a.order_number, a.source_ref), a.qty_short,
         jsonb_build_object('allocation_id', a.id, 'customer', a.customer_label, 'qty_ordered', a.qty_ordered,
                            'qty_allocated', a.qty_allocated, 'confirmed_at', a.confirmed_at, 'line_no', a.line_no)
    FROM public.stock_allocations a WHERE a.profile_id = p_profile_id AND a.status = 'open' AND a.qty_short > 0
  UNION ALL
  SELECT 'drift_level', sl.product_id, sl.warehouse_id, sl.id::text, sl.qty_on_hand - COALESCE(l.q, 0),
         jsonb_build_object('qty_on_hand', sl.qty_on_hand, 'ledger_on_hand', COALESCE(l.q, 0),
                            'qty_reserved', sl.qty_reserved, 'ledger_reserved', COALESCE(l.r, 0))
    FROM public.stock_levels sl
    LEFT JOIN led l ON l.product_id = sl.product_id AND l.warehouse_id IS NOT DISTINCT FROM sl.warehouse_id AND l.lot = COALESCE(sl.lot_number, '')
   WHERE sl.profile_id = p_profile_id AND (sl.qty_on_hand <> COALESCE(l.q, 0) OR sl.qty_reserved <> COALESCE(l.r, 0))
  UNION ALL
  SELECT 'drift_allocation', a.product_id, a.warehouse_id, COALESCE(a.order_number, a.source_ref), a.qty_allocated - COALESCE(h.held, 0),
         jsonb_build_object('allocation_id', a.id, 'qty_allocated', a.qty_allocated, 'ledger_held', COALESCE(h.held, 0))
    FROM public.stock_allocations a
    LEFT JOIN (SELECT reservation_key, sum(COALESCE(reserved_delta, 0)) held FROM public.stock_movements
                WHERE profile_id = p_profile_id AND reservation_key LIKE 'alloc:%' GROUP BY 1) h ON h.reservation_key = 'alloc:' || a.id
   WHERE a.profile_id = p_profile_id AND a.qty_allocated <> COALESCE(h.held, 0)
  UNION ALL
  SELECT 'drift_product_total', p.id, NULL::bigint, NULL, COALESCE(p.qty_on_hand, 0) - COALESCE(t.q, 0),
         jsonb_build_object('products_qty_on_hand', p.qty_on_hand, 'levels_total', COALESCE(t.q, 0))
    FROM public.products p
    LEFT JOIN (SELECT product_id, sum(qty_on_hand) q FROM public.stock_levels WHERE profile_id = p_profile_id GROUP BY 1) t ON t.product_id = p.id
   WHERE p.profile_id = p_profile_id AND COALESCE(p.qty_on_hand, 0) <> COALESCE(t.q, 0)
     AND EXISTS (SELECT 1 FROM public.stock_levels x WHERE x.profile_id = p_profile_id AND x.product_id = p.id)
  UNION ALL
  SELECT 'stale_allocation', a.product_id, a.warehouse_id, COALESCE(a.order_number, a.source_ref), a.qty_allocated + a.qty_short,
         jsonb_build_object('allocation_id', a.id, 'customer', a.customer_label, 'confirmed_at', a.confirmed_at,
                            'days_open', floor(extract(epoch FROM (now() - a.confirmed_at)) / 86400), 'threshold_days', cfg.days)
    FROM public.stock_allocations a, cfg
   WHERE a.profile_id = p_profile_id AND a.status = 'open' AND a.confirmed_at < now() - make_interval(days => cfg.days);
$$;

-- Monthly reconciliation of the stock ledger value to GL 1140 (report only, posts nothing).
-- Units at month end come from the ledger; value uses each product's current cost_price.
CREATE OR REPLACE FUNCTION public.bfg_stock_gl_reconciliation(p_profile_id bigint, p_month date, p_gl_code text DEFAULT '1140')
RETURNS TABLE (month_end date, product_id bigint, product_name text, units numeric, unit_cost numeric, ledger_value numeric,
               gl_balance numeric, difference numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH me AS (SELECT (date_trunc('month', p_month) + interval '1 month - 1 day')::date AS d),
  u AS (
    SELECT m.product_id, sum(m.quantity) AS units FROM public.stock_movements m, me
     WHERE m.profile_id = p_profile_id AND (m.created_at AT TIME ZONE 'Africa/Johannesburg')::date <= me.d GROUP BY 1
  ),
  lines AS (
    SELECT me.d, u.product_id, p.name, u.units, COALESCE(p.cost_price, 0) AS cost, round(u.units * COALESCE(p.cost_price, 0), 2) AS val
      FROM u JOIN public.products p ON p.id = u.product_id, me WHERE u.units <> 0
  ),
  gl AS (
    SELECT COALESCE(sum(COALESCE(jl.debit, 0) - COALESCE(jl.credit, 0)), 0) AS bal
      FROM public.journal_lines jl
      JOIN public.journal_entries je ON je.id = jl.journal_entry_id
      JOIN public.chart_of_accounts ca ON ca.id = jl.account_id, me
     WHERE je.profile_id = p_profile_id AND ca.code = p_gl_code AND je.status = 'posted' AND je.entry_date <= me.d
  )
  SELECT d, product_id, name, units, cost, val, NULL::numeric, NULL::numeric FROM lines
  UNION ALL
  SELECT me.d, NULL, 'TOTAL', COALESCE((SELECT sum(units) FROM lines), 0), NULL, COALESCE((SELECT sum(val) FROM lines), 0),
         gl.bal, COALESCE((SELECT sum(val) FROM lines), 0) - gl.bal
    FROM me, gl;
$$;

-- grants
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.bfg__stock_free(bigint,bigint,bigint)',
    'public.bfg__alloc_hold(public.stock_allocations,numeric,text,text)',
    'public.bfg__fill_shortfalls(bigint,bigint,bigint,text)',
    'public.bfg__unallocate_newest(bigint,bigint,bigint,numeric,text)',
    'public.bfg__stock_movement_fill_trigger()',
    'public.bfg__stock_movements_append_only()',
    'public.bfg__stock_level_matches_ledger()',
    'public.bfg__allocation_matches_ledger()',
    'public.bfg_stock_allocate_line(bigint,text,text,integer,bigint,bigint,numeric,text,text,text,timestamptz)',
    'public.bfg_stock_release_line(bigint,text,text,integer,text,text)',
    'public.bfg_stock_dispatch_line(bigint,text,text,integer,bigint,bigint,numeric,text,text,text)',
    'public.bfg_stock_count_submit(bigint,bigint,bigint,numeric,text,text,text)',
    'public.bfg_stock_count_decide(bigint,boolean,text,text)',
    'public.bfg_stock_alerts(bigint)',
    'public.bfg_stock_gl_reconciliation(bigint,date,text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    IF f LIKE 'public.bfg\_stock\_%' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
    END IF;
  END LOOP;
END $$;

COMMIT;
