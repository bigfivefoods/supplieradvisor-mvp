-- ============================================================================
-- FUEL VAT REVERSAL (DRY RUN, ENDS IN ROLLBACK) - Big Five Foods (profile 102) - 10 Dec 2026
-- Production Supabase project onkklullmgrdqoertngp. NOT approved to apply. Needs Dr Craig Muller's explicit approval,
-- and please read the correction at the top of the .md first: petrol and diesel are standard-rated in South Africa.
-- Reverses the input VAT claimed on 97 forecourt purchases in JE-01121: Dr the expense account, Cr 1150. One journal dated 10 Dec 2026
-- (the open Nov-Dec VAT period). Tag: fuel-vat-reversal-2026-12-10 (cannot be applied twice). Data only; no schema change.
-- ============================================================================
BEGIN;

CREATE TEMP TABLE fuel_schedule (
  bank_transaction_id uuid PRIMARY KEY, matched_journal_id bigint NOT NULL, paid_on date NOT NULL,
  gl_code text NOT NULL, gross numeric(14,2) NOT NULL, vat numeric(14,2) NOT NULL
) ON COMMIT DROP;
INSERT INTO fuel_schedule VALUES
  ('4bab51c4-f96b-4ea9-b96d-65b9f7bd51f3'::uuid, 224, date '2026-03-02', '6500', 602.40, 78.57),
  ('f6264d78-2cae-4909-a238-f0e4025a26d4'::uuid, 227, date '2026-03-03', '6500', 681.65, 88.91),
  ('c904658e-9a9c-4c31-973e-279b9901de52'::uuid, 229, date '2026-03-06', '6500', 700.55, 91.38),
  ('9ff6c7a9-13bc-4b68-aace-0713d847b9bf'::uuid, 234, date '2026-03-09', '6500', 1188.70, 155.05),
  ('97dcc84d-3529-4d80-a8cc-fcf803faa54a'::uuid, 239, date '2026-03-12', '6500', 285.05, 37.18),
  ('7e8059d5-0b3d-4cb6-843b-f9654af7b1c2'::uuid, 242, date '2026-03-14', '6500', 662.17, 86.37),
  ('17108fd9-1f08-4759-a94d-5d9b3e4e7337'::uuid, 250, date '2026-03-18', '6500', 641.10, 83.62),
  ('4f726d63-8793-4b27-9294-a8faa3171b97'::uuid, 251, date '2026-03-19', '6500', 649.32, 84.69),
  ('0d5690b8-389d-4d0e-9c88-ac1ef7de2ce2'::uuid, 255, date '2026-03-23', '6500', 288.30, 37.60),
  ('58f09c75-3bb1-4f89-bcbd-9b5f2cf153bb'::uuid, 366, date '2026-03-23', '6500', 560.35, 73.09),
  ('ab0eac58-5cc3-4480-9ecd-02a372ce5b60'::uuid, 257, date '2026-03-23', '6500', 388.90, 50.73),
  ('a90a1a8f-a45f-4630-ab45-e0843c36b729'::uuid, 261, date '2026-03-27', '6500', 681.36, 88.87),
  ('1622427b-11cb-496a-b541-05889c2faca7'::uuid, 263, date '2026-03-30', '6500', 708.85, 92.46),
  ('ec18fc77-90f0-41e5-a1ad-42fe9c7b7c44'::uuid, 365, date '2026-04-01', '6500', 670.69, 87.48),
  ('686db73e-0afb-4a10-8b01-8d211bd4c074'::uuid, 275, date '2026-04-14', '6500', 685.27, 89.38),
  ('6bd2fd38-6697-4dfb-b839-a7965a7f5cae'::uuid, 276, date '2026-04-18', '6500', 49.00, 6.39),
  ('48e52825-2e18-4f3f-8849-ddf399ce7863'::uuid, 278, date '2026-04-20', '6500', 406.90, 53.07),
  ('e92e3310-c8d2-49b1-9234-78bba5d71fce'::uuid, 286, date '2026-04-21', '6500', 503.42, 65.66),
  ('8156a629-d94f-4d10-ac9f-5b4a264afc6b'::uuid, 287, date '2026-04-23', '6500', 730.96, 95.34),
  ('b847110f-f41e-46e8-93a0-12111de28fe9'::uuid, 300, date '2026-04-25', '6500', 741.90, 96.77),
  ('9b70573c-db6c-43b8-8978-ff2a83db8531'::uuid, 145, date '2026-05-02', '6500', 699.95, 91.30),
  ('9dc205ef-fcc5-4eed-9ed2-8673e9fee721'::uuid, 146, date '2026-05-02', '6500', 373.70, 48.74),
  ('a93a69e2-2fae-476e-a1a5-be7ce6eae81d'::uuid, 155, date '2026-05-05', '6500', 3676.89, 479.59),
  ('ed4292ca-9391-4682-a0a3-2f5d4b1778eb'::uuid, 162, date '2026-05-08', '6500', 676.40, 88.23),
  ('9d292ca3-2d8a-4239-88f9-e29c4bca5e4a'::uuid, 167, date '2026-05-11', '6500', 786.50, 102.59),
  ('3724fa68-0d06-4723-be28-76507ff42f07'::uuid, 172, date '2026-05-13', '6500', 869.70, 113.44),
  ('6fd50513-f3ac-40a2-8a19-660391e3f113'::uuid, 174, date '2026-05-15', '6500', 791.00, 103.17),
  ('99bffcde-0e63-4cd2-a139-9778065619db'::uuid, 176, date '2026-05-15', '6500', 921.15, 120.15),
  ('b7a2abc5-aed1-4236-a0c1-cedd16792d32'::uuid, 202, date '2026-05-19', '6400', 848.28, 110.65),
  ('645d8005-aeff-4e3c-80f4-a41fcec38580'::uuid, 204, date '2026-05-21', '6500', 942.00, 122.87),
  ('b4e40326-8ace-4a3f-962c-e6c61d2998a8'::uuid, 143, date '2026-05-21', '6500', 457.90, 59.73),
  ('a6e97695-c0c5-48a5-adb2-f083e8bb8345'::uuid, 138, date '2026-05-22', '6500', 908.95, 118.56),
  ('bdb26fa4-1683-49d9-89ed-22726a135ea9'::uuid, 134, date '2026-05-23', '6500', 110.70, 14.44),
  ('39323db3-fd53-470c-9402-5a7d50a74175'::uuid, 129, date '2026-05-27', '6500', 791.10, 103.19),
  ('e0dac227-efc8-4de6-b2b2-bee6d16d214b'::uuid, 123, date '2026-05-28', '6500', 450.00, 58.70),
  ('fe92cff2-93b5-4e14-bb0c-bf20595857bd'::uuid, 116, date '2026-05-29', '6500', 900.00, 117.39),
  ('8024d868-7b30-43c8-a410-5a448fbdaaff'::uuid, 37, date '2026-06-02', '6500', 731.20, 95.37),
  ('c3947829-a936-457c-9ba7-f376c1045002'::uuid, 72, date '2026-06-03', '6500', 359.80, 46.93),
  ('cab066f8-f580-4763-ae37-d6138b34a13c'::uuid, 70, date '2026-06-04', '6500', 924.20, 120.55),
  ('7382cca9-a096-47d8-aea6-a29b79f92983'::uuid, 69, date '2026-06-05', '6500', 474.30, 61.87),
  ('5c53d3f6-7d3f-44e3-80a4-f7439b6ea6c1'::uuid, 61, date '2026-06-08', '6500', 857.50, 111.85),
  ('be75a196-074f-4349-bf4c-7049eb6c5eaa'::uuid, 60, date '2026-06-08', '6500', 450.00, 58.70),
  ('f860c0b4-124f-4ee2-9292-333b1f716728'::uuid, 55, date '2026-06-09', '6500', 671.15, 87.54),
  ('eb33459c-d60a-46ba-ba6e-878f2f654170'::uuid, 53, date '2026-06-11', '6500', 760.20, 99.16),
  ('644c7c08-23e8-43b2-b5a7-48306f439fd7'::uuid, 52, date '2026-06-12', '6500', 280.60, 36.60),
  ('e58bb824-610d-41f2-9f30-d08ee1d2fd61'::uuid, 35, date '2026-06-15', '6500', 939.70, 122.57),
  ('1d91f314-ada9-4516-ac01-c7aebb5da9c2'::uuid, 32, date '2026-06-17', '6500', 950.70, 124.00),
  ('5dadec7d-6595-4beb-b13d-b531c92ed65f'::uuid, 30, date '2026-06-17', '6500', 59.00, 7.70),
  ('606875f8-db9a-433c-bb0c-c5003b76dc1c'::uuid, 26, date '2026-06-20', '6500', 475.30, 62.00),
  ('3c948a6d-ee8a-46c3-8b19-f63e34f091f8'::uuid, 24, date '2026-06-22', '6500', 938.40, 122.40),
  ('4861491c-5b5f-4eb1-b9eb-b7a0e69f0316'::uuid, 23, date '2026-06-22', '6500', 711.80, 92.84),
  ('2fa8d6b6-7ed6-4a6c-8949-9ee27d3732e4'::uuid, 16, date '2026-06-24', '6500', 738.60, 96.34),
  ('8c94ea98-72ef-44c7-98c9-f87206fafb87'::uuid, 15, date '2026-06-25', '6500', 1354.50, 176.67),
  ('08ebc06f-0ea9-4be0-9ceb-7364e66b8807'::uuid, 14, date '2026-06-26', '6500', 170.90, 22.29),
  ('a5207212-5551-4eb8-9fdb-9ae249c174ce'::uuid, 13, date '2026-06-26', '6500', 141.60, 18.47),
  ('be37040b-3061-425d-a93b-586fbaf58dd2'::uuid, 11, date '2026-06-26', '6500', 597.40, 77.92),
  ('d2643f7b-1a15-496e-b044-916837609893'::uuid, 10, date '2026-06-26', '6500', 654.10, 85.32),
  ('ff3f39df-b8c3-4c6a-9f3a-1992a55fe129'::uuid, 9, date '2026-06-26', '6500', 788.47, 102.84),
  ('27d23b37-4745-46f3-b85a-2d1be5b50d47'::uuid, 387, date '2026-07-29', '6500', 1112.90, 145.16),
  ('89b60610-fcf2-4c2d-8a81-ce9203ea3b56'::uuid, 439, date '2026-08-04', '6500', 796.50, 103.89),
  ('69a40ef5-ba69-4baa-97bb-1da8d1c0c794'::uuid, 457, date '2026-08-05', '6500', 660.10, 86.10),
  ('37f55769-5a08-42bd-8f8f-c6f5aac3acef'::uuid, 442, date '2026-08-06', '6500', 261.80, 34.15),
  ('63d82296-e7d0-4395-bd4a-de91088c6d63'::uuid, 428, date '2026-08-08', '6500', 117.90, 15.38),
  ('42d23cab-8072-46f1-825c-8a6525cb12ff'::uuid, 425, date '2026-08-11', '6500', 169.80, 22.15),
  ('3ca5c274-e6e9-4229-ba8b-c76e72e97b10'::uuid, 422, date '2026-08-13', '6500', 1064.60, 138.86),
  ('e49a80e7-d05d-4c7c-b69e-b2763fa5f9a2'::uuid, 477, date '2026-08-18', '6510', 231.30, 30.17),
  ('59f9f229-219d-4fa5-af4a-ada783fc9c42'::uuid, 752, date '2026-08-29', '6510', 735.40, 95.92),
  ('dbec3755-dc7e-4a0c-ae72-8c41a12db1f6'::uuid, 759, date '2026-09-01', '6510', 696.40, 90.83),
  ('a1f093cc-40f4-4cc1-bb18-a9b1a45585fd'::uuid, 773, date '2026-09-04', '6500', 790.10, 103.06),
  ('63dfecbe-4666-49ff-87ef-e32c88f18ac3'::uuid, 777, date '2026-09-07', '6510', 651.90, 85.03),
  ('05c1beab-d24a-4e26-99da-867aca3618b0'::uuid, 784, date '2026-09-10', '6510', 913.20, 119.11),
  ('be685b6a-35de-4dc7-b25a-2abaff9abd14'::uuid, 805, date '2026-09-14', '6510', 648.40, 84.57),
  ('878fa687-759a-4eb4-b474-63c7f9415eb9'::uuid, 803, date '2026-09-15', '6510', 860.00, 112.17),
  ('db97157c-1662-4642-900b-711d9f29c87d'::uuid, 796, date '2026-09-17', '6510', 852.90, 111.25),
  ('efbd3c06-e85d-4cab-99b5-a965a2895854'::uuid, 825, date '2026-09-18', '6510', 612.10, 79.84),
  ('ece8409c-d61f-4714-b0f3-89c3d9963bbe'::uuid, 845, date '2026-09-22', '6510', 677.90, 88.42),
  ('a3ea23cb-eb82-4fe7-a951-475445a92e36'::uuid, 842, date '2026-09-23', '6510', 490.20, 63.94),
  ('f56b4323-6c60-4cd8-b4c1-1c6c5bbbedd3'::uuid, 840, date '2026-09-23', '6510', 869.40, 113.40),
  ('4bcc3846-e9cc-4d5c-83e9-b816f5a21430'::uuid, 918, date '2026-09-26', '6510', 826.05, 107.75),
  ('1990e982-49e6-476d-9f5b-8de864ba4b1b'::uuid, 917, date '2026-09-28', '6510', 320.00, 41.74),
  ('cee699a3-6ebb-4f96-9219-3913fd7e833e'::uuid, 916, date '2026-09-29', '6510', 576.00, 75.13),
  ('c3f5b4ca-a0c8-46f5-98dc-f3c10449dbd5'::uuid, 867, date '2026-10-05', '6510', 320.00, 41.74),
  ('c87c2bc4-0108-4e90-ac12-4ebb2e709d18'::uuid, 866, date '2026-10-05', '6510', 730.00, 95.22),
  ('9504e0f0-c8d4-4299-9ef3-033becd970c0'::uuid, 929, date '2026-10-06', '6510', 882.40, 115.10),
  ('6e7e7c16-7eab-470e-a13f-ace63816765e'::uuid, 952, date '2026-10-10', '6510', 975.11, 127.19),
  ('2ce13e1f-8207-45a1-b840-877f79349e7e'::uuid, 969, date '2026-10-13', '6510', 834.30, 108.82),
  ('071374ab-5db1-406c-ab79-7d50d173555c'::uuid, 984, date '2026-10-17', '6510', 1163.50, 151.76),
  ('032c1786-2bbd-4b08-aafa-81198b83be1c'::uuid, 1010, date '2026-10-19', '6510', 639.90, 83.47),
  ('0ae285c4-5717-49e2-8968-6827a34ae270'::uuid, 1015, date '2026-10-20', '6510', 939.30, 122.52),
  ('97c9da78-efde-43f4-b21f-f86764f3e65a'::uuid, 1018, date '2026-10-21', '6510', 726.70, 94.79),
  ('18d75dc3-2045-4e4b-8cb9-04ed7195ccfa'::uuid, 1047, date '2026-10-30', '6510', 779.60, 101.69),
  ('6fb31ae4-27bc-470f-9ead-0549b1e667c5'::uuid, 1055, date '2026-10-31', '6510', 401.99, 52.43),
  ('d9ef298e-2727-41c4-9b83-3e0b410a20c2'::uuid, 1054, date '2026-10-31', '6510', 368.45, 48.06),
  ('cab316bf-9959-4b77-b75d-74aed03dee0d'::uuid, 1052, date '2026-11-02', '6510', 517.30, 67.47),
  ('16fc4fd6-1b49-4f19-bf53-b86e2945d3be'::uuid, 1068, date '2026-11-05', '6510', 647.00, 84.39),
  ('143afaee-1a93-4769-9a24-bbc84caeebe7'::uuid, 1067, date '2026-11-06', '6510', 966.52, 126.07),
  ('a0f74c06-0e9e-4c26-9b3a-cf2041cfe085'::uuid, 1075, date '2026-11-07', '6510', 383.70, 50.05);

