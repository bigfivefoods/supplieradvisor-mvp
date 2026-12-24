/**
 * Paystack clearing (draft, 10 Dec 2026).
 *
 * Card/Paystack receipts are recorded when the customer pays, but Paystack pays
 * out to FNB a day or two later, net of its fee. Booking the receipt straight to
 * 1110 makes book bank differ from the statement until the payout lands (the
 * R21,099.05 Colleen Hodge receipt on 9 Dec 2026), and the fee is easily missed
 * (R56.79 on INV-20261208-QJLC).
 *
 * With a Paystack clearing account (1115):
 *   1. Customer pays by Paystack:   Dr 1115 Paystack clearing (gross) / Cr AR
 *   2. Payout reaches FNB (PSTK_):  Dr 1110 Bank (net) / Dr 6900 Bank charges (fee) / Cr 1115 (gross)
 * 1110 then only moves when money actually moves at FNB.
 *
 * Pure helpers only; the database wiring is in invoice-gl.ts and allocate.ts.
 * Everything falls back to today's behaviour when 1115 does not exist.
 */

export const PAYSTACK_CLEARING_CODE = '1115';
export const BANK_CHARGES_CODE = '6900';

const round2 = (n: number) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** FNB narrative for a Paystack payout, e.g. "PSTK_12796411065683503118". */
export function isPaystackPayout(description: string | null | undefined, reference?: string | null): boolean {
  const s = `${description ?? ''} ${reference ?? ''}`.toUpperCase();
  return /\bPSTK[_\s-]?\d/.test(s) || /\bPAYSTACK\b/.test(s);
}

export function isPaystackMethod(method: string | null | undefined): boolean {
  return String(method ?? '').trim().toLowerCase() === 'paystack';
}

export type ReceiptTarget = 'bank' | 'paystack_clearing';

/**
 * Where a customer receipt is debited. Clearing only for Paystack receipts on an
 * issued receivable, and only when the company has 1115; otherwise bank (1110).
 */
export function receiptDebitTarget(opts: {
  paymentMethod?: string | null;
  clearingAccountId?: number | null;
  isReceivable: boolean;
}): ReceiptTarget {
  if (!opts.isReceivable) return 'bank';
  if (!opts.clearingAccountId) return 'bank';
  return isPaystackMethod(opts.paymentMethod) ? 'paystack_clearing' : 'bank';
}

export type ClearingReceipt = {
  journalId: number;
  entryNumber?: string | null;
  date: string; // YYYY-MM-DD the receipt was booked
  gross: number; // debit to 1115
  cleared: boolean; // already moved to 1110 by a payout journal
};

export type PayoutMatch =
  | { kind: 'match'; receipt: ClearingReceipt; gross: number; net: number; fee: number }
  | { kind: 'none'; reason: string }
  | { kind: 'ambiguous'; candidates: ClearingReceipt[] };

const DAY = 86_400_000;
const days = (a: string, b: string) =>
  Math.abs(Date.parse(a.slice(0, 10) + 'T00:00:00Z') - Date.parse(b.slice(0, 10) + 'T00:00:00Z')) / DAY;

/**
 * Pairs a Paystack payout (net, as it arrived at FNB) with the uncleared
 * clearing receipts. Paystack settles each charge separately, so the payout is
 * one receipt's gross less its fee: a candidate qualifies when its gross is at
 * least the net and the implied fee is within maxFeeRate of the gross.
 * Exactly one qualifying receipt = match. Several = ambiguous (left for review).
 */
export function matchPayoutToClearingReceipt(opts: {
  payoutNet: number;
  payoutDate: string;
  receipts: ClearingReceipt[];
  windowDays?: number;
  maxFeeRate?: number;
}): PayoutMatch {
  const net = round2(Math.abs(opts.payoutNet));
  if (net < 0.005) return { kind: 'none', reason: 'zero payout' };
  const windowDays = opts.windowDays ?? 14;
  const maxFeeRate = opts.maxFeeRate ?? 0.06;
  const hits = opts.receipts.filter((r) => {
    if (r.cleared) return false;
    const gross = round2(r.gross);
    if (gross + 0.005 < net) return false;
    const fee = round2(gross - net);
    if (fee > round2(gross * maxFeeRate) + 0.005) return false;
    return days(r.date, opts.payoutDate) <= windowDays;
  });
  if (!hits.length) return { kind: 'none', reason: 'no uncleared Paystack receipt matches this payout' };
  if (hits.length > 1) return { kind: 'ambiguous', candidates: hits };
  const r = hits[0];
  const gross = round2(r.gross);
  return { kind: 'match', receipt: r, gross, net, fee: round2(gross - net) };
}

export type Line = { accountId: number; debit: number; credit: number; memo: string };

/** Dr 1110 net, Dr 6900 fee (when > 0), Cr 1115 gross. */
export function payoutSettlementLines(opts: {
  bankGlId: number;
  clearingGlId: number;
  feeGlId: number;
  net: number;
  fee: number;
  memo: string;
}): Line[] {
  const net = round2(opts.net);
  const fee = round2(opts.fee);
  const gross = round2(net + fee);
  const lines: Line[] = [{ accountId: opts.bankGlId, debit: net, credit: 0, memo: opts.memo }];
  if (fee > 0.004) lines.push({ accountId: opts.feeGlId, debit: fee, credit: 0, memo: `Paystack fee · ${opts.memo}`.slice(0, 500) });
  lines.push({ accountId: opts.clearingGlId, debit: 0, credit: gross, memo: opts.memo });
  return lines;
}
