# Ranmore / Feed More receipts JE-01308 and JE-01309: option 1, APPLIED on 10 Dec 2026

**Applied to production on 10 Dec 2026 at about 08:20 SAST,** after Dr Craig Muller approved it himself at 08:11 SAST ("Yes, apply the Ranmore correction now"). Option 1 was used: AR 1180-0000325 ("AR — Feed More", customer 325).

**New journals, all dated 30 Nov 2026:**
- **JE-01392:** recognises AR INV-2026-0007.
- **JE-01393:** settles JE-01309 against INV-2026-0007. The bank line `ce8fb28f-…` is relinked to JE-01393.
- **JE-01394:** recognises AR INV-2026-0008.
- **JE-01395:** settles JE-01308 against INV-2026-0008. The bank line `2df6a439-…` is relinked to JE-01395.

All the SQL's safety checks passed. JE-01308 and JE-01309 themselves are unchanged. The backup is `ranmore-backup-before.json` and the verification is `ranmore-after.json`, both in `/workspace/shop-double-count-2026-12-10/`.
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

## Applied SQL
`docs/corrections/2026-12-10-ranmore-receipts.apply.sql` contains one transaction (`begin;` … `commit;`) around one DO block. Correction tag: `ranmore-receipts-2026-12-10`.

| # | Journal (dated 30 Nov 2026) | Dr | Cr |
|---|---|---|---|
| A1 | Recognise AR INV-2026-0007 | 1180-0000325 19,688.00 | 4100 17,120.00; 2120 2,568.00 |
| B1 | Settle AR INV-2026-0007: move receipt JE-01309 out of Sales | 4100 19,688.00 | 1180-0000325 19,688.00 |
| A2 | Recognise AR INV-2026-0008 | 1180-0000325 3,082.00 | 4100 2,680.00; 2120 402.00 |
| B2 | Settle AR INV-2026-0008: move receipt JE-01308 out of Sales | 4100 3,082.00 | 1180-0000325 3,082.00 |

**Bank-line links, done the same way as the #348 correction:**
- The bank line `ce8fb28f-…` (behind JE-01309) gets `matched_journal_id` = B1.
- The bank line `2df6a439-…` (behind JE-01308) gets `matched_journal_id` = B2.
- Each gets `metadata.reconciled_to_existing_settlement` = {journal_id, entry_number, correction, previous_journal_id, shop_invoice_number}.
- `gl_account_id` is left alone.
- JE-01308 and JE-01309 themselves are not edited.

**Safety checks; any failure raises and rolls back the whole transaction:**
- **Idempotent:** it refuses to run if any journal carries the tag `ranmore-receipts-2026-12-10`, or if a bank line is already relinked.
- **Receipts unchanged:** each receipt is still dated 30 Nov, has exactly two lines (Dr 1110 / Cr 4100 for the gross amount), and is not reversed.
- **Shop invoices:** each is still `paid` with the same ex-VAT, VAT and total.
- **Bank lines:** each still points at its receipt journal, and the amount matches.
- **Accounts:** the account ids are still 886, 26 and 16.
- **Period:** November 2026 is not locked.
- **New journals:** exactly four are created, and each one balances.
- **Before commit:**
  - the profile's debits equal its credits;
  - the expected totals hold: FY revenue 753,051.89, Dec revenue 110,839.00, 2120 Nov–Dec 20,990.86, AR 1180-0000325 0.00, bank 105,756.75.

**Tested locally** in pglite, a throwaway in-memory Postgres. It used a copy of the production numbering function and seeded totals that match production.
- First run: created four journals with the lines above, and relinked both bank lines to the two settlement journals.
- Second run: refused with "STOP correction ranmore-receipts-2026-12-10 already applied".

## Dry run on production before applying (read-only, SELECT-computed)
`docs/corrections/2026-12-10-ranmore-receipts.dry-run.sql` models the four journals as CTE rows, so nothing is written.

| | Before | After (computed) |
|---|---:|---:|
| FY-to-date revenue (1 Mar 2026 – 28 Feb 2027) | 756,021.89 | 753,051.89 |
| December revenue | 110,839.00 | 110,839.00 (unchanged) |
| VAT output 2120, Nov–Dec period (1 Nov – 31 Dec) | 18,020.86 | 20,990.86 (+2,970.00) |
| AR 1180-0000325 | 0.00 | 0.00 |
| INV-2026-0007 receivable | 0.00 (nothing recognised) | 0.00 (19,688.00 recognised by A1, 19,688.00 settled by B1) |
| INV-2026-0008 receivable | 0.00 (nothing recognised) | 0.00 (3,082.00 recognised by A2, 3,082.00 settled by B2) |
| Bank 1110 | 105,756.75 | 105,756.75 |
| Ledger debits = credits | balanced | balanced |

**Preconditions checked:**
- Both receipts are still Dr 1110 / Cr 4100 for the full amount and are not reversed.
- Both bank lines still point at their receipt journals.
- Both shop invoices are `paid` and match to the cent.
- No journal with the correction tag exists yet.

**Verified after applying:**
- FY revenue is 753,051.89.
- December revenue is 110,839.00, unchanged.
- 2120 Nov–Dec is 20,990.86.
- AR 1180-0000325 is 0.00.
- Debits equal credits at 17,291,057.49, and there are no unbalanced entries.
- The bank lines are relinked to JE-01393 and JE-01395.

**Side note:** the new journals are not linked to a SupplierAdvisor® Finance invoice record, because none exists for INV-2026-0007 or INV-2026-0008 (the twins were voided).
