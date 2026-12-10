-- One shop sale, one set of books (Big Five Foods, profile 102). NOT APPLIED: needs Dr Craig Muller's approval.
--
-- Two writers post the same bigfivegroup.africa shop sale into journal_entries:
--   * SupplierAdvisor® shop sync -> Finance invoice -> invoice_recognition / invoice_settlement
--   * the shop's own ledger (BILLING_LEDGER_MODE=post) -> bfg_shop_invoice / bfg_shop_payment via bfg_post_journal_entry()
-- Both were live from 7 Dec 2026, so every shop sale since then was recognised twice.
--
-- This guard lets whichever writer books a shop order first own it, and refuses the second:
--   * a bfg_shop_invoice / bfg_shop_payment for an order that already has a live invoice_recognition;
--   * an invoice_recognition for an order that already has a live bfg_shop_invoice.
-- The refusal raises P0001 with hint 'ledger_invalid', which bfg_post_journal_entry() callers already treat as
-- "rejected, logged, the invoice still saves". No tables or columns change.

create or replace function public.sa_shop_order_ref_for_journal(p_source text, p_metadata jsonb)
returns text
language sql
stable
set search_path to ''
as $$
  select case
    when p_source in ('bfg_shop_invoice', 'bfg_shop_payment') then (
      select so.reference
        from public.shop_invoices si
        join public.shop_orders so on so.id = si.order_id
       where si.id::text = p_metadata ->> 'invoice_id'
       limit 1)
    when p_source = 'invoice_recognition' then (
      select ci.metadata ->> 'shop_order_ref'
        from public.invoices i
        join public.customer_invoices ci on ci.id = nullif(i.metadata ->> 'crm_invoice_id', '')::bigint
       where i.id = nullif(p_metadata ->> 'invoice_id', '')::bigint
       limit 1)
    else null
  end
$$;

create or replace function public.sa_guard_one_poster_per_shop_sale()
returns trigger
language plpgsql
set search_path to ''
as $$
declare
  ref text;
  clash text;
begin
  if new.source not in ('bfg_shop_invoice', 'bfg_shop_payment', 'invoice_recognition') then
    return new;
  end if;
  ref := public.sa_shop_order_ref_for_journal(new.source, coalesce(new.metadata, '{}'::jsonb));
  if ref is null or ref = '' then
    return new;
  end if;

  if new.source in ('bfg_shop_invoice', 'bfg_shop_payment') then
    select je.entry_number into clash
      from public.journal_entries je
     where je.profile_id = new.profile_id
       and je.source = 'invoice_recognition'
       and coalesce(je.status, 'posted') = 'posted'
       and (je.metadata ->> 'reversed_by_journal_id') is null
       and public.sa_shop_order_ref_for_journal(je.source, je.metadata) = ref
     limit 1;
  else
    select je.entry_number into clash
      from public.journal_entries je
     where je.profile_id = new.profile_id
       and je.source = 'bfg_shop_invoice'
       and coalesce(je.status, 'posted') = 'posted'
       and (je.metadata ->> 'reversed_by_journal_id') is null
       and not exists (
         select 1 from public.journal_entries v
          where v.profile_id = je.profile_id and v.source = 'bfg_shop_invoice_void' and v.source_id = je.source_id)
       and public.sa_shop_order_ref_for_journal(je.source, je.metadata) = ref
     limit 1;
  end if;

  if clash is not null then
    raise exception 'Shop order % is already in the books as %; it is not posted twice.', ref, clash
      using errcode = 'P0001', hint = 'ledger_invalid';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_one_poster_per_shop_sale on public.journal_entries;
create trigger trg_one_poster_per_shop_sale
  before insert on public.journal_entries
  for each row
  when (new.source in ('bfg_shop_invoice', 'bfg_shop_payment', 'invoice_recognition'))
  execute function public.sa_guard_one_poster_per_shop_sale();
