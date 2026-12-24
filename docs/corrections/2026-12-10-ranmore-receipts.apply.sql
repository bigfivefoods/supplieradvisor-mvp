-- APPLIED on 10 Dec 2026 (~08:20 SAST) with Dr Craig Muller's approval: JE-01392 to JE-01395. Do not run again (it refuses: the correction tag exists). Ranmore / Feed More receipts JE-01308 and JE-01309 (option 1, chosen by Dr Craig Muller).
-- Profile 102, Big Five Foods (Pty) Ltd. All four journals are dated 30 Nov 2026, source 'correction'.
--
--   A1  Recognise AR INV-2026-0007   Dr 1180-0000325 19,688.00 / Cr 4100 17,120.00 / Cr 2120 2,568.00
--   B1  Settle AR INV-2026-0007       Dr 4100 19,688.00        / Cr 1180-0000325 19,688.00   (moves receipt JE-01309 out of Sales)
--       bank line ce8fb28f-... (behind JE-01309) -> matched_journal_id = B1
--   A2  Recognise AR INV-2026-0008   Dr 1180-0000325  3,082.00 / Cr 4100  2,680.00 / Cr 2120   402.00
--   B2  Settle AR INV-2026-0008       Dr 4100  3,082.00        / Cr 1180-0000325  3,082.00   (moves receipt JE-01308 out of Sales)
--       bank line 2df6a439-... (behind JE-01308) -> matched_journal_id = B2
--
-- JE-01308 and JE-01309 themselves are not edited. The bank lines are relinked the same way the #348 correction did it:
-- matched_journal_id moves to the settlement journal, and metadata gets 'reconciled_to_existing_settlement'. gl_account_id is left alone.
--
-- Idempotent: it refuses to run if any journal with this correction tag already exists, or if a bank line is already relinked.
-- One transaction: any failed check raises and rolls the whole thing back. Before committing it checks that the profile's debits equal its credits.
-- Expected afterwards: FY revenue 756,021.89 -> 753,051.89; Dec revenue 110,839.00 unchanged; 2120 Nov-Dec 18,020.86 -> 20,990.86; AR 1180-0000325 0.00 -> 0.00.

begin;

do $$
declare
  tag constant text := 'ranmore-receipts-2026-12-10';
  r record; rcpt record; bt record; ar_id bigint; sales_id bigint; vat_id bigint;
  a_id bigint; a_no text; b_id bigint; b_no text; created text := '';
  rev_dec numeric; rev_fy numeric; vat_nd numeric; ar325 numeric; bank numeric; td numeric; tc numeric; n int;
