-- ============================================================================
-- INPUT VAT CATCH-UP (DRY RUN, ENDS IN ROLLBACK) - Big Five Foods (profile 102) - 10 Dec 2026
-- Production Supabase project onkklullmgrdqoertngp. NOT approved to run. Run only with Dr Craig Muller's explicit approval.
-- Data only; no schema change. Tag: input-vat-catch-up-2026-12-10 (cannot be applied twice).
--
-- Built from the actual bank lines for profile 102 (SELECT only, 10 Dec 2026). Payment basis: input VAT is claimed
-- in the VAT period the payment left the bank, at 15/115 of the amount paid (VAT-inclusive).
-- One journal per VAT period and block:  Dr 1150 VAT input  /  Cr the account the gross sits in now
-- (5100, 5120, 5130, the original expense account, or 2180-0000012 for co-packer payments now in the payable).
-- Excluded: the 135 bank lines already claimed in JE-01121 (31 Oct 2026); foreign suppliers, government fees,
-- entertainment and meals, personal items, fuel (zero-rated); lines that still need a tax invoice to classify.
-- Out of scope (noted only): Flexo plates VAT period, the 1140 credit balance, PO #2.
--
-- CO-PACKER BLOCK: pending the co-packer's tax invoices. Controlled by the psql variable include_copacker.
--   psql -v include_copacker=true  ... includes it.  Default in this file: true (to show the full effect).
-- ============================================================================
\if :{?include_copacker}
\else
\set include_copacker true
\endif

BEGIN;

CREATE TEMP TABLE catchup_cfg ON COMMIT DROP AS SELECT :'include_copacker'::boolean AS include_copacker;

CREATE TEMP TABLE catchup_schedule (
  bank_transaction_id uuid PRIMARY KEY,
  matched_journal_id bigint NOT NULL,
  paid_on date NOT NULL,
  period_key text NOT NULL,
  entry_date date NOT NULL,
  block text NOT NULL CHECK (block IN ('other','co-packer')),
  gl_code text NOT NULL,
  gross numeric(14,2) NOT NULL,
  vat numeric(14,2) NOT NULL
) ON COMMIT DROP;

