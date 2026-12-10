-- ============================================================================
-- BANK RECONCILIATION CORRECTION (APPLY, ENDS IN COMMIT) - Big Five Foods (profile 102) - 10 Dec 2026
-- Production Supabase project onkklullmgrdqoertngp. NOT approved to run. Run only with Dr Craig Muller's explicit approval.
-- Data only; no schema change. Tag: bank-recon-2026-12-10 (cannot be applied twice).
--
-- Book bank 1110 R105,756.75 vs FNB statement R84,656.41 = R21,100.34, made up of:
--   R21,099.05  Paystack receipt in transit: INV-20261209-XZUZ, Colleen Hodge, JE-01269 booked 9 Dec 2026.
--               TIMING ITEM, NOT CORRECTED HERE: clears when the Paystack settlement reaches FNB.
--   R    56.79  Paystack fee on INV-20261208-QJLC: AR settled gross R1,668.08 (JE-01263), FNB received R1,611.29
--               (PSTK_12796411065683503118, 9 Dec). Fee never booked.            -> Dr 6900 / Cr 1110  R56.79
--   R     0.50  Restore Africa Foundation paid R517.00 on INV-20261123-Z3E4 (R517.50); AR settled in full (JE-01247).
--                                                                                -> Dr 6900 / Cr 1110  R0.50
--   R   -56.00  Seven R8 declined-foreign fees imported twice (FNB re-delivered them with a date suffix);
--               the second copies were allocated, so book bank is R56 too low.  -> reverse the 7 duplicate
--               journals (Dr 1110 / Cr 6900 or 6650 R8 each) and mark the 7 duplicate bank lines excluded.
--   Net corrections: book bank 1110 R105,756.75 -> R105,755.46; less R21,099.05 in transit = R84,656.41 (statement).
-- Not touched: Ranmore rows, PO #2 COGS, the 1140 credit balance, VUKA, JE-01396..JE-01405.
-- ============================================================================
BEGIN;

CREATE TEMP TABLE recon_dups (
  dup_bank_id uuid PRIMARY KEY, dup_journal_id bigint NOT NULL, original_bank_id uuid NOT NULL,
  txn_date date NOT NULL, balance_after numeric(14,2) NOT NULL
) ON COMMIT DROP;
INSERT INTO recon_dups VALUES
  ('5da526a2-df8b-4019-8c6a-5814f5ca08cc'::uuid, 697, '763c6c28-e179-49fc-a1cd-65de88aa28e9'::uuid, date '2026-08-22', 3039.96),
  ('99bc5e00-b2ea-4d58-81e2-061d019f87d0'::uuid, 699, '752ccd6d-46b4-46bf-91b6-6c1a4213f2e3'::uuid, date '2026-08-22', 3047.96),
  ('76a3905a-f9cb-4c18-89f3-fde0bb5fa6ee'::uuid, 698, '565bc5c9-6692-4086-b6d5-65f9296d3cc2'::uuid, date '2026-08-22', 3055.96),
  ('08e658f9-714e-4554-9633-35a61514939e'::uuid, 696, 'f3f49598-d6a0-4d6a-b5f7-cbb0ea9b5deb'::uuid, date '2026-08-22', 3063.96),
  ('72843678-23c4-4efe-9d7b-e66f1339ad18'::uuid, 754, '64f1a3a8-99e5-4cee-9351-ffa51ca9d296'::uuid, date '2026-08-26', 141279.78),
  ('8fcc3a04-1ed5-4ff8-98a7-a316ac2e3bea'::uuid, 753, '9241381c-5208-4ba9-aac1-c0854a6152ca'::uuid, date '2026-08-27', 21040.18),
  ('801da995-b939-405a-9785-88cea9a7da15'::uuid, 1169, '3e337e68-69d4-461f-99c1-935170837181'::uuid, date '2026-11-13', 9891.34);

