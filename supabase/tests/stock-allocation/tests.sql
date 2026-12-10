-- Stock allocation SQL tests. LOCAL / CI ONLY (run.sh creates and drops a throwaway database).
\set ON_ERROR_STOP 1
SET client_min_messages = warning;
INSERT INTO profiles VALUES (1);
INSERT INTO products (id, profile_id, name, cost_price) VALUES
  (10, 1, 'Chicken', 10), (11, 1, 'Beef', 10), (12, 1, 'Legacy', 10), (20, 1, 'Race', 1), (21, 1, 'Dbl', 1);
INSERT INTO warehouses (id, profile_id, name, is_default) VALUES (1, 1, 'co-packer', true);

CREATE FUNCTION t_lvl(p bigint) RETURNS text LANGUAGE sql AS
  $$ SELECT qty_on_hand::int || '/' || qty_reserved::int FROM stock_levels WHERE product_id = p AND warehouse_id = 1 $$;
CREATE FUNCTION t_al(r text) RETURNS text LANGUAGE sql AS
  $$ SELECT qty_allocated::int || '/' || qty_short::int || '/' || status FROM stock_allocations WHERE source_ref = r AND line_no = 0 $$;
CREATE FUNCTION t_eq(got text, want text, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF got IS DISTINCT FROM want THEN RAISE EXCEPTION 'FAIL %: got %, want %', what, got, want; END IF;
  RAISE NOTICE 'ok - %', what;
END $$;
CREATE FUNCTION t_raises(stmt text, code text, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    EXECUTE 'SET CONSTRAINTS ALL IMMEDIATE';
  EXCEPTION WHEN others THEN
    IF SQLERRM LIKE '%' || code || '%' THEN RAISE NOTICE 'ok - % (%)', what, code; RETURN; END IF;
    RAISE EXCEPTION 'FAIL %: raised % instead of %', what, SQLERRM, code;
  END;
  RAISE EXCEPTION 'FAIL %: did not raise %', what, code;
END $$;
SET client_min_messages = notice;

-- PO received -> add
SELECT bfg_post_stock(1, 10, 1, 100, 'receive', 't', 'delta', NULL, 'PO-1', NULL, NULL, NULL, NULL, NULL, 'po1');
SELECT t_eq(t_lvl(10), '100/0', 'receive adds on hand');

-- order confirmed -> allocate
SELECT bfg_stock_allocate_line(1, 'shop_order', 'A', 0, 10, 1, 60, 't', 'SO-A', 'Customer A');
SELECT t_eq(t_al('A'), '60/0/open', 'confirm allocates in full when stock covers it');
SELECT t_eq(t_lvl(10), '100/60', 'allocation holds stock, on hand unchanged');

-- never blocked: beyond available becomes short
SELECT t_eq((bfg_stock_allocate_line(1, 'shop_order', 'B', 0, 10, 1, 70, 't', 'SO-B', 'Customer B')->>'short_added'), '30', 'order beyond available is accepted with a shortfall');
SELECT t_eq(t_al('B'), '40/30/open', 'B allocated 40, short 30');
SELECT t_eq((SELECT qty_on_hand::int||'/'||qty_allocated::int||'/'||qty_short::int||'/'||qty_available::int FROM stock_availability WHERE product_id = 10), '100/100/30/-30', 'availability: on hand, allocated, short, available (negative = short by)');
SELECT t_eq((SELECT short_by::int::text FROM product_availability WHERE product_id = 10), '30', 'product_availability short_by');
SELECT t_eq((SELECT string_agg(ref || '=' || qty::int, ',') FROM bfg_stock_alerts(1) WHERE kind = 'short'), 'SO-B=30', 'short alert lists the order and quantity');

-- idempotent replay
SELECT t_eq((SELECT count(*)::text FROM stock_movements), (SELECT count(*)::text FROM stock_movements), 'baseline');
CREATE TEMP TABLE n0 AS SELECT count(*) c FROM stock_movements;
SELECT t_eq((bfg_stock_allocate_line(1, 'shop_order', 'A', 0, 10, 1, 60, 't')->>'changed'), 'false', 'replaying a confirmation changes nothing');
SELECT t_eq((SELECT count(*) FROM stock_movements)::text, (SELECT c FROM n0)::text, 'replay posts no movement');

-- edited: shrink shortfall first, then holds; released stock fills older back-orders
SELECT bfg_stock_allocate_line(1, 'shop_order', 'B', 0, 10, 1, 50, 't');
SELECT t_eq(t_al('B'), '40/10/open', 'edit down shrinks the back-order first');
SELECT bfg_stock_allocate_line(1, 'shop_order', 'A', 0, 10, 1, 50, 't');
SELECT t_eq(t_al('A'), '50/0/open', 'edit down releases held stock');
SELECT t_eq(t_al('B'), '50/0/open', 'released stock fills the oldest back-order');

-- stock received fills back-orders automatically (FIFO)
SELECT bfg_post_stock(1, 10, 1, 25, 'receive', 't', 'delta', NULL, 'PO-2', NULL, NULL, NULL, NULL, NULL, 'po2');
SELECT bfg_stock_allocate_line(1, 'shop_order', 'C', 0, 10, 1, 40, 't', 'SO-C');
SELECT t_eq(t_al('C'), '25/15/open', 'C partly allocated');
SELECT bfg_post_stock(1, 10, 1, 20, 'receive', 't', 'delta', NULL, 'PO-3', NULL, NULL, NULL, NULL, NULL, 'po3');
SELECT t_eq(t_al('C'), '40/0/open', 'PO receipt fills the back-order');
SELECT t_eq(t_lvl(10), '145/140', 'level after receipts');

-- dispatched -> deduct on hand and consume the allocation, once
SELECT bfg_stock_dispatch_line(1, 'shop_order', 'A', 0, 10, 1, 50, 't', 'SO-A');
SELECT t_eq(t_al('A'), '0/0/dispatched', 'dispatch closes the line');
SELECT t_eq(t_lvl(10), '95/90', 'dispatch deducts on hand and its allocation');
SELECT t_eq((bfg_stock_dispatch_line(1, 'shop_order', 'A', 0, 10, 1, 50, 't')->>'replay'), 'true', 'second dispatch is a replay');
SELECT t_eq(t_lvl(10), '95/90', 'no double deduction');
SELECT t_raises($q$SELECT bfg_post_stock(1, 10, 1, 1, 'issue', 't', 'delta', NULL, 'x', NULL, NULL, NULL, NULL, NULL, 'other-key', true, NULL, 'alloc:' || (SELECT id FROM stock_allocations WHERE source_ref = 'A'))$q$,
  'stock_movements_alloc_dispatch_once_uq', 'DB unique index: one dispatch per allocation');
SELECT t_eq((bfg_stock_allocate_line(1, 'shop_order', 'A', 0, 10, 1, 999, 't')->>'status'), 'dispatched', 'a dispatched line is never reopened');

-- cancelled -> release
SELECT bfg_stock_release_line(1, 'shop_order', 'B', 0, 't', 'customer cancelled');
SELECT t_eq(t_al('B'), '0/0/released', 'cancel releases the allocation');
SELECT t_eq(t_lvl(10), '95/40', 'stock back to available');
SELECT t_eq((bfg_stock_release_line(1, 'shop_order', 'B', 0, 't')->>'changed'), 'false', 'second cancel changes nothing');

-- hard rule: on hand never below zero; stock that is not there cannot ship
SELECT bfg_stock_allocate_line(1, 'shop_order', 'D', 0, 10, 1, 100, 't', 'SO-D');
SELECT t_eq(t_al('D'), '55/45/open', 'D allocated 55, short 45');
SELECT t_raises($q$SELECT bfg_stock_dispatch_line(1, 'shop_order', 'D', 0, 10, 1, 100, 't')$q$, 'BFG_NEGATIVE_STOCK', 'cannot dispatch a short line beyond physical stock');
SELECT t_eq(t_lvl(10), '95/95', 'refused dispatch changed nothing');
SELECT t_raises($q$UPDATE stock_levels SET qty_on_hand = -1 WHERE product_id = 10 AND warehouse_id = 1$q$, 'stock_levels_qty_on_hand_nonneg', 'CHECK: on hand never below zero');

-- ledger guards
SELECT t_raises($q$UPDATE stock_movements SET quantity = 0 WHERE id = (SELECT min(id) FROM stock_movements)$q$, 'BFG_LEDGER_APPEND_ONLY', 'ledger rows cannot be edited');
SELECT t_raises($q$DELETE FROM stock_movements WHERE id = (SELECT min(id) FROM stock_movements)$q$, 'BFG_LEDGER_APPEND_ONLY', 'ledger rows cannot be deleted');
SELECT t_raises($q$UPDATE stock_levels SET qty_on_hand = qty_on_hand + 1 WHERE product_id = 10 AND warehouse_id = 1$q$, 'BFG_LEDGER_DRIFT', 'stock_levels cannot change outside the ledger');
SELECT t_raises($q$UPDATE stock_allocations SET qty_allocated = qty_allocated + 1, qty_short = qty_short - 1 WHERE source_ref = 'D'$q$, 'BFG_ALLOCATION_DRIFT', 'allocations cannot change outside the ledger');
SELECT t_raises($q$INSERT INTO stock_allocations (profile_id, source_type, source_ref, line_no, product_id, warehouse_id, qty_ordered, qty_short, created_by) VALUES (1, 'shop_order', 'D', 0, 10, 1, 1, 1, 'x')$q$, 'stock_allocations_line_uq', 'DB unique: one allocation per order line');

-- cycle count: nothing posts until approved; a variance needs a reason; lower count turns newest allocations short
CREATE TEMP TABLE c1 AS SELECT (bfg_stock_count_submit(1, 10, 1, 80, 'counter')->>'count_line_id')::bigint id;
SELECT t_eq(t_lvl(10), '95/95', 'submitted count posts nothing');
SELECT t_raises($q$SELECT bfg_stock_count_decide((SELECT id FROM c1), true, 'craig')$q$, 'BFG_VARIANCE_REASON_REQUIRED', 'variance needs a reason');
SELECT t_eq((bfg_stock_count_decide((SELECT id FROM c1), true, 'craig', 'damaged in storage')->>'variance')::int::text, '-15', 'approved variance');
SELECT t_eq(t_lvl(10), '80/80', 'approved count posts one adjustment');
SELECT t_eq(t_al('D'), '40/60/open', 'count lower than allocated: newest allocation becomes short');
SELECT t_eq(t_al('C'), '40/0/open', 'older allocation keeps its stock');
SELECT t_eq((bfg_stock_count_decide((SELECT id FROM c1), true, 'craig', 'again')->>'replay'), 'true', 'second approval is a replay');
CREATE TEMP TABLE c2 AS SELECT (bfg_stock_count_submit(1, 10, 1, 90, 'counter', 'found pallet')->>'count_line_id')::bigint id;
SELECT bfg_stock_count_decide((SELECT id FROM c2), true, 'craig');
SELECT t_eq(t_al('D'), '50/50/open', 'positive count variance fills back-orders');
CREATE TEMP TABLE c3 AS SELECT (bfg_stock_count_submit(1, 10, 1, 1, 'counter', 'typo')->>'count_line_id')::bigint id;
SELECT bfg_stock_count_decide((SELECT id FROM c3), false, 'craig', 'recount');
SELECT t_eq(t_lvl(10), '90/90', 'rejected count posts nothing');

-- PR #357 legacy issue key: no second deduction
SELECT bfg_post_stock(1, 12, 1, 10, 'receive', 't', 'delta', NULL, 'PO-L', NULL, NULL, NULL, NULL, NULL, 'pol');
SELECT bfg_post_stock(1, 12, 1, 5, 'issue', 't', 'delta', NULL, 'web', NULL, NULL, NULL, NULL, NULL, 'shop:legacy:l0:issue');
SELECT bfg_stock_dispatch_line(1, 'shop_order', 'legacy', 0, 12, 1, 5, 't', NULL, 'shop:legacy:l0:issue');
SELECT t_eq(t_lvl(12), '5/0', 'line already issued by PR #357 is not deducted again');
SELECT t_eq(t_al('legacy'), '0/0/dispatched', 'legacy line marked dispatched');

-- stale allocation alert (default 14 days, configurable)
SELECT bfg_post_stock(1, 11, 1, 10, 'receive', 't', 'delta', NULL, 'PO-B', NULL, NULL, NULL, NULL, NULL, 'pob');
SELECT bfg_stock_allocate_line(1, 'sales_order', 'old', 0, 11, 1, 4, 't', 'SO-OLD', NULL, now() - interval '20 days');
SELECT t_eq((SELECT string_agg(ref, ',') FROM bfg_stock_alerts(1) WHERE kind = 'stale_allocation'), 'SO-OLD', 'stale allocation alert at 14 days');
INSERT INTO stock_allocation_settings (profile_id, stale_allocation_days) VALUES (1, 30);
SELECT t_eq((SELECT count(*)::text FROM bfg_stock_alerts(1) WHERE kind = 'stale_allocation'), '0', 'threshold is configurable');
SELECT t_eq((SELECT count(*)::text FROM bfg_stock_alerts(1) WHERE kind LIKE 'drift%' OR kind = 'negative_on_hand'), '0', 'no drift or negatives after all paths');

-- monthly reconciliation to GL 1140
INSERT INTO chart_of_accounts (id, profile_id, code, name) VALUES (1140, 1, '1140', 'Inventory');
INSERT INTO journal_entries (id, profile_id, entry_date) VALUES (1, 1, CURRENT_DATE);
INSERT INTO journal_lines (journal_entry_id, account_id, debit) VALUES (1, 1140, 1050); -- 90 x 10 + 10 x 10 + 5 x 10
SELECT t_eq((SELECT ledger_value::numeric(12,2)||'/'||gl_balance::numeric(12,2)||'/'||difference::numeric(12,2) FROM bfg_stock_gl_reconciliation(1, CURRENT_DATE) WHERE product_name = 'TOTAL'),
  '1050.00/1050.00/0.00', 'reconciliation: ledger value at cost equals GL 1140');

-- permissions: only service_role may call the API
SELECT t_eq((SELECT has_function_privilege('authenticated', 'bfg_stock_allocate_line(bigint,text,text,integer,bigint,bigint,numeric,text,text,text,timestamptz)', 'EXECUTE')::text), 'false', 'authenticated cannot allocate');
SELECT t_eq((SELECT has_function_privilege('service_role', 'bfg_stock_allocate_line(bigint,text,text,integer,bigint,bigint,numeric,text,text,text,timestamptz)', 'EXECUTE')::text), 'true', 'service_role can allocate');
