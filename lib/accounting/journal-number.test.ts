/**
 * Run: npx --yes tsx lib/accounting/journal-number.test.ts
 * Journal number self-heal: collision detection, highest-suffix scan, safe counter, resync + retry.
 */
import assert from 'node:assert/strict';
import {
  highestJournalSuffix,
  insertJournalWithNumberRetry,
  isJournalNumberCollision,
  safeNextJournalNumber,
} from './journal-number';

// --- collision detection ---------------------------------------------------------------------------------------
assert.equal(
  isJournalNumberCollision({
    code: '23505',
    message: 'duplicate key value violates unique constraint "uq_je_profile_entry_number"',
  }),
  true
);
assert.equal(
  isJournalNumberCollision({ message: 'duplicate key value violates unique constraint "uq_je_profile_entry_number"' }),
  true
);
assert.equal(
  isJournalNumberCollision({ code: '23505', message: 'x', details: 'Key (profile_id, entry_number)=(102, JE-01430) already exists.' }),
  true
);
// Other unique violations and other errors are not retried.
assert.equal(
  isJournalNumberCollision({ code: '23505', message: 'duplicate key value violates unique constraint "journal_entries_pkey"' }),
  false
);
assert.equal(isJournalNumberCollision({ code: '23503', message: 'foreign key violation' }), false);
assert.equal(isJournalNumberCollision(null), false);

// --- highest suffix --------------------------------------------------------------------------------------------
assert.equal(highestJournalSuffix('JE', ['JE-01430', 'JE-01478', 'JE-00001', null, undefined]), 1478);
assert.equal(highestJournalSuffix('JE', ['JE-MFG-1783000000000', 'JE-abc', 'XJE-99999', 'JE-100000', 'JE-99999']), 100000);
assert.equal(highestJournalSuffix('JE', ['INV-00005', 'BILL-00009']), 0);
assert.equal(highestJournalSuffix('GL', ['GL-00012', 'JE-00099']), 12);
assert.equal(highestJournalSuffix('', ['JE-00007']), 7);

// --- safe counter ----------------------------------------------------------------------------------------------
assert.equal(safeNextJournalNumber(1430, 1478), 1479); // the production case
assert.equal(safeNextJournalNumber(1500, 1478), 1500); // never lowers a counter that is ahead
assert.equal(safeNextJournalNumber(null, 0), 1);
assert.equal(safeNextJournalNumber(undefined, 12), 13);
assert.equal(safeNextJournalNumber(1479, 1478), 1479);

// --- resync and retry harness ----------------------------------------------------------------------------------
const collision = { code: '23505', message: 'duplicate key value violates unique constraint "uq_je_profile_entry_number"' };

function makeLedger(counter: number, used: number[]) {
  const state = { counter, used: new Set(used), resyncs: 0, inserts: [] as string[] };
  const fmt = (n: number) => `JE-${String(n).padStart(5, '0')}`;
  return {
    state,
    allocate: async () => fmt(state.counter++),
    resync: async () => {
      state.resyncs++;
      state.counter = safeNextJournalNumber(state.counter, Math.max(0, ...state.used));
    },
    attempt: async (no: string) => {
      state.inserts.push(no);
      const n = Number(no.slice(3));
      if (state.used.has(n)) return { data: null, error: collision };
      state.used.add(n);
      return { data: { id: n, entry_number: no }, error: null };
    },
  };
}

async function main() {
  // Production case: counter 1430, ledger already at 1478. Heals on the first retry, allocates JE-01479.
  const l = makeLedger(1430, Array.from({ length: 49 }, (_, i) => 1430 + i));
  const r = await insertJournalWithNumberRetry({ allocate: l.allocate, resync: l.resync, attempt: l.attempt });
  assert.equal(r.error, null);
  assert.equal(r.entryNumber, 'JE-01479');
  assert.equal(r.attempts, 2);
  assert.deepEqual(l.state.inserts, ['JE-01430', 'JE-01479']);
  assert.equal(l.state.resyncs, 1);
  assert.equal(l.state.counter, 1480);

  // Healthy counter: one attempt, no resync.
  const ok = makeLedger(1479, [1478]);
  const r2 = await insertJournalWithNumberRetry({ allocate: ok.allocate, resync: ok.resync, attempt: ok.attempt });
  assert.equal(r2.error, null);
  assert.equal(r2.attempts, 1);
  assert.equal(ok.state.resyncs, 0);

  // A resync that does not help (still colliding) stops after three attempts and returns the collision error.
  let tries = 0;
  const stuck = await insertJournalWithNumberRetry({
    allocate: async () => 'JE-00001',
    resync: async () => {},
    attempt: async () => {
      tries++;
      return { data: null, error: collision };
    },
  });
  assert.equal(tries, 3);
  assert.equal(stuck.attempts, 3);
  assert.equal(isJournalNumberCollision(stuck.error), true);

  // Other errors are returned at once, no resync, no retry.
  let otherResyncs = 0;
  let otherTries = 0;
  const other = await insertJournalWithNumberRetry({
    allocate: async () => 'JE-00002',
    resync: async () => {
      otherResyncs++;
    },
    attempt: async () => {
      otherTries++;
      return { data: null, error: { code: '23503', message: 'foreign key violation' } };
    },
  });
  assert.equal(otherTries, 1);
  assert.equal(otherResyncs, 0);
  assert.equal(other.error?.code, '23503');

  // An explicit number the user typed is tried once and never replaced.
  let explicitAllocs = 0;
  let explicitTries = 0;
  const explicit = await insertJournalWithNumberRetry({
    explicitNumber: 'JE-00005',
    allocate: async () => {
      explicitAllocs++;
      return 'JE-99999';
    },
    resync: async () => {},
    attempt: async (no) => {
      explicitTries++;
      assert.equal(no, 'JE-00005');
      return { data: null, error: collision };
    },
  });
  assert.equal(explicitAllocs, 0);
  assert.equal(explicitTries, 1);
  assert.equal(explicit.entryNumber, 'JE-00005');
  assert.equal(isJournalNumberCollision(explicit.error), true);

  // A resync that throws does not break the retry loop.
  const flaky = makeLedger(10, [10, 11]);
  const r3 = await insertJournalWithNumberRetry({
    allocate: flaky.allocate,
    resync: async () => {
      throw new Error('settings unavailable');
    },
    attempt: flaky.attempt,
  });
  // counter simply advances past the used numbers on its own; third attempt succeeds
  assert.equal(r3.error, null);
  assert.equal(r3.entryNumber, 'JE-00012');
  assert.equal(r3.attempts, 3);

  // Two collisions in a row, then success after the resync catches up.
  const l2 = makeLedger(1, [1, 2, 3, 4, 5]);
  const r4 = await insertJournalWithNumberRetry({ allocate: l2.allocate, resync: l2.resync, attempt: l2.attempt });
  assert.equal(r4.error, null);
  assert.equal(r4.entryNumber, 'JE-00006');
}

main().then(
  () => console.log('journal-number tests passed'),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