-- Guards --------------------------------------------------------------------
DO $g$
DECLARE v_n int; v_book numeric; v_stmt numeric;
BEGIN
  IF EXISTS (SELECT 1 FROM journal_entries WHERE profile_id = 102 AND metadata->>'tag' = 'bank-recon-2026-12-10') THEN
    RAISE EXCEPTION 'guard: bank-recon-2026-12-10 already applied';
  END IF;
  SELECT round(sum(l.debit - l.credit),2) INTO v_book FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.profile_id = 102 AND a.code = '1110';
  SELECT current_balance INTO v_stmt FROM bank_accounts WHERE id = 2 AND profile_id = 102;
  IF v_book <> 105756.75 THEN RAISE EXCEPTION 'guard: 1110 is %, expected 105756.75 (books changed since 10 Dec)', v_book; END IF;
  IF v_stmt <> 84656.41 THEN RAISE EXCEPTION 'guard: statement balance is %, expected 84656.41 (new bank lines)', v_stmt; END IF;
  -- every duplicate pair is still exactly as read on 10 Dec 2026
  SELECT count(*) INTO v_n FROM recon_dups r
    JOIN bank_transactions d ON d.id = r.dup_bank_id AND d.profile_id = 102 AND d.bank_account_id = 2
    JOIN bank_transactions o ON o.id = r.original_bank_id AND o.profile_id = 102 AND o.bank_account_id = 2
   WHERE d.amount = -8 AND o.amount = -8 AND d.balance_after = r.balance_after AND o.balance_after = r.balance_after
     AND coalesce(d.txn_date, d.tx_date::date) = r.txn_date AND coalesce(o.txn_date, o.tx_date::date) = r.txn_date
     AND d.allocation_status = 'allocated' AND o.allocation_status = 'allocated'
     AND d.matched_journal_id = r.dup_journal_id AND o.matched_journal_id IS NOT NULL AND o.matched_journal_id <> r.dup_journal_id;
  IF v_n <> 7 THEN RAISE EXCEPTION 'guard: only % of 7 duplicate bank pairs unchanged', v_n; END IF;
  -- each duplicate journal is the plain R8 fee (Cr 1110 8.00) and not yet reversed
  SELECT count(*) INTO v_n FROM recon_dups r WHERE
    (SELECT round(sum(l.debit - l.credit),2) FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = r.dup_journal_id AND a.code = '1110') = -8
    AND public.sa_journal_already_reversed(102, r.dup_journal_id) IS NULL;
  IF v_n <> 7 THEN RAISE EXCEPTION 'guard: only % of 7 duplicate journals are unreversed R8 fees', v_n; END IF;
  -- the two short receipts are unchanged
  IF NOT EXISTS (SELECT 1 FROM bank_transactions WHERE id = 'e039ce1b-11e0-4a60-a0d0-6e54561bf0ab' AND profile_id = 102
                  AND amount = 1611.29 AND allocation_status = 'allocated' AND matched_journal_id = 1283) THEN
    RAISE EXCEPTION 'guard: Paystack line PSTK_12796411065683503118 changed'; END IF;
  IF NOT EXISTS (SELECT 1 FROM bank_transactions WHERE id = 'c172d740-a942-41a3-b396-b3753e90a2b2' AND profile_id = 102
                  AND amount = 517 AND allocation_status = 'allocated' AND matched_journal_id = 1256) THEN
    RAISE EXCEPTION 'guard: Restore Africa line INV20260004 changed'; END IF;
  IF (SELECT round(sum(l.debit - l.credit),2) FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE l.journal_entry_id = 1283 AND a.code = '1110') <> 1668.08 THEN RAISE EXCEPTION 'guard: JE-01263 changed'; END IF;
  IF (SELECT round(sum(l.debit - l.credit),2) FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE l.journal_entry_id = 1256 AND a.code = '1110') <> 517.50 THEN RAISE EXCEPTION 'guard: JE-01247 changed'; END IF;
  IF EXISTS (SELECT 1 FROM accounting_period_locks WHERE profile_id = 102 AND locked
              AND period_key IN ('2026-08','2026-11','2026-12','2026')) THEN RAISE EXCEPTION 'guard: a target period is locked'; END IF;
