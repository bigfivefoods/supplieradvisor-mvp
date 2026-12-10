import { getSupabaseServer } from '@/lib/supabase/server-client';
import { isPeriodLocked } from '@/lib/accounting/period-lock';
import { postBalancedJournal, resolveCoaAccountIdByCode } from '@/lib/accounting/post-journal';
import { round2 } from '@/lib/accounting/server';
import {
  BANK_CHARGES_CODE,
  PAYSTACK_CLEARING_CODE,
  isPaystackPayout,
  matchPayoutToClearingReceipt,
  payoutSettlementLines,
  type ClearingReceipt,
} from '@/lib/accounting/paystack-clearing';

type Result = { ok: true; journalId: number; entryNumber: string } | null;

/**
 * A Paystack payout (PSTK_...) arriving on the FNB statement moves the matching
 * Paystack receipt out of clearing: Dr 1110 net, Dr 6900 fee, Cr 1115 gross.
 * Returns null when this is not a Paystack payout, the company has no 1115, or
 * no single uncleared receipt matches; the caller then allocates as before.
 */
export async function settlePaystackPayoutFromBankLine(opts: {
  profileId: number;
  txn: Record<string, unknown>;
  bankGlId: number;
  amount: number;
  privyUserId?: string | null;
}): Promise<Result> {
  if (!(opts.amount > 0)) return null;
  if (!isPaystackPayout(opts.txn.description as string | null, opts.txn.reference as string | null)) return null;

  const clearingGlId = await resolveCoaAccountIdByCode(opts.profileId, PAYSTACK_CLEARING_CODE);
  if (!clearingGlId) return null;
  const feeGlId = await resolveCoaAccountIdByCode(opts.profileId, BANK_CHARGES_CODE);
  if (!feeGlId) return null;

  const supabase = getSupabaseServer();
  const { data: lines } = await supabase
    .from('journal_lines')
    .select('journal_entry_id, debit')
    .eq('account_id', clearingGlId)
    .gt('debit', 0)
    .limit(2000);
  const ids = [...new Set((lines || []).map((l) => Number(l.journal_entry_id)))];
  if (!ids.length) return null;
  const { data: entries } = await supabase
    .from('journal_entries')
    .select('id, entry_number, entry_date, metadata, status')
    .eq('profile_id', opts.profileId)
    .in('id', ids);
  const gross = new Map<number, number>();
  for (const l of lines || []) {
    const id = Number(l.journal_entry_id);
    gross.set(id, round2((gross.get(id) || 0) + Number(l.debit || 0)));
  }
  const receipts: ClearingReceipt[] = (entries || []).map((e) => {
    const meta = (e.metadata || {}) as Record<string, unknown>;
    return {
      journalId: Number(e.id),
      entryNumber: e.entry_number != null ? String(e.entry_number) : null,
      date: String(e.entry_date || '').slice(0, 10),
      gross: gross.get(Number(e.id)) || 0,
      cleared:
        String(e.status || 'posted') !== 'posted' ||
        Boolean(meta.reversed_by_journal_id) ||
        Boolean(meta.cleared_by_payout_journal_id),
    };
  });

  const payoutDate =
    (opts.txn.txn_date as string | null) ||
    (opts.txn.tx_date ? String(opts.txn.tx_date).slice(0, 10) : null) ||
    new Date().toISOString().slice(0, 10);
  const m = matchPayoutToClearingReceipt({ payoutNet: opts.amount, payoutDate, receipts });
  if (m.kind !== 'match') return null;

  const lock = await isPeriodLocked(opts.profileId, payoutDate);
  if (lock.locked) return null;

  const memo = ('Paystack payout ' + String(opts.txn.description || '').trim() + ' settles ' + (m.receipt.entryNumber || m.receipt.journalId)).slice(0, 500);
  const posted = await postBalancedJournal({
    profileId: opts.profileId,
    entryDate: payoutDate,
    memo,
    source: 'paystack_payout',
    sourceId: String(opts.txn.id),
    currency: (opts.txn.currency as string) || 'ZAR',
    createdBy: opts.privyUserId || null,
    metadata: {
      bank_transaction_id: opts.txn.id,
      clears_receipt_journal_id: m.receipt.journalId,
      gross: m.gross,
      net: m.net,
      fee: m.fee,
    },
    lines: payoutSettlementLines({
      bankGlId: opts.bankGlId,
      clearingGlId,
      feeGlId,
      net: m.net,
      fee: m.fee,
      memo,
    }),
  });
  if (!posted.ok) return null;

  const { data: receipt } = await supabase
    .from('journal_entries')
    .select('metadata')
    .eq('id', m.receipt.journalId)
    .eq('profile_id', opts.profileId)
    .maybeSingle();
  const prev = receipt?.metadata && typeof receipt.metadata === 'object' ? (receipt.metadata as Record<string, unknown>) : {};
  await supabase
    .from('journal_entries')
    .update({ metadata: { ...prev, cleared_by_payout_journal_id: posted.journalId, cleared_by_bank_transaction_id: opts.txn.id } })
    .eq('id', m.receipt.journalId)
    .eq('profile_id', opts.profileId);

  const prevTxn = opts.txn.metadata && typeof opts.txn.metadata === 'object' ? (opts.txn.metadata as Record<string, unknown>) : {};
  await supabase
    .from('bank_transactions')
    .update({
      allocation_status: 'allocated',
      gl_account_id: clearingGlId,
      matched_journal_id: posted.journalId,
      allocated_at: new Date().toISOString(),
      allocated_by: opts.privyUserId || null,
      status: 'reconciled',
      metadata: { ...prevTxn, paystack_payout: { receipt_journal_id: m.receipt.journalId, gross: m.gross, fee: m.fee } },
      updated_at: new Date().toISOString(),
    })
    .eq('id', opts.txn.id as string)
    .eq('profile_id', opts.profileId);

  return { ok: true, journalId: posted.journalId, entryNumber: posted.entryNumber };
}
