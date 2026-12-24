# Cost of sales at dispatch (switch-on runbook)

**Status:** code in this PR, off by default. No migration, no schema change, and no production data change.

## Problem (Big Five Foods™, December 2026)
Invoices post Dr 5100 · Cr 1140 when they are raised, but stock_movements only drop at dispatch. When 1140 is trued up to the physical count, the cost of goods that are invoiced but not yet dispatched goes back into 1140, so that revenue shows no cost of sales. On 10 Dec 2026 this was R30,372.60 (With Regards, Palm and Feed More). It was corrected by hand with JE-01439 (Dr 5100 · Cr 2130).

## Behaviour when a company is listed in `COGS_AT_DISPATCH_PROFILE_IDS`
| Event | Journal | Source |
|---|---|---|
| AR invoice issued | Dr 5100 · Cr 2130 at the IAS 2 unit cost (same cost logic as today) | invoice_cogs |
| Order line dispatched (allocation issue or shop-order issue movement) | Dr 2130 · Cr 1140 at the movement's unit cost | dispatch_cogs (one per stock movement, idempotent) |

1140 then always follows the stock ledger, and count true-ups never reverse cost of sales. 2130 holds:
- **credit:** goods invoiced but still in the warehouse, or still to be supplied
- **debit:** goods dispatched with no invoice cost yet (for example a donation through the shop)

The dispatch hook is soft. It never blocks or fails a dispatch; errors are logged as `[cogs-dispatch]`. VAT201 ignores `dispatch_cogs` journals, the same way it ignores `invoice_cogs`.

## Switch-on (needs Dr Craig Muller's approval; a Vercel env change)
1. Check that 2130 (company 102) equals the cost of open allocations plus short units not yet dispatched (read-only):
   `select sum(jl.credit - jl.debit) from journal_lines jl join journal_entries e on e.id = jl.journal_entry_id join chart_of_accounts a on a.id = jl.account_id where e.profile_id = 102 and e.status = 'posted' and a.code = '2130';`
   On 10 Dec 2026 this was R30,372.60, all of it goods to dispatch (JE-01439).
2. Set `COGS_AT_DISPATCH_PROFILE_IDS=102` in Vercel (Production and Preview) and redeploy.
3. After the next dispatch, check: one `dispatch_cogs` journal per issue movement, 2130 moving towards zero, and 1140 equal to stock at cost.

Leave the variable unset to keep today's behaviour. Removing it switches the feature off again; journals already posted stay valid.
