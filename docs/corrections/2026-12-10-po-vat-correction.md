# Purchase orders without VAT: correction (dry run, not applied)

Status: approved by Craig on 10 Dec 2026 at 13:37 SAST: option A (prices ex VAT), the double-claim guard, and applying once after PR #356 is deployed, to the three POs below only.
Tag for the apply script: `po-vat-correction-2026-12-10`.

## What went wrong

1. The SupplierAdvisor® PO routes never set VAT. Create wrote `subtotal = total_amount = goods` and left `tax_amount` empty. PO lines were priced and totalled ex VAT only.
2. Re-pricing overwrote the total. When a PO is emailed, its PDF is built, or it is PATCHed, SupplierAdvisor® re-prices the open lines from the agreed cost and wrote `total_amount = goods ex VAT`. On PO-20261208-L0YS that replaced the VAT-inclusive total R44,479.13 (written by the Purchase orders desk) with R38,677.50 when "Email PO" was used at 12:37 SAST on 10 Dec. `tax_amount` R5,801.63 survived, which is why the screen showed subtotal R38,677.50, VAT R5,801.63 and a total of R38,677.50.
3. The PO PDF and the email only showed one "Order total" with no VAT, so the PDF the co-packer received on 10 Dec showed R38,677.50.

Goods receipts are not affected: they use `subtotal` and `tax_amount` (PR #351), so receiving PO-20261208-L0YS posts Dr 1140 R38,677.50, Dr 1150 R5,801.63, Cr co-packer payables R44,479.13.

## Affected purchase orders (company 102, all to the co-packer, supplier VAT number on file)

| PO | Status | Books | Stored total now | Correct total (option A: prices ex VAT) | VAT |
|---|---|---|---:|---:|---:|
| PO-20260918-3JQ0 | accepted | posted at accept (JE 793) | R132,600.00 | not changed (see below) | none |
| PO-20260918-0PPB | accepted | posted at accept (JE 828) | R63,648.00 | not changed | none |
| PO-20260922-Z2H9 | accepted | posted at accept (JE 931) | R14,586.00 | not changed | none |
| PO-20261009-C13W | sent, unreceived | none | R47,470.80 | R54,591.42 | R7,120.62 |
| PO-20261028-JVLR | sent, unreceived | none | R76,200.00 | R87,630.00 | R11,430.00 |
| PO-20261208-L0YS | accepted, unreceived | none | R38,677.50 | R44,479.13 | R5,801.63 (already stored) |

The first three were booked at accept time before this change and their VAT was claimed through the bank-payment catch-up (JE-01396 to JE-01405). They are left alone.

## Decisions for Craig

1. **Price basis for PO-20261009-C13W and PO-20261028-JVLR.** The agreed unit price R26.52 (and R99.00 for the 5 kg soya) has no VAT flag anywhere in the data, and there is no supplier quote or price list on file.
   - Option A, prices are ex VAT (recommended, matches the Purchase orders desk and the inventory cost price): VAT is added on top. Totals above. Run `2026-12-10-po-vat-correction.apply.sql`.
   - Option B, prices already include VAT: VAT is split out and the totals stay R47,470.80 and R76,200.00 (VAT R6,190.97 and R9,939.13). The line prices would also have to be restated ex VAT, so this needs a different script. Say so and I will draft it.
   - The earlier catch-up claimed 15/115 of co-packer payments, which assumed inclusive pricing until tax invoices are in. Please confirm the basis from a co-packer tax invoice.
2. **Double-count guard.** Option A means receipts of these POs will post Dr 1150 on receipt. The co-packer catch-up journals (JE-01397, 01399, 01401, 01403, R65,052.63) already claimed VAT on co-packer bank payments. Before receiving PO-20261009-C13W or PO-20261028-JVLR, check whether payments made against them were in that catch-up, or the same VAT is claimed twice. PO-20261208-L0YS is unpaid, so it is safe.
3. **Apply timing.** Apply only after the code fix is merged, otherwise the next "Email PO" or PDF would re-price the total again.

## Files

- `2026-12-10-po-vat-correction.dry-run.sql`: read-only SELECT of before and after. Run on production on 10 Dec 2026, it returned exactly the three rows above.
- `2026-12-10-po-vat-correction.apply.sql`: option A update, guarded so each PO changes once (`metadata.po_vat_correction`), only for sent or accepted POs with no books and no receipts, and only for a supplier with a South African VAT number. No journals are posted. Not run.

## Decisions taken (10 Dec 2026, 13:37 SAST)

1. Price basis: option A, PO cost prices are ex VAT and 15% is added.
2. Guard: PO-20261009-C13W and PO-20261028-JVLR get `metadata.input_vat_already_claimed` (journals JE-01397, JE-01399, JE-01401, JE-01403). Their receipts post **Dr 1140 goods ex VAT, Cr co-packer payables goods ex VAT, no 1150 line**. The co-packer payments were debited to payables gross and the catch-up already moved 15/115 of them out of payables into 1150, so payables hold the payments net of VAT; crediting payables with the ex-VAT goods clears them and the VAT is claimed once. The PO document still shows VAT and the incl. VAT total. PO-20261208-L0YS is unpaid and not flagged, so its receipt posts Dr 1140 R38,677.50, Dr 1150 R5,801.63, Cr payables R44,479.13.
3. The apply script is scoped to the three PO numbers and runs once after the fix is in production.
