# Bank reconciliation correction, Big Five Foods™ (profile 102), 10 Dec 2026

**Status: dry run only. Not applied. Needs Dr Craig Muller's explicit approval.** Tag `bank-recon-2026-12-10` (apply-once guard).

## The gap
Book bank (1110) **R105,756.75** vs FNB statement (bank account 2, Gold Account) **R84,656.41** = **R21,100.34**.

| # | Item | Type | Amount (book − statement) |
|---|------|------|---:|
| 1 | Paystack receipt in transit: INV-20261209-XZUZ, Colleen Hodge, JE-01269 booked 9 Dec 2026 (AR settled, not yet on FNB) | Timing, clears on settlement | R21,099.05 |
| 2 | Paystack fee on INV-20261208-QJLC: AR settled gross R1,668.08 (JE-01263), FNB received R1,611.29 on 9 Dec (PSTK_12796411065683503118) | Correction pending approval | R56.79 |
| 3 | Restore Africa Foundation paid R517.00 against INV-20261123-Z3E4 (R517.50), settled in full by JE-01247 | Correction pending approval | R0.50 |
| 4 | Seven R8 declined-foreign fees imported twice (22, 26, 27 Aug and 13 Nov 2026); FNB re-delivered each with a date suffix, both copies were allocated (JE-00693–00696, JE-00746, JE-00747, JE-01160) | Correction pending approval (code bug) | −R56.00 |
| | **Total** | | **R21,100.34** |

Statement check: opening R319,328.77 + all non-excluded lines = R84,600.41, R56.00 below the FNB running balance (R84,656.41), which is the seven duplicates.

## Proposed journals (apply.sql)
- 7 × reversal of the duplicate fee journal, dated on the bank date (22 Aug ×4, 26 Aug, 27 Aug, 13 Nov): Dr 1110 R8.00 / Cr 6900 (or 6650 for JE-00746/00747) R8.00. The 7 duplicate bank lines are set to `excluded` with `duplicate_of`.
- 9 Dec 2026: Dr 6900 Bank charges R56.79 / Cr 1110 R56.79, Paystack fee on INV-20261208-QJLC.
- 23 Nov 2026: Dr 6900 Bank charges R0.50 / Cr 1110 R0.50, short payment on INV-20261123-Z3E4.

After: 1110 = **R105,755.46**; less R21,099.05 in transit = **R84,656.41** = statement. When the Colleen Hodge settlement lands, Paystack's fee will also need booking (same as item 2).

## Guards
Already-applied tag; 1110 = 105,756.75 and statement = 84,656.41; all 7 duplicate pairs unchanged (amount, date, balance, allocated, journal); duplicate journals still unreversed R8 fees; the Paystack and Restore Africa lines and JE-01263/JE-01247 unchanged; no locked target periods. After-checks: 1110 = 105,755.46, 1110 − in-transit = statement, lines tie to the running balance, 9 balanced journals.

## Dry run (10 Dec 2026, rolled back)
All guards passed; would post JE-01406…JE-01414; production unchanged afterwards (0 tagged journals, 1110 still R105,756.75).

## Checked and not involved
- JE-01396 to JE-01405 (input VAT catch-ups): no 1110 lines.
- The R20,990.91 debit on 2180-0000012 and the Nov–Dec output VAT (R20,990.86): no link to 1110 or to any gap item; the near match to R21,100.34 is coincidence.
- Ranmore corrections and the #348/#350 double-reversal fixes: each reversal chain nets to its bank lines to the cent.
- Not touched: Ranmore rows, PO #2 COGS, the 1140 credit balance, VUKA.

## Options for Craig
- Paystack clearing: book card/Paystack receipts to a "Paystack clearing" account and move them to 1110 when the settlement lands (net of fee). Then 1110 would always equal the statement. Needs a new account and a code change; not in this script.
- Item 3: write off R0.50 (as here) or re-open R0.50 on Restore Africa's account.
- Paystack fees include VAT; if you have Paystack's tax invoice, R7.41 of item 2 could go to input VAT (1150) instead.
