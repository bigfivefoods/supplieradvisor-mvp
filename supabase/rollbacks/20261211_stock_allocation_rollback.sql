-- ROLLBACK for 20261211_stock_allocation.sql (+ its backfill).
-- AWAITING APPROVAL. Only run on Craig's instruction.
-- 1. Releases every open allocation through the ledger (release movements; history is kept, nothing deleted from
--    stock_movements), so qty_reserved returns to what it was before allocations.
-- 2. Drops the guards, functions, views and the three new tables. stock_levels, stock_movements, bfg_post_stock and
--    the PR #357 dispatch logic are left as they are.
BEGIN;
DO $$
DECLARE a record;
BEGIN
  IF to_regclass('public.stock_allocations') IS NOT NULL THEN
    FOR a IN SELECT profile_id, source_type, source_ref, line_no FROM public.stock_allocations WHERE status = 'open' ORDER BY id LOOP
      PERFORM public.bfg_stock_release_line(a.profile_id, a.source_type, a.source_ref, a.line_no, 'supplieradvisor:allocation-rollback', 'allocation rollback');
    END LOOP;
  END IF;
END $$;
-- run the ledger checks for the releases now, before the objects go
SET CONSTRAINTS ALL IMMEDIATE;
DROP TRIGGER IF EXISTS stock_allocations_match_ledger ON public.stock_allocations;
DROP TRIGGER IF EXISTS stock_movements_fill_backorders ON public.stock_movements;
DROP TRIGGER IF EXISTS stock_movements_append_only ON public.stock_movements;
DROP TRIGGER IF EXISTS stock_levels_match_ledger ON public.stock_levels;
DROP INDEX IF EXISTS public.stock_movements_alloc_dispatch_once_uq;
DROP FUNCTION IF EXISTS public.bfg_stock_gl_reconciliation(bigint, date, text);
DROP FUNCTION IF EXISTS public.bfg_stock_alerts(bigint);
DROP VIEW IF EXISTS public.product_availability;
DROP VIEW IF EXISTS public.stock_availability;
DROP FUNCTION IF EXISTS public.bfg_stock_count_decide(bigint, boolean, text, text);
DROP FUNCTION IF EXISTS public.bfg_stock_count_submit(bigint, bigint, bigint, numeric, text, text, text);
DROP FUNCTION IF EXISTS public.bfg_stock_dispatch_line(bigint, text, text, integer, bigint, bigint, numeric, text, text, text);
DROP FUNCTION IF EXISTS public.bfg_stock_release_line(bigint, text, text, integer, text, text);
DROP FUNCTION IF EXISTS public.bfg_stock_allocate_line(bigint, text, text, integer, bigint, bigint, numeric, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.bfg__stock_movement_fill_trigger();
DROP FUNCTION IF EXISTS public.bfg__unallocate_newest(bigint, bigint, bigint, numeric, text);
DROP FUNCTION IF EXISTS public.bfg__fill_shortfalls(bigint, bigint, bigint, text);
DROP TABLE IF EXISTS public.stock_count_lines;
DROP TABLE IF EXISTS public.stock_allocations CASCADE; -- also drops bfg__alloc_hold (row-type arg) and its constraint trigger
DROP FUNCTION IF EXISTS public.bfg__allocation_matches_ledger();
DROP FUNCTION IF EXISTS public.bfg__stock_free(bigint, bigint, bigint);
DROP FUNCTION IF EXISTS public.bfg__stock_level_matches_ledger();
DROP FUNCTION IF EXISTS public.bfg__stock_movements_append_only();
DROP TABLE IF EXISTS public.stock_allocation_settings;
COMMIT;
