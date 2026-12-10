# Input VAT catch-up, Big Five Foods™ (company 102), 10 Dec 2026

> **Applied 10 Dec 2026 with Craig's approval, as JE-01396 to JE-01403** (other suppliers R5,249.86 and the co-packer R65,052.63, each journal dated in its own VAT period). 1150 is now R132,524.61 and the FY net VAT payable is R10,780.49.
>
> **Correction:** this note says fuel is zero-rated. That is wrong. Petrol and diesel are standard-rated in South Africa, so fuel VAT is claimable with a valid tax invoice and business use. The fuel lines left out of the catch-up (about R989 of VAT) can be added once the slips are confirmed. See `2026-12-10-fuel-vat-reversal.md`.

**Status: dry run only. Nothing has been applied.** Applying it needs Dr Craig Muller's explicit approval.

- Files: `2026-12-10-input-vat-catch-up.dry-run.sql` (ends in ROLLBACK) and `.apply.sql` (ends in COMMIT).
- Tested on a throwaway Postgres only, by `lib/accounting/input-vat-catch-up.pg.test.ts`.
- Source: production bank lines for company 102, read with SELECT only on 10 Dec 2026.
- Basis: payment basis. Each line's input VAT is 15/115 of the amount paid, and is claimed in the VAT period the payment left the bank.
- Tag: `input-vat-catch-up-2026-12-10`. The apply refuses to run twice.

## What it posts

There is one journal per VAT period and block. Each one debits 1150 VAT input and credits the account where the gross sits today. For co-packer payments in the payable, that account is 2180-0000012.

| VAT period | Journal date | Other suppliers | Co-packer (pending tax invoices) | Total |
|---|---|---|---|---|
| Mar–Apr 2026 | 2026-04-30 | R15.52 | R15,069.34 | R15,084.86 |
| May–Jun 2026 | 2026-06-30 | R0.00 | R0.00 | R0.00 |
| Jul–Aug 2026 | 2026-08-31 | R64.75 | R1,960.14 | R2,024.89 |
| Sep–Oct 2026 | 2026-10-31 | R780.88 | R34,696.03 | R35,476.91 |
| Nov–Dec 2026 | 2026-12-10 | R4,388.71 | R13,327.12 | R17,715.83 |
| **Total** | | **R5,249.86** | **R65,052.63** | **R70,302.49** |

May–Jun has no journal, because nothing claimable is left in that period.

**Co-packer block.**
- It only runs with `psql -v include_copacker=true`. The apply file defaults to false, so it posts other suppliers only. The dry run defaults to true, to show the full effect.
- It assumes the PO prices already include VAT. POs 1 to 5 carry R0 VAT, and the payments equal the PO totals, so the claim is 15/115 of each payment.
- The co-packer's tax invoices must confirm this before the block is applied.

## Expected position after the catch-up

**1150 balance**

| | Balance |
|---|---|
| Now | R62,222.12 |
| After, other suppliers only | R67,471.98 |
| After, with the co-packer block | R132,524.61 |

**VAT by period** (2120 output less 1150 input, by entry date; a negative net means a refund)

| VAT period | Output | Input now | Input after (with co-packer) | Net now | Net after (with co-packer) | Net after (other only) |
|---|---|---|---|---|---|---|
| Mar–Apr 2026 | R0.00 | R-456.52 | R14,628.34 | R456.52 | R-14,628.34 | R441.00 |
| May–Jun 2026 | R0.00 | R-199.57 | R-199.57 | R199.57 | R199.57 | R199.57 |
| Jul–Aug 2026 | R37,642.50 | R0.00 | R2,024.89 | R37,642.50 | R35,617.61 | R37,577.75 |
| Sep–Oct 2026 | R48,150.00 | R26,356.47 | R61,833.38 | R21,793.53 | R-13,683.38 | R21,012.65 |
| Nov–Dec 2026 | R20,990.86 | R0.00 | R17,715.83 | R20,990.86 | R3,275.03 | R16,602.15 |
| **FY 2026/27** | **R106,783.36** | **R25,700.38** | **R96,002.87** | **R81,082.98** | **R10,780.49** | **R75,833.12** |

## Reconciliation with JE-01121 (31 Oct 2026 catch-up)

| Item | Amount |
|---|---|
| JE-01121 input VAT claimed | R26,356.47 |
| Reversed by JE-01126 and JE-01127 (personal container storage, moved to 1170) | –R656.09 |
| Net claimed through JE-01121 | R25,700.38 |
| Lines it covered, all excluded here | 135 bank lines (`vat-input-schedule.csv`, tier 1) |

The guard also refuses any scheduled bank journal that already posts to 1150.

