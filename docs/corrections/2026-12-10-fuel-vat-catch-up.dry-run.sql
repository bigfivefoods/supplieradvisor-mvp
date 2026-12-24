-- ============================================================================
-- FUEL VAT CATCH-UP (DRY RUN, ENDS IN ROLLBACK) - Big Five Foods (profile 102) - 10 Dec 2026
-- Production Supabase project onkklullmgrdqoertngp. Approved by Dr Craig Muller, 10 Dec 2026 12:21 SAST: "i want to claim the full vat on all the fuel".
-- Claims the input VAT on the 16 fuel/forecourt bank lines that the input VAT catch-up (JE-01396 to JE-01403) left out.
-- Payment basis, 15/115 of the amount paid. One journal per VAT period, dated in that period: Dr 1150 / Cr the expense account
-- the gross sits in now (6500, 6510), the same pattern as the applied catch-up (not 1110: the bank was already credited when the payment posted).
-- Excluded: the 97 forecourt lines already claimed in JE-01121 (R8,644.07), which stay claimed.
-- Tag: fuel-vat-catch-up-2026-12-10 (cannot be applied twice). Data only; no schema change.
-- ============================================================================
BEGIN;

CREATE TEMP TABLE fuel_catchup_schedule (
  bank_transaction_id uuid PRIMARY KEY, matched_journal_id bigint NOT NULL, paid_on date NOT NULL,
  period_key text NOT NULL, entry_date date NOT NULL, gl_code text NOT NULL, gross numeric(14,2) NOT NULL, vat numeric(14,2) NOT NULL
) ON COMMIT DROP;
INSERT INTO fuel_catchup_schedule VALUES
  ('ac6f9f0a-bb5a-4265-89f9-ee7a911b7874'::uuid, 280, date '2026-04-20', 'mar-apr', date '2026-04-30', '6500', 736.00, 96.00),
  ('18bcc66b-f63f-464e-a4c7-59cf26354f43'::uuid, 302, date '2026-04-28', 'mar-apr', date '2026-04-30', '6500', 179.00, 23.35),
  ('0c53df9b-1bc7-4e58-8a2f-9d3800d6ead1'::uuid, 1197, date '2026-11-10', 'nov-dec', date '2026-12-10', '6510', 717.70, 93.61),
  ('0e56ac3f-3362-41e5-a942-e25549cf4e85'::uuid, 1195, date '2026-11-10', 'nov-dec', date '2026-12-10', '6510', 182.00, 23.74),
  ('1131c47f-6209-40d5-b50c-8aa57f56481d'::uuid, 1194, date '2026-11-10', 'nov-dec', date '2026-12-10', '6510', 854.10, 111.40),
  ('62fbc108-e6ef-4a17-9097-698ff5bc6b19'::uuid, 1192, date '2026-11-10', 'nov-dec', date '2026-12-10', '6510', 403.94, 52.69),
  ('7c550733-b816-4fb7-aed0-4f5909679e0f'::uuid, 1216, date '2026-11-19', 'nov-dec', date '2026-12-10', '6510', 206.07, 26.88),
  ('0f3c3944-18d2-4279-bd5d-1b56871462a1'::uuid, 1219, date '2026-11-21', 'nov-dec', date '2026-12-10', '6510', 865.80, 112.93),
  ('1c198885-996d-48b9-b262-577bec14d108'::uuid, 1220, date '2026-11-21', 'nov-dec', date '2026-12-10', '6510', 300.00, 39.13),
  ('44ff521e-7d73-4cd9-912d-5fe21091f468'::uuid, 1329, date '2026-11-26', 'nov-dec', date '2026-12-10', '6510', 51.90, 6.77),
  ('92ea2f45-2c57-400e-8e5c-2442fe5d0b5a'::uuid, 1327, date '2026-12-01', 'nov-dec', date '2026-12-10', '6510', 598.10, 78.01),
  ('1a0ebf83-4955-469a-bb73-ad39b3c25ea8'::uuid, 1323, date '2026-12-02', 'nov-dec', date '2026-12-10', '6510', 390.45, 50.93),
  ('1ec9dd21-8302-4bb2-bb76-a2c7f040dc53'::uuid, 1311, date '2026-12-05', 'nov-dec', date '2026-12-10', '6510', 874.30, 114.04),
  ('ff6e2ef8-a417-4be0-8324-148231470876'::uuid, 1305, date '2026-12-07', 'nov-dec', date '2026-12-10', '6510', 250.00, 32.61),
  ('704c5732-e0a9-4327-8075-02b6427b665a'::uuid, 1304, date '2026-12-08', 'nov-dec', date '2026-12-10', '6510', 814.80, 106.28),
  ('c9e18781-41a6-4882-a6e1-fc29aa7539c4'::uuid, 1303, date '2026-12-08', 'nov-dec', date '2026-12-10', '6510', 159.60, 20.82);

