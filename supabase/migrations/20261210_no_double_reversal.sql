-- No double reversal (Big Five Foods and every other profile). NOT APPLIED: needs Dr Craig Muller's separate approval.
--
-- Gap: a shop invoice whose journal was already reversed (for example by the 10 Dec 2026 shop-sale correction, which
-- reversed the portal's duplicate bfg_shop_invoice entries and stamped them reversed_by_journal_id) can later be voided in
-- the shop. The portal's postInvoiceVoid() only looks for its own bfg_shop_invoice_void entry, so it would post a SECOND
-- reversal of the same journal.
--
-- This guard refuses, at the database level and whichever system posts it, a reversal of a journal that is already reversed:
--   * source 'reversal' (SupplierAdvisor® reversePostedJournal, invoice voids, the journals API) -> target =
--     metadata.reverses_journal_id, else a numeric source_id;
--   * source 'bfg_shop_invoice_void' (portal, via bfg_post_journal_entry) -> target = the bfg_shop_invoice entry with the
--     same source_id.
-- A target counts as already reversed when its metadata has reversed_by_journal_id, or when another posted reversal or
-- bfg_shop_invoice_void already points at it. A reversal of a reversal (undoing a reversal) targets the reversal entry, so it
-- is only refused if that reversal entry was itself reversed.
-- Concurrent reversals of the same target are serialised with a transaction-scoped advisory lock.
-- The refusal raises P0001 with hint 'ledger_already_reversed'. The portal maps unknown hints to "failed" and logs them
-- (best effort; the invoice void itself still saves). SupplierAdvisor® treats it as "already reversed" (skipped).
-- Existing rows are not touched. No tables or columns change.

create or replace function public.sa_reversal_target_id(p_profile_id bigint, p_source text, p_source_id text, p_metadata jsonb)
returns bigint
language sql
stable
set search_path to ''
as $$
  select case
    when p_source = 'reversal' then (
      select je.id from public.journal_entries je
       where je.profile_id = p_profile_id
         and je.id::text = coalesce(nullif(p_metadata ->> 'reverses_journal_id', ''), p_source_id)
       limit 1)
    when p_source = 'bfg_shop_invoice_void' then (
      select je.id from public.journal_entries je
       where je.profile_id = p_profile_id
         and je.source = 'bfg_shop_invoice'
         and je.source_id = p_source_id
       limit 1)
    else null
  end
$$;

create or replace function public.sa_journal_already_reversed(p_profile_id bigint, p_target_id bigint)
returns text
language sql
stable
set search_path to ''
as $$
  select coalesce(
    (select r.entry_number
       from public.journal_entries t
       join public.journal_entries r on r.id::text = t.metadata ->> 'reversed_by_journal_id'
      where t.id = p_target_id and t.profile_id = p_profile_id
      limit 1),
    (select case when (t.metadata ->> 'reversed_by_journal_id') is not null then 'journal id ' || (t.metadata ->> 'reversed_by_journal_id') end
       from public.journal_entries t
      where t.id = p_target_id and t.profile_id = p_profile_id),
    (select r.entry_number
       from public.journal_entries r
       join public.journal_entries t on t.id = p_target_id and t.profile_id = p_profile_id
      where r.profile_id = p_profile_id
        and coalesce(r.status, 'posted') = 'posted'
        and (
          (r.source = 'reversal'
             and coalesce(nullif(r.metadata ->> 'reverses_journal_id', ''), r.source_id) = t.id::text)
          or (r.source = 'bfg_shop_invoice_void'
             and t.source = 'bfg_shop_invoice'
             and r.source_id = t.source_id)
        )
      order by r.id
      limit 1)
  )
$$;

create or replace function public.sa_guard_no_double_reversal()
returns trigger
language plpgsql
set search_path to ''
as $$
declare
  target_id bigint;
  prior text;
  target_no text;
begin
  if new.source is null or new.source not in ('reversal', 'bfg_shop_invoice_void') then
    return new;
  end if;
  target_id := public.sa_reversal_target_id(new.profile_id, new.source, new.source_id, coalesce(new.metadata, '{}'::jsonb));
  if target_id is null then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext('sa_no_double_reversal'), hashtext(new.profile_id::text || ':' || target_id::text));
  prior := public.sa_journal_already_reversed(new.profile_id, target_id);
  if prior is not null then
    select entry_number into target_no from public.journal_entries where id = target_id;
    raise exception 'Journal % is already reversed by %; a second reversal is not posted.', coalesce(target_no, target_id::text), prior
      using errcode = 'P0001', hint = 'ledger_already_reversed';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_no_double_reversal on public.journal_entries;
create trigger trg_no_double_reversal
  before insert on public.journal_entries
  for each row
  when (new.source in ('reversal', 'bfg_shop_invoice_void'))
  execute function public.sa_guard_no_double_reversal();
