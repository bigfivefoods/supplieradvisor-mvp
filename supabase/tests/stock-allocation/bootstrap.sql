-- Minimal stand-in for the production tables the stock engine touches (columns as in production, 10 Dec 2026).
-- LOCAL / CI ONLY. Never run against production. Used by supabase/tests/stock-allocation/run.sh.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;

CREATE TABLE public.profiles (id bigint PRIMARY KEY);
CREATE TABLE public.products (
  id bigint PRIMARY KEY, profile_id bigint REFERENCES public.profiles(id), name text NOT NULL, sku text,
  cost_price numeric, qty_on_hand numeric DEFAULT 0, reorder_level numeric DEFAULT 0, reorder_qty numeric DEFAULT 0,
  updated_at timestamptz DEFAULT now());
CREATE TABLE public.warehouses (
  id bigserial PRIMARY KEY, profile_id bigint, name text NOT NULL, code text, is_default boolean DEFAULT false,
  is_active boolean DEFAULT true, status text DEFAULT 'active', allow_stock boolean DEFAULT true,
  metadata jsonb DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.stock_levels (
  id bigserial PRIMARY KEY, profile_id bigint REFERENCES public.profiles(id), product_id bigint REFERENCES public.products(id),
  warehouse_id bigint, qty_on_hand numeric NOT NULL DEFAULT 0, qty_reserved numeric NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  qty_available numeric GENERATED ALWAYS AS (qty_on_hand - qty_reserved) STORED,
  reorder_level numeric DEFAULT 0, lot_number text, expiry_date date, bin_location text);
CREATE TABLE public.stock_movements (
  id bigserial PRIMARY KEY, container_id bigint, product_id bigint, movement_type text NOT NULL, quantity numeric NOT NULL,
  batch_number text, reference text, performed_by uuid, notes text, created_at timestamptz DEFAULT now(), profile_id bigint,
  warehouse_id bigint, from_warehouse_id bigint, to_warehouse_id bigint, unit_cost numeric DEFAULT 0, reference_type text,
  reference_id text, created_by text, onchain_hash text, lot_number text, serial_number text, expiry_date date, gtin14 text,
  scan_raw text);
CREATE TABLE public.inventory_lots (
  id bigserial PRIMARY KEY, profile_id bigint, product_id bigint, lot_number text NOT NULL, expiry_date date, best_before date,
  manufactured_date date, qty_on_hand numeric NOT NULL DEFAULT 0, warehouse_id bigint, container_id bigint,
  status text DEFAULT 'active', supplier_ref text, notes text, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), gtin14 text);
CREATE TABLE public.purchase_orders (id bigserial PRIMARY KEY, profile_id bigint, status text, items jsonb, metadata jsonb DEFAULT '{}'::jsonb);
CREATE TABLE public.chart_of_accounts (id bigserial PRIMARY KEY, profile_id bigint, code text NOT NULL, name text NOT NULL, account_type text NOT NULL DEFAULT 'asset');
CREATE TABLE public.journal_entries (
  id bigserial PRIMARY KEY, profile_id bigint, entry_date date NOT NULL DEFAULT CURRENT_DATE, memo text,
  status text NOT NULL DEFAULT 'posted', source text, source_id text, created_by text, created_at timestamptz NOT NULL DEFAULT now(),
  entry_number text, metadata jsonb DEFAULT '{}'::jsonb);
CREATE TABLE public.journal_lines (
  id bigserial PRIMARY KEY, journal_entry_id bigint, account_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0,
  memo text, profile_id bigint);
