-- BankOS FC: canonical classification, effective kind, override guard.
-- Local/disposable databases only. Synthetic fixtures; everything rolls back.
--   docker exec -i <disposable-db> psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres < this file
\set ON_ERROR_STOP on
BEGIN;

CREATE FUNCTION pg_temp.assert(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', label; END IF; END $$;

-- Expect a statement to fail with a given SQLSTATE.
CREATE FUNCTION pg_temp.expect_error(stmt text, state text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE <> state THEN
      RAISE EXCEPTION 'FAIL: % (expected %, got % %)', label, state, SQLSTATE, SQLERRM;
    END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL: % (statement succeeded, expected %)', label, state;
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.assert(boolean, text), pg_temp.expect_error(text, text, text)
  TO authenticated, anon, service_role;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.transactions WHERE user_id::text LIKE '0fc00000-%') THEN
    RAISE EXCEPTION 'Safety check failed: FC fixture IDs already exist';
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 17.1 Classification table (Plaid PFC v1 and v2), amount in BankOS sign
-- ---------------------------------------------------------------------
CREATE TEMP TABLE cases(amount numeric, raw jsonb, expected text, label text);
INSERT INTO cases VALUES
  -- Income (positive only). v1 INCOME_WAGES, v2 INCOME_SALARY; tax refund is income.
  (2500, '{"primary":"INCOME","detailed":"INCOME_WAGES","confidence_level":"VERY_HIGH"}', 'income', 'v1 wages'),
  (2500, '{"primary":"INCOME","detailed":"INCOME_SALARY","version":"v2"}', 'income', 'v2 salary'),
  (300, '{"primary":"INCOME","detailed":"INCOME_TAX_REFUND"}', 'income', 'tax refund is income'),
  (12.5, '{"primary":"INCOME","detailed":"INCOME_INTEREST_EARNED"}', 'income', 'interest'),
  (-25, '{"primary":"INCOME","detailed":"INCOME_WAGES"}', 'unknown', 'negative INCOME is not income'),
  -- Expense (negative purchase categories, v1 and v2).
  (-12.34, '{"primary":"FOOD_AND_DRINK","detailed":"FOOD_AND_DRINK_RESTAURANT"}', 'expense', 'food'),
  (-60, '{"primary":"GENERAL_MERCHANDISE"}', 'expense', 'merchandise'),
  (-90, '{"primary":"RENT_AND_UTILITIES"}', 'expense', 'utilities'),
  (-5, '{"primary":"BANK_FEES"}', 'expense', 'bank fees'),
  (-15, '{"primary":"GENERAL_SERVICES"}', 'expense', 'services'),
  (-15, '{"primary":"GOVERNMENT_AND_NON_PROFIT"}', 'expense', 'government'),
  (-15, '{"primary":"HOME_IMPROVEMENT"}', 'expense', 'home'),
  (-15, '{"primary":"MEDICAL"}', 'expense', 'medical'),
  (-15, '{"primary":"PERSONAL_CARE"}', 'expense', 'personal care'),
  (-15, '{"primary":"TRANSPORTATION"}', 'expense', 'transportation'),
  (-15, '{"primary":"TRAVEL"}', 'expense', 'travel'),
  (-15, '{"primary":"ENTERTAINMENT"}', 'expense', 'entertainment'),
  -- A positive amount in a purchase category is NOT income and NOT auto-refund.
  (20, '{"primary":"GENERAL_MERCHANDISE"}', 'unknown', 'merchant credit needs review'),
  -- Credit-card payment: inferred transfer at HIGH/VERY_HIGH, either direction.
  (-500, '{"primary":"LOAN_PAYMENTS","detailed":"LOAN_PAYMENTS_CREDIT_CARD_PAYMENT","confidence_level":"VERY_HIGH"}', 'transfer', 'cc payment from chequing'),
  (500, '{"primary":"LOAN_PAYMENTS","detailed":"LOAN_PAYMENTS_CREDIT_CARD_PAYMENT","confidence_level":"HIGH"}', 'transfer', 'cc payment received on card'),
  (-500, '{"primary":"LOAN_PAYMENTS","detailed":"LOAN_PAYMENTS_CREDIT_CARD_PAYMENT","confidence_level":"MEDIUM"}', 'unknown', 'cc payment medium confidence'),
  (-500, '{"primary":"LOAN_PAYMENTS","detailed":"LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"}', 'unknown', 'cc payment no confidence'),
  (-500, '{"primary":" loan_payments ","detailed":"loan_payments_credit_card_payment","confidence_level":"very_high"}', 'transfer', 'case/space normalized'),
  (-800, '{"primary":"LOAN_PAYMENTS","detailed":"LOAN_PAYMENTS_MORTGAGE_PAYMENT","confidence_level":"VERY_HIGH"}', 'unknown', 'mortgage payment needs review'),
  -- Transfers between own/other accounts are never auto-income/expense.
  (-200, '{"primary":"TRANSFER_OUT","detailed":"TRANSFER_OUT_ACCOUNT_TRANSFER"}', 'unknown', 'transfer out'),
  (200, '{"primary":"TRANSFER_IN","detailed":"TRANSFER_IN_ACCOUNT_TRANSFER"}', 'unknown', 'transfer in'),
  (1000, '{"primary":"LOAN_DISBURSEMENTS"}', 'unknown', 'v2 loan disbursement'),
  (-10, '{"primary":"OTHER"}', 'unknown', 'v2 other'),
  -- Defensive inputs.
  (0, '{"primary":"FOOD_AND_DRINK"}', 'unknown', 'zero'),
  (-0.004, '{"primary":"FOOD_AND_DRINK"}', 'unknown', 'rounds to zero'),
  (0.005, '{"primary":"INCOME"}', 'income', 'rounds half away to 0.01'),
  ('NaN', '{"primary":"INCOME"}', 'unknown', 'NaN'),
  ('Infinity', '{"primary":"INCOME"}', 'unknown', 'Infinity'),
  ('-Infinity', '{"primary":"FOOD_AND_DRINK"}', 'unknown', '-Infinity'),
  (NULL, '{"primary":"INCOME"}', 'unknown', 'NULL amount'),
  (-10, NULL, 'unknown', 'NULL category'),
  (-10, '{}', 'unknown', 'empty object'),
  (-10, '"FOOD_AND_DRINK"', 'unknown', 'scalar JSON'),
  (-10, '["FOOD_AND_DRINK"]', 'unknown', 'array JSON'),
  (-10, '{"primary":123}', 'unknown', 'numeric primary'),
  (-10, '{"primary":""}', 'unknown', 'empty primary'),
  (-10, '{"primary":"NOT_A_CATEGORY"}', 'unknown', 'unrecognized primary');

DO $$
DECLARE r record; v text;
BEGIN
  FOR r IN SELECT * FROM cases LOOP
    v := public.classify_plaid_transaction(r.amount, r.raw);
    PERFORM pg_temp.assert(v = r.expected,
      format('classify %s: expected %s got %s', r.label, r.expected, v));
  END LOOP;
  -- Determinism.
  PERFORM pg_temp.assert(
    (SELECT count(DISTINCT public.classify_plaid_transaction(-1, '{"primary":"TRAVEL"}'))
       FROM generate_series(1, 50)) = 1, 'deterministic');
END $$;

-- Sign compatibility rule.
DO $$ BEGIN
  PERFORM pg_temp.assert(public.transaction_kind_matches_amount('income', 1), 'income +');
  PERFORM pg_temp.assert(NOT public.transaction_kind_matches_amount('income', -1), 'income -');
  PERFORM pg_temp.assert(NOT public.transaction_kind_matches_amount('income', 0), 'income 0');
  PERFORM pg_temp.assert(public.transaction_kind_matches_amount('refund', 1), 'refund +');
  PERFORM pg_temp.assert(NOT public.transaction_kind_matches_amount('refund', -1), 'refund -');
  PERFORM pg_temp.assert(public.transaction_kind_matches_amount('expense', -1), 'expense -');
  PERFORM pg_temp.assert(NOT public.transaction_kind_matches_amount('expense', 1), 'expense +');
  PERFORM pg_temp.assert(public.transaction_kind_matches_amount('transfer', 1)
    AND public.transaction_kind_matches_amount('transfer', -1), 'transfer any');
  PERFORM pg_temp.assert(public.transaction_kind_matches_amount('unknown', 0), 'unknown any');
  PERFORM pg_temp.assert(public.transaction_kind_matches_amount(NULL, 5), 'NULL kind');
  PERFORM pg_temp.assert(NOT public.transaction_kind_matches_amount('income', 'NaN'), 'NaN');
  PERFORM pg_temp.assert(NOT public.transaction_kind_matches_amount('expense', NULL), 'NULL amount');
END $$;

-- Currency normalization.
DO $$ BEGIN
  PERFORM pg_temp.assert(public.normalize_currency_code(' cad ') = 'CAD', 'trim/upper');
  PERFORM pg_temp.assert(public.normalize_currency_code('doge') = 'DOGE', 'unofficial');
  PERFORM pg_temp.assert(public.normalize_currency_code('') IS NULL, 'empty');
  PERFORM pg_temp.assert(public.normalize_currency_code('C') IS NULL, 'too short');
  PERFORM pg_temp.assert(public.normalize_currency_code('US$') IS NULL, 'symbol');
  PERFORM pg_temp.assert(public.normalize_currency_code(NULL) IS NULL, 'NULL');
END $$;

-- ---------------------------------------------------------------------
-- Fixtures: two users, accounts, categories
-- ---------------------------------------------------------------------
INSERT INTO auth.users(id, email) VALUES
  ('0fc00000-0000-4000-8000-00000000000a', 'fc-a@example.invalid'),
  ('0fc00000-0000-4000-8000-00000000000b', 'fc-b@example.invalid');
INSERT INTO public.accounts(id, user_id, type, name, currency) VALUES
  ('0fc00000-0000-4000-8000-0000000a0c01', '0fc00000-0000-4000-8000-00000000000a', 'depository', 'A chequing', 'CAD'),
  ('0fc00000-0000-4000-8000-0000000b0c01', '0fc00000-0000-4000-8000-00000000000b', 'depository', 'B chequing', 'CAD');
INSERT INTO public.categories(id, user_id, kind, name) VALUES
  ('0fc00000-0000-4000-8000-000000ca7001', '0fc00000-0000-4000-8000-00000000000a', 'expense', 'Food');

-- t1 food expense, t2 merchant credit, t3 removed, t4 user B
INSERT INTO public.transactions(id, user_id, account_id, category_id, amount, currency, currency_source,
                                posted_date, raw_category, auto_transaction_kind, is_removed) VALUES
  ('0fc00000-0000-4000-8000-0000000071a1', '0fc00000-0000-4000-8000-00000000000a', '0fc00000-0000-4000-8000-0000000a0c01',
   '0fc00000-0000-4000-8000-000000ca7001', -40, 'CAD', 'provider_iso', '2026-12-05', '{"primary":"FOOD_AND_DRINK"}',
   'income', false), -- forged auto kind: the trigger must overwrite it
  ('0fc00000-0000-4000-8000-0000000071a2', '0fc00000-0000-4000-8000-00000000000a', '0fc00000-0000-4000-8000-0000000a0c01',
   NULL, 20, 'CAD', 'provider_iso', '2026-12-06', '{"primary":"GENERAL_MERCHANDISE"}', 'unknown', false),
  ('0fc00000-0000-4000-8000-0000000071a3', '0fc00000-0000-4000-8000-00000000000a', '0fc00000-0000-4000-8000-0000000a0c01',
   NULL, -15, 'CAD', 'provider_iso', '2026-12-06', '{"primary":"FOOD_AND_DRINK"}', 'unknown', true),
  ('0fc00000-0000-4000-8000-0000000071b1', '0fc00000-0000-4000-8000-00000000000b', '0fc00000-0000-4000-8000-0000000b0c01',
   NULL, -9, 'CAD', 'provider_iso', '2026-12-06', '{"primary":"FOOD_AND_DRINK"}', 'unknown', false);

-- ---------------------------------------------------------------------
-- I7: auto kind is maintained by trigger for every writer
-- ---------------------------------------------------------------------
DO $$
DECLARE t record;
BEGIN
  SELECT * INTO t FROM public.transactions WHERE id = '0fc00000-0000-4000-8000-0000000071a1';
  PERFORM pg_temp.assert(t.auto_transaction_kind = 'expense', 'insert recomputes forged auto kind');
  PERFORM pg_temp.assert(t.transaction_kind = 'expense' AND NOT t.transaction_kind_conflict, 'effective expense');

  UPDATE public.transactions SET auto_transaction_kind = 'income' WHERE id = t.id;
  SELECT * INTO t FROM public.transactions WHERE id = t.id;
  PERFORM pg_temp.assert(t.auto_transaction_kind = 'expense', 'direct auto update is recomputed');

  UPDATE public.transactions SET raw_category = '{"primary":"TRANSFER_OUT"}' WHERE id = t.id;
  SELECT * INTO t FROM public.transactions WHERE id = t.id;
  PERFORM pg_temp.assert(t.auto_transaction_kind = 'unknown' AND t.transaction_kind = 'unknown', 'category change recomputes');

  UPDATE public.transactions SET raw_category = '{"primary":"FOOD_AND_DRINK"}', amount = 40 WHERE id = t.id;
  SELECT * INTO t FROM public.transactions WHERE id = t.id;
  PERFORM pg_temp.assert(t.auto_transaction_kind = 'unknown', 'sign flip makes positive food unknown');

  UPDATE public.transactions SET amount = -40 WHERE id = t.id;
  SELECT * INTO t FROM public.transactions WHERE id = t.id;
  PERFORM pg_temp.assert(t.auto_transaction_kind = 'expense', 'sign restore');

  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET transaction_kind = 'income' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '428C9', 'generated column cannot be written');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET transaction_kind_override = 'spending' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '23514', 'override value CHECK');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET currency = 'cad' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '23514', 'currency format CHECK');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET currency = NULL WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '23514', 'currency provenance CHECK');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET currency_source = 'guessed' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '23514', 'currency source CHECK');