DO $g$
DECLARE v_1150 numeric; v_out numeric;
BEGIN
  IF EXISTS (SELECT 1 FROM journal_entries WHERE profile_id = 102 AND metadata->>'tag' = 'fuel-vat-reversal-2026-12-10') THEN RAISE EXCEPTION 'guard: fuel-vat-reversal-2026-12-10 already applied'; END IF;
  IF (SELECT count(*) FROM fuel_schedule) <> 97 THEN RAISE EXCEPTION 'guard: schedule row count'; END IF;
  IF (SELECT round(sum(vat),2) FROM fuel_schedule) <> 8644.07 THEN RAISE EXCEPTION 'guard: schedule VAT total'; END IF;
  IF EXISTS (SELECT 1 FROM fuel_schedule WHERE round(gross * 15 / 115, 2) <> vat) THEN RAISE EXCEPTION 'guard: VAT is not 15/115 of gross'; END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE profile_id = 102 AND entry_number = 'JE-01121' AND status = 'posted') THEN RAISE EXCEPTION 'guard: JE-01121 not found'; END IF;
  IF (SELECT count(*) FROM fuel_schedule s JOIN bank_transactions b ON b.id = s.bank_transaction_id AND b.profile_id = 102
        AND b.allocation_status = 'allocated' AND b.matched_journal_id = s.matched_journal_id) <> 97 THEN RAISE EXCEPTION 'guard: a scheduled bank line changed'; END IF;
  SELECT round(coalesce(sum(l.debit - l.credit),0),2) INTO v_1150 FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.profile_id = 102 AND a.profile_id = 102 AND a.code = '1150';
  IF v_1150 <> 132524.61 THEN RAISE EXCEPTION 'guard: 1150 balance is %, expected 132524.61 (after the catch-up)', v_1150; END IF;
  SELECT round(coalesce(sum(l.credit - l.debit),0),2) INTO v_out FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.profile_id = 102 AND a.profile_id = 102 AND a.code = '2120' AND e.entry_date >= date '2026-03-01';
  IF v_out <> 106783.36 THEN RAISE EXCEPTION 'guard: FY output VAT is %, expected 106783.36', v_out; END IF;
  IF EXISTS (SELECT 1 FROM accounting_period_locks k WHERE k.profile_id = 102 AND k.locked AND k.period_key IN ('2026-12','2026')) THEN RAISE EXCEPTION 'guard: Dec 2026 is locked'; END IF;
  IF EXISTS (SELECT 1 FROM fuel_schedule s WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts a WHERE a.profile_id = 102 AND a.code = s.gl_code)) THEN RAISE EXCEPTION 'guard: a target account is missing'; END IF;
