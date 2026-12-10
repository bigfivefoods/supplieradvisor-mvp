#!/usr/bin/env bash
# Stock allocation SQL tests on a THROWAWAY local/CI Postgres (15+). Never point this at production.
# Usage: PGURL=postgres://postgres@localhost:5432/postgres supabase/tests/stock-allocation/run.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${PGURL:?set PGURL to a throwaway Postgres}"
case "$PGURL" in *supabase.co*|*onkklullmgrdqoertngp*) echo "refusing to run against Supabase" >&2; exit 2;; esac
DB="stock_alloc_test_$$"
psql "$PGURL" -qtA -v ON_ERROR_STOP=1 -c "CREATE DATABASE $DB" >/dev/null
trap 'psql "$PGURL" -qtA -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null' EXIT
T=$(printf %s "$PGURL" | sed -E "s#^(postgres(ql)?://[^/]*)/[^?]*#\1/$DB#")
P() { psql "$T" -qtA -v ON_ERROR_STOP=1 "$@"; }
P -f supabase/tests/stock-allocation/bootstrap.sql >/dev/null
P -f supabase/migrations/20261204_bfg_shared_stock_poster.sql >/dev/null
P -f supabase/migrations/20261204_bfg_post_stock_generated_qty_available.sql >/dev/null
P -f supabase/migrations/20261211_stock_allocation.sql >/dev/null
P -f supabase/migrations/20261212_stock_dispatch_rebalance.sql >/dev/null
P -f supabase/tests/stock-allocation/tests.sql
P -f supabase/tests/stock-allocation/dispatch-rebalance.sql

# Concurrency: two orders race for the last 10 units. Both are accepted; one is allocated, the other is short.
P -c "SELECT bfg_post_stock(1, 20, 1, 10, 'receive', 't', 'delta', NULL, 'race', NULL, NULL, NULL, NULL, NULL, 'race:rcv')" >/dev/null
P -c "BEGIN; SELECT bfg_stock_allocate_line(1,'shop_order','race-A',0,20,1,10,'t'); SELECT pg_sleep(1.5); COMMIT;" >/dev/null &
A=$!
sleep 0.4
P -c "BEGIN; SELECT bfg_stock_allocate_line(1,'shop_order','race-B',0,20,1,10,'t'); COMMIT;" >/dev/null &
B=$!
wait $A; wait $B
OUT=$(P -c "SELECT string_agg(source_ref||':'||qty_allocated::int||'/'||qty_short::int, ',' ORDER BY source_ref) FROM stock_allocations WHERE product_id=20")
echo "race result: $OUT"
[ "$OUT" = "race-A:10/0,race-B:0/10" ] || { echo "FAIL concurrency: expected race-A:10/0,race-B:0/10" >&2; exit 1; }
LV=$(P -c "SELECT qty_on_hand::int||'/'||qty_reserved::int FROM stock_levels WHERE product_id=20 AND warehouse_id=1")
[ "$LV" = "10/10" ] || { echo "FAIL concurrency level $LV" >&2; exit 1; }
echo "ok - concurrency: two racing orders both accepted, one allocated 10, the other short 10, on hand 10 reserved 10"

# Concurrency: the same line double-clicked from two sessions allocates once.
P -c "SELECT bfg_post_stock(1, 21, 1, 5, 'receive', 't', 'delta', NULL, 'dbl', NULL, NULL, NULL, NULL, NULL, 'dbl:rcv')" >/dev/null
P -c "SELECT bfg_stock_allocate_line(1,'shop_order','dbl',0,21,1,3,'t')" >/dev/null &
P -c "SELECT bfg_stock_allocate_line(1,'shop_order','dbl',0,21,1,3,'t')" >/dev/null &
wait
OUT=$(P -c "SELECT count(*)||'/'||sum(qty_allocated)::int FROM stock_allocations WHERE source_ref='dbl'")
RES=$(P -c "SELECT qty_reserved::int FROM stock_levels WHERE product_id=21 AND warehouse_id=1")
[ "$OUT" = "1/3" ] && [ "$RES" = "3" ] || { echo "FAIL double click: $OUT reserved $RES" >&2; exit 1; }
echo "ok - concurrency: double click on one line allocates once"