begin
  -- Accounts, looked up by code
  select id into ar_id    from public.chart_of_accounts where profile_id = 102 and code = '1180-0000325';
  select id into sales_id from public.chart_of_accounts where profile_id = 102 and code = '4100';
  select id into vat_id   from public.chart_of_accounts where profile_id = 102 and code = '2120';
  if ar_id is distinct from 886 or sales_id is distinct from 26 or vat_id is distinct from 16 then
    raise exception 'STOP account ids changed: AR % sales % vat %', ar_id, sales_id, vat_id;
  end if;

  -- Idempotency
  if exists (select 1 from public.journal_entries where profile_id = 102 and (metadata->>'correction' = tag or source_id like tag || ':%')) then
    raise exception 'STOP correction % already applied', tag;
  end if;

  -- Period lock for Nov 2026 (if the table is used)
  if exists (select 1 from public.accounting_period_locks where profile_id = 102 and locked and period_key like '2026-11%') then
    raise exception 'STOP November 2026 is locked';
  end if;

  for r in select * from (values
    ('JE-01309', 'ce8fb28f-3c02-4be3-88f3-4b6d63634c04'::uuid, 'INV-2026-0007', 19688.00::numeric, 17120.00::numeric, 2568.00::numeric),
    ('JE-01308', '2df6a439-49d2-416b-88a5-dd120f86f89a'::uuid, 'INV-2026-0008',  3082.00,          2680.00,           402.00)
  ) v(receipt, bank_tx, shop_invoice, gross, ex_vat, vat) loop

    -- The receipt is still Dr 1110 / Cr 4100 for the gross amount, and has not been reversed
    select je.id, je.entry_date, je.metadata,
      (select coalesce(sum(jl.debit),0)  from public.journal_lines jl join public.chart_of_accounts c on c.id=jl.account_id where jl.journal_entry_id=je.id and c.code='1110') bank_dr,
      (select coalesce(sum(jl.credit),0) from public.journal_lines jl join public.chart_of_accounts c on c.id=jl.account_id where jl.journal_entry_id=je.id and c.code='4100') sales_cr,
      (select count(*) from public.journal_lines jl where jl.journal_entry_id=je.id) nlines
      into rcpt from public.journal_entries je
     where je.profile_id = 102 and je.entry_number = r.receipt and je.source = 'bank_allocation' and je.source_id = r.bank_tx::text;
    if rcpt.id is null then raise exception 'STOP receipt % not found', r.receipt; end if;
    if rcpt.entry_date <> date '2026-11-30' or rcpt.bank_dr <> r.gross or rcpt.sales_cr <> r.gross or rcpt.nlines <> 2 then
      raise exception 'STOP receipt % changed (date %, bank %, sales %, lines %)', r.receipt, rcpt.entry_date, rcpt.bank_dr, rcpt.sales_cr, rcpt.nlines;
    end if;
    if rcpt.metadata ? 'reversed_by_journal_id' then raise exception 'STOP receipt % is reversed', r.receipt; end if;

    -- The shop tax invoice still has these amounts and is paid
    if not exists (select 1 from public.shop_invoices si where si.number = r.shop_invoice and si.status = 'paid'
                     and si.subtotal_ex_vat_cents = r.ex_vat * 100 and si.vat_cents = r.vat * 100 and si.total_inc_vat_cents = r.gross * 100) then
      raise exception 'STOP shop invoice % changed', r.shop_invoice;
    end if;
    if r.ex_vat + r.vat <> r.gross then raise exception 'STOP plan does not add up %', r.shop_invoice; end if;

    -- The bank line still points at the receipt journal
    select * into bt from public.bank_transactions where profile_id = 102 and id = r.bank_tx;
    if bt.id is null or bt.matched_journal_id is distinct from rcpt.id or bt.amount <> r.gross then
      raise exception 'STOP bank line for % changed (matched %, amount %)', r.receipt, bt.matched_journal_id, bt.amount;
    end if;
    if coalesce(bt.metadata,'{}'::jsonb) ? 'reconciled_to_existing_settlement' then raise exception 'STOP bank line for % already relinked', r.receipt; end if;

    -- A. Recognise the invoice in AR
    a_no := public.sa_next_document_number(102, 'journal');
    insert into public.journal_entries (profile_id, entry_number, entry_date, memo, status, source, source_id, currency, created_by, posted_at, metadata)
    values (102, a_no, date '2026-11-30', 'Recognise AR ' || r.shop_invoice || ' (shop tax invoice 30 Nov 2026, Feed More / Ranmore Fund Management)',
            'posted', 'correction', tag || ':recognise:' || r.shop_invoice, 'ZAR', 'correction ' || tag, now(),
            jsonb_build_object('correction', tag, 'direction', 'receivable', 'shop_invoice_number', r.shop_invoice, 'control_account_id', ar_id))
    returning id into a_id;
    insert into public.journal_lines (journal_entry_id, profile_id, account_id, debit, credit, memo, counterparty) values
      (a_id, 102, ar_id,    r.gross,  0,       'Recognise AR ' || r.shop_invoice, 'Feed More'),
      (a_id, 102, sales_id, 0,        r.ex_vat, 'Recognise AR ' || r.shop_invoice, 'Feed More'),
      (a_id, 102, vat_id,   0,        r.vat,   'VAT output', null);

    -- B. Move the receipt out of Sales into AR (settlement of the invoice)
    b_no := public.sa_next_document_number(102, 'journal');
    insert into public.journal_entries (profile_id, entry_number, entry_date, memo, status, source, source_id, currency, created_by, posted_at, metadata)
    values (102, b_no, date '2026-11-30', 'Settle AR ' || r.shop_invoice || ': receipt ' || r.receipt || ' moved from 4100 Sales to AR 1180-0000325',
            'posted', 'correction', tag || ':settle:' || r.receipt, 'ZAR', 'correction ' || tag, now(),
            jsonb_build_object('correction', tag, 'shop_invoice_number', r.shop_invoice, 'settles_receipt', r.receipt,
                               'settles_receipt_journal_id', rcpt.id, 'bank_transaction_id', r.bank_tx, 'control_account_id', ar_id))
    returning id into b_id;
    insert into public.journal_lines (journal_entry_id, profile_id, account_id, debit, credit, memo, counterparty) values
      (b_id, 102, sales_id, r.gross, 0,       'Receipt ' || r.receipt || ' out of Sales', null),
      (b_id, 102, ar_id,    0,       r.gross, 'Settle AR ' || r.shop_invoice, 'Feed More');

    -- Link the bank line to the new settlement, as #348 did
    update public.bank_transactions
       set matched_journal_id = b_id, updated_at = now(),
           metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object('reconciled_to_existing_settlement',
                 jsonb_build_object('journal_id', b_id, 'entry_number', b_no, 'correction', tag,
                                    'previous_journal_id', rcpt.id, 'shop_invoice_number', r.shop_invoice))
     where profile_id = 102 and id = r.bank_tx and matched_journal_id = rcpt.id;
    if not found then raise exception 'STOP bank line for % not relinked', r.receipt; end if;

    created := created || a_no || ' (recognise ' || r.shop_invoice || '), ' || b_no || ' (settle ' || r.receipt || '); ';
  end loop;

  -- Exactly four new journals, each balanced
  select count(*) into n from public.journal_entries where profile_id = 102 and metadata->>'correction' = tag;
  if n <> 4 then raise exception 'STOP expected 4 correction journals, found %', n; end if;
  if exists (select 1 from public.journal_entries je join public.journal_lines jl on jl.journal_entry_id = je.id
              where je.profile_id = 102 and je.metadata->>'correction' = tag
              group by je.id having sum(jl.debit) <> sum(jl.credit)) then
    raise exception 'STOP a correction journal is unbalanced';
  end if;

  -- Expected totals
  select sum(case when je.entry_date between '2026-12-01' and '2026-12-31' and c.account_type='revenue' then jl.credit-jl.debit else 0 end),
         sum(case when je.entry_date between '2026-03-01' and '2027-02-28' and c.account_type='revenue' then jl.credit-jl.debit else 0 end),
         sum(case when je.entry_date between '2026-11-01' and '2026-12-31' and c.code='2120' then jl.credit-jl.debit else 0 end),
         sum(case when c.code='1180-0000325' then jl.debit-jl.credit else 0 end),
         sum(case when c.code='1110' then jl.debit-jl.credit else 0 end),
         sum(jl.debit), sum(jl.credit)
    into rev_dec, rev_fy, vat_nd, ar325, bank, td, tc
    from public.journal_entries je join public.journal_lines jl on jl.journal_entry_id = je.id
    join public.chart_of_accounts c on c.id = jl.account_id
   where je.profile_id = 102 and je.status = 'posted';
  if td <> tc then raise exception 'STOP ledger unbalanced: debits % credits %', td, tc; end if;
  if rev_fy <> 753051.89 or rev_dec <> 110839.00 or vat_nd <> 20990.86 or ar325 <> 0.00 or bank <> 105756.75 then
    raise exception 'STOP totals differ: rev_fy % rev_dec % vat_novdec % ar325 % bank %', rev_fy, rev_dec, vat_nd, ar325, bank;
  end if;

  raise notice 'APPLIED %: %', tag, created;
end $$;

commit;
