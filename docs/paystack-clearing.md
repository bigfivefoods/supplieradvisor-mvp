# Paystack clearing account (1115) — draft, not merged, nothing applied

## Why
Paystack receipts are booked to 1110 when the customer pays, but Paystack pays out to FNB a day or two later, net of its fee.
On 10 Dec 2026 that left R21,099.05 (Colleen Hodge, INV-20261209-XZUZ, JE-01269) in book bank but not on the statement, and a R56.79 Paystack fee
(INV-20261208-QJLC) was missed until the bank-recon correction.

## Design
| Step | Journal |
|---|---|
| Customer pays by Paystack (shop sync, method paystack) | Dr 1115 Paystack clearing (gross) / Cr AR |
| PSTK_ payout arrives on the FNB statement | Dr 1110 Bank (net) / Dr 6900 Bank charges (fee) / Cr 1115 (gross) |

1110 then moves only when money moves at FNB, so it agrees with the statement. The clearing balance is money Paystack still owes.

## Code
- lib/accounting/paystack-clearing.ts: pure helpers (payout detection on "PSTK_"/"Paystack", receipt target, payout-to-receipt matching, journal lines).
- lib/accounting/paystack-clearing.test.ts: tests, including the real Palm Footwear case (gross R1,668.08, net R1,611.29, fee R56.79).
- lib/accounting/invoice-gl.ts: settleInvoicePayment takes an optional paymentMethod; 'paystack' debits 1115 when the company has it, else 1110 as before. The journal is tagged metadata.receipt_account = 'paystack_clearing'.
- lib/bfg-shop-sync/{handlers,ports,supabase-adapter}.ts: pass the shop payment method through.
- lib/accounting/paystack-clearing-server.ts + lib/accounting/allocate.ts: when a PSTK_ inflow is allocated and exactly one uncleared clearing receipt matches (gross at least net, implied fee up to 6% of gross, within 14 days), post the payout journal (source paystack_payout), stamp the receipt as cleared and link the bank line. No match or several matches: allocate as before.

## Account seed — NEEDS CRAIG'S APPROVAL, NOT APPLIED
- supabase/migrations/20261210_paystack_clearing_account.sql adds 1115 "Paystack clearing" (asset, current) for profile 102 only. Idempotent.
- lib/accounting/coa.ts adds 1115 to the starter chart for new companies.
- Until 1115 exists, behaviour is unchanged.

## Limits / follow-ups
- Paystack receipts recorded outside the shop sync (manual Finance payments) do not pass a method yet, so they still book to 1110.
- Deposits on unissued invoices (2140) are unchanged.
- One payout = one receipt. Batched payouts covering several receipts are left for manual allocation.
- Existing in-transit receipt JE-01269 stays on 1110; it clears when its payout lands (matched as a timing item in the bank reconciliation).