END $g$;

SELECT 'before' AS stage, a.code, round(sum(l.debit - l.credit),2) AS balance
  FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
 WHERE e.profile_id = 102 AND a.code IN (SELECT gl_code FROM fuel_schedule UNION SELECT '1150' UNION SELECT '2120') GROUP BY a.code ORDER BY a.code;

DO $p$
DECLARE v_n int; v_id bigint; v_vat numeric; c record; v_ids jsonb;
BEGIN
  SELECT jsonb_agg(bank_transaction_id ORDER BY paid_on, bank_transaction_id) INTO v_ids FROM fuel_schedule;
  UPDATE accounting_settings SET next_journal_number = next_journal_number + 1 WHERE profile_id = 102 RETURNING next_journal_number - 1 INTO v_n;
  IF v_n IS NULL THEN RAISE EXCEPTION 'accounting_settings row missing for 102'; END IF;
  INSERT INTO journal_entries(profile_id, entry_date, memo, status, source, source_id, created_by, entry_number, currency, posted_at, metadata)
  VALUES (102, date '2026-12-10', 'Reverse input VAT claimed on 97 forecourt fuel purchases in JE-01121', 'posted', 'correction', 'fuel-vat-reversal-2026-12-10', 'ops:fuel-vat-reversal-2026-12-10',
          'JE-' || lpad(v_n::text, 5, '0'), 'ZAR', now(),
          jsonb_build_object('tag', 'fuel-vat-reversal-2026-12-10', 'reverses_claim_in', 'JE-01121', 'rate', '15/115', 'bank_transaction_ids', v_ids))
  RETURNING id INTO v_id;
  FOR c IN SELECT gl_code, round(sum(vat),2) AS vat FROM fuel_schedule GROUP BY gl_code ORDER BY gl_code LOOP
    INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id)
    VALUES (v_id, (SELECT id FROM chart_of_accounts WHERE profile_id = 102 AND code = c.gl_code), c.vat, 0, 'Fuel VAT reversed back into ' || c.gl_code, 102);
  END LOOP;
  INSERT INTO journal_lines(journal_entry_id, account_id, debit, credit, memo, profile_id)
  VALUES (v_id, (SELECT id FROM chart_of_accounts WHERE profile_id = 102 AND code = '1150'), 0, (SELECT round(sum(vat),2) FROM fuel_schedule), 'Fuel VAT reversed out of 1150', 102);
  SELECT round(sum(debit) - sum(credit),2) INTO v_vat FROM journal_lines WHERE journal_entry_id = v_id;
  IF v_vat <> 0 THEN RAISE EXCEPTION 'unbalanced fuel reversal journal'; END IF;
END $p$;

DO $a$
DECLARE v_1150 numeric;
BEGIN
  SELECT round(coalesce(sum(l.debit - l.credit),0),2) INTO v_1150 FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.profile_id = 102 AND a.code = '1150';
  IF v_1150 <> round(132524.61 - 8644.07, 2) THEN RAISE EXCEPTION 'after: 1150 balance %', v_1150; END IF;
END $a$;

SELECT 'after' AS stage, a.code, round(sum(l.debit - l.credit),2) AS balance
  FROM journal_lines l JOIN chart_of_accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.journal_entry_id
 WHERE e.profile_id = 102 AND a.code IN (SELECT gl_code FROM fuel_schedule UNION SELECT '1150' UNION SELECT '2120') GROUP BY a.code ORDER BY a.code;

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
