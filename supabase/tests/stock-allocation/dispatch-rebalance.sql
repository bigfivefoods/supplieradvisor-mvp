-- Production shape of 10 Dec 2026 (Chicken): on hand 450 held in full by four orders; the newest (Colleen) is short 27.
INSERT INTO products (id, profile_id, name, cost_price) VALUES (30, 1, 'Rebalance', 26.52);
SELECT bfg_post_stock(1, 30, 1, 450, 'receive', 't', 'delta', NULL, 'count', NULL, NULL, NULL, NULL, NULL, 'rb:rcv');
SELECT bfg_stock_allocate_line(1, 'shop_order', 'rb-regards', 0, 30, 1, 2, 't', 'SO-REGARDS', 'With Regards', '2026-12-02');
SELECT bfg_stock_allocate_line(1, 'shop_order', 'rb-palm', 0, 30, 1, 25, 't', 'SO-PALM', 'Palm', '2026-12-08 08:50+00');
SELECT bfg_stock_allocate_line(1, 'shop_order', 'rb-bellas', 0, 30, 1, 350, 't', 'SO-BELLAS', 'Bellas', '2026-12-08 12:17+00');
SELECT bfg_stock_allocate_line(1, 'shop_order', 'rb-colleen', 0, 30, 1, 100, 't', 'SO-COLLEEN', 'Colleen', '2026-12-09');
SELECT t_eq(t_al('rb-colleen'), '73/27/open', 'Colleen allocated 73, short 27 (confirmed last)');
SELECT t_eq(t_lvl(30), '450/450', 'level before dispatch');

SELECT bfg_stock_dispatch_line(1, 'shop_order', 'rb-colleen', 0, 30, 1, 100, 't', 'SO-COLLEEN');
SELECT t_eq(t_lvl(30), '350/350', 'Colleen dispatched: on hand 350, reserved 350');
SELECT t_eq(t_al('rb-colleen'), '0/0/dispatched', 'Colleen closed in full, not left short');
SELECT t_eq(t_al('rb-regards'), '2/0/open', 'With Regards keeps 2');
SELECT t_eq(t_al('rb-palm'), '25/0/open', 'Palm keeps 25');
SELECT t_eq(t_al('rb-bellas'), '323/27/open', 'newest waiting order (Bellas) becomes short 27');
SELECT t_eq((SELECT count(*)::text FROM stock_movements WHERE product_id = 30 AND movement_type = 'issue'), '1', 'one issue movement');
SELECT t_eq((bfg_stock_dispatch_line(1, 'shop_order', 'rb-colleen', 0, 30, 1, 100, 't')->>'replay'), 'true', 'replay does nothing');
SELECT t_eq(t_lvl(30), '350/350', 'replay: level unchanged');
SELECT t_eq((SELECT count(*)::text FROM bfg_stock_alerts(1) WHERE product_id = 30 AND (kind LIKE 'drift%' OR kind = 'negative_on_hand')), '0', 'no drift after rebalance');

-- on hand itself below the quantity to ship: still refused, nothing changes
INSERT INTO products (id, profile_id, name, cost_price) VALUES (31, 1, 'TooFew', 1);
SELECT bfg_post_stock(1, 31, 1, 50, 'receive', 't', 'delta', NULL, 'r', NULL, NULL, NULL, NULL, NULL, 'tf:rcv');
SELECT bfg_stock_allocate_line(1, 'shop_order', 'tf-a', 0, 31, 1, 50, 't', 'A', NULL, '2026-12-01');
SELECT bfg_stock_allocate_line(1, 'shop_order', 'tf-b', 0, 31, 1, 80, 't', 'B', NULL, '2026-12-02');
SELECT t_raises($q$SELECT bfg_stock_dispatch_line(1, 'shop_order', 'tf-b', 0, 31, 1, 80, 't')$q$, 'BFG_NEGATIVE_STOCK', 'cannot ship more than on hand');
SELECT t_eq(t_lvl(31), '50/50', 'refused: level unchanged');
SELECT t_eq(t_al('tf-a'), '50/0/open', 'refused: other order keeps its hold');
