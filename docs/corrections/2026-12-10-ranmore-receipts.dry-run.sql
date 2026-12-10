-- DRY RUN ONLY (SELECT). Ranmore / Feed More receipts JE-01308 and JE-01309, 10 Dec 2026. NOT APPLIED.
-- Each receipt was coded to 4100 Sales at the VAT-inclusive amount. Its tax invoice exists in the shop
-- (INV-2026-0007, INV-2026-0008, issued 30 Nov 2026 by craig@bigfivegroup.africa, paid by EFT 1 Dec), but the
-- SupplierAdvisor® twins (INV-20261126-RXI6, INV-20261126-9HVG) were voided on 27 Nov as "expired_unpaid" and never re-created.
-- Proposal per receipt (two journals, both dated 30 Nov 2026, source 'correction'):
--   A. Recognise AR <shop invoice>: Dr 1180-0000325 AR - Feed More (gross) / Cr 4100 (ex VAT) / Cr 2120 VAT output (VAT)
--   B. Reclass <receipt> from Sales to AR:  Dr 4100 (gross) / Cr 1180-0000325 (gross)
-- Net: 4100 falls by the VAT, 2120 rises by the VAT, AR nets to zero, bank unchanged.
with plan(receipt, shop_invoice, gross, ex_vat, vat) as (values
  ('JE-01309', 'INV-2026-0007', 19688.00::numeric, 17120.00::numeric, 2568.00::numeric),
  ('JE-01308', 'INV-2026-0008',  3082.00, 2680.00, 402.00)
)
select p.receipt, je.entry_date, je.memo,
       (select sum(jl.credit - jl.debit) from public.journal_lines jl join public.chart_of_accounts c on c.id = jl.account_id
         where jl.journal_entry_id = je.id and c.code = '4100') as now_in_sales,
       si.number, si.status, si.subtotal_ex_vat_cents / 100.0 as invoice_ex_vat, si.vat_cents / 100.0 as invoice_vat,
       si.total_inc_vat_cents / 100.0 as invoice_total,
       (si.total_inc_vat_cents / 100.0 = p.gross and si.subtotal_ex_vat_cents / 100.0 = p.ex_vat and si.vat_cents / 100.0 = p.vat) as matches,
       -p.vat as sales_change, p.vat as vat_output_change
  from plan p
  join public.journal_entries je on je.profile_id = 102 and je.entry_number = p.receipt
  join public.shop_invoices si on si.number = p.shop_invoice;
