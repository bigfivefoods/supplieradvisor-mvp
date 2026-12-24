-- ============================================================================
-- Paystack clearing account (1115) for Big Five Foods (profile 102) - DRAFT, NOT APPLIED
-- Adds one chart-of-accounts row. No schema change. Idempotent (unique profile_id + code).
-- Needs Dr Craig Muller's explicit approval before it is applied to production.
-- Until 1115 exists, the code keeps booking Paystack receipts to 1110 as today.
-- ============================================================================
INSERT INTO public.chart_of_accounts (profile_id, code, name, account_type, subtype, normal_balance, is_system, description)
SELECT 102, '1115', 'Paystack clearing', 'asset', 'current', 'debit', true,
       'Customer receipts paid by Paystack, not yet paid out to FNB. Cleared by the PSTK_ payout on the bank statement, net of the Paystack fee (6900).'
WHERE NOT EXISTS (SELECT 1 FROM public.chart_of_accounts WHERE profile_id = 102 AND code = '1115');