**Note for Craig:** about R8,644.07 of JE-01121 was claimed on forecourt purchases (Shell, BP, Engen and similar). Petrol and diesel are zero-rated in South Africa, so most of that input VAT is probably not claimable. Shop items bought at forecourts are the exception. This dry run doesn't change it, and it needs your decision.

## Excluded from the catch-up (estimated VAT at 15/115)

| Category | Lines | VAT if it were claimed | Why |
|---|---|---|---|
| Not claimable | 3 | R19,565.22 | contractor payment, no VAT invoice or VAT number on record |
| Not claimable | 87 | R18,674.32 | foreign supplier (no SA VAT charged) |
| Not claimable | 218 | R13,312.03 | meals, venues or hospitality (entertainment) |
| Not claimable | 9 | R2,017.01 | government or statutory fee |
| Not claimable | 30 | R1,550.80 | personal or medical |
| Not claimable | 16 | R1,032.95 | entertainment (s17(2)(a)) |
| Not claimable | 16 | R989.19 | fuel at a forecourt (petrol and diesel are zero-rated) |
| Needs a tax invoice to classify (not posted) | 341 | R25,333.27 | payee or VAT status not clear from the bank text |
| Pre-FY (Jan–Feb 2026 period) | 1 | R326.09 | before 1 Mar 2026; also needs a tax invoice |

These are the largest items that still need a tax invoice. They can be added in a follow-up once the invoices are in:

| Date | Gross | Account | Bank text | VAT at 15/115 |
|---|---|---|---|---|
| 2026-03-24 | R50,000.00 | 6600 | FNB App Transfer To Supplieradvisor | R6,521.74 |
| 2026-05-11 | R17,000.00 | 5100 | FNB App Transfer To Dhl | R2,217.39 |
| 2026-10-02 | R13,314.11 | 5100 | BIG FIVE FOODS - PRO | R1,736.62 |
| 2026-04-17 | R12,173.95 | 6400 | POS Purchase Dhl International ( | R1,587.91 |
| 2026-10-20 | R6,414.20 | 6400 | PURCH WOOLWORTHS | R836.63 |
| 2026-10-07 | R5,540.00 | 6400 | PURCH DHL INTERNATIONAL ( | R722.61 |
| 2026-05-18 | R5,349.80 | 6400 | POS Purchase Kingsley Heath Gate | R697.80 |
| 2026-05-11 | R5,197.93 | 6400 | POS Purchase Woolworths | R677.99 |
| 2026-03-23 | R4,965.00 | 6400 | POS Purchase Dhl International ( | R647.61 |
| 2026-04-04 | R4,965.00 | 6400 | POS Purchase Dhl International ( | R647.61 |
| 2026-08-06 | R4,090.00 | 6400 | PURCH DHL INTERNATIONAL ( | R533.48 |
| 2026-09-22 | R3,562.86 | 6400 | PURCH WOOLWORTHS | R464.72 |
| 2026-07-28 | R3,404.85 | 6650 | POS Purchase Mccarthy Toyota Ntl | R444.11 |
| 2026-06-20 | R3,395.00 | 6400 | POS Purchase Dhl International ( | R442.83 |
| 2026-09-25 | R3,199.90 | 6400 | PURCH KINGSLEY HEATH GATE | R417.38 |

## Line-level schedule (posted lines)

| Date | Bank line id | Payee category | Account credited | Gross | VAT |
|---|---|---|---|---|---|
| 2026-03-04 | `ab31f15a-c650-4ddd-b6c7-ce74145f218a` | Co-packer (pending tax invoice) | 5100 | R60,300.00 | R7,865.22 |
| 2026-03-31 | `edda1c4e-d6db-43f9-94b3-09f2f15811b5` | Co-packer (pending tax invoice) | 5100 | R55,231.58 | R7,204.12 |
| 2026-04-16 | `5353ca35-6973-417f-a70e-4715004761b3` | Other: POS Purchase Postnet Victoria Sq | 6400 | R119.00 | R15.52 |
| 2026-08-18 | `38a5c770-5bee-4423-8ef6-b5e9da461d92` | Other: #INT PYMT FEE-336.49 RESE | 6900 | R8.41 | R1.10 |
| 2026-08-18 | `436a45b2-34fe-462a-adab-6e447fd6b1ba` | Other: #INT PYMT FEE-3800.00 BKG | 6900 | R95.00 | R12.39 |
| 2026-08-20 | `388650e2-f4af-48d1-a728-3c4d7b2e3238` | Co-packer (pending tax invoice) | 5100 | R15,027.72 | R1,960.14 |
| 2026-08-26 | `28007cbd-7eb1-4199-bdf2-51404d8a866e` | Other: #SERVICE FEES | 6900 | R287.00 | R37.43 |
| 2026-08-26 | `2fcc8b62-d17a-4171-982b-8b8793d32a3a` | Other: #VALUE ADDED SERV FEES | 6900 | R4.10 | R0.53 |
| 2026-08-26 | `ca5711a4-9fd9-4b77-a7e9-b8a1d776bf7e` | Other: #MONTHLY ACCOUNT FEE | 6900 | R102.00 | R13.30 |
| 2026-09-04 | `c185d7e2-93c6-4434-8181-103f8dd521d3` | Other: AFELETON (PTY) LTD 01 SEP | 6990 | R4,600.00 | R600.00 |
| 2026-09-04 | `d3c3f7e1-9781-48ad-a485-ff7b22be1c22` | Co-packer (pending tax invoice) | 2180-0000012 | R66,300.00 | R8,647.83 |
| 2026-09-12 | `e887699b-2c5d-4b2e-93ee-33822cde05c9` | Other: PURCH POSTNET ATHLONE CIR | 6400 | R140.60 | R18.34 |
| 2026-09-17 | `bb056572-03fa-4f44-b9f0-717c5d1c60d6` | Other: #INT PYMT FEE-332.68 RESE | 6650 | R8.32 | R1.09 |
| 2026-09-22 | `3c1632e2-b1e7-4472-8df9-93ad0ee74955` | Co-packer (pending tax invoice) | 2180-0000012 | R66,300.00 | R8,647.83 |
| 2026-09-22 | `e274e1a8-8072-4406-b04f-2ba7f1a27bd5` | Co-packer (pending tax invoice) | 2180-0000012 | R31,824.00 | R4,150.96 |
| 2026-09-25 | `91b43d5e-8560-40bd-9074-c92939d725b2` | Co-packer (pending tax invoice) | 5100 | R25,011.44 | R3,262.36 |
| 2026-09-26 | `4e0f8832-b6d0-480c-a9ad-9bf87a6c55a8` | Other: #VALUE ADDED SERV FEES | 6900 | R4.10 | R0.53 |
| 2026-09-26 | `c3dde5e2-f594-41c6-a023-41bf8479e6bc` | Other: #SERVICE FEES | 6900 | R432.00 | R56.35 |
| 2026-09-26 | `f71bc489-f223-4656-82a3-b3354963ed20` | Other: #MONTHLY ACCOUNT FEE | 6900 | R102.00 | R13.30 |
| 2026-10-09 | `aa1cbb78-080f-4f0b-a106-30d99732780a` | Co-packer (pending tax invoice) | 5100 | R25,000.00 | R3,260.87 |
| 2026-10-09 | `ad6e15d0-3453-4393-b8a3-e753aa11bf07` | Other: #INT PYMT FEE-1768.50 Boo | 6650 | R44.21 | R5.77 |
| 2026-10-09 | `cb9c7cdd-941c-4da3-8c8e-c41b47e11506` | Other: #INT PYMT FEE-1768.50 Hot | 6650 | R44.21 | R5.77 |
| 2026-10-13 | `5df72799-f229-4490-812c-c0a15b178e0b` | Other: #INT PYMT FEE-1030.52 CUR | 6650 | R25.76 | R3.36 |
| 2026-10-13 | `b3850e8c-69c0-48f5-9e0a-11945a50e8a6` | Other: #INT PYMT FEE-345.70 RESE | 6650 | R8.64 | R1.13 |
| 2026-10-14 | `44c8a0bb-358c-4146-a645-83b0747d321f` | Co-packer (pending tax invoice) | 5100 | R28,674.61 | R3,740.17 |
| 2026-10-14 | `ba87289f-d416-4e8e-bac7-2d09667ed83a` | Co-packer (pending tax invoice) | 5100 | R1,220.20 | R159.16 |
| 2026-10-23 | `032f8813-c445-49f7-9096-1760915e2a69` | Other: #INT PYMT FEE-302.45 Illu | 6900 | R7.56 | R0.99 |
| 2026-10-23 | `c1b12c3e-4906-4035-a91f-8a5688f66233` | Other: #INT PYMT FEE-565.95 AMAZ | 6900 | R14.15 | R1.85 |
| 2026-10-26 | `0c789cda-8786-4f95-a25b-470148c0ec3e` | Other: #VALUE ADDED SERV FEES | 6900 | R4.10 | R0.53 |
| 2026-10-26 | `2a0fb686-c8c3-4023-97df-49d1a12a6aa1` | Other: #MONTHLY ACCOUNT FEE | 6900 | R102.00 | R13.30 |
| 2026-10-26 | `2ada6fc8-9917-4039-b3b0-29211ecbbe66` | Other: #SERVICE FEES | 6900 | R449.00 | R58.57 |
| 2026-10-28 | `3836ed9c-2816-4fb1-b5e3-23093f12efd3` | Co-packer (pending tax invoice) | 5100 | R21,672.50 | R2,826.85 |
| 2026-11-11 | `325e8cfb-adda-426d-bd3f-f2a2c5646665` | Other: VODACOM 0496617418 VP017197 | 6400 | R621.00 | R81.00 |
| 2026-11-11 | `cefbe7bd-b536-4c48-80c2-479a7dc1c35f` | Other: #INT PYMT FEE-370.90 AMAZ | 6900 | R9.27 | R1.21 |
| 2026-11-11 | `f06e88ae-5056-4ad0-8211-7bd81893d749` | Other: #INT PYMT FEE-370.90 AMAZ | 6900 | R9.27 | R1.21 |
| 2026-11-11 | `f8a0f03e-2efb-4c11-b09a-3cb1ab9900c5` | Other: #INT PYMT FEE-370.90 AMAZ | 6900 | R9.27 | R1.21 |
| 2026-11-17 | `01bcdd34-89dc-4b76-ae9c-5f6e13129555` | Other: QUATTRO LEGAL | 6600 | R6,612.50 | R862.50 |
| 2026-11-17 | `b7afde9e-3513-442c-8801-b62e6db2fc91` | Other: SHAKIELS 5KG BAGS | 5120 | R14,216.72 | R1,854.35 |
| 2026-11-17 | `f452e08b-03a6-468b-9ee9-d96ef914c9bb` | Other: JKJ EXPRESS - TRANSP | 5130 | R661.49 | R86.28 |
| 2026-11-25 | `66ef7221-9676-4d13-bdcc-42934793b53f` | Other: #INT PYMT FEE-302.45 Illu | 6900 | R7.56 | R0.99 |
| 2026-11-26 | `368ec065-554b-4238-a98e-563ce2950e3d` | Other: #MONTHLY ACCOUNT FEE | 6900 | R102.00 | R13.30 |
| 2026-11-26 | `89654e90-f2b1-413a-b6da-3faaebe2c570` | Other: #VALUE ADDED SERV FEES | 6900 | R4.10 | R0.53 |
| 2026-11-26 | `bab64782-02e9-4763-89f8-037b422501f8` | Other: #SERVICE FEES | 6900 | R496.00 | R64.70 |
| 2026-11-30 | `51521da4-fe54-47d2-a403-abb27772b9d8` | Co-packer (pending tax invoice) | 2180-0000012 | R13,727.20 | R1,790.50 |
| 2026-12-01 | `edbebf19-a23c-40ae-836a-70621f8d4087` | Co-packer (pending tax invoice) | 2180-0000012 | R24,172.16 | R3,152.89 |
| 2026-12-02 | `961b4a40-0118-44d6-892c-d88efc2be897` | Other: PURCH iStore Midlands | 6660 | R1,199.00 | R156.39 |
| 2026-12-02 | `f7d1dd41-ad62-44ba-a277-7c90de7019c2` | Other: PURCH VODACOM WICC MI 28 | 6660 | R150.00 | R19.57 |
| 2026-12-04 | `41437288-e6cc-492e-8e98-5870f7b38ef9` | Other: JKJ EXPRESS - TRANSP | 5130 | R3,798.58 | R495.47 |
| 2026-12-04 | `6d0f0503-8b63-4fa2-bfef-195e7a53008e` | Co-packer (pending tax invoice) | 2180-0000012 | R54,603.77 | R7,122.23 |
| 2026-12-04 | `acfa1767-7cfd-4fdc-be64-07350c62fb15` | Other: OFFICE SPACE | 6200 | R5,750.00 | R750.00 |
| 2026-12-08 | `323cee50-2538-4e13-ade7-44f70405c3b1` | Co-packer (pending tax invoice) | 2180-0000012 | R9,671.52 | R1,261.50 |

## Out of scope (noted only)

- **Flexo plates:** their input VAT of R36,521.74 is dated 1 Aug 2025. If the plates were paid in Oct 2025, the payment basis puts it in the Sep–Oct 2025 period.
- **The 1140 inventory credit balance** of –R60,257.66 is left as it is.
- **PO #2 COGS** is left as it is.
- **Inventory cost:** the co-packer POs were booked to 1140 at the VAT-inclusive price. This catch-up credits 5100 or 2180-0000012, where the gross went, and does not revalue stock.

## Guards in the SQL

- **Tag guard:** the apply refuses to run if the tag already exists.
- **Schedule totals:** the row count and the VAT total for each block must match, and every line's VAT must be 15/115 of its gross.
- **Bank lines unchanged:** every scheduled bank line must still be allocated to the same journal it was read from.
- **No double claim:** no scheduled bank journal may already post to 1150.
- **Opening balances:** 1150 must be R62,222.12 and FY 2120 must be R106,783.36 before the apply.
- **Periods and accounts:** no target period may be locked, and every target account must exist.
- **After the posting:** each journal must balance, the 1150 movement must equal the scheduled amount, and the new 1150 balance is checked.
