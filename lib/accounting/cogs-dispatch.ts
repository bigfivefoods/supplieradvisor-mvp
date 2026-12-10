/**
 * Cost of sales timing: book cost when goods leave the warehouse, not only when they are invoiced.
 *
 * Why: an AR invoice posts Dr 5100 · Cr 1140 at invoice (inventory-cogs.ts), but stock_movements only
 * drop at dispatch (bfg_stock_dispatch_line). When 1140 is later trued up to the physical count, the
 * cost of orders that are invoiced but not yet dispatched goes back into 1140 and that revenue is left
 * with no cost of sales (Big Five Foods™, December 2026: R30,372.60).
 *
 * With this switched on for a company (COGS_AT_DISPATCH_PROFILE_IDS, comma separated):
 *   at invoice   Dr 5100 · Cr 2130 (goods invoiced, still to dispatch)   — cost is recognised with the revenue
 *   at dispatch  Dr 2130 · Cr 1140, at the issue movement's unit cost    — 1140 follows the physical stock
 * so 1140 always agrees with the stock ledger and a count true-up never reverses cost of sales.
 * A debit left on 2130 means goods went out with no invoice cost yet (for example a donation); a credit
 * means goods invoiced and still in the warehouse or still to be supplied.
 *
 * Off (default) → behaviour is unchanged: invoice posts Dr 5100 · Cr 1140 and dispatch posts nothing.
 * No schema change: journals go through postBalancedJournal; idempotent per stock movement.
 */
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { postBalancedJournal, resolveCoaAccountIdByCode, type JournalLineInput } from '@/lib/accounting/post-journal';
import { round2 } from '@/lib/accounting/server';

export const COGS_CLEARING_CODE = '2130';
export const DISPATCH_INVENTORY_CODE = '1140';
export const DISPATCH_COGS_SOURCE = 'dispatch_cogs';

/** Issue movements made by an order dispatch (allocation path, or the older direct shop-order issue). */
const ORDER_REFERENCE_TYPES = new Set(['stock_allocation', 'shop_order', 'sales_order']);