# Concurrency: the same line dispatched from two sessions issues once.
P -c "SELECT bfg_stock_dispatch_line(1,'shop_order','dbl',0,21,1,3,'t')" >/dev/null &
P -c "SELECT bfg_stock_dispatch_line(1,'shop_order','dbl',0,21,1,3,'t')" >/dev/null &
wait
OUT=$(P -c "SELECT qty_on_hand::int||'/'||qty_reserved::int FROM stock_levels WHERE product_id=21 AND warehouse_id=1")
N=$(P -c "SELECT count(*) FROM stock_movements WHERE reservation_key LIKE 'alloc:%' AND movement_type='issue' AND product_id=21")
[ "$OUT" = "2/0" ] && [ "$N" = "1" ] || { echo "FAIL double dispatch: $OUT issues $N" >&2; exit 1; }
echo "ok - concurrency: double dispatch issues once"
# Backfill simulation on today's figures (local data only, fresh database), replayed twice, then the rollback.
psql "$T" -qtA -c "SELECT 1" >/dev/null
DB2="$DB"_sim
psql "$PGURL" -qtA -v ON_ERROR_STOP=1 -c "CREATE DATABASE $DB2" >/dev/null
trap 'psql "$PGURL" -qtA -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null; psql "$PGURL" -qtA -c "DROP DATABASE IF EXISTS $DB2 WITH (FORCE)" >/dev/null' EXIT
T=$(printf %s "$PGURL" | sed -E "s#^(postgres(ql)?://[^/]*)/[^?]*#\1/$DB2#")
P -f supabase/tests/stock-allocation/bootstrap.sql >/dev/null
P -f supabase/migrations/20261204_bfg_shared_stock_poster.sql >/dev/null
P -f supabase/migrations/20261204_bfg_post_stock_generated_qty_available.sql >/dev/null
P -f supabase/migrations/20261211_stock_allocation.sql >/dev/null
P -f supabase/migrations/20261212_stock_dispatch_rebalance.sql >/dev/null
P -f supabase/tests/stock-allocation/backfill-sim.sql >/dev/null
P -f supabase/migrations/20261211_stock_allocation_backfill.sql >/dev/null 2>&1
P -f supabase/migrations/20261211_stock_allocation_backfill.sql >/dev/null 2>&1
GOT=$(P -c "SELECT string_agg(product_id||':'||qty_on_hand::int||'/'||qty_allocated::int||'/'||qty_short::int||'/'||qty_available::int, ' ' ORDER BY product_id) FROM stock_availability WHERE profile_id=102 AND warehouse_id=1")
echo "backfill: $GOT"
WANT="2:450/450/27/-27 3:380/102/0/278 4:390/102/0/288 5:470/2/0/468 6:100/100/302/-302 7:340/0/0/340 8:190/190/202/-202 9:360/0/0/360"
[ "$GOT" = "$WANT" ] || { echo "FAIL backfill: want $WANT" >&2; exit 1; }
echo "ok - backfill matches the read-only dry run and is idempotent (run twice)"
P -f supabase/rollbacks/20261211_stock_allocation_rollback.sql >/dev/null
GOT=$(P -c "SELECT count(*) FROM stock_levels WHERE qty_reserved <> 0")
[ "$GOT" = "0" ] || { echo "FAIL rollback left reservations" >&2; exit 1; }
[ -z "$(P -c "SELECT to_regclass('public.stock_allocations')")" ] || { echo "FAIL rollback left tables" >&2; exit 1; }
echo "ok - rollback releases every allocation through the ledger and drops the objects"
echo "ALL STOCK ALLOCATION SQL TESTS PASSED"