INSERT INTO catchup_schedule VALUES
  ('ab31f15a-c650-4ddd-b6c7-ce74145f218a'::uuid, 371, date '2026-03-04', 'mar-apr', date '2026-04-30', 'co-packer', '5100', 60300.00, 7865.22),
  ('edda1c4e-d6db-43f9-94b3-09f2f15811b5'::uuid, 372, date '2026-03-31', 'mar-apr', date '2026-04-30', 'co-packer', '5100', 55231.58, 7204.12),
  ('5353ca35-6973-417f-a70e-4715004761b3'::uuid, 345, date '2026-04-16', 'mar-apr', date '2026-04-30', 'other', '6400', 119.00, 15.52),
  ('38a5c770-5bee-4423-8ef6-b5e9da461d92'::uuid, 483, date '2026-08-18', 'jul-aug', date '2026-08-31', 'other', '6900', 8.41, 1.10),
  ('436a45b2-34fe-462a-adab-6e447fd6b1ba'::uuid, 484, date '2026-08-18', 'jul-aug', date '2026-08-31', 'other', '6900', 95.00, 12.39),
  ('388650e2-f4af-48d1-a728-3c4d7b2e3238'::uuid, 494, date '2026-08-20', 'jul-aug', date '2026-08-31', 'co-packer', '5100', 15027.72, 1960.14),
  ('28007cbd-7eb1-4199-bdf2-51404d8a866e'::uuid, 724, date '2026-08-26', 'jul-aug', date '2026-08-31', 'other', '6900', 287.00, 37.43),
  ('2fcc8b62-d17a-4171-982b-8b8793d32a3a'::uuid, 723, date '2026-08-26', 'jul-aug', date '2026-08-31', 'other', '6900', 4.10, 0.53),
  ('ca5711a4-9fd9-4b77-a7e9-b8a1d776bf7e'::uuid, 722, date '2026-08-26', 'jul-aug', date '2026-08-31', 'other', '6900', 102.00, 13.30),
  ('c185d7e2-93c6-4434-8181-103f8dd521d3'::uuid, 774, date '2026-09-04', 'sep-oct', date '2026-10-31', 'other', '6990', 4600.00, 600.00),
  ('d3c3f7e1-9781-48ad-a485-ff7b22be1c22'::uuid, 761, date '2026-09-04', 'sep-oct', date '2026-10-31', 'co-packer', '2180-0000012', 66300.00, 8647.83),
  ('e887699b-2c5d-4b2e-93ee-33822cde05c9'::uuid, 820, date '2026-09-12', 'sep-oct', date '2026-10-31', 'other', '6400', 140.60, 18.34),
  ('bb056572-03fa-4f44-b9f0-717c5d1c60d6'::uuid, 815, date '2026-09-17', 'sep-oct', date '2026-10-31', 'other', '6650', 8.32, 1.09),
  ('3c1632e2-b1e7-4472-8df9-93ad0ee74955'::uuid, 853, date '2026-09-22', 'sep-oct', date '2026-10-31', 'co-packer', '2180-0000012', 66300.00, 8647.83),
  ('e274e1a8-8072-4406-b04f-2ba7f1a27bd5'::uuid, 852, date '2026-09-22', 'sep-oct', date '2026-10-31', 'co-packer', '2180-0000012', 31824.00, 4150.96),
  ('91b43d5e-8560-40bd-9074-c92939d725b2'::uuid, 839, date '2026-09-25', 'sep-oct', date '2026-10-31', 'co-packer', '5100', 25011.44, 3262.36),
  ('4e0f8832-b6d0-480c-a9ad-9bf87a6c55a8'::uuid, 923, date '2026-09-26', 'sep-oct', date '2026-10-31', 'other', '6900', 4.10, 0.53),
  ('c3dde5e2-f594-41c6-a023-41bf8479e6bc'::uuid, 921, date '2026-09-26', 'sep-oct', date '2026-10-31', 'other', '6900', 432.00, 56.35),
  ('f71bc489-f223-4656-82a3-b3354963ed20'::uuid, 922, date '2026-09-26', 'sep-oct', date '2026-10-31', 'other', '6900', 102.00, 13.30),
  ('aa1cbb78-080f-4f0b-a106-30d99732780a'::uuid, 958, date '2026-10-09', 'sep-oct', date '2026-10-31', 'co-packer', '5100', 25000.00, 3260.87),
  ('ad6e15d0-3453-4393-b8a3-e753aa11bf07'::uuid, 939, date '2026-10-09', 'sep-oct', date '2026-10-31', 'other', '6650', 44.21, 5.77),
  ('cb9c7cdd-941c-4da3-8c8e-c41b47e11506'::uuid, 938, date '2026-10-09', 'sep-oct', date '2026-10-31', 'other', '6650', 44.21, 5.77),
  ('5df72799-f229-4490-812c-c0a15b178e0b'::uuid, 965, date '2026-10-13', 'sep-oct', date '2026-10-31', 'other', '6650', 25.76, 3.36),
  ('b3850e8c-69c0-48f5-9e0a-11945a50e8a6'::uuid, 971, date '2026-10-13', 'sep-oct', date '2026-10-31', 'other', '6650', 8.64, 1.13),
  ('44c8a0bb-358c-4146-a645-83b0747d321f'::uuid, 978, date '2026-10-14', 'sep-oct', date '2026-10-31', 'co-packer', '5100', 28674.61, 3740.17),
  ('ba87289f-d416-4e8e-bac7-2d09667ed83a'::uuid, 979, date '2026-10-14', 'sep-oct', date '2026-10-31', 'co-packer', '5100', 1220.20, 159.16),
  ('032f8813-c445-49f7-9096-1760915e2a69'::uuid, 1036, date '2026-10-23', 'sep-oct', date '2026-10-31', 'other', '6900', 7.56, 0.99),
  ('c1b12c3e-4906-4035-a91f-8a5688f66233'::uuid, 1035, date '2026-10-23', 'sep-oct', date '2026-10-31', 'other', '6900', 14.15, 1.85),
  ('0c789cda-8786-4f95-a25b-470148c0ec3e'::uuid, 1009, date '2026-10-26', 'sep-oct', date '2026-10-31', 'other', '6900', 4.10, 0.53),
  ('2a0fb686-c8c3-4023-97df-49d1a12a6aa1'::uuid, 1007, date '2026-10-26', 'sep-oct', date '2026-10-31', 'other', '6900', 102.00, 13.30),
  ('2ada6fc8-9917-4039-b3b0-29211ecbbe66'::uuid, 1008, date '2026-10-26', 'sep-oct', date '2026-10-31', 'other', '6900', 449.00, 58.57),
  ('3836ed9c-2816-4fb1-b5e3-23093f12efd3'::uuid, 1002, date '2026-10-28', 'sep-oct', date '2026-10-31', 'co-packer', '5100', 21672.50, 2826.85),
  ('325e8cfb-adda-426d-bd3f-f2a2c5646665'::uuid, 1190, date '2026-11-11', 'nov-dec', date '2026-12-10', 'other', '6400', 621.00, 81.00),
  ('cefbe7bd-b536-4c48-80c2-479a7dc1c35f'::uuid, 1173, date '2026-11-11', 'nov-dec', date '2026-12-10', 'other', '6900', 9.27, 1.21),
  ('f06e88ae-5056-4ad0-8211-7bd81893d749'::uuid, 1172, date '2026-11-11', 'nov-dec', date '2026-12-10', 'other', '6900', 9.27, 1.21),
  ('f8a0f03e-2efb-4c11-b09a-3cb1ab9900c5'::uuid, 1171, date '2026-11-11', 'nov-dec', date '2026-12-10', 'other', '6900', 9.27, 1.21),
  ('01bcdd34-89dc-4b76-ae9c-5f6e13129555'::uuid, 1152, date '2026-11-17', 'nov-dec', date '2026-12-10', 'other', '6600', 6612.50, 862.50),
  ('b7afde9e-3513-442c-8801-b62e6db2fc91'::uuid, 1154, date '2026-11-17', 'nov-dec', date '2026-12-10', 'other', '5120', 14216.72, 1854.35),
  ('f452e08b-03a6-468b-9ee9-d96ef914c9bb'::uuid, 1153, date '2026-11-17', 'nov-dec', date '2026-12-10', 'other', '5130', 661.49, 86.28),
  ('66ef7221-9676-4d13-bdcc-42934793b53f'::uuid, 1353, date '2026-11-25', 'nov-dec', date '2026-12-10', 'other', '6900', 7.56, 0.99),
  ('368ec065-554b-4238-a98e-563ce2950e3d'::uuid, 1352, date '2026-11-26', 'nov-dec', date '2026-12-10', 'other', '6900', 102.00, 13.30),
  ('89654e90-f2b1-413a-b6da-3faaebe2c570'::uuid, 1354, date '2026-11-26', 'nov-dec', date '2026-12-10', 'other', '6900', 4.10, 0.53),
  ('bab64782-02e9-4763-89f8-037b422501f8'::uuid, 1343, date '2026-11-26', 'nov-dec', date '2026-12-10', 'other', '6900', 496.00, 64.70),
  ('51521da4-fe54-47d2-a403-abb27772b9d8'::uuid, 1345, date '2026-11-30', 'nov-dec', date '2026-12-10', 'co-packer', '2180-0000012', 13727.20, 1790.50),
  ('edbebf19-a23c-40ae-836a-70621f8d4087'::uuid, 1395, date '2026-12-01', 'nov-dec', date '2026-12-10', 'co-packer', '2180-0000012', 24172.16, 3152.89),
  ('961b4a40-0118-44d6-892c-d88efc2be897'::uuid, 1392, date '2026-12-02', 'nov-dec', date '2026-12-10', 'other', '6660', 1199.00, 156.39),
  ('f7d1dd41-ad62-44ba-a277-7c90de7019c2'::uuid, 1391, date '2026-12-02', 'nov-dec', date '2026-12-10', 'other', '6660', 150.00, 19.57),
  ('41437288-e6cc-492e-8e98-5870f7b38ef9'::uuid, 1388, date '2026-12-04', 'nov-dec', date '2026-12-10', 'other', '5130', 3798.58, 495.47),
  ('6d0f0503-8b63-4fa2-bfef-195e7a53008e'::uuid, 1346, date '2026-12-04', 'nov-dec', date '2026-12-10', 'co-packer', '2180-0000012', 54603.77, 7122.23),
  ('acfa1767-7cfd-4fdc-be64-07350c62fb15'::uuid, 1387, date '2026-12-04', 'nov-dec', date '2026-12-10', 'other', '6200', 5750.00, 750.00),
  ('323cee50-2538-4e13-ade7-44f70405c3b1'::uuid, 1347, date '2026-12-08', 'nov-dec', date '2026-12-10', 'co-packer', '2180-0000012', 9671.52, 1261.50);

