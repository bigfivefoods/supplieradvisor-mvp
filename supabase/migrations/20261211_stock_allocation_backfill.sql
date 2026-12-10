-- Backfill allocations for the open confirmed orders of Big Five Foods™ (profile 102), warehouse 1 (co-packer).
--
-- AWAITING APPROVAL. NOT APPLIED. Data write: needs Craig's explicit OK, after 20261211_stock_allocation.sql.
-- Dry run (read-only, SELECT only): scripts/corrections/2026-12-11-stock-allocation-dry-run.sql
--
-- Oldest order first (FIFO). Lines never block: what is not covered is recorded as qty_short (back-order).
-- Keys match PR #357 (source_ref = shop order ref, line_no = index in sales_orders.items), so the dispatch
-- later consumes these allocations. Re-running is a no-op (one allocation per line, same qty = no change).
-- Quantity only: no journals, 1140 untouched.
BEGIN;
DO $$
DECLARE r record; v jsonb;
BEGIN
  FOR r IN
    WITH orders AS (
  SELECT so.id, so.order_number, so.customer_name, so.created_at,
         COALESCE(so.metadata->>'shop_order_ref', 'SO-' || so.id) AS source_ref,
         CASE WHEN so.metadata ? 'shop_order_ref' THEN 'shop_order' ELSE 'sales_order' END AS source_type,
         so.items
    FROM public.sales_orders so
   WHERE so.profile_id = 102
     AND so.order_number IN (
       'SO-20261123-Y6J0', -- Restore Africa Foundation, 10 Original (paid 23 Nov, shop status still "received": confirm)
       'SO-20261202-VC42', -- With Regards Pty Ltd, 2 x six SKUs (on account, "received")
       'SO-20261208-O85B', -- Palm Footwear Manufacturers, 25 Chicken (packed)
       'SO-20261208-T9JH', -- Feed More / Bellas Blessing, 350 Chicken, 390 Original, 390 Banana (packed, delivery 16 Dec)
       'SO-20261209-XH02'  -- Colleen Hodge, 100 Chicken, Beef, Chakalaka (packed)
     )
     AND so.status NOT IN ('cancelled', 'shipped', 'delivered', 'completed')
), lines AS (
  SELECT o.*, (it.ord - 1)::int AS line_no, (it.item->>'product_id')::bigint AS product_id,
         (it.item->>'quantity')::numeric AS qty
    FROM orders o, jsonb_array_elements(o.items) WITH ORDINALITY AS it(item, ord)
   WHERE (it.item->>'product_id') ~ '^[0-9]+$' AND (it.item->>'quantity')::numeric > 0
)
    SELECT * FROM lines ORDER BY created_at, id, line_no
  LOOP
    v := public.bfg_stock_allocate_line(102, r.source_type, r.source_ref, r.line_no, r.product_id, 1, r.qty,
           'supplieradvisor:allocation-backfill-2026-12-11', r.order_number, r.customer_name, r.created_at);
    RAISE NOTICE '% line % product %: %', r.order_number, r.line_no, r.product_id, v;
  END LOOP;
END $$;
SELECT product_id, qty_on_hand, qty_allocated, qty_short, qty_available FROM public.stock_availability
 WHERE profile_id = 102 AND warehouse_id = 1 ORDER BY product_id;
COMMIT;
