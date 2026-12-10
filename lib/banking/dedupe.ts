import type { CanonicalTxn } from './types';

/**
 * FNB sometimes re-delivers a line a day or two later with a date suffix added to
 * the narrative (e.g. "DECLINED FOREIGN T 485442*3674  21 AUG"). The provider id
 * hashes the description, so the re-delivery got a new id and was imported twice
 * (Big Five Foods, Aug and Nov 2026: 7 duplicate R8 fees, book bank R56 too low).
 * The provider id is left unchanged (changing it would re-key every stored line);
 * instead ingest also dedupes on date + amount + running balance.
 */
const cents = (n: number) => Math.round(Number(n) * 100);

/**
 * A running balance identifies a statement line: two different movements on the
 * same account cannot share date, amount and balance-after.
 * Returns null when the balance is unknown (then only the provider id dedupes).
 */
export function balanceKey(bookedAt: string, amount: number, balanceAfter: number | null | undefined): string | null {
  if (balanceAfter == null || !Number.isFinite(Number(balanceAfter)) || !amount) return null;
  return `${String(bookedAt).slice(0, 10)}|${cents(amount)}|${cents(Number(balanceAfter))}`;
}

/** Drops lines already stored (by balance key) and repeats inside the same batch. */
export function dropBalanceDuplicates(txns: CanonicalTxn[], existingKeys: Set<string>): { keep: CanonicalTxn[]; dropped: number } {
  const seen = new Set(existingKeys);
  const keep: CanonicalTxn[] = [];
  let dropped = 0;
  for (const t of txns) {
    const k = balanceKey(t.booked_at, t.amount, t.balance_after);
    if (k && seen.has(k)) { dropped++; continue; }
    if (k) seen.add(k);
    keep.push(t);
  }
  return { keep, dropped };
}
