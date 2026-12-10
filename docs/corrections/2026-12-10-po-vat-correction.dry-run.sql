-- DRY RUN (read-only SELECT): VAT on open, unreceived purchase orders. Nothing is written.
-- Company 102 (Big Five Foods). Option A: agreed unit prices are EX VAT, so VAT is added on top at 15%.
-- Open and unreceived = status sent / accepted, no accept-time or receipt journal, no po_receipt_lines.
-- PO-20260918-3JQ0, PO-20260918-0PPB and PO-20260922-Z2H9 are excluded: their books were posted at accept time.
with open_pos as (
  select p.id, p.po_number, p.status, p.subtotal, p.tax_amount, p.total_amount, p.metadata
  from public.purchase_orders p
  where p.buyer_profile_id = 102
    and p.status in ('sent', 'accepted')
    and (p.metadata->>'inventory_journal_id') is null
    and not exists (select 1 from public.po_receipt_lines r where r.po_id = p.id)
    and p.po_number in ('PO-20261009-C13W', 'PO-20261028-JVLR', 'PO-20261208-L0YS')
    and coalesce(p.metadata->>'po_vat_correction', '') = ''
), supplier as (
  select s.id, s.vat_number from public.srm_suppliers s where s.id = 12 and s.profile_id = 102
)
select o.id, o.po_number, o.status,
       o.subtotal        as before_subtotal,
       o.tax_amount      as before_tax,
       o.total_amount    as before_total,
       round(coalesce(nullif(o.subtotal, 0), o.total_amount), 2)                         as after_subtotal,
       case when coalesce(o.tax_amount, 0) > 0 then o.tax_amount else round(coalesce(nullif(o.subtotal, 0), o.total_amount) * 0.15, 2) end as after_tax,
       round(coalesce(nullif(o.subtotal, 0), o.total_amount) + case when coalesce(o.tax_amount, 0) > 0 then o.tax_amount else round(coalesce(nullif(o.subtotal, 0), o.total_amount) * 0.15, 2) end, 2) as after_total,
       o.po_number in ('PO-20261009-C13W', 'PO-20261028-JVLR')                         as input_vat_already_claimed,
       (select vat_number from supplier)                                                  as supplier_vat_number
from open_pos o
order by o.id;