END $g$;

SELECT 'before' AS stage, a.code, round(sum(l.debit - l.credit),2) AS balance
  FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
 WHERE e.profile_id = 102 AND a.code IN ('1110','6650','6900') GROUP BY a.code ORDER BY a.code;

-- Post ---------------------------------------------------------------------
DO $p$
DECLARE r record; v_n int; v_id bigint; v_bank bigint; v_fee bigint;
BEGIN
  SELECT id INTO v_bank FROM chart_of_accounts WHERE profile_id = 102 AND code = '1110';
  SELECT id INTO v_fee FROM chart_of_accounts WHERE profile_id = 102 AND code = '6900';

  -- 1) Reverse the seven duplicate fee journals (swap every line), dated on the bank date
  FOR r IN SELECT * FROM recon_dups ORDER BY txn_date, dup_journal_id LOOP
    UPDATE accounting_settings SET next_journal_number = next_journal_number + 1
     WHERE profile_id = 102 RETURNING next_journal_number - 1 INTO v_n;
    INSERT INTO journal_entries(profile_id, entry_date, memo, status, source, source_id, created_by, entry_number, currency, posted_at, metadata)
    VALUES (102, r.txn_date, 'Reverse duplicate bank import of R8 declined-foreign fee (' || (SELECT entry_number FROM journal_entries WHERE id = r.dup_journal_id) || ')',
            'posted', 'reversal', r.dup_bank_id::text, 'ops:bank-recon-2026-12-10', 'JE-' || lpad(v_n::text, 5, '0'), 'ZAR', now(),
            jsonb_build_object('tag','bank-recon-2026-12-10','item','duplicate-import','bank_account_id',2,'bank_transaction_id',r.dup_bank_id,
                               'reverses_journal_id',r.dup_journal_id,'duplicate_of_bank_transaction_id',r.original_bank_id))
    RETURNING id INTO v_id;
    INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id)
    SELECT v_id, l.account_id, l.credit, l.debit, 'Reverse duplicate import', 102 FROM journal_lines l WHERE l.journal_entry_id = r.dup_journal_id;
    UPDATE bank_transactions SET allocation_status = 'excluded', updated_at = now(),
           notes = left(coalesce(notes || ' | ', '') || 'Duplicate of ' || r.original_bank_id || ' (FNB re-delivery); excluded by bank-recon-2026-12-10', 1000),
           metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object('duplicate_of', r.original_bank_id, 'excluded_by', 'bank-recon-2026-12-10', 'reversal_journal_id', v_id)
     WHERE id = r.dup_bank_id AND profile_id = 102;
  END LOOP;

  -- 2) Paystack fee on INV-20261208-QJLC (R1,668.08 settled, R1,611.29 received)
  UPDATE accounting_settings SET next_journal_number = next_journal_number + 1 WHERE profile_id = 102 RETURNING next_journal_number - 1 INTO v_n;
  INSERT INTO journal_entries(profile_id, entry_date, memo, status, source, source_id, created_by, entry_number, currency, posted_at, metadata)
  VALUES (102, date '2026-12-09', 'Paystack fee deducted from settlement of INV-20261208-QJLC (R1,668.08 less R1,611.29 received)',
          'posted', 'correction', 'bank-recon-2026-12-10:paystack-fee', 'ops:bank-recon-2026-12-10', 'JE-' || lpad(v_n::text, 5, '0'), 'ZAR', now(),
          jsonb_build_object('tag','bank-recon-2026-12-10','item','paystack-fee','invoice_id',50,'settlement_journal_id',1283,'bank_transaction_id','e039ce1b-11e0-4a60-a0d0-6e54561bf0ab'))
  RETURNING id INTO v_id;
  INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id) VALUES
    (v_id, v_fee, 56.79, 0, 'Paystack fee INV-20261208-QJLC', 102), (v_id, v_bank, 0, 56.79, 'Paystack fee INV-20261208-QJLC', 102);

  -- 3) R0.50 short payment, Restore Africa Foundation INV-20261123-Z3E4
  UPDATE accounting_settings SET next_journal_number = next_journal_number + 1 WHERE profile_id = 102 RETURNING next_journal_number - 1 INTO v_n;
  INSERT INTO journal_entries(profile_id, entry_date, memo, status, source, source_id, created_by, entry_number, currency, posted_at, metadata)
  VALUES (102, date '2026-11-23', 'Short payment written off: Restore Africa Foundation paid R517.00 on INV-20261123-Z3E4 (R517.50)',
          'posted', 'correction', 'bank-recon-2026-12-10:short-payment', 'ops:bank-recon-2026-12-10', 'JE-' || lpad(v_n::text, 5, '0'), 'ZAR', now(),
          jsonb_build_object('tag','bank-recon-2026-12-10','item','short-payment','invoice_id',30,'settlement_journal_id',1256,'bank_transaction_id','c172d740-a942-41a3-b396-b3753e90a2b2'))
  RETURNING id INTO v_id;
  INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id) VALUES
    (v_id, v_fee, 0.50, 0, 'Short payment INV-20261123-Z3E4', 102), (v_id, v_bank, 0, 0.50, 'Short payment INV-20261123-Z3E4', 102);
