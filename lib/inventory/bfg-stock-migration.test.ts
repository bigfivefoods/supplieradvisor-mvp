/**
 * Applies supabase/migrations/20261204_bfg_shared_stock_poster.sql to a
 * throwaway local or CI Postgres and exercises the SQL functions.
 * Refuses to run without BFG_STOCK_MIGRATION_DATABASE_URL, and refuses any
 * Supabase host, so it cannot touch staging or production.
 *
 *   BFG_STOCK_MIGRATION_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/stockposter \
 *     npx --yes tsx lib/inventory/bfg-stock-migration.test.ts
 *
 * The fixture schema below copies only the production column names/types the
 * functions touch (verified with information_schema on 4 Dec 2026). Fixture
 * rows are synthetic and exist only in the throwaway database.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const url = process.env.BFG_STOCK_MIGRATION_DATABASE_URL || '';
if (!url) {
  console.log('skip - BFG_STOCK_MIGRATION_DATABASE_URL not set (never point this at production)');
  process.exit(0);
}
if (/onkklullmgrdqoertngp|wpchtkfkaavcjyfgmktn|supabase\.(co|com)|pooler/i.test(url)) {
  throw new Error('Refusing to run the stock migration test against a Supabase host.');
}

const migration = resolve('supabase/migrations/20261204_bfg_shared_stock_poster.sql');
const migrationFix = resolve('supabase/migrations/20261204_bfg_post_stock_generated_qty_available.sql');

function psql(statement: string): string {
  return execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A'], {
    encoding: 'utf8',
    input: statement,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function psqlErr(statement: string): string {
  try {
    psql(statement);
  } catch (e) {
    const err = e as { stderr?: string };
    return String(err.stderr || e);
  }
  return '';
}

function j(statement: string): Record<string, unknown> {
  return JSON.parse(psql(statement)) as Record<string, unknown>;
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// ── fixture schema (fresh) ────────────────────────────────────────────────────
psql(`
DROP SCHEMA IF EXISTS public CASCADE;
CREATE SCHEMA public;
DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
-- Supabase grants EXECUTE on new functions to anon/authenticated by default; mimic it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE profiles (id bigint PRIMARY KEY);
CREATE TABLE products (id bigint PRIMARY KEY, profile_id bigint, name text, product_type text,
  cost_price numeric(18,4), qty_on_hand numeric(18,4) DEFAULT 0, track_lot boolean DEFAULT false, updated_at timestamptz DEFAULT now());
CREATE TABLE warehouses (id bigserial PRIMARY KEY, profile_id bigint, name text NOT NULL,
  is_default boolean DEFAULT false, metadata jsonb DEFAULT '{}'::jsonb, warehouse_type text DEFAULT 'warehouse',
  is_active boolean DEFAULT true, status text DEFAULT 'active', allow_stock boolean DEFAULT true);
CREATE TABLE containers (id bigserial PRIMARY KEY);
CREATE TABLE stock_levels (id bigserial PRIMARY KEY,
  profile_id bigint REFERENCES profiles(id) ON DELETE CASCADE,
  product_id bigint REFERENCES products(id) ON DELETE CASCADE,
  warehouse_id bigint, qty_on_hand numeric(18,4) NOT NULL DEFAULT 0, qty_reserved numeric(18,4) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  qty_available numeric(18,4) GENERATED ALWAYS AS (qty_on_hand - qty_reserved) STORED,
  reorder_level numeric(18,4) DEFAULT 0, lot_number text, expiry_date date, bin_location text);
CREATE TABLE stock_movements (id bigserial PRIMARY KEY, container_id bigint REFERENCES containers(id),
  product_id bigint REFERENCES products(id), movement_type text NOT NULL, quantity numeric NOT NULL,
  batch_number text, reference text, performed_by uuid, notes text, created_at timestamptz DEFAULT now(),
  profile_id bigint, warehouse_id bigint, from_warehouse_id bigint, to_warehouse_id bigint,
  unit_cost numeric(18,4) DEFAULT 0, reference_type text, reference_id text, created_by text, onchain_hash text,
  lot_number text, serial_number text, expiry_date date, gtin14 text, scan_raw text);
CREATE TABLE inventory_lots (id bigserial PRIMARY KEY, profile_id bigint, product_id bigint, lot_number text NOT NULL,
  expiry_date date, best_before date, manufactured_date date, qty_on_hand numeric(18,4) NOT NULL DEFAULT 0,
  warehouse_id bigint, container_id bigint, status text DEFAULT 'active', supplier_ref text, notes text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), gtin14 text);
CREATE TABLE purchase_orders (id bigserial PRIMARY KEY, po_number text UNIQUE, status text DEFAULT 'draft',
  buyer_profile_id bigint, items jsonb DEFAULT '[]'::jsonb, metadata jsonb DEFAULT '{}'::jsonb,
  order_kind text DEFAULT 'standard', delivered_quantity numeric DEFAULT 0, actual_delivery_date date,
  closed_at timestamptz, updated_at timestamptz DEFAULT now(), created_at timestamp DEFAULT now());
CREATE TABLE journal_entries (id bigserial PRIMARY KEY, profile_id bigint, entry_date date NOT NULL DEFAULT CURRENT_DATE,
  memo text, status text NOT NULL DEFAULT 'posted', source text, source_id text, metadata jsonb DEFAULT '{}'::jsonb);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

INSERT INTO profiles VALUES (102), (900);
INSERT INTO products (id, profile_id, name, product_type, cost_price, track_lot) VALUES
  (2, 102, 'Fixture FG A', 'finished_good', 26.52, false),
  (3, 102, 'Fixture FG B', 'finished_good', 30, false),
  (4, 102, 'Fixture lot-tracked', 'finished_good', 10, true),
  (9, 900, 'Other tenant', 'finished_good', 1, false);
INSERT INTO warehouses (id, profile_id, name, is_default, metadata, warehouse_type) VALUES
  (1, 102, 'Supplier DC', false, '{"srm_supplier_id": 12}', 'supplier_dc'),
  (2, 102, 'Customer site', false, '{}', 'customer_site'),
  (4, 102, 'Home', true, '{}', 'warehouse'),
  (8, 900, 'Other', true, '{}', 'warehouse');
INSERT INTO warehouses (id, profile_id, name, status, allow_stock) VALUES
  (5, 102, 'Closed site', 'inactive', true),
  (6, 102, 'No-stock site', 'active', false);
SELECT setval('warehouses_id_seq', 20);
-- the production shape: a NULL-warehouse row and plain rows, all lots NULL
INSERT INTO stock_levels (profile_id, product_id, warehouse_id, qty_on_hand) VALUES (102, 2, NULL, 0), (102, 3, 4, 0);
-- legacy POs exist before the migration (id 1..5 in production)
INSERT INTO purchase_orders (id, po_number, status, buyer_profile_id, items, metadata) VALUES
  (1, 'PO-LEGACY-1', 'accepted', 102, '[{"product_id":2,"item_name":"Fixture FG A","quantity":100,"unit_price":26.52}]', '{"srm_supplier_id":12}'),
  (5, 'PO-LEGACY-5', 'sent', 102, '[{"product_id":2,"item_name":"Fixture FG A","quantity":10,"unit_price":26.52}]', '{"srm_supplier_id":12}');
SELECT setval('purchase_orders_id_seq', 5);
`);

function applyFile(path: string) {
  execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', path], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
applyFile(migration);
applyFile(migrationFix);
function reapply() {
  applyFile(migration);
  applyFile(migrationFix);
}

const post = (args: string) => j(`SELECT public.bfg_post_stock(${args})::text;`);

test('migration applies twice and keeps the NULL-warehouse row untouched', () => {
  assert.equal(psql(`SELECT count(*) FROM stock_levels WHERE warehouse_id IS NULL;`), '1');
  assert.match(psql(`SELECT indexdef FROM pg_indexes WHERE indexname = 'stock_levels_profile_product_wh_lot_uq';`), /COALESCE\(warehouse_id, \(0\)::bigint\)/);
  assert.equal(psql(`SELECT count(*) FROM pg_constraint WHERE conname LIKE 'stock_levels_%' AND contype = 'c' AND convalidated;`), '3');
});

test('anon and authenticated cannot execute the functions; service_role can', () => {
  for (const fn of ['bfg_post_stock', 'bfg_transfer_stock', 'bfg_receive_po', 'bfg_close_po_short', 'bfg_po_journal_timing']) {
    const row = psql(`SELECT has_function_privilege('anon', p.oid, 'EXECUTE')::text || ',' ||
      has_function_privilege('authenticated', p.oid, 'EXECUTE')::text || ',' ||
      has_function_privilege('service_role', p.oid, 'EXECUTE')::text || ',' || p.prosecdef::text
      FROM pg_proc p WHERE p.proname = '${fn}' AND p.pronamespace = 'public'::regnamespace;`);
    assert.equal(row, 'false,false,true,true', fn);
  }
});

test('qty_available is generated; writing it is refused; the poster never writes it', () => {
  const att = psql(`SELECT a.attgenerated FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    WHERE c.relname = 'stock_levels' AND a.attname = 'qty_available';`);
  assert.equal(att, 's');
  assert.match(psqlErr(`INSERT INTO stock_levels (profile_id, product_id, warehouse_id, qty_on_hand, qty_reserved, qty_available) VALUES (102, 2, 4, 1, 0, 1);`), /428C9|generated column/i);
  const src = psql(`SELECT pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.proname = 'bfg_post_stock' AND p.pronamespace = 'public'::regnamespace;`);
  assert.doesNotMatch(src, /INSERT INTO public\.stock_levels \([^;]*qty_available/);
  assert.doesNotMatch(src, /qty_available\s*=\s*v_next/);
});

test('receive creates the level, the movement and the product roll-up', () => {
  const r = post(`p_profile_id => 102, p_product_id => 2, p_warehouse_id => 4, p_qty => 100, p_movement_type => 'receive', p_actor => 'test', p_idempotency_key => 'k-receive-1', p_reference => 'MANUAL'`);
  assert.equal(r.ok, true);
  assert.equal(r.idempotent_replay, false);
  assert.equal(Number(r.qty_on_hand), 100);
  assert.equal(Number(r.qty_available), 100);
  assert.equal(psql(`SELECT qty_on_hand::int FROM products WHERE id = 2;`), '100');
  assert.equal(Number(psql(`SELECT unit_cost FROM stock_movements WHERE id = ${r.movement_id};`)), 26.52);
  assert.equal(psql(`SELECT created_by || ',' || length(onchain_hash) FROM stock_movements WHERE id = ${r.movement_id};`), 'test,64');
});

test('same idempotency key replays without posting again', () => {
  const r = post(`p_profile_id => 102, p_product_id => 2, p_warehouse_id => 4, p_qty => 100, p_movement_type => 'receive', p_actor => 'test', p_idempotency_key => 'k-receive-1'`);
  assert.equal(r.idempotent_replay, true);
  assert.equal(Number(r.qty_on_hand), 100);
  assert.equal(psql(`SELECT count(*) FROM stock_movements WHERE idempotency_key = 'k-receive-1';`), '1');
  const conflict = psqlErr(`SELECT public.bfg_post_stock(p_profile_id => 102, p_product_id => 3, p_warehouse_id => 4, p_qty => 1, p_movement_type => 'receive', p_actor => 'test', p_idempotency_key => 'k-receive-1');`);
  assert.match(conflict, /BFG_IDEMPOTENCY_CONFLICT/);
});

test('issue beyond on-hand raises BFG_NEGATIVE_STOCK and changes nothing', () => {
  const err = psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 150, 'issue', 'test');`);
  assert.match(err, /BFG_NEGATIVE_STOCK/);
  assert.equal(psql(`SELECT qty_on_hand::int FROM stock_levels WHERE product_id = 2 AND warehouse_id = 4;`), '100');
});

test('absolute count computes the delta under the lock', () => {
  const r = post(`p_profile_id => 102, p_product_id => 2, p_warehouse_id => 4, p_qty => 80, p_movement_type => 'count', p_actor => 'test', p_mode => 'absolute', p_reference => 'RECOUNT'`);
  assert.equal(Number(r.movement_qty), -20);
  assert.equal(Number(r.qty_on_hand), 80);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 5, 'receive', 'test', 'absolute');`), /BFG_INVALID_MOVEMENT_TYPE/);
});

test('reservations: reserve, refuse over-available, sale consumes, release floor', () => {
  let r = post(`102, 2, 4, 50, 'reserve', 'test', 'reserve'`);
  assert.equal(Number(r.qty_reserved), 50);
  assert.equal(Number(r.qty_available), 30);
  assert.equal(Number(r.movement_qty), 0);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 40, 'reserve', 'test', 'reserve');`), /BFG_INSUFFICIENT_AVAILABLE/);
  // a sale that ignores the reservation may only take available stock
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 40, 'sale', 'test');`), /BFG_INSUFFICIENT_AVAILABLE/);
  r = post(`p_profile_id => 102, p_product_id => 2, p_warehouse_id => 4, p_qty => 40, p_movement_type => 'sale', p_actor => 'test', p_reference => 'INV-0001', p_reference_type => 'invoice', p_release_reserved => true`);
  assert.equal(Number(r.qty_on_hand), 40);
  assert.equal(Number(r.qty_reserved), 10);
  assert.equal(Number(r.reserved_delta), -40);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 20, 'release', 'test', 'release');`), /BFG_RESERVED_NEGATIVE/);
  r = post(`102, 2, 4, 10, 'release', 'test', 'release'`);
  assert.equal(Number(r.qty_reserved), 0);
  assert.equal(Number(r.qty_available), 40);
  assert.equal(psql(`SELECT qty_available::int FROM stock_levels WHERE product_id = 2 AND warehouse_id = 4;`), '40');
});

test('reservation keys: release / sale free only what that key holds', () => {
  const base = `p_profile_id => 102, p_product_id => 2, p_warehouse_id => 4, p_actor => 'test'`;
  post(`${base}, p_qty => 10, p_movement_type => 'reserve', p_mode => 'reserve', p_reservation_key => 'order-A', p_idempotency_key => 'A:reserve'`);
  let r = post(`${base}, p_qty => 5, p_movement_type => 'reserve', p_mode => 'reserve', p_reservation_key => 'order-B', p_idempotency_key => 'B:reserve'`);
  assert.equal(Number(r.qty_reserved), 15);
  // a key that never reserved anything is a no-op: it cannot free order A or B
  r = post(`${base}, p_qty => 10, p_movement_type => 'release', p_mode => 'release', p_reservation_key => 'order-C'`);
  assert.equal(Number(r.reserved_delta), 0);
  assert.equal(Number(r.qty_reserved), 15);
  // releasing more than A holds frees only A's 10
  r = post(`${base}, p_qty => 20, p_movement_type => 'release', p_mode => 'release', p_reservation_key => 'order-A', p_idempotency_key => 'A:release'`);
  assert.equal(Number(r.reserved_delta), -10);
  assert.equal(Number(r.qty_reserved), 5);
  // a sale with B's key consumes B's hold in the same transaction
  r = post(`${base}, p_qty => 8, p_movement_type => 'sale', p_reservation_key => 'order-B', p_reference => 'INV-0002', p_reference_type => 'invoice', p_idempotency_key => 'B:sale'`);
  assert.equal(Number(r.qty_on_hand), 32);
  assert.equal(Number(r.reserved_delta), -5);
  assert.equal(Number(r.qty_reserved), 0);
  r = post(`${base}, p_qty => 8, p_movement_type => 'sale', p_reservation_key => 'order-B', p_reference => 'INV-0002', p_reference_type => 'invoice', p_idempotency_key => 'B:sale'`);
  assert.equal(r.idempotent_replay, true);
  assert.equal(Number(r.qty_on_hand), 32);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(${base}, p_qty => 1, p_movement_type => 'receive', p_reservation_key => 'x');`), /BFG_INVALID_ARGUMENT/);
  // reset to the earlier state for the tests below
  post(`${base}, p_qty => 40, p_movement_type => 'count', p_mode => 'absolute'`);
});

test('inactive / no-stock warehouses, helpers and limits', () => {
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 5, 1, 'receive', 'test');`), /BFG_NOT_FOUND/);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 6, 1, 'receive', 'test');`), /BFG_NOT_FOUND/);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 1000000001, 'receive', 'test');`), /qty out of range/);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(p_profile_id => 102, p_product_id => 2, p_warehouse_id => 4, p_qty => 1, p_movement_type => 'receive', p_actor => 'test', p_reason => repeat('x', 501));`), /500 characters/);
  for (const fn of ['bfg__raise', 'bfg__try_numeric']) {
    assert.equal(
      psql(`SELECT has_function_privilege('service_role', p.oid, 'EXECUTE')::text FROM pg_proc p WHERE p.proname = '${fn}' AND p.pronamespace = 'public'::regnamespace;`),
      'false',
      fn
    );
  }
  assert.equal(
    psql(`SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'bfg%' AND prosecdef AND NOT ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig));`),
    '0'
  );
});

test('lot receive keys its own level row and the lot ledger', () => {
  const r = post(`p_profile_id => 102, p_product_id => 4, p_warehouse_id => 1, p_qty => 12, p_movement_type => 'receive', p_actor => 'test', p_lot_number => 'LOT-A', p_expiry_date => '2027-06-30', p_movement_meta => '{"manufactured_date":"2026-12-01"}'`);
  assert.equal(r.lot_number, 'LOT-A');
  assert.equal(psql(`SELECT qty_on_hand::int || ',' || warehouse_id || ',' || manufactured_date FROM inventory_lots WHERE lot_number = 'LOT-A';`), '12,1,2026-12-01');
  post(`p_profile_id => 102, p_product_id => 4, p_warehouse_id => 1, p_qty => 3, p_movement_type => 'receive', p_actor => 'test'`);
  assert.equal(psql(`SELECT count(*) FROM stock_levels WHERE product_id = 4;`), '2');
  assert.equal(psql(`SELECT qty_on_hand::int FROM products WHERE id = 4;`), '15');
});

test('tenant and argument checks', () => {
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 9, 4, 1, 'receive', 'test');`), /BFG_NOT_FOUND/);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 8, 1, 'receive', 'test');`), /BFG_NOT_FOUND/);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 1, 'transfer_out', 'test');`), /BFG_INVALID_MOVEMENT_TYPE/);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 1, 'receive', '  ');`), /BFG_INVALID_ARGUMENT/);
  assert.match(psqlErr(`SELECT public.bfg_post_stock(102, 2, 4, 0, 'adjustment', 'test');`), /BFG_INVALID_ARGUMENT/);
});

test('constraints stop direct writes that bypass the poster', () => {
  assert.match(psqlErr(`UPDATE stock_levels SET qty_on_hand = -1 WHERE product_id = 2 AND warehouse_id = 4;`), /stock_levels_qty_on_hand_nonneg/);
  assert.match(psqlErr(`INSERT INTO stock_levels (profile_id, product_id, warehouse_id, qty_on_hand) VALUES (102, 2, 4, 1);`), /stock_levels_profile_product_wh_lot_uq/);
  assert.match(psqlErr(`INSERT INTO stock_levels (profile_id, product_id, warehouse_id, qty_on_hand) VALUES (102, 2, NULL, 1);`), /stock_levels_profile_product_wh_lot_uq/);
});

test('two-leg transfer is atomic and idempotent', () => {
  const t = j(`SELECT public.bfg_transfer_stock(p_profile_id => 102, p_product_id => 2, p_from_warehouse_id => 4, p_to_warehouse_id => 2, p_qty => 15, p_actor => 'test', p_idempotency_key => 'trf-1', p_reference => 'TRF-1')::text;`);
  assert.equal(Number((t.from as Record<string, unknown>).qty_on_hand), 25);
  assert.equal(Number((t.to as Record<string, unknown>).qty_on_hand), 15);
  const again = j(`SELECT public.bfg_transfer_stock(p_profile_id => 102, p_product_id => 2, p_from_warehouse_id => 4, p_to_warehouse_id => 2, p_qty => 15, p_actor => 'test', p_idempotency_key => 'trf-1')::text;`);
  assert.equal(again.idempotent_replay, true);
  assert.equal(again.issue_movement_id, t.issue_movement_id);
  const before = psql(`SELECT count(*) FROM stock_movements;`);
  assert.match(psqlErr(`SELECT public.bfg_transfer_stock(102, 2, 4, 2, 999, 'test');`), /BFG_NEGATIVE_STOCK/);
  assert.equal(psql(`SELECT count(*) FROM stock_movements;`), before);
  assert.equal(psql(`SELECT movement_type || ':' || from_warehouse_id || '>' || to_warehouse_id FROM stock_movements WHERE id = ${t.receive_movement_id};`), 'transfer_receive:4>2');
  assert.equal(psql(`SELECT qty_on_hand::int FROM products WHERE id = 2;`), '40');
});

test('journal timing: legacy POs keep accept, new POs book on receipt', () => {
  assert.equal(psql(`SELECT public.bfg_po_journal_timing(1);`), 'accept');
  assert.equal(psql(`SELECT public.bfg_po_journal_timing(5);`), 'accept');
  assert.equal(psql(`SELECT public.bfg_po_journal_timing(6);`), 'receipt');
});

// new PO (created after the migration) with two lines
psql(`INSERT INTO purchase_orders (id, po_number, status, buyer_profile_id, items, metadata) VALUES
  (6, 'PO-NEW-6', 'accepted', 102, '[{"product_id":2,"item_name":"Fixture FG A","quantity":100,"unit_price":26.52},{"product_id":4,"item_name":"Lot tracked","quantity":10,"unit_price":10}]', '{"srm_supplier_id":12}'),
  (7, 'PO-NEW-7', 'sent', 102, '[{"product_id":3,"item_name":"Fixture FG B","quantity":50,"unit_price":30}]', '{}');`);

test('re-applying the migration after new POs exist keeps the cut-off', () => {
  reapply();
  assert.equal(psql(`SELECT public.bfg_po_journal_timing(6);`), 'receipt');
  assert.match(psql(`SELECT obj_description('public.bfg_po_journal_timing(bigint)'::regprocedure);`), /cut-off purchase_orders.id = 5 /);
});

const receive = (args: string) => j(`SELECT public.bfg_receive_po(${args})::text;`);

test('dry run plans a receipt and writes nothing', () => {
  const before = psql(`SELECT count(*) FROM stock_movements;`);
  const r = receive(`p_profile_id => 102, p_po_id => 6, p_receipt_ref => 'GRN-DRY', p_actor => 'test', p_dry_run => true, p_lines => '[{"line_index":0,"received_qty":40}]'`);
  assert.equal(r.dry_run, true);
  assert.equal(r.receipt_id, null);
  assert.equal(Number(r.total_cost), 1060.8);
  assert.equal(psql(`SELECT count(*) FROM stock_movements;`), before);
  assert.equal(psql(`SELECT count(*) FROM po_receipts;`), '0');
  assert.equal(psql(`SELECT status FROM purchase_orders WHERE id = 6;`), 'accepted');
});

test('lot is required only for lot-tracked products', () => {
  assert.match(psqlErr(`SELECT public.bfg_receive_po(102, 6, 'GRN-X', '[{"line_index":1,"received_qty":5}]', 'test');`), /BFG_LOT_REQUIRED/);
  assert.equal(psql(`SELECT count(*) FROM po_receipts;`), '0');
});

test('partial receipt x2 (under), into the supplier DC by default', () => {
  const r1 = receive(`p_profile_id => 102, p_po_id => 6, p_receipt_ref => 'GRN-1', p_actor => 'test', p_idempotency_key => 'portal:6:GRN-1', p_lines => '[{"line_index":0,"received_qty":40,"production_date":"2026-12-01"}]'`);
  assert.equal(r1.warehouse_id, 1);
  assert.equal(r1.receipt_status, 'partially_received');
  assert.equal(r1.po_status, 'partially_received');
  assert.equal(r1.journal_timing, 'receipt');
  assert.equal(r1.journal_status, 'pending');
  const l1 = (r1.lines as Array<Record<string, unknown>>)[0];
  assert.equal(Number(l1.variance_qty), -60);
  const r2 = receive(`p_profile_id => 102, p_po_id => 6, p_receipt_ref => 'GRN-2', p_actor => 'test', p_warehouse_id => 4, p_lines => '[{"line_index":0,"received_qty":60},{"line_index":1,"received_qty":4,"lot_number":"LOT-B","production_date":"2026-11-30"}]'`);
  assert.equal(r2.warehouse_id, 4);
  assert.equal(r2.receipt_status, 'partially_received');
  assert.equal(Number(r2.total_cost), 1631.2);
  assert.equal(psql(`SELECT delivered_quantity::int FROM purchase_orders WHERE id = 6;`), '104');
  assert.equal(psql(`SELECT reference || ',' || reference_type || ',' || reference_id FROM stock_movements WHERE idempotency_key LIKE 'po_receipt_line:%' ORDER BY id LIMIT 1;`), 'PO-NEW-6,purchase_order,6');
});

test('over receipt needs a reason and is never capped', () => {
  assert.match(psqlErr(`SELECT public.bfg_receive_po(102, 6, 'GRN-3', '[{"line_index":1,"received_qty":8,"lot_number":"LOT-C"}]', 'test');`), /BFG_VARIANCE_REASON_REQUIRED/);
  const r = receive(`p_profile_id => 102, p_po_id => 6, p_receipt_ref => 'GRN-3', p_actor => 'test', p_lines => '[{"line_index":1,"received_qty":8,"lot_number":"LOT-C","variance_reason":"supplier sent a full case"}]'`);
  assert.equal(r.receipt_status, 'over_received');
  const line = (r.lines as Array<Record<string, unknown>>)[0];
  assert.equal(Number(line.variance_qty), 2);
  assert.equal(psql(`SELECT (metadata->'received_by_line'->'1'->>'received') FROM purchase_orders WHERE id = 6;`), '12');
});

test('receipt replay by key or by ref returns the first receipt', () => {
  const byKey = receive(`p_profile_id => 102, p_po_id => 6, p_receipt_ref => 'GRN-1', p_actor => 'test', p_idempotency_key => 'portal:6:GRN-1', p_lines => '[{"line_index":0,"received_qty":40}]'`);
  assert.equal(byKey.idempotent_replay, true);
  const byRef = receive(`p_profile_id => 102, p_po_id => 6, p_receipt_ref => 'GRN-2', p_actor => 'test', p_lines => '[{"line_index":0,"received_qty":999}]'`);
  assert.equal(byRef.idempotent_replay, true);
  assert.equal(Number(byRef.total_qty), 64);
  assert.equal(psql(`SELECT count(*) FROM po_receipts WHERE po_id = 6;`), '3');
  assert.match(psqlErr(`SELECT public.bfg_receive_po(102, 7, 'GRN-OTHER', '[{"line_index":0,"received_qty":1}]', 'test', NULL, NULL, NULL, 'portal:6:GRN-1');`), /BFG_IDEMPOTENCY_CONFLICT/);
});

test('exact receipt sets received; close short records the shortfall', () => {
  const r = receive(`p_profile_id => 102, p_po_id => 7, p_receipt_ref => 'GRN-7A', p_actor => 'test', p_lines => '[{"line_index":0,"received_qty":30}]'`);
  assert.equal(r.po_status, 'partially_received');
  assert.equal(r.warehouse_id, 4); // no supplier DC stamp -> default warehouse
  const c = j(`SELECT public.bfg_close_po_short(102, 7, 'test', 'supplier out of stock')::text;`);
  assert.equal(c.po_status, 'closed_short');
  assert.equal(psql(`SELECT metadata->'short_by_line'->'0'->>'short' FROM purchase_orders WHERE id = 7;`), '20');
  const again = j(`SELECT public.bfg_close_po_short(102, 7, 'test', 'again')::text;`);
  assert.equal(again.idempotent_replay, true);
  assert.match(psqlErr(`SELECT public.bfg_receive_po(102, 7, 'GRN-7B', '[{"line_index":0,"received_qty":1}]', 'test');`), /BFG_PO_NOT_RECEIVABLE/);
});

test('a PO completed by the OTIFEF step can still be received; status is kept', () => {
  psql(`INSERT INTO purchase_orders (id, po_number, status, buyer_profile_id, items, metadata) VALUES
    (8, 'PO-NEW-8', 'completed', 102, '[{"product_id":3,"item_name":"Fixture FG B","quantity":5,"unit_price":30}]', '{}');`);
  const r = receive(`p_profile_id => 102, p_po_id => 8, p_receipt_ref => 'GRN-8A', p_actor => 'test', p_lines => '[{"line_index":0,"received_qty":2}]'`);
  assert.equal(r.receipt_status, 'partially_received');
  assert.equal(psql(`SELECT status || ',' || (metadata->>'receipt_status') FROM purchase_orders WHERE id = 8;`), 'completed,partially_received');
});

test('legacy PO receipt posts stock but no journal is owed', () => {
  const r = receive(`p_profile_id => 102, p_po_id => 1, p_receipt_ref => 'GRN-L1', p_actor => 'test', p_lines => '[{"line_index":0,"received_qty":100}]'`);
  assert.equal(r.journal_timing, 'accept');
  assert.equal(r.journal_status, 'not_required');
  assert.equal(r.receipt_status, 'received');
  assert.equal(r.po_status, 'received');
});

test('one po_receipt journal per receipt', () => {
  psql(`INSERT INTO journal_entries (profile_id, source, source_id) VALUES (102, 'po_receipt', '1');`);
  assert.match(psqlErr(`INSERT INTO journal_entries (profile_id, source, source_id) VALUES (102, 'po_receipt', '1');`), /journal_entries_po_receipt_source_uq/);
  // other sources are not affected
  psql(`INSERT INTO journal_entries (profile_id, source, source_id) VALUES (102, 'po_inventory', '6'), (102, 'po_inventory', '6');`);
});

test('po_receipts tables deny anon/authenticated', () => {
  const pol = psql(`SELECT string_agg(polname, ',' ORDER BY polname) FROM pg_policy WHERE polrelid = 'public.po_receipts'::regclass;`);
  assert.equal(pol, 'sa_deny_anon,sa_deny_authenticated');
  assert.equal(psql(`SELECT has_table_privilege('anon', 'public.po_receipt_lines', 'SELECT')::text;`), 'false');
});

async function concurrency() {
  // 30 parallel sessions each issue 1 from a level of 20: exactly 20 succeed.
  post(`p_profile_id => 102, p_product_id => 3, p_warehouse_id => 4, p_qty => 20, p_movement_type => 'count', p_actor => 'test', p_mode => 'absolute'`);
  const runs = Array.from({ length: 30 }, (_, i) =>
    execFileAsync('psql', [url, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c',
      `SELECT public.bfg_post_stock(102, 3, 4, 1, 'issue', 'race-${i}');`])
      .then(() => 'ok')
      .catch((e: { stderr?: string }) => (/BFG_NEGATIVE_STOCK/.test(String(e.stderr)) ? 'neg' : `err:${e.stderr}`))
  );
  const results = await Promise.all(runs);
  assert.equal(results.filter((r) => r === 'ok').length, 20, results.join(' '));
  assert.equal(results.filter((r) => r === 'neg').length, 10);
  assert.equal(psql(`SELECT qty_on_hand::int FROM stock_levels WHERE product_id = 3 AND warehouse_id = 4;`), '0');
  assert.equal(psql(`SELECT qty_on_hand::int FROM products WHERE id = 3;`), psql(`SELECT sum(qty_on_hand)::int FROM stock_levels WHERE product_id = 3;`));
  passed += 1;
  console.log('ok - 30 concurrent issues against 20 on hand: 20 post, 10 BFG_NEGATIVE_STOCK, never below 0');
}

concurrency()
  .then(() => {
    console.log(`\n${passed} passed`);
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
