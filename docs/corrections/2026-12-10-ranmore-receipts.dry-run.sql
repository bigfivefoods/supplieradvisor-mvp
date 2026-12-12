-- DRY RUN ONLY (SELECT). Ranmore / Feed More receipts JE-01308 and JE-01309, option 1. NOT APPLIED; writes nothing.
-- Companion to 2026-12-10-ranmore-receipts.apply.sql. The four proposed journals are modelled as rows in a CTE and added to the
-- posted ledger of profile 102, so the "after" figures are computed without touching production.
-- Per invoice: receivable = AR 1180-0000325 lines tagged with that shop invoice (new journals carry metadata.shop_invoice_number;
-- existing lines are matched on the shop invoice number in the memo).
with plan(receipt, bank_tx, shop_invoice, gross, ex_vat, vat) as (values
  ('JE-01309', 'ce8fb28f-3c02-4be3-88f3-4b6d63634c04'::uuid, 'INV-2026-0007', 19688.00::numeric, 17120.00::numeric, 2568.00::numeric),
  ('JE-01308', '2df6a439-49d2-416b-88a5-dd120f86f89a'::uuid, 'INV-2026-0008',  3082.00,          2680.00,           402.00)
),
proposed(shop_invoice, kind, code, debit, credit) as (
  select shop_invoice, 'A recognise', '1180-0000325', gross, 0 from plan
  union all select shop_invoice, 'A recognise', '4100', 0, ex_vat from plan
  union all select shop_invoice, 'A recognise', '2120', 0, vat from plan
  union all select shop_invoice, 'B settle',    '4100', gross, 0 from plan
  union all select shop_invoice, 'B settle',    '1180-0000325', 0, gross from plan
),
ledger as (
  select je.entry_date, c.code, c.account_type, jl.debit, jl.credit,
         coalesce(je.metadata->>'shop_invoice_number', '') || ' ' || coalesce(je.memo, '') as tag
    from public.journal_entries je
    join public.journal_lines jl on jl.journal_entry_id = je.id
    join public.chart_of_accounts c on c.id = jl.account_id
   where je.profile_id = 102 and je.status = 'posted'
),
totals as (
  select 'before' phase, * from (
    select
      sum(case when entry_date between '2026-03-01' and '2027-02-28' and account_type='revenue' then credit-debit else 0 end) fy_revenue,
      sum(case when entry_date between '2026-12-01' and '2026-12-31' and account_type='revenue' then credit-debit else 0 end) dec_revenue,
      sum(case when entry_date between '2026-11-01' and '2026-12-31' and code='2120' then credit-debit else 0 end) vat_output_nov_dec,
      sum(case when code='1180-0000325' then debit-credit else 0 end) ar_1180_0000325,
      sum(case when code='1110' then debit-credit else 0 end) bank_1110,
      sum(debit) debits, sum(credit) credits
    from ledger) b
  union all
  select 'after', * from (
    select
      sum(case when entry_date between '2026-03-01' and '2027-02-28' and account_type='revenue' then credit-debit else 0 end) + (select sum(credit-debit) from proposed where code='4100'),
      sum(case when entry_date between '2026-12-01' and '2026-12-31' and account_type='revenue' then credit-debit else 0 end),
      sum(case when entry_date between '2026-11-01' and '2026-12-31' and code='2120' then credit-debit else 0 end) + (select sum(credit-debit) from proposed where code='2120'),
      sum(case when code='1180-0000325' then debit-credit else 0 end) + (select sum(debit-credit) from proposed where code='1180-0000325'),
      sum(case when code='1110' then debit-credit else 0 end),
      sum(debit) + (select sum(debit) from proposed), sum(credit) + (select sum(credit) from proposed)
    from ledger) a
)
select * from totals order by phase desc;

-- Per-invoice receivable and precondition checks
with plan(receipt, bank_tx, shop_invoice, gross, ex_vat, vat) as (values
  ('JE-01309', 'ce8fb28f-3c02-4be3-88f3-4b6d63634c04'::uuid, 'INV-2026-0007', 19688.00::numeric, 17120.00::numeric, 2568.00::numeric),
  ('JE-01308', '2df6a439-49d2-416b-88a5-dd120f86f89a'::uuid, 'INV-2026-0008',  3082.00,          2680.00,           402.00)
)
select p.shop_invoice, p.receipt,
  coalesce((select sum(jl.debit) from public.journal_entries je join public.journal_lines jl on jl.journal_entry_id=je.id
             where je.profile_id=102 and jl.account_id=886 and (je.metadata->>'shop_invoice_number' = p.shop_invoice or je.memo like '%' || p.shop_invoice || '%')), 0) as ar_recognised_before,
  coalesce((select sum(jl.credit) from public.journal_entries je join public.journal_lines jl on jl.journal_entry_id=je.id
             where je.profile_id=102 and jl.account_id=886 and (je.metadata->>'shop_invoice_number' = p.shop_invoice or je.memo like '%' || p.shop_invoice || '%')), 0) as ar_settled_before,
  p.gross as ar_recognised_after, p.gross as ar_settled_after, 0.00 as receivable_after,
  (select sum(jl.credit - jl.debit) from public.journal_entries je join public.journal_lines jl on jl.journal_entry_id=je.id
     where je.id = r.id and jl.account_id = 26) as receipt_now_in_sales,
  r.entry_date as receipt_date, (r.metadata ? 'reversed_by_journal_id') as receipt_reversed,
  bt.matched_journal_id as bank_matched_journal_id, (bt.matched_journal_id = r.id) as bank_points_at_receipt,
  (coalesce(bt.metadata,'{}'::jsonb) ? 'reconciled_to_existing_settlement') as bank_already_relinked,
  si.status as shop_status, si.subtotal_ex_vat_cents/100.0 as shop_ex_vat, si.vat_cents/100.0 as shop_vat, si.total_inc_vat_cents/100.0 as shop_total,
  (si.subtotal_ex_vat_cents = p.ex_vat*100 and si.vat_cents = p.vat*100 and si.total_inc_vat_cents = p.gross*100) as shop_matches,
  exists (select 1 from public.journal_entries je where je.profile_id=102 and (je.metadata->>'correction' = 'ranmore-receipts-2026-12-10' or je.source_id like 'ranmore-receipts-2026-12-10:%')) as correction_already_applied
from plan p
join public.journal_entries r on r.profile_id=102 and r.entry_number = p.receipt
join public.bank_transactions bt on bt.profile_id=102 and bt.id = p.bank_tx
join public.shop_invoices si on si.number = p.shop_invoice
order by p.shop_invoice;
