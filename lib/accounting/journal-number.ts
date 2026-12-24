/**
 * Journal numbering self-heal (pure logic, no database imports so it can be unit tested).
 *
 * A journal number comes from accounting_settings.next_journal_number. If that counter is ever left behind
 * journal_entries (journals inserted by SQL or an import), the next poster collides on uq_je_profile_entry_number.
 * These helpers let the server resync the counter above the highest number in use and retry.
 */

export type PgLikeError = { code?: string | null; message?: string | null; details?: string | null } | null | undefined;

/** True when Postgres refused an entry_number because it is already used for this company. */
export function isJournalNumberCollision(error: PgLikeError): boolean {
  if (!error) return false;
  const text = `${error.message || ''} ${error.details || ''}`;
  if (/uq_je_profile_entry_number/i.test(text)) return true;
  return String(error.code || '') === '23505' && /entry_number/i.test(text);
}

/** Highest numeric suffix among entry numbers that look like PREFIX-123 (0 when none). */
export function highestJournalSuffix(prefix: string, entryNumbers: Array<string | null | undefined>): number {
  const p = String(prefix || 'JE').trim() || 'JE';
  const head = `${p}-`;
  let max = 0;
  for (const raw of entryNumbers) {
    const s = String(raw ?? '');
    if (!s.startsWith(head)) continue;
    const tail = s.slice(head.length);
    if (!/^[0-9]{1,9}$/.test(tail)) continue;
    const n = Number(tail);
    if (n > max) max = n;
  }
  return max;
}

/** The counter value that is safe to issue next: never at or below an existing number. */
export function safeNextJournalNumber(currentCounter: number | null | undefined, highestExisting: number): number {
  const cur = Number(currentCounter);
  const base = Number.isFinite(cur) && cur > 0 ? Math.floor(cur) : 1;
  return Math.max(base, Math.max(0, Math.floor(highestExisting)) + 1);
}

export type JournalInsertResult<T> = { data: T | null; error: PgLikeError };

/**
 * Insert a journal header with an auto-generated entry number, resyncing the counter and retrying
 * (default 3 attempts) when the number collides. A caller-supplied number is tried once and never replaced.
 */
export async function insertJournalWithNumberRetry<T>(opts: {
  allocate: () => Promise<string>;
  resync: () => Promise<void>;
  attempt: (entryNumber: string) => Promise<JournalInsertResult<T>>;
  /** An explicit number chosen by the user: no silent renumbering. */
  explicitNumber?: string | null;
  maxAttempts?: number;
}): Promise<JournalInsertResult<T> & { entryNumber: string; attempts: number }> {
  const explicit = String(opts.explicitNumber ?? '').trim();
  if (explicit) {
    const r = await opts.attempt(explicit);
    return { ...r, entryNumber: explicit, attempts: 1 };
  }
  const max = Math.max(1, opts.maxAttempts ?? 3);
  let last: JournalInsertResult<T> = { data: null, error: { message: 'Failed to create journal entry' } };
  let entryNumber = '';
  for (let attempts = 1; attempts <= max; attempts++) {
    entryNumber = await opts.allocate();
    last = await opts.attempt(entryNumber);
    if (!last.error || !isJournalNumberCollision(last.error)) {
      return { ...last, entryNumber, attempts };
    }
    if (attempts < max) {
      try {
        await opts.resync();
      } catch (e) {
        console.warn('[journal-number] resync failed', e instanceof Error ? e.message : e);
      }
    }
  }
  return { ...last, entryNumber, attempts: max };
}
