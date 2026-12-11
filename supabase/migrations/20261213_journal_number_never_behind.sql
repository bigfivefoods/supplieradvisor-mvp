-- Journal numbers can never fall behind journal_entries (FILE ONLY, NOT APPLIED to production).
--
-- Problem (production, 11 Dec 2026): journals JE-01433 to JE-01478 were inserted by SQL for Big Five Foods (company 102)
-- without advancing accounting_settings.next_journal_number (left at 1430). sa_next_document_number('journal') only bumped
-- the counter, so every bank allocation / mass allocation handed out JE-01430 again and hit uq_je_profile_entry_number.
--
-- Fix: for kind 'journal' the function now locks the company's accounting_settings row (FOR UPDATE), looks at the highest
-- numeric suffix already used in journal_entries for that company and prefix, and issues
--   n = GREATEST(COALESCE(next_journal_number, 1), highest_existing + 1)
-- then stores n + 1. A counter that was left behind by direct SQL (or an import) heals itself on the next call.
-- 'ar' and 'ap' behave exactly as before (same UPDATE, same result).
--
-- Changes the sa_next_document_number function only. No tables, columns, policies, grants or data are touched; grants are
-- re-stated so the function stays callable by service_role only. Idempotent: safe to run more than once.

CREATE OR REPLACE FUNCTION public.sa_next_document_number(
  p_company_id integer,
  p_kind text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  n int;
  prefix text;
  cur int;
  max_existing int;
BEGIN
  IF p_company_id IS NULL OR p_company_id <= 0 THEN
    RAISE EXCEPTION 'company id required';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('ar', 'ap', 'journal') THEN
    RAISE EXCEPTION 'unknown document kind';
  END IF;

  BEGIN
    INSERT INTO public.accounting_settings (profile_id)
    VALUES (p_company_id)
    ON CONFLICT (profile_id) DO NOTHING;
  EXCEPTION WHEN unique_violation THEN
    NULL;
  WHEN others THEN
    NULL;
  END;

  IF p_kind = 'ar' THEN
    UPDATE public.accounting_settings
    SET
      next_ar_number = COALESCE(next_ar_number, 1001) + 1,
      updated_at = now()
    WHERE profile_id = p_company_id
    RETURNING next_ar_number - 1, COALESCE(NULLIF(trim(invoice_prefix_ar), ''), 'INV')
    INTO n, prefix;
  ELSIF p_kind = 'ap' THEN
    UPDATE public.accounting_settings
    SET
      next_ap_number = COALESCE(next_ap_number, 1001) + 1,
      updated_at = now()
    WHERE profile_id = p_company_id
    RETURNING next_ap_number - 1, COALESCE(NULLIF(trim(invoice_prefix_ap), ''), 'BILL')
    INTO n, prefix;
  ELSE
    -- Lock the settings row first so two posters cannot read the same maximum.
    SELECT next_journal_number, COALESCE(NULLIF(trim(journal_prefix), ''), 'JE')
      INTO cur, prefix
      FROM public.accounting_settings
     WHERE profile_id = p_company_id
       FOR UPDATE;

    IF FOUND THEN
      -- Highest numeric suffix already used for this company and prefix (PREFIX-00001, PREFIX-100000, ...).
      SELECT COALESCE(MAX(substr(je.entry_number, length(prefix) + 2)::int), 0)
        INTO max_existing
        FROM public.journal_entries je
       WHERE je.profile_id = p_company_id
         AND left(je.entry_number, length(prefix) + 1) = prefix || '-'
         AND substr(je.entry_number, length(prefix) + 2) ~ '^[0-9]{1,9}$';

      n := GREATEST(COALESCE(cur, 1), max_existing + 1);

      UPDATE public.accounting_settings
         SET next_journal_number = n + 1,
             updated_at = now()
       WHERE profile_id = p_company_id;
    END IF;
  END IF;

  IF n IS NULL THEN
    RAISE EXCEPTION 'accounting_settings row missing';
  END IF;
  -- lpad() truncates a number wider than 5 digits (100004 would become 10000), so only pad shorter numbers.
  RETURN prefix || '-' || CASE WHEN length(n::text) >= 5 THEN n::text ELSE lpad(n::text, 5, '0') END;
END;
$$;

REVOKE ALL ON FUNCTION public.sa_next_document_number(integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_next_document_number(integer, text) TO service_role;

NOTIFY pgrst, 'reload schema';
