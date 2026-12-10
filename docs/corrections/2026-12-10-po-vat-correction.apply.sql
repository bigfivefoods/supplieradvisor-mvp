-- APPLY (NOT RUN): add 15% VAT to open, unreceived purchase orders. Needs Craig's explicit OK first.
-- Option A only: unit prices are EX VAT, VAT is added on top. Do NOT run for option B (prices include VAT); see the .md.
-- Guarded: each PO is changed once (metadata.po_vat_correction is set), only while no books or receipts exist for it.
-- Tag: po-vat-correction-2026-12-10. No journals are posted here: receipts post Dr 1140 ex VAT, Dr 1150 VAT, Cr payables total.
begin;

with target as (
  select p.id,
         round(coalesce(nullif(p.subtotal, 0), p.total_amount), 2) as sub
  from public.purchase_orders p
  where p.buyer_profile_id = 102
    and p.status in ('sent', 'accepted')
    and (p.metadata->>'inventory_journal_id') is null
    and not exists (select 1 from public.po_receipt_lines r where r.po_id = p.id)
    and coalesce(p.metadata->>'po_vat_correction', '') = ''
    and exists (select 1 from public.srm_suppliers s
                where s.id = (p.metadata->>'srm_supplier_id')::bigint and s.profile_id = 102
                  and s.vat_number ~ '^[[:space:]]*4[0-9]{9}[[:space:]]*$')
), upd as (
  update public.purchase_orders p
     set subtotal     = t.sub,
         tax_amount   = case when coalesce(p.tax_amount, 0) > 0 then p.tax_amount else round(t.sub * 0.15, 2) end,
         total_amount = t.sub + case when coalesce(p.tax_amount, 0) > 0 then p.tax_amount else round(t.sub * 0.15, 2) end,
         metadata     = coalesce(p.metadata, '{}'::jsonb)
                        || jsonb_build_object('vat_rate', 0.15, 'vat_price_basis', 'ex_vat',
                                              'po_vat_correction', 'po-vat-correction-2026-12-10'),
         updated_at   = now()
    from target t
   where p.id = t.id
  returning p.id, p.po_number, p.subtotal, p.tax_amount, p.total_amount
)
select * from upd order by id;

-- Expect exactly 3 rows: PO-20261009-C13W 47470.80 + 7120.62 = 54591.42, PO-20261028-JVLR 76200.00 + 11430.00 = 87630.00,
-- PO-20261208-L0YS 38677.50 + 5801.63 = 44479.13. If not, run: rollback;
commit;
