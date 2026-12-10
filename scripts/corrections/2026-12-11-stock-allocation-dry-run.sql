-- READ-ONLY dry run of 20261211_stock_allocation_backfill.sql against today's data. SELECT only: writes nothing.
-- FIFO by order time; allocated = what on hand covers after older lines; the rest is short (back-ordered).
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
),
fifo AS (
  SELECT l.*, COALESCE(sum(l.qty) OVER (PARTITION BY l.product_id ORDER BY l.created_at, l.id, l.line_no
                                         ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before_qty
    FROM lines l
), lvl AS (
  SELECT product_id, qty_on_hand - qty_reserved AS free, qty_on_hand
    FROM public.stock_levels WHERE profile_id = 102 AND warehouse_id = 1 AND lot_number IS NULL
), alloc AS (
  SELECT f.*, LEAST(f.qty, GREATEST(COALESCE(v.free, 0) - f.before_qty, 0)) AS allocated
    FROM fifo f LEFT JOIN lvl v ON v.product_id = f.product_id
)
SELECT 'line' AS kind, a.order_number, a.customer_name, a.line_no, a.product_id, p.name, a.qty AS ordered,
       a.allocated, a.qty - a.allocated AS short, NULL::numeric AS on_hand, NULL::numeric AS available
  FROM alloc a JOIN public.products p ON p.id = a.product_id
UNION ALL
SELECT 'sku', NULL, NULL, NULL, p.id, p.name, COALESCE(sum(a.qty), 0), COALESCE(sum(a.allocated), 0),
       COALESCE(sum(a.qty - a.allocated), 0), v.qty_on_hand, v.qty_on_hand - COALESCE(sum(a.qty), 0)
  FROM lvl v JOIN public.products p ON p.id = v.product_id
  LEFT JOIN alloc a ON a.product_id = v.product_id
 GROUP BY p.id, p.name, v.qty_on_hand
 ORDER BY 1, 5, 2;
