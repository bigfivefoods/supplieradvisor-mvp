-- LOCAL / CI ONLY. Simulates 10 Dec 2026 on hand (warehouse 1) and the five open orders, then runs the backfill.
\set ON_ERROR_STOP 1
CREATE TABLE public.sales_orders (id bigint PRIMARY KEY, profile_id bigint, order_number text, status text, customer_name text,
  items jsonb, metadata jsonb DEFAULT '{}'::jsonb, created_at timestamptz);
INSERT INTO profiles VALUES (102);
INSERT INTO warehouses (id, profile_id, name, is_default) VALUES (1, 102, 'co-packer', true);
INSERT INTO products (id, profile_id, name, cost_price) VALUES
  (2,102,'OnePot Chicken',26.52),(3,102,'OnePot Beef',26.52),(4,102,'OnePot Chakalaka',26.52),(5,102,'OnePot Chilli Beef',26.52),
  (6,102,'Porridge Original',25.87),(7,102,'Porridge Chocolate',37.83),(8,102,'Porridge Banana',25.70),(9,102,'Porridge Strawberry',24.66);
SELECT bfg_post_stock(102, p, 1, q, 'count', 'sim', 'absolute', NULL, 'SIM', NULL, NULL, NULL, NULL, NULL, 'sim:' || p)
  FROM (VALUES (2,450),(3,380),(4,390),(5,470),(6,100),(7,340),(8,190),(9,360)) v(p, q);
INSERT INTO sales_orders VALUES
 (10,102,'SO-20261123-Y6J0','paid','Restore Africa Foundation','[{"product_id":6,"quantity":10}]','{"shop_order_ref":"bfg-shop-inv-2026-0004"}','2026-11-23 05:15:03+00'),
 (25,102,'SO-20261202-VC42','invoiced','With Regards Pty Ltd','[{"product_id":6,"quantity":2},{"product_id":8,"quantity":2},{"product_id":2,"quantity":2},{"product_id":3,"quantity":2},{"product_id":5,"quantity":2},{"product_id":4,"quantity":2}]','{"shop_order_ref":"bfg-shop-inv-2026-0009"}','2026-12-02 13:35:07+00'),
 (30,102,'SO-20261208-O85B','processing','Palm Footwear Manufacturers Pty Ltd','[{"product_id":2,"quantity":25}]','{"shop_order_ref":"bfg-shop-7bea6834abf44f6698ff"}','2026-12-08 08:50:26+00'),
 (31,102,'SO-20261208-T9JH','processing','Feed More','[{"product_id":8,"quantity":390},{"product_id":6,"quantity":390},{"product_id":2,"quantity":350}]','{"shop_order_ref":"bfg-shop-7aaafde0400e4058b928"}','2026-12-08 12:17:59+00'),
 (32,102,'SO-20261209-XH02','processing','Colleen Hodge','[{"product_id":3,"quantity":100},{"product_id":4,"quantity":100},{"product_id":2,"quantity":100}]','{"shop_order_ref":"bfg-shop-c00e6f7aae394a128537"}','2026-12-09 15:45:12+00');