END $$;

-- ---------------------------------------------------------------------
-- Manual override as the signed-in owner (authenticated + RLS + guard)
-- ---------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);

DO $$
DECLARE t record; n integer;
BEGIN
  -- Positive merchant credit: auto unknown -> user says refund.
  UPDATE public.transactions SET transaction_kind_override = 'refund'
   WHERE id = '0fc00000-0000-4000-8000-0000000071a2';
  GET DIAGNOSTICS n = ROW_COUNT;
  SELECT * INTO t FROM public.transactions WHERE id = '0fc00000-0000-4000-8000-0000000071a2';
  PERFORM pg_temp.assert(n = 1 AND t.transaction_kind = 'refund' AND t.auto_transaction_kind = 'unknown'
    AND NOT t.transaction_kind_conflict, 'owner sets refund');

  -- Override to transfer, then reset to automatic.
  UPDATE public.transactions SET transaction_kind_override = 'transfer'
   WHERE id = '0fc00000-0000-4000-8000-0000000071a1';
  SELECT * INTO t FROM public.transactions WHERE id = '0fc00000-0000-4000-8000-0000000071a1';
  PERFORM pg_temp.assert(t.transaction_kind = 'transfer', 'owner sets transfer');
  UPDATE public.transactions SET transaction_kind_override = NULL
   WHERE id = '0fc00000-0000-4000-8000-0000000071a1';
  SELECT * INTO t FROM public.transactions WHERE id = '0fc00000-0000-4000-8000-0000000071a1';
  PERFORM pg_temp.assert(t.transaction_kind = 'expense' AND t.transaction_kind_override IS NULL, 'reset to automatic');

  -- A kind that contradicts the amount direction is rejected.
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET transaction_kind_override = 'income' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '23514', 'income on outflow rejected');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET transaction_kind_override = 'expense' WHERE id = '0fc00000-0000-4000-8000-0000000071a2'$s$,
    '23514', 'expense on inflow rejected');

  -- Removed rows are not visible for classification (RLS sees them, guard rejects).
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET transaction_kind_override = 'expense' WHERE id = '0fc00000-0000-4000-8000-0000000071a3'$s$,
    '55000', 'removed row rejected');

  -- Another user's row: zero rows, no error, no change.
  UPDATE public.transactions SET transaction_kind_override = 'transfer'
   WHERE id = '0fc00000-0000-4000-8000-0000000071b1';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert(n = 0, 'cross-user update affects zero rows');

  -- Protected columns stay unwritable for the browser-facing role.
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET amount = 1 WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '42501', 'amount protected');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET auto_transaction_kind = 'income' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '42501', 'auto kind protected');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET currency = 'USD' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '42501', 'currency protected');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET currency_source = 'provider_iso' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '42501', 'currency source protected');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET is_removed = false WHERE id = '0fc00000-0000-4000-8000-0000000071a3'$s$,
    '42501', 'is_removed protected');
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET transaction_kind_override = 'expense', amount = -1 WHERE id = '0fc00000-0000-4000-8000-0000000071a2'$s$,
    '42501', 'override cannot be combined with amount write');