DO $g$
DECLARE v_missing int; v_1150 numeric;
BEGIN
  IF EXISTS (SELECT 1 FROM journal_entries WHERE profile_id = 102 AND metadata->>'tag' = 'fuel-vat-catch-up-2026-12-10') THEN RAISE EXCEPTION 'guard: fuel-vat-catch-up-2026-12-10 already applied'; END IF;
  IF (SELECT count(*) FROM fuel_catchup_schedule) <> 16 THEN RAISE EXCEPTION 'guard: schedule row count'; END IF;
  IF (SELECT round(sum(vat),2) FROM fuel_catchup_schedule) <> 989.19 THEN RAISE EXCEPTION 'guard: schedule VAT total'; END IF;
  IF EXISTS (SELECT 1 FROM fuel_catchup_schedule WHERE round(gross * 15 / 115, 2) <> vat) THEN RAISE EXCEPTION 'guard: VAT is not 15/115 of gross'; END IF;
  -- none of these lines was claimed by the applied input VAT catch-up (JE-01396 to JE-01403)
  IF EXISTS (SELECT 1 FROM journal_entries e, fuel_catchup_schedule s
              WHERE e.profile_id = 102 AND e.metadata->>'tag' = 'input-vat-catch-up-2026-12-10'
                AND e.metadata->'bank_transaction_ids' @> to_jsonb(s.bank_transaction_id::text)) THEN
    RAISE EXCEPTION 'guard: a scheduled line is already in the input VAT catch-up';
  END IF;
  IF EXISTS (SELECT 1 FROM fuel_catchup_schedule s JOIN journal_lines l ON l.journal_entry_id = s.matched_journal_id
              JOIN chart_of_accounts a ON a.id = l.account_id AND a.code = '1150') THEN
    RAISE EXCEPTION 'guard: a scheduled bank journal already posts to 1150';
  END IF;
  SELECT count(*) INTO v_missing FROM fuel_catchup_schedule s
   LEFT JOIN bank_transactions b ON b.id = s.bank_transaction_id AND b.profile_id = 102
   WHERE b.id IS NULL OR b.allocation_status <> 'allocated' OR b.matched_journal_id IS DISTINCT FROM s.matched_journal_id;
  IF v_missing > 0 THEN RAISE EXCEPTION 'guard: % scheduled bank lines changed since 10 Dec 2026', v_missing; END IF;
  SELECT round(coalesce(sum(l.debit - l.credit),0),2) INTO v_1150 FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.profile_id = 102 AND a.profile_id = 102 AND a.code = '1150';
  IF v_1150 <> 132524.61 THEN RAISE EXCEPTION 'guard: 1150 balance is %, expected 132524.61', v_1150; END IF;
  IF EXISTS (SELECT 1 FROM fuel_catchup_schedule s JOIN accounting_period_locks k ON k.profile_id = 102 AND k.locked
              AND k.period_key IN (to_char(s.entry_date, 'YYYY-MM'), to_char(s.entry_date, 'YYYY'))) THEN RAISE EXCEPTION 'guard: a target period is locked'; END IF;
  IF EXISTS (SELECT DISTINCT s.gl_code FROM fuel_catchup_schedule s
              WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts a WHERE a.profile_id = 102 AND a.code = s.gl_code)) THEN RAISE EXCEPTION 'guard: a target account is missing'; END IF;
END $g$;

SELECT 'before' AS stage, a.code, round(sum(l.debit - l.credit),2) AS balance
  FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
 WHERE e.profile_id = 102 AND a.code IN ('6500','6510','1150','2120') GROUP BY a.code ORDER BY a.code;