-- Guards --------------------------------------------------------------------
DO $g$
DECLARE v_missing int; v_1150 numeric; v_fy_out numeric;
BEGIN
  IF EXISTS (SELECT 1 FROM journal_entries WHERE profile_id = 102 AND metadata->>'tag' = 'input-vat-catch-up-2026-12-10') THEN
    RAISE EXCEPTION 'guard: input-vat-catch-up-2026-12-10 already applied';
  END IF;
  IF (SELECT count(*) FROM catchup_schedule) <> 51 THEN RAISE EXCEPTION 'guard: schedule row count'; END IF;
  IF (SELECT round(sum(vat),2) FROM catchup_schedule WHERE block = 'other') <> 5249.86 THEN RAISE EXCEPTION 'guard: other-suppliers VAT total'; END IF;
  IF (SELECT round(sum(vat),2) FROM catchup_schedule WHERE block = 'co-packer') <> 65052.63 THEN RAISE EXCEPTION 'guard: co-packer VAT total'; END IF;
  IF EXISTS (SELECT 1 FROM catchup_schedule WHERE round(gross * 15 / 115, 2) <> vat) THEN RAISE EXCEPTION 'guard: VAT is not 15/115 of gross'; END IF;
  -- every bank line is still allocated to the same journal it was read from
  SELECT count(*) INTO v_missing FROM catchup_schedule s
   LEFT JOIN bank_transactions b ON b.id = s.bank_transaction_id AND b.profile_id = 102
   WHERE b.id IS NULL OR b.allocation_status <> 'allocated' OR b.matched_journal_id IS DISTINCT FROM s.matched_journal_id;
  IF v_missing > 0 THEN RAISE EXCEPTION 'guard: % scheduled bank lines changed since 10 Dec 2026', v_missing; END IF;
  -- none of them already has input VAT on its journal
  IF EXISTS (SELECT 1 FROM catchup_schedule s JOIN journal_lines l ON l.journal_entry_id = s.matched_journal_id
              JOIN chart_of_accounts a ON a.id = l.account_id AND a.code = '1150') THEN
    RAISE EXCEPTION 'guard: a scheduled bank journal already posts to 1150';
  END IF;
  SELECT round(coalesce(sum(l.debit - l.credit),0),2) INTO v_1150 FROM journal_lines l
    JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
   WHERE e.profile_id = 102 AND a.profile_id = 102 AND a.code = '1150';
  IF v_1150 <> 62222.12 THEN RAISE EXCEPTION 'guard: 1150 balance is %, expected 62222.12', v_1150; END IF;
  SELECT round(coalesce(sum(l.credit - l.debit),0),2) INTO v_fy_out FROM journal_lines l
    JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
   WHERE e.profile_id = 102 AND a.profile_id = 102 AND a.code = '2120' AND e.entry_date >= date '2026-03-01';
  IF v_fy_out <> 106783.36 THEN RAISE EXCEPTION 'guard: FY output VAT is %, expected 106783.36', v_fy_out; END IF;
  IF EXISTS (SELECT 1 FROM catchup_schedule s JOIN accounting_period_locks k ON k.profile_id = 102 AND k.locked
              AND k.period_key IN (to_char(s.entry_date, 'YYYY-MM'), to_char(s.entry_date, 'YYYY'))) THEN
    RAISE EXCEPTION 'guard: a target period is locked';
  END IF;
  IF EXISTS (SELECT DISTINCT s.gl_code FROM catchup_schedule s
              WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts a WHERE a.profile_id = 102 AND a.code = s.gl_code)) THEN
    RAISE EXCEPTION 'guard: a target account is missing';
  END IF;
