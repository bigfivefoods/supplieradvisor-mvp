-- APPLY: add 15% VAT to the three open, unreceived co-packer purchase orders. Approved by Craig on 10 Dec 2026 at 13:37 SAST (option A).
-- Option A: unit prices are EX VAT, VAT is added on top.
-- Scope: PO-20261009-C13W, PO-20261028-JVLR and PO-20261208-L0YS only (company 102). Nothing else is touched.
-- Guarded: each PO is changed once (metadata.po_vat_correction), only while no books or receipts exist for it.
-- C13W and JVLR also get metadata.input_vat_already_claimed: their input VAT was claimed in the co-packer
-- catch-up journals JE-01397, JE-01399, JE-01401 and JE-01403, so their receipts post Dr 1140 ex VAT, Cr payables
-- ex VAT and no 1150 (PR #356 guard). L0YS is unpaid, so its receipt posts Dr 1140, Dr 1150, Cr payables incl VAT.
-- No journals are posted here. Tag: po-vat-correction-2026-12-10.
begin;

with target as (
  select p.id, p.po_number,
         round(coalesce(nullif(p.subtotal, 0), p.total_amount), 2) as sub
  from public.purchase_orders p
  where p.buyer_profile_id = 102
    and p.po_number in ('PO-20261009-C13W', 'PO-20261028-JVLR', 'PO-20261208-L0YS')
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
                                              'po_vat_correction', 'po-vat-correction-2026-12-10')
                        || case when t.po_number in ('PO-20261009-C13W', 'PO-20261028-JVLR')
                                then jsonb_build_object('input_vat_already_claimed',
                                       jsonb_build_object('journals', jsonb_build_array('JE-01397', 'JE-01399', 'JE-01401', 'JE-01403'),
                                                          'tag', 'po-vat-correction-2026-12-10'))
                                else '{}'::jsonb end,
         updated_at   = now()
    from target t
   where p.id = t.id
  returning p.id, p.po_number, p.subtotal, p.tax_amount, p.total_amount, p.metadata->'input_vat_already_claimed' as vat_claimed
)
select * from upd order by id;

-- Expect exactly 3 rows: PO-20261009-C13W 47470.80 + 7120.62 = 54591.42, PO-20261028-JVLR 76200.00 + 11430.00 = 87630.00,
-- PO-20261208-L0YS 38677.50 + 5801.63 = 44479.13. If not, run: rollback;
commit;
