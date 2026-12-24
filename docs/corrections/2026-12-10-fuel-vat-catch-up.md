# Fuel VAT catch-up, Big Five Foods™ (company 102), 10 Dec 2026

**Status: applied on 10 Dec 2026 as JE-01404 and JE-01405, on Craig's instruction at 12:21 SAST: "i want to claim the full vat on all the fuel".**

- **Scope:** the 16 fuel and forecourt bank lines that the input VAT catch-up (JE-01396 to JE-01403) left out because I had wrongly called fuel zero-rated. They total R7,583.76 gross and **R989.19** of VAT at 15/115.
- **Not included:** the 97 forecourt lines already claimed in JE-01121 (R8,644.07). They stay claimed.
- **Posting:** the same pattern as the applied catch-up. Dr 1150 VAT input, Cr the expense account where the gross sits now (6500 or 6510).
  - Not 1110: the bank was already credited when the payment was posted, so crediting it again would understate the bank.
- **Dating:** each journal is dated in its own VAT period.
- **Tag:** `fuel-vat-catch-up-2026-12-10`.
- **Guards:**
  - the tag can't be applied twice;
  - the row count and the R989.19 total must match;
  - each line must be 15/115 of its gross;
  - no line may already be in the input VAT catch-up;
  - no line's bank journal may already post to 1150;
  - every bank line must still be allocated to the same journal it was read from;
  - 1150 must be R132,524.61 before the apply;
  - no target period may be locked;
  - the after totals must match.

| Journal | Dated | VAT period | Dr 1150 | Cr |
|---|---|---|---|---|
| JE-01404 | 30 Apr 2026 | Mar–Apr 2026 | R119.35 | 6500 R119.35 |
| JE-01405 | 10 Dec 2026 | Nov–Dec 2026 | R869.84 | 6510 R869.84 |
| **Total** | | | **R989.19** | |

## VAT position after this catch-up (a negative net is a refund)

| VAT period | Output | Input | Net |
|---|---|---|---|
| Mar–Apr 2026 | R0.00 | R14,747.69 | –R14,747.69 |
| May–Jun 2026 | R0.00 | –R199.57 | R199.57 |
| Jul–Aug 2026 | R37,642.50 | R2,024.89 | R35,617.61 |
| Sep–Oct 2026 | R48,150.00 | R61,833.38 | –R13,683.38 |
| Nov–Dec 2026 | R20,990.86 | R18,585.67 | R2,405.19 |
| **FY 2026/27** | **R106,783.36** | **R96,992.06** | **R9,791.30** |

1150 balance: R132,524.61 before, **R133,513.80** after. A second apply is refused.

## Line-level schedule
| Date | VAT period | Bank line id | Original journal | Account | Gross | VAT |
|---|---|---|---|---|---|---|
| 2026-04-20 | mar-apr | `ac6f9f0a-bb5a-4265-89f9-ee7a911b7874` | JE-00280 | 6500 | R736.00 | R96.00 |
| 2026-04-28 | mar-apr | `18bcc66b-f63f-464e-a4c7-59cf26354f43` | JE-00302 | 6500 | R179.00 | R23.35 |
| 2026-11-10 | nov-dec | `0c53df9b-1bc7-4e58-8a2f-9d3800d6ead1` | JE-01188 | 6510 | R717.70 | R93.61 |
| 2026-11-10 | nov-dec | `0e56ac3f-3362-41e5-a942-e25549cf4e85` | JE-01186 | 6510 | R182.00 | R23.74 |
| 2026-11-10 | nov-dec | `1131c47f-6209-40d5-b50c-8aa57f56481d` | JE-01185 | 6510 | R854.10 | R111.40 |
| 2026-11-10 | nov-dec | `62fbc108-e6ef-4a17-9097-698ff5bc6b19` | JE-01183 | 6510 | R403.94 | R52.69 |
| 2026-11-19 | nov-dec | `7c550733-b816-4fb7-aed0-4f5909679e0f` | JE-01207 | 6510 | R206.07 | R26.88 |
| 2026-11-21 | nov-dec | `0f3c3944-18d2-4279-bd5d-1b56871462a1` | JE-01210 | 6510 | R865.80 | R112.93 |
| 2026-11-21 | nov-dec | `1c198885-996d-48b9-b262-577bec14d108` | JE-01211 | 6510 | R300.00 | R39.13 |
| 2026-11-26 | nov-dec | `44ff521e-7d73-4cd9-912d-5fe21091f468` | JE-01304 | 6510 | R51.90 | R6.77 |
| 2026-12-01 | nov-dec | `92ea2f45-2c57-400e-8e5c-2442fe5d0b5a` | JE-01302 | 6510 | R598.10 | R78.01 |
| 2026-12-02 | nov-dec | `1a0ebf83-4955-469a-bb73-ad39b3c25ea8` | JE-01298 | 6510 | R390.45 | R50.93 |
| 2026-12-05 | nov-dec | `1ec9dd21-8302-4bb2-bb76-a2c7f040dc53` | JE-01286 | 6510 | R874.30 | R114.04 |
| 2026-12-07 | nov-dec | `ff6e2ef8-a417-4be0-8324-148231470876` | JE-01280 | 6510 | R250.00 | R32.61 |
| 2026-12-08 | nov-dec | `704c5732-e0a9-4327-8075-02b6427b665a` | JE-01279 | 6510 | R814.80 | R106.28 |
| 2026-12-08 | nov-dec | `c9e18781-41a6-4882-a6e1-fc29aa7539c4` | JE-01278 | 6510 | R159.60 | R20.82 |
| | | | | **Total** | **R7,583.76** | **R989.19** |

The closed draft PR #352 (the fuel VAT reversal) is dropped and was never applied.