END $g$;

-- Before -------------------------------------------------------------------
SELECT 'before' AS stage, a.code, round(sum(l.debit - l.credit),2) AS balance
  FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
 WHERE e.profile_id = 102 AND a.code IN (SELECT DISTINCT gl_code FROM catchup_schedule UNION SELECT '1150' UNION SELECT '2120')
 GROUP BY a.code ORDER BY a.code;

-- Post ---------------------------------------------------------------------
DO $p$
DECLARE g record; v_n int; v_id bigint; v_vat numeric; v_ids jsonb; c record;
BEGIN
  FOR g IN
    SELECT period_key, entry_date, block, round(sum(vat),2) AS vat, count(*) AS n
      FROM catchup_schedule
     WHERE block = 'other' OR (SELECT include_copacker FROM catchup_cfg)
     GROUP BY period_key, entry_date, block
    HAVING sum(vat) > 0
     ORDER BY entry_date, block DESC
  LOOP
    SELECT jsonb_agg(bank_transaction_id ORDER BY paid_on, bank_transaction_id) INTO v_ids
      FROM catchup_schedule WHERE period_key = g.period_key AND block = g.block;
    UPDATE accounting_settings SET next_journal_number = next_journal_number + 1
     WHERE profile_id = 102 RETURNING next_journal_number - 1 INTO v_n;
    IF v_n IS NULL THEN RAISE EXCEPTION 'accounting_settings row missing for 102'; END IF;
    INSERT INTO journal_entries(profile_id, entry_date, memo, status, source, source_id, created_by, entry_number, currency, posted_at, metadata)
    VALUES (102, g.entry_date,
            left('Input VAT catch-up ' || g.period_key || ' (' || CASE WHEN g.block = 'co-packer' THEN 'co-packer, pending tax invoices' ELSE 'other suppliers' END
                 || '): 15/115 of ' || g.n || ' paid purchases', 500),
            'posted', 'correction', 'input-vat-catch-up-2026-12-10:' || g.period_key || ':' || g.block, 'ops:input-vat-catch-up-2026-12-10',
            'JE-' || lpad(v_n::text, 5, '0'), 'ZAR', now(),
            jsonb_build_object('tag', 'input-vat-catch-up-2026-12-10', 'period', g.period_key, 'block', g.block, 'basis', 'payment',
                               'rate', '15/115', 'bank_transaction_ids', v_ids, 'pending_tax_invoices', g.block = 'co-packer'))
    RETURNING id INTO v_id;
    INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id)
    VALUES (v_id, (SELECT id FROM chart_of_accounts WHERE profile_id = 102 AND code = '1150'), g.vat, 0,
            'Input VAT ' || g.period_key || ' · ' || g.block, 102);
    FOR c IN SELECT gl_code, round(sum(vat),2) AS vat FROM catchup_schedule
              WHERE period_key = g.period_key AND block = g.block GROUP BY gl_code ORDER BY gl_code LOOP
      INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id)
      VALUES (v_id, (SELECT id FROM chart_of_accounts WHERE profile_id = 102 AND code = c.gl_code), 0, c.vat,
              'Input VAT out of ' || c.gl_code || ' · ' || g.period_key, 102);
    END LOOP;
    SELECT round(sum(debit) - sum(credit),2) INTO v_vat FROM journal_lines WHERE journal_entry_id = v_id;
    IF v_vat <> 0 THEN RAISE EXCEPTION 'unbalanced catch-up journal %', v_id; END IF;
  END LOOP;
