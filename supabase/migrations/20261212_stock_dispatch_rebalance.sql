-- Dispatch a line whose goods physically left even though EARLIER orders hold the stock (FILE ONLY, not applied).
--
-- Problem (production, 10 Dec 2026): Colleen Hodge SO-20261209-XH02 shipped 100 OnePot Chicken. Chicken on hand 450 was
-- fully held: With Regards 2, Palm 25, Bellas/Feed More 350, Colleen 73 (Colleen short 27, because she confirmed last).
-- bfg_stock_dispatch_line issues 100 and releases only Colleen's own 73 hold, so reserved would be 377 > on hand 350 and
-- bfg_post_stock refuses with BFG_INSUFFICIENT_AVAILABLE. The goods did leave, so the holds of the orders still waiting
-- must give way: the newest waiting order becomes short.
--
-- Fix: before the issue, work out how much the OTHER open allocations would hold above the on hand left after the
-- issue, and turn that much of the newest OTHER open allocations into short (their holds are released, their orders
-- stay open as back-orders). Oldest orders keep their stock. If on hand itself is below the quantity to ship, nothing
-- changes: the dispatch is still refused with BFG_NEGATIVE_STOCK (on hand never below zero).
--
-- Changes the bfg_stock_dispatch_line function only. No tables, columns, policies or data.

CREATE OR REPLACE FUNCTION public.bfg__unallocate_newest_except(
  p_profile_id bigint, p_product_id bigint, p_warehouse_id bigint, p_qty numeric, p_except_id bigint, p_actor text
) RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a public.stock_allocations; give numeric; left_to_free numeric := p_qty; total numeric := 0;
BEGIN
  FOR a IN SELECT * FROM public.stock_allocations
            WHERE profile_id = p_profile_id AND product_id = p_product_id AND warehouse_id = p_warehouse_id
              AND status = 'open' AND qty_allocated > 0 AND id <> p_except_id
            ORDER BY confirmed_at DESC, id DESC FOR UPDATE LOOP
    EXIT WHEN left_to_free <= 0;
    give := LEAST(a.qty_allocated, left_to_free);
    a := public.bfg__alloc_hold(a, -give, p_actor, 'allocation returned to back-order (stock shipped to another order)');
    a.qty_short := a.qty_short + give;
    UPDATE public.stock_allocations SET qty_allocated = a.qty_allocated, qty_short = a.qty_short,
           version = a.version, updated_at = clock_timestamp() WHERE id = a.id;
    left_to_free := left_to_free - give;
    total := total + give;
  END LOOP;
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION public.bfg__unallocate_newest_except(bigint, bigint, bigint, numeric, bigint, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.bfg_stock_dispatch_line(
  p_profile_id bigint, p_source_type text, p_source_ref text, p_line_no integer,
  p_product_id bigint, p_warehouse_id bigint, p_qty numeric, p_actor text,
  p_order_number text DEFAULT NULL, p_legacy_issue_key text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a public.stock_allocations; v_mv jsonb; v_legacy bigint;
        v_on_hand numeric; v_reserved numeric; v_own numeric; v_excess numeric;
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
    -- Will the issue leave other orders holding more than the stock left? Then the newest other orders become short.
    SELECT COALESCE(sum(qty_on_hand), 0), COALESCE(sum(qty_reserved), 0) INTO v_on_hand, v_reserved
      FROM public.stock_levels
     WHERE profile_id = a.profile_id AND product_id = a.product_id AND warehouse_id = a.warehouse_id AND lot_number IS NULL;
    IF v_on_hand >= a.qty_ordered THEN
      SELECT COALESCE(sum(COALESCE(reserved_delta, 0)), 0) INTO v_own FROM public.stock_movements
       WHERE profile_id = a.profile_id AND reservation_key = 'alloc:' || a.id;
      v_excess := (v_reserved - GREATEST(v_own, 0)) - (v_on_hand - a.qty_ordered);
      IF v_excess > 0 THEN
        PERFORM public.bfg__unallocate_newest_except(a.profile_id, a.product_id, a.warehouse_id, v_excess, a.id, p_actor);
      END IF;
    END IF;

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