END $$;

RESET ROLE;

-- anon: no access at all.
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
DO $$ BEGIN
  PERFORM pg_temp.expect_error(
    $s$UPDATE public.transactions SET transaction_kind_override = 'expense' WHERE id = '0fc00000-0000-4000-8000-0000000071a1'$s$,
    '42501', 'anon cannot classify');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------
-- Provider sign change after a user decision: preserved, exposed, excluded
-- ---------------------------------------------------------------------
DO $$
DECLARE t record;
BEGIN
  -- user A said refund (+20); the provider now reports -20.
  UPDATE public.transactions SET amount = -20 WHERE id = '0fc00000-0000-4000-8000-0000000071a2';
  SELECT * INTO t FROM public.transactions WHERE id = '0fc00000-0000-4000-8000-0000000071a2';
  PERFORM pg_temp.assert(t.transaction_kind_override = 'refund', 'override preserved');
  PERFORM pg_temp.assert(t.transaction_kind_conflict AND t.transaction_kind = 'unknown', 'conflict exposed as unknown');
  -- The amount returns: the decision applies again.
  UPDATE public.transactions SET amount = 20 WHERE id = '0fc00000-0000-4000-8000-0000000071a2';
  SELECT * INTO t FROM public.transactions WHERE id = '0fc00000-0000-4000-8000-0000000071a2';
  PERFORM pg_temp.assert(NOT t.transaction_kind_conflict AND t.transaction_kind = 'refund', 'conflict clears');
END $$;

\echo 'fc_classification: all assertions passed (rolling back)'
ROLLBACK;