END $p$;

-- After checks ---------------------------------------------------------------
DO $a$
DECLARE v_book numeric; v_lines numeric; v_unbal int; v_n int;
BEGIN
  SELECT round(sum(l.debit - l.credit),2) INTO v_book FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.profile_id = 102 AND a.code = '1110';
  IF v_book <> 105755.46 THEN RAISE EXCEPTION 'after: 1110 is %, expected 105755.46', v_book; END IF;
  IF round(v_book - 21099.05, 2) <> (SELECT current_balance FROM bank_accounts WHERE id = 2) THEN
    RAISE EXCEPTION 'after: 1110 less Paystack in transit does not equal the statement'; END IF;
  SELECT round(319328.77 + sum(amount),2) INTO v_lines FROM bank_transactions WHERE profile_id = 102 AND bank_account_id = 2 AND allocation_status <> 'excluded';
  IF v_lines <> 84656.41 THEN RAISE EXCEPTION 'after: statement opening + non-excluded lines = %, expected 84656.41', v_lines; END IF;
  SELECT count(*) INTO v_unbal FROM (SELECT e.id FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id
     WHERE e.profile_id = 102 AND e.metadata->>'tag' = 'bank-recon-2026-12-10' GROUP BY e.id HAVING round(sum(l.debit) - sum(l.credit),2) <> 0) x;
  IF v_unbal > 0 THEN RAISE EXCEPTION 'after: % unbalanced journals', v_unbal; END IF;
  SELECT count(*) INTO v_n FROM journal_entries WHERE profile_id = 102 AND metadata->>'tag' = 'bank-recon-2026-12-10';
  IF v_n <> 9 THEN RAISE EXCEPTION 'after: % journals, expected 9', v_n; END IF;
  RAISE NOTICE 'bank recon: 1110 now %, statement %, Paystack in transit 21099.05', v_book, 84656.41;
END $a$;

SELECT 'after' AS stage, a.code, round(sum(l.debit - l.credit),2) AS balance
  FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
 WHERE e.profile_id = 102 AND a.code IN ('1110','6650','6900') GROUP BY a.code ORDER BY a.code;
SELECT e.entry_number, e.entry_date, e.metadata->>'item' AS item, round(sum(l.debit) FILTER (WHERE a.code='1110') ,2) AS dr_1110,
       round(sum(l.credit) FILTER (WHERE a.code='1110'),2) AS cr_1110
  FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id JOIN chart_of_accounts a ON a.id = l.account_id
 WHERE e.profile_id = 102 AND e.metadata->>'tag' = 'bank-recon-2026-12-10' GROUP BY e.id ORDER BY e.entry_date, e.entry_number;

COMMIT;
