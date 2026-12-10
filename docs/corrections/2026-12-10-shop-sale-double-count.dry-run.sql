-- READ-ONLY dry run for the 10 Dec 2026 shop-sale double-count correction (Big Five Foods, profile 102).
-- SELECT only. Shows each proposed action against the live rows and the before/after totals.
with plan(entry_number, action, expect_amount, reason) as (values
  ('BFG-INV-2026-0015','reverse', 11922.50,'Shop ledger duplicate of JE-01255 INV-20261204-6A2S'),
  ('BFG-INV-2026-0016','reverse',  1450.50,'Shop ledger duplicate of JE-01261 INV-20261208-QJLC'),
  ('BFG-INV-2026-0017','reverse', 60729.00,'Shop ledger duplicate of JE-01264 INV-20261208-R8OV'),
  ('BFG-INV-2026-0018','reverse', 18347.00,'Shop ledger duplicate of JE-01267 INV-20261209-XZUZ'),
  ('BFG-INV-2026-0006','reverse',  5695.00,'Shop ledger duplicate of JE-01245 INV-20261130-ICL6'),
  ('JE-01310','reverse', 15433.00,'Receipt for Inv-2026-0010 already settled by JE-01249'),
  ('JE-01311','reverse',  2870.00,'Receipt for INV-2026-0005 already settled by its shop payment'),
  ('JE-01314','reverse', 13710.88,'Receipt for Inv-2026-0015 already settled by JE-01260'),
  ('JE-01315','reverse', 69838.35,'Receipt for Inv-2026-0017 already settled by JE-01266'),
  ('JE-01316','reverse',  1611.29,'Paystack payout for INV-2026-0016 already settled by JE-01263 (fee 56.79)'),
  ('JE-01212','reverse',   517.00,'Receipt for INV-2026-0004 already settled by JE-01247'),
  ('JE-01132','void-in-app', 8565.00,'INV-20261113-BQ68 = shop INV-2026-0001, voided in the shop and replaced by INV-2026-0005/0006')
), rev as (
  select p.*, je.id, je.entry_date, je.source,
         sum(case when c.account_type='revenue' then jl.credit-jl.debit else 0 end) revenue,
         sum(case when c.code='2120' then jl.credit-jl.debit else 0 end) vat,
         sum(case when c.code='1110' then jl.debit-jl.credit else 0 end) bank,
         (je.metadata->>'reversed_by_journal_id') already_reversed
    from plan p join public.journal_entries je on je.profile_id=102 and je.entry_number=p.entry_number
    join public.journal_lines jl on jl.journal_entry_id=je.id
    join public.chart_of_accounts c on c.id=jl.account_id
   group by p.entry_number, p.action, p.expect_amount, p.reason, je.id, je.entry_date, je.source, je.metadata
)
select entry_number, entry_date, source, action, revenue, vat, bank, expect_amount,
       (revenue = expect_amount) amount_ok, already_reversed, reason
  from rev order by entry_date, entry_number;
