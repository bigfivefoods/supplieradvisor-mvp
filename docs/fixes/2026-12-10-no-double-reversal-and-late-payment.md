# No double reversal, and payments after an expiry void (draft, 10 Dec 2026)

Nothing here is merged, and the migration is **not applied** to production. Both need Dr Craig Muller's separate approval.

## 1. Double reversal
**Problem:**
- The 10 Dec correction reversed the portal ledger's duplicate `bfg_shop_invoice` entries and stamped them `reversed_by_journal_id`.
- If the shop later voids one of those invoices, the portal's `postInvoiceVoid()` only looks for its own `bfg_shop_invoice_void` entry. It would post a second reversal.

**Database guard:** `supabase/migrations/20261210_no_double_reversal.sql`
- A new BEFORE INSERT trigger, `trg_no_double_reversal`, on `journal_entries`.
- It applies to `source = 'reversal'` (SupplierAdvisor®) and `source = 'bfg_shop_invoice_void'` (portal).
- It finds the journal being reversed:
  - `metadata.reverses_journal_id`, or a numeric `source_id`;
  - for a portal void, the `bfg_shop_invoice` entry with the same `source_id`.
- It refuses the insert if that journal is already reversed. That means it is stamped `reversed_by_journal_id`, or a posted reversal or portal void already points at it.
- The refusal is P0001 with hint `ledger_already_reversed`.
- Concurrent attempts are serialised with an advisory lock.
- A reversal of a reversal (undoing a reversal) is allowed.
- No tables or columns change, and existing rows are untouched.

**SupplierAdvisor® void path is idempotent:**
- `reversePostedJournal` now also looks for an existing posted reversal or portal void, even when the original was never stamped. If it finds one, it returns `skipped`.
- If the database guard refuses the insert, it returns `skipped` instead of an error.
- The journals API `reverse` action returns 409 `ALREADY_REVERSED` in both cases.

**For BFG Website Dev (portal repo bigfivegroup.africa, not changed here):**
- In `app/lib/billing/ledger.ts`, `postInvoiceVoid(invoiceId)` checks only for an existing `bfg_shop_invoice_void`. Before building the void journal, also treat the invoice as already reversed when either of these is true:
  - the `bfg_shop_invoice` entry for `source_id = invoiceId` has `metadata.reversed_by_journal_id`;
  - a `source = 'reversal'` entry has `metadata.reverses_journal_id` equal to that entry's id.
- In that case return `{ status: 'already', message: 'Already reversed in the books.' }` and post nothing.
- In `app/lib/billing/ledger-model.ts`, `ledgerDbError()`: map hint `ledger_already_reversed` to `already` (today it falls through to `failed` and is logged as an error). The database guard already prevents the second reversal, so this only makes the portal's reporting accurate.

## 2. Payment arriving after SupplierAdvisor® voided its copy as expired (Ranmore case)
**What happened:**
- On 27 Nov the shop sent `order.cancelled` with reason `expired_unpaid`. SupplierAdvisor® voided INV-20261126-RXI6 and INV-20261126-9HVG and reversed their recognition.
- On 30 Nov the shop issued tax invoices INV-2026-0007 and INV-2026-0008, and they were paid on 1 Dec.
- The shop's `order.paid` reached SupplierAdvisor® on 1 Dec 03:14 UTC and was refused with 409 `payment_against_void`. The shop outbox rows are `dead`.

**Chosen fix: reinstate on payment, plus settle quoted shop invoices in bank allocation.** The copies are not left open by ignoring expiry voids, because a genuinely abandoned card checkout would then stay as a receivable.
- **Shop sync, `order.paid`:**
  - If the SupplierAdvisor® copy is void and `metadata.shop_void_reason = 'expired_unpaid'`, the same copy is reinstated (the number is kept) and its sale is recognised again. The payment is then recorded and settled to AR as usual.
  - If a live journal already recognises the sale, the copy is reopened without a new recognition. The Finance twin is set to `sent` with `metadata.recognition_elsewhere_journal`, which `recognizeInvoiceIfNeeded` honours. "Already recognised" means a correction journal tagged `shop_invoice_number` with `direction = receivable`, or a live portal `bfg_shop_invoice`.
  - Voids for any other reason (`cancelled_by_staff`, `cancelled_by_customer`, `payment_failed`) still return 409 `payment_against_void`.
- **Bank allocation:** when a receipt is coded to Sales and its narrative quotes a shop tax invoice (INV-YYYY-NNNN):
  - the copy was voided as `expired_unpaid` and nothing else recognised the sale: reinstate the copy, recognise it, and settle the receipt (Dr bank, Cr AR) through `matchBankToInvoice`;
  - the copy is open (`sent`, `overdue` or `partial`): recognise it if needed, then settle;
  - the sale is already recognised by a live journal: the receipt's own journal is posted as Dr bank, Cr the customer's AR control. It is tagged `settlement_of_existing_recognition`, with no second recognition;
  - anything else (a real cancellation, an amount that differs from the invoice total, no copy, several invoices): 409 "review", as #348 does.

**For BFG Website Dev:** the two dead outbox rows from 1 Dec 03:14 UTC (`payment_against_void`) for bfg-shop-ecd88c54d1d2429e99db and bfg-shop-70cd41d6436a428dbd61 should **not** be retried. Those two sales and receipts are already in the books through the Ranmore correction (JE-01392 to JE-01395). A retry after this fix would reopen the copies, see the correction as the live recognition, and then post a settlement (Dr bank, Cr AR). That would count the bank receipt twice.

## Tests (CI and throwaway databases only)
- `lib/accounting/no-double-reversal-migration.test.ts`: applies the migration twice to a throwaway Postgres. It checks:
  - a portal void after a SupplierAdvisor® reversal is refused;
  - a SupplierAdvisor® reversal after a portal void is refused;
  - a second SupplierAdvisor® reversal is refused;
  - another profile is independent;
  - other sources are untouched.
- `lib/bfg-shop-sync/bfg-shop-sync.test.ts`:
  - `order.paid` after `expired_unpaid` reinstates, recognises and settles;
  - when the sale is already recognised elsewhere, the copy is reopened without a new recognition;
  - a real cancellation still gives 409.
- `lib/accounting/one-sale-one-recognition.test.ts`: the decision for a receipt quoting a shop invoice (reinstate, settle against an existing recognition, open copy, review cases).