export function cogsAtDispatchProfileIds(raw: string | null | undefined): Set<number> {
  return new Set(
    String(raw || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
  );
}

export function cogsAtDispatchEnabled(profileId: number, raw: string | null | undefined = process.env.COGS_AT_DISPATCH_PROFILE_IDS): boolean {
  return cogsAtDispatchProfileIds(raw).has(Number(profileId));
}

/** Account the invoice-time COGS journal credits: 2130 when cost waits for dispatch, else 1140 (unchanged). */
export function invoiceCogsCreditCode(profileId: number, raw?: string | null): string {
  return cogsAtDispatchEnabled(profileId, raw === undefined ? process.env.COGS_AT_DISPATCH_PROFILE_IDS : raw)
    ? COGS_CLEARING_CODE
    : DISPATCH_INVENTORY_CODE;
}

export type DispatchMovement = {
  id: number;
  profile_id: number;
  movement_type: string | null;
  quantity: number | string | null;
  unit_cost: number | string | null;
  reference?: string | null;
  reference_type?: string | null;
  created_at?: string | null;
};

export type DispatchReliefSkip = 'not_issue' | 'not_order_dispatch' | 'no_qty' | 'no_cost';

export function planDispatchRelief(m: DispatchMovement): { amount: number; quantity: number; unitCost: number; skip: DispatchReliefSkip | null } {
  const qty = Number(m.quantity);
  const cost = Number(m.unit_cost);
  if (String(m.movement_type || '').toLowerCase() !== 'issue') return { amount: 0, quantity: 0, unitCost: 0, skip: 'not_issue' };
  if (!ORDER_REFERENCE_TYPES.has(String(m.reference_type || '').toLowerCase())) {
    return { amount: 0, quantity: 0, unitCost: 0, skip: 'not_order_dispatch' };
  }
  if (!Number.isFinite(qty) || qty >= 0) return { amount: 0, quantity: 0, unitCost: 0, skip: 'no_qty' };
  if (!Number.isFinite(cost) || cost <= 0.00005) return { amount: 0, quantity: -qty, unitCost: 0, skip: 'no_cost' };
  return { amount: round2(-qty * cost), quantity: -qty, unitCost: cost, skip: null };
}

export function dispatchReliefLines(opts: { clearingAccountId: number; inventoryAccountId: number; amount: number; memo: string }): JournalLineInput[] {
  const amount = round2(Math.abs(Number(opts.amount) || 0));
  return [
    { accountId: opts.clearingAccountId, debit: amount, credit: 0, memo: opts.memo },
    { accountId: opts.inventoryAccountId, debit: 0, credit: amount, memo: opts.memo },
  ];
}

/** Calendar date in South Africa (the books' zone) for a timestamp. */
export function sastDate(ts: string | null | undefined): string {
  const d = ts ? new Date(ts) : new Date();
  const t = Number.isNaN(d.getTime()) ? new Date() : d;
  return new Date(t.getTime() + 2 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * Post Dr 2130 · Cr 1140 for one dispatch issue movement. Soft: never throws, never blocks a dispatch.
 * Idempotent: one live dispatch_cogs journal per movement.
 */
export async function postCogsOnDispatch(opts: {
  profileId: number;
  movementId: number;
  createdBy?: string | null;
  env?: string | null;
}): Promise<{ ok: boolean; skipped?: string; journalId?: number; amount?: number; error?: string }> {
  try {
    const raw = opts.env === undefined ? process.env.COGS_AT_DISPATCH_PROFILE_IDS : opts.env;
    if (!cogsAtDispatchEnabled(opts.profileId, raw)) return { ok: true, skipped: 'disabled' };
    if (!(Number(opts.movementId) > 0)) return { ok: true, skipped: 'no_movement' };
    const supabase = getSupabaseServer();
    const { data: mv } = await supabase
      .from('stock_movements')
      .select('id, profile_id, movement_type, quantity, unit_cost, reference, reference_type, created_at')
      .eq('profile_id', opts.profileId)
      .eq('id', opts.movementId)
      .maybeSingle();
    if (!mv) return { ok: true, skipped: 'movement_not_found' };
    const plan = planDispatchRelief(mv as DispatchMovement);
    if (plan.skip) return { ok: true, skipped: plan.skip };
    const { data: existing } = await supabase
      .from('journal_entries')
      .select('id')
      .eq('profile_id', opts.profileId)
      .eq('source', DISPATCH_COGS_SOURCE)
      .eq('source_id', String(opts.movementId))
      .eq('status', 'posted')
      .limit(1);
    if (existing && existing.length) return { ok: true, skipped: 'already_posted', journalId: Number(existing[0].id) };
    const clearingId = await resolveCoaAccountIdByCode(opts.profileId, COGS_CLEARING_CODE);
    const inventoryId = await resolveCoaAccountIdByCode(opts.profileId, DISPATCH_INVENTORY_CODE);
    if (!clearingId || !inventoryId) return { ok: true, skipped: 'no_coa' };
    const ref = String((mv as DispatchMovement).reference || '').slice(0, 120);
    const memo = `Dispatch ${ref || 'order'}: ${plan.quantity} @ ${plan.unitCost.toFixed(2)} out of inventory`.slice(0, 500);
    const posted = await postBalancedJournal({
      profileId: opts.profileId,
      entryDate: sastDate((mv as DispatchMovement).created_at),
      memo,
      source: DISPATCH_COGS_SOURCE,
      sourceId: String(opts.movementId),
      createdBy: opts.createdBy || null,
      metadata: { stock_movement_id: opts.movementId, reference: ref || null, cogs_timing: 'dispatch', amount: plan.amount },
      lines: dispatchReliefLines({ clearingAccountId: clearingId, inventoryAccountId: inventoryId, amount: plan.amount, memo }),
    });
    if (!posted.ok) return { ok: false, error: posted.error };
    return { ok: true, journalId: posted.journalId, amount: plan.amount };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