DO $p$
DECLARE g record; v_n int; v_id bigint; v_vat numeric; v_ids jsonb; c record;
BEGIN
  FOR g IN SELECT period_key, entry_date, round(sum(vat),2) AS vat, count(*) AS n FROM fuel_catchup_schedule
            GROUP BY period_key, entry_date ORDER BY entry_date LOOP
    SELECT jsonb_agg(bank_transaction_id ORDER BY paid_on, bank_transaction_id) INTO v_ids FROM fuel_catchup_schedule WHERE period_key = g.period_key;
    UPDATE accounting_settings SET next_journal_number = next_journal_number + 1 WHERE profile_id = 102 RETURNING next_journal_number - 1 INTO v_n;
    IF v_n IS NULL THEN RAISE EXCEPTION 'accounting_settings row missing for 102'; END IF;
    INSERT INTO journal_entries(profile_id, entry_date, memo, status, source, source_id, created_by, entry_number, currency, posted_at, metadata)
    VALUES (102, g.entry_date, left('Fuel input VAT catch-up ' || g.period_key || ': 15/115 of ' || g.n || ' fuel purchases (Craig, 10 Dec 2026)', 500),
            'posted', 'correction', 'fuel-vat-catch-up-2026-12-10:' || g.period_key, 'ops:fuel-vat-catch-up-2026-12-10', 'JE-' || lpad(v_n::text, 5, '0'), 'ZAR', now(),
            jsonb_build_object('tag', 'fuel-vat-catch-up-2026-12-10', 'period', g.period_key, 'basis', 'payment', 'rate', '15/115', 'bank_transaction_ids', v_ids))
    RETURNING id INTO v_id;
    INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id)
    VALUES (v_id, (SELECT id FROM chart_of_accounts WHERE profile_id = 102 AND code = '1150'), g.vat, 0, 'Fuel input VAT ' || g.period_key, 102);
    FOR c IN SELECT gl_code, round(sum(vat),2) AS vat FROM fuel_catchup_schedule WHERE period_key = g.period_key GROUP BY gl_code ORDER BY gl_code LOOP
      INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id)
      VALUES (v_id, (SELECT id FROM chart_of_accounts WHERE profile_id = 102 AND code = c.gl_code), 0, c.vat, 'Fuel input VAT out of ' || c.gl_code || ' · ' || g.period_key, 102);
    END LOOP;
    SELECT round(sum(debit) - sum(credit),2) INTO v_vat FROM journal_lines WHERE journal_entry_id = v_id;
    IF v_vat <> 0 THEN RAISE EXCEPTION 'unbalanced fuel catch-up journal %', v_id; END IF;
  END LOOP;
END $p$;

DO $a$
DECLARE v_posted numeric; v_1150 numeric;
BEGIN
  SELECT round(coalesce(sum(l.debit - l.credit),0),2) INTO v_posted FROM journal_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
    JOIN chart_of_accounts a ON a.id = l.account_id WHERE e.profile_id = 102 AND e.metadata->>'tag' = 'fuel-vat-catch-up-2026-12-10' AND a.code = '1150';
  IF v_posted <> 989.19 THEN RAISE EXCEPTION 'after: posted % to 1150, expected 989.19', v_posted; END IF;
  SELECT round(coalesce(sum(l.debit - l.credit),0),2) INTO v_1150 FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.profile_id = 102 AND a.code = '1150';
  IF v_1150 <> round(132524.61 + 989.19, 2) THEN RAISE EXCEPTION 'after: 1150 balance %', v_1150; END IF;
END $a$;

SELECT 'after' AS stage, a.code, round(sum(l.debit - l.credit),2) AS balance
  FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
 WHERE e.profile_id = 102 AND a.code IN ('6500','6510','1150','2120') GROUP BY a.code ORDER BY a.code;

SELECT e.entry_number, e.entry_date, e.metadata->>'period' AS period, round(sum(l.debit),2) AS vat
  FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id
 WHERE e.profile_id = 102 AND e.metadata->>'tag' = 'fuel-vat-catch-up-2026-12-10' GROUP BY e.id ORDER BY e.entry_date;

WITH m AS (
  SELECT CASE WHEN e.entry_date < date '2026-03-01' THEN 'pre-FY'
              ELSE to_char(e.entry_date, 'YYYY') || '-P' || ((extract(month from e.entry_date)::int + 1) / 2) END AS vat_period,
         sum(CASE WHEN a.code = '2120' THEN l.credit - l.debit ELSE 0 END) AS output_vat,
         sum(CASE WHEN a.code = '1150' THEN l.debit - l.credit ELSE 0 END) AS input_vat
    FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
   WHERE e.profile_id = 102 AND a.code IN ('1150','2120') GROUP BY 1)
SELECT vat_period, round(output_vat,2) output_vat, round(input_vat,2) input_vat, round(output_vat - input_vat,2) AS net_payable FROM m
UNION ALL SELECT 'FY 2026/27', round(sum(output_vat),2), round(sum(input_vat),2), round(sum(output_vat - input_vat),2) FROM m WHERE vat_period <> 'pre-FY'
ORDER BY 1;

ROLLBACK;