END $p$;

-- After checks ---------------------------------------------------------------
DO $a$
DECLARE v_expected numeric; v_posted numeric; v_1150 numeric; v_unbal int;
BEGIN
  SELECT round(sum(vat),2) INTO v_expected FROM catchup_schedule
   WHERE block = 'other' OR (SELECT include_copacker FROM catchup_cfg);
  SELECT round(coalesce(sum(l.debit - l.credit),0),2) INTO v_posted FROM journal_lines l
    JOIN journal_entries e ON e.id = l.journal_entry_id JOIN chart_of_accounts a ON a.id = l.account_id
   WHERE e.profile_id = 102 AND e.metadata->>'tag' = 'input-vat-catch-up-2026-12-10' AND a.code = '1150';
  IF v_posted <> v_expected THEN RAISE EXCEPTION 'after: posted % to 1150, expected %', v_posted, v_expected; END IF;
  SELECT count(*) INTO v_unbal FROM (
    SELECT e.id FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id
     WHERE e.profile_id = 102 AND e.metadata->>'tag' = 'input-vat-catch-up-2026-12-10' GROUP BY e.id HAVING round(sum(l.debit) - sum(l.credit),2) <> 0) x;
  IF v_unbal > 0 THEN RAISE EXCEPTION 'after: % unbalanced journals', v_unbal; END IF;
  SELECT round(coalesce(sum(l.debit - l.credit),0),2) INTO v_1150 FROM journal_lines l
    JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
   WHERE e.profile_id = 102 AND a.code = '1150';
  IF v_1150 <> round(62222.12 + v_expected, 2) THEN RAISE EXCEPTION 'after: 1150 balance %', v_1150; END IF;
  RAISE NOTICE 'catch-up posted %, 1150 balance now % (expected % with co-packer, % without)', v_posted, v_1150, 132524.61, 67471.98;
