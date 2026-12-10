# DRY RUN ONLY: Ranmore / Feed More receipts JE-01308 and JE-01309 (10 Dec 2026)

**Not applied. Production rows are unchanged.** Dr Craig Muller must approve this before anything is posted.
Read-only check: `2026-12-10-ranmore-receipts.dry-run.sql` (SELECT only).

## The invoices exist
| Receipt | Date | Amount | Invoice | Ex VAT | VAT | Total | Where it was found |
|---|---|---:|---|---:|---:|---:|---|
| JE-01309 "INVESTECPBInv-2026-0007" | 30 Nov 2026 | 19,688.00 | INV-2026-0007 | 17,120.00 | 2,568.00 | 19,688.00 | Shop invoices (paid, EFT 1 Dec), Invoice Index, Gmail 30 Nov (sent to Ranmore; POP returned the same day) |
| JE-01308 "INVESTECPBInv-2026-0008" | 30 Nov 2026 | 3,082.00 | INV-2026-0008 | 2,680.00 | 402.00 | 3,082.00 | Same |

- INV-2026-0007: Fortified Porridge Original 1kg × 176 at R45, Banana 1kg × 176 at R45, transport R1,280.
- INV-2026-0008: OnePot Chicken 1kg × 24 at R45, Beef 1kg × 24 at R45, transport R520.
- Bill-to is Feed More / Ranmore Fund Management, per the Invoice Index. The payment proof came from Helpmore SA NPC.

**Why the books have no receivable:**
- The SupplierAdvisor® twins of these shop orders, INV-20261126-RXI6 and INV-20261126-9HVG, were voided on 27 Nov because the orders had expired unpaid.
- On 30 Nov the shop issued tax invoices INV-2026-0007 and INV-2026-0008 on the same orders. The sync never re-created the SupplierAdvisor® invoices (`shop_sa_links.paid_sent_at` is empty).
- So each receipt was coded to Sales, VAT-inclusive.

## Proposed (per receipt, both dated 30 Nov 2026, source `correction`)
| Journal | Dr | Cr |
|---|---|---|
| A. Recognise AR INV-2026-0007 | 1180-0000325 AR (Feed More) 19,688.00 | 4100 17,120.00; 2120 VAT output 2,568.00 |
| B. Reclass JE-01309 from Sales to AR | 4100 19,688.00 | 1180-0000325 19,688.00 |
| A. Recognise AR INV-2026-0008 | 1180-0000325 3,082.00 | 4100 2,680.00; 2120 402.00 |
| B. Reclass JE-01308 from Sales to AR | 4100 3,082.00 | 1180-0000325 3,082.00 |

**Effect:**
- Sales fall R2,970.00. FY to date goes from R756,021.89 to R753,051.89. December is unchanged, because these entries are dated 30 Nov.
- VAT output rises R2,970.00, in the Nov–Dec VAT period.
- AR nets to zero, and the bank is unchanged.
- JE-01308 and JE-01309 themselves are left as they are. No Ranmore row is edited.

**Craig to choose:**
- Use AR 1180-0000325 (customer 325, now "Feed More", where the other Feed More/Ranmore shop orders sit), or the 1130 control.
- Optionally, re-create the SupplierAdvisor® Finance invoices for INV-2026-0007/0008 instead of posting journals A, so the customer ledger shows them.
