# Purchase-to-pay (supplier accounts)

How supplier costs flow in SupplierAdvisor® Finance, and the controls that stop stock payments landing straight in cost of sales.

## Flow
1. **Supplier set-up.** Each supplier (`srm_suppliers`) gets its own payables account `2180-NNNNNNN` (created by `ensureSupplierApLeaf` when the supplier is added). Purchase-to-pay defaults live in `srm_suppliers.metadata.p2p`: `group` (stock / service / other), `default_cost_account` (1140 for stock via PO receipt, else the expense line), `vat_status`, `vat_rate`, `bank_match` keywords and `flags`.
2. **Raise a PO** (Procurement → PO). VAT at 15% for VAT-registered SA suppliers (#356).
3. **Pay a deposit.** Bank reconciliation → code the payment to the supplier's 2180 account and pick the PO. Posts Dr 2180 · Cr 1110 with `journal_lines.purchase_order_id` set, records a `supplier_payments` row (`metadata.kind = 'deposit'`, idempotent per bank line) and updates the PO's `amount_paid` / `payment_status`. API: `POST /api/accounting/bank/allocate` with `purchase_order_id`.
4. **Goods receipt or supplier bill.** Receipt: Dr 1140 + Dr 1150 · Cr 2180 (po-accept-books; respects the #356 already-claimed guard). Bill: Dr 1140 or the expense line(s) + Dr 1150 · Cr 2180. Bill lines can carry `account_id` plus optional `business_unit_id` / `work_center_id` / `product_id` tags, which flow to the journal lines (product as a memo tag). PO deposits on the same supplier account are offset automatically: the bill's `amount_paid` rises by the deposit and only the balance stays owing (no extra journal — both sit on the same 2180 account).
5. **Pay the balance.** Code the payment to the same 2180 account; it settles the open bill whose balance matches.
6. **Statement and aged payables.** Finance → Supplier accounts (`/dashboard/accounting/supplier-accounts`, API `GET /api/accounting/payables?view=aged|statement`). Aged FIFO from the GL; payments beyond billed show as prepaid.

## Controls
- **Bank payments to a set-up supplier** (matched by `bank_match` keywords or trading name) cannot be coded to 5100/5110, and a stock supplier cannot be coded to any COGS line. The API returns 409 with `suggested_gl_account_id` (the supplier's 2180 account) and the bank screen switches to it. Override needs `allow_direct_cogs` **and** `cogs_override_reason` (≥ 10 characters), stored on the journal.
- **Unknown payees** keep the existing rule: no bank payment to COGS on a company that relieves COGS per sale, unless overridden.
- **Manual journals** touching COGS (POST, post draft, update draft, correct/reclassify) need `cogs_reason` (≥ 10 characters) from an owner/admin/finance user, or `cogs_admin_override` from an owner/admin. Only `invoice_cogs` (COGS from sales) posts to 5100 automatically.

## Schema
No migration. Uses existing columns: `srm_suppliers.metadata`, `supplier_payments`, `journal_lines.purchase_order_id / business_unit_id / work_center_id`, `invoices.items / po_id / supplier_id`.

## Tests
`npx tsx lib/accounting/purchase-to-pay.test.ts`