END $a$;

-- After ----------------------------------------------------------------------
SELECT 'after' AS stage, a.code, round(sum(l.debit - l.credit),2) AS balance
  FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
 WHERE e.profile_id = 102 AND a.code IN (SELECT DISTINCT gl_code FROM catchup_schedule UNION SELECT '1150' UNION SELECT '2120')
 GROUP BY a.code ORDER BY a.code;

SELECT e.entry_number, e.entry_date, e.metadata->>'block' AS block, round(sum(l.debit),2) AS vat
  FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id
 WHERE e.profile_id = 102 AND e.metadata->>'tag' = 'input-vat-catch-up-2026-12-10'
 GROUP BY e.id ORDER BY e.entry_date, e.entry_number;

-- Expected VAT position (2120 output less 1150 input, by VAT period of the entry date; FY from 1 Mar 2026)
WITH m AS (
  SELECT CASE WHEN e.entry_date < date '2026-03-01' THEN 'pre-FY'
              ELSE to_char(e.entry_date, 'YYYY') || '-P' || ((extract(month from e.entry_date)::int + 1) / 2) END AS vat_period,
         sum(CASE WHEN a.code = '2120' THEN l.credit - l.debit ELSE 0 END) AS output_vat,
         sum(CASE WHEN a.code = '1150' THEN l.debit - l.credit ELSE 0 END) AS input_vat
    FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
   WHERE e.profile_id = 102 AND a.code IN ('1150','2120') GROUP BY 1)
SELECT vat_period, round(output_vat,2) output_vat, round(input_vat,2) input_vat, round(output_vat - input_vat,2) AS net_payable FROM m
UNION ALL
SELECT 'FY 2026/27', round(sum(output_vat),2), round(sum(input_vat),2), round(sum(output_vat - input_vat),2) FROM m WHERE vat_period <> 'pre-FY'
ORDER BY 1;

ROLLBACK;
