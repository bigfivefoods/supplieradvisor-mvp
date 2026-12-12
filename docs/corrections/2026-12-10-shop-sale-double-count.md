# Proposed correction: shop sales counted twice (10 Dec 2026)

Big Five Foods (profile 102). **Applied on 10 Dec 2026 (~07:45 SAST) with Dr Craig Muller's approval.** It created JE-01371 to JE-01387 (reversals, including the BQ68 void) and JE-01388 to JE-01391 (COGS reclasses). The Ranmore receipts are a separate dry run: see `2026-12-10-ranmore-receipts.md`.

- Dry run (SELECT only): `docs/corrections/2026-12-10-shop-sale-double-count.dry-run.sql`
- Apply script (dry run by default): `scripts/corrections/2026-12-10-shop-sale-double-count.ts`

## Why it happened

1. **Two writers book the same shop sale.** SupplierAdvisor® shop sync books each bigfivegroup.africa order as a Finance invoice. It posts `invoice_recognition` (Dr AR, Cr 4100, Cr VAT), `invoice_cogs` and `invoice_settlement`. From 7 Dec 2026 (23:28 SAST) the shop's own ledger was also posting (`BILLING_LEDGER_MODE=post`). It writes `bfg_shop_invoice` (Dr 1130, Cr 4100, Cr VAT) and `bfg_shop_payment` (Dr bank, Cr 1130) through `bfg_post_journal_entry()`. Neither checks the other, so revenue, VAT output and bank were all counted twice.
2. **Receipts were coded to Sales.** `allocateBankTransaction` (lib/accounting/allocate.ts) only redirects a receipt to AR when it matches an **open** invoice. Shop sales are marked paid when the shop records the payment. A settlement journal has already debited the bank by then, so the real bank line matched nothing and was coded to 4100 at the VAT-inclusive amount. Shop numbers (INV-2026-00NN) were also never matched against the Finance numbers (INV-YYYYMMDD-XXXX).
3. **Stock payments went straight to COGS.** Co-packer payments were coded to 5110 from the bank, but COGS is already booked per sale from stock (5100 `invoice_cogs`). The same stock reached COGS twice.

## Actions in the script

| Entry | Date | Amount | What's wrong | Action |
|---|---|---:|---|---|
| BFG-INV-2026-0015 | 04 Dec | 11,922.50 + VAT 1,788.38 | Duplicate of JE-01255 INV-20261204-6A2S (Feed More) | Reverse |
| BFG-INV-2026-0016 | 08 Dec | 1,450.50 + VAT 217.58 | Duplicate of JE-01261 INV-20261208-QJLC (Palm Footwear) | Reverse |
| BFG-INV-2026-0017 | 08 Dec | 60,729.00 + VAT 9,109.35 | Duplicate of JE-01264 INV-20261208-R8OV (Feed More) | Reverse |
| BFG-INV-2026-0018 | 09 Dec | 18,347.00 + VAT 2,752.05 | Duplicate of JE-01267 INV-20261209-XZUZ (Colleen Hodge) | Reverse |
| BFG-INV-2026-0006 | 30 Nov | 5,695.00 (zero-rated) | Duplicate of JE-01245 INV-20261130-ICL6 (Ongava Game Reserve) | Reverse |
| BFG-PAY (0006, 0015, 0016, 0017, 0018) | 05–09 Dec | 5,695.00 / 13,710.88 / 1,668.08 / 69,838.35 / 21,099.05 | Second Dr bank for receipts already settled (JE-01313, JE-01260, JE-01263, JE-01266, JE-01269) | Reverse |
| JE-01315 | 08 Dec | 69,838.35 | Receipt for Inv-2026-0017 coded to Sales (= 60,729 × 1.15); already settled by JE-01266 | Reverse; link bank line to JE-01266 |
| JE-01314 | 05 Dec | 13,710.88 | Receipt for Inv-2026-0015 coded to Sales; already settled by JE-01260 | Reverse; link to JE-01260 |
| JE-01310 | 03 Dec | 15,433.00 | Receipt for Inv-2026-0010 coded to Sales; already settled by JE-01249 | Reverse; link to JE-01249 |
| JE-01311 | 04 Dec | 2,870.00 | Ongava receipt for INV-2026-0005 coded to Sales; already settled by its shop payment | Reverse; link to that payment |
| JE-01316 | 09 Dec | 1,611.29 | Paystack payout (probably INV-2026-0016 net of 56.79 fees) coded to Sales | Reverse; link to JE-01263 |
| JE-01212 | 23 Nov | 517.00 | Receipt INV20260004 coded to Sales; already settled by JE-01247 | Reverse; link to JE-01247 |
| JE-01320 | 30 Nov | 13,727.20 | Co-packer payment expensed to 5110 | Reclass Dr 2180-0000012 / Cr 5110 |
| JE-01370 | 01 Dec | 24,172.16 | Co-packer payment expensed to 5110 | Reclass Dr 2180-0000012 / Cr 5110 |
| JE-01321 | 04 Dec | 54,603.77 | Co-packer payment ("SAMPLES BIG001") expensed to 5110 | Reclass Dr 2180-0000012 / Cr 5110 |
| JE-01322 | 08 Dec | 9,671.52 | Co-packer porridge payment ("SAMPLES BIG001") expensed to 5110 | Reclass Dr 2180-0000012 / Cr 5110 |

**Do in the app:** void INV-20261113-BQ68 (ONGAVA, R8,565 + VAT 1,284.75, JE-01132). It is the SupplierAdvisor® twin of shop INV-2026-0001. The shop voided that invoice and replaced it with INV-2026-0005 (R2,870) and INV-2026-0006 (R5,695), both zero-rated.

## Held for Craig (not in the script)

- JE-01308 (Inv-2026-0008, R3,082) and JE-01309 (Inv-2026-0007, R19,688). These are Ranmore receipts coded to Sales VAT-inclusive. Their SupplierAdvisor® invoices were voided, so they are the only record of those sales. Either leave them as they are, or move VAT (R402 and R2,568) to 2120.
- JE-01213 (R380.89, AMAZON MKTPL, 21 Nov). An Amazon credit coded to 4100. It is probably not a food sale, so it may belong in 4300 Other income.
- The Paystack fee (R56.79) on JE-01316: optional Dr 6900 Bank charges / Cr 1110.
- Missing COGS on INV-20261201-A843 (R7,473.60) and INV-20261202-RZ4A (R315.30). These were skipped as "no_cost" because product costs weren't set yet.
- Co-packer payments in 5100 from Jul to Oct 2026 follow the same pattern: JE-00492, JE-00832, JE-00951, JE-00969, JE-00970 and JE-00993, R116,606.47 in total. They touch the PO #2 COGS and 1140 items, which stay untouched.

## Prevention (this PR)

- `supabase/migrations/20261210_one_poster_per_shop_sale.sql` adds a trigger: the first writer of a shop order owns it, and the second is refused. Not applied.
- `lib/accounting/allocate.ts`:
  - A receipt already held by a settlement journal is linked to that journal, and nothing new is posted.
  - A receipt that quotes an issued invoice can't be coded to Sales (409).
  - A payment can't go straight to a COGS account when COGS is booked per sale (409).
- Recommended: set the shop's `BILLING_LEDGER_MODE` back to `preview` (BFG Website Dev, needs Craig's approval). That leaves SupplierAdvisor® as the one ledger writer for shop sales.
