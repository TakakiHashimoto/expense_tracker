-- BankOS FC: authoritative financial aggregation and budgets.
-- Local/disposable databases only. Synthetic fixtures; everything rolls back.
\set ON_ERROR_STOP on
BEGIN;

CREATE FUNCTION pg_temp.assert(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', label; END IF; END $$;
CREATE FUNCTION pg_temp.eq(actual jsonb, expected jsonb, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'FAIL: % expected % got %', label, expected, actual;
  END IF;
END $$;
CREATE FUNCTION pg_temp.expect_error(stmt text, state text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE <> state THEN RAISE EXCEPTION 'FAIL: % (expected %, got % %)', label, state, SQLSTATE, SQLERRM; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL: % (succeeded, expected %)', label, state;
END $$;
-- Helper: insert a synthetic row (postgres fixture path; the trigger classifies).
CREATE FUNCTION pg_temp.ins(p_user text, p_account text, p_category text, p_amount numeric, p_date date,
  p_primary text, p_currency text DEFAULT 'CAD', p_override text DEFAULT NULL,
  p_pending boolean DEFAULT false, p_removed boolean DEFAULT false, p_detailed text DEFAULT NULL,
  p_confidence text DEFAULT NULL) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.transactions(user_id, account_id, category_id, amount, currency, currency_source,
    posted_date, raw_category, transaction_kind_override, pending, is_removed)
  VALUES (p_user::uuid, p_account::uuid, p_category::uuid, p_amount, p_currency,
    CASE WHEN p_currency IS NULL THEN 'unknown' ELSE 'provider_iso' END, p_date,
    jsonb_strip_nulls(jsonb_build_object('primary', p_primary, 'detailed', p_detailed, 'confidence_level', p_confidence)),
    p_override, p_pending, p_removed);
$$;
GRANT EXECUTE ON FUNCTION pg_temp.assert(boolean, text), pg_temp.eq(jsonb, jsonb, text),
  pg_temp.expect_error(text, text, text) TO authenticated, anon, service_role;

\set A '0fc00000-0000-4000-8000-00000000000a'
\set B '0fc00000-0000-4000-8000-00000000000b'
\set ACAD '0fc00000-0000-4000-8000-0000000a0c01'
\set AUSD '0fc00000-0000-4000-8000-0000000a0c02'
\set AOLD '0fc00000-0000-4000-8000-0000000a0c03'
\set BCAD '0fc00000-0000-4000-8000-0000000b0c01'
\set FOOD '0fc00000-0000-4000-8000-000000ca7001'
\set SALARY '0fc00000-0000-4000-8000-000000ca7002'
\set FUN '0fc00000-0000-4000-8000-000000ca7003'
\set BFOOD '0fc00000-0000-4000-8000-000000ca7b01'

INSERT INTO auth.users(id, email) VALUES (:'A', 'fc-a@example.invalid'), (:'B', 'fc-b@example.invalid');
INSERT INTO public.accounts(id, user_id, type, name, currency, is_active) VALUES
  (:'ACAD', :'A', 'depository', 'A chequing', 'CAD', true),
  (:'AUSD', :'A', 'depository', 'A USD', 'USD', true),
  (:'AOLD', :'A', 'credit', 'A closed card', 'CAD', false),
  (:'BCAD', :'B', 'depository', 'B chequing', 'CAD', true);
INSERT INTO public.categories(id, user_id, kind, name) VALUES
  (:'FOOD', :'A', 'expense', 'Food'),
  (:'SALARY', :'A', 'income', 'Salary'),
  (:'FUN', :'A', 'expense', 'Fun'),
  (:'BFOOD', :'B', 'expense', 'Food');

-- ---------------------------------------------------------------------
-- December 2026, user A
-- ---------------------------------------------------------------------
SELECT pg_temp.ins(:'A', :'ACAD', :'SALARY', 1000, '2026-12-15', 'INCOME');                        -- income
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -100, '2026-12-01', 'FOOD_AND_DRINK');                  -- expense, first day
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -50.25, '2026-12-31', 'FOOD_AND_DRINK', p_pending => true); -- pending, last day
SELECT pg_temp.ins(:'A', :'ACAD', NULL, -30, '2026-12-10', 'GENERAL_MERCHANDISE');                 -- uncategorized expense
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', 20, '2026-12-11', 'GENERAL_MERCHANDISE', p_override => 'refund'); -- refund to Food
SELECT pg_temp.ins(:'A', :'ACAD', NULL, 5, '2026-12-12', 'GENERAL_MERCHANDISE', p_override => 'refund');     -- unallocated refund
SELECT pg_temp.ins(:'A', :'ACAD', :'SALARY', 6, '2026-12-12', 'GENERAL_MERCHANDISE', p_override => 'refund'); -- refund in income category: unallocated
SELECT pg_temp.ins(:'A', :'ACAD', NULL, -500, '2026-12-20', 'LOAN_PAYMENTS',
  p_detailed => 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', p_confidence => 'VERY_HIGH');                -- inferred transfer out
SELECT pg_temp.ins(:'A', :'AOLD', NULL, 500, '2026-12-20', 'LOAN_PAYMENTS',
  p_detailed => 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', p_confidence => 'VERY_HIGH');                -- inferred transfer in (inactive acct)
SELECT pg_temp.ins(:'A', :'ACAD', NULL, -75, '2026-12-21', 'TRANSFER_OUT', p_override => 'transfer'); -- user transfer
SELECT pg_temp.ins(:'A', :'ACAD', NULL, -200, '2026-12-22', 'TRANSFER_OUT');                      -- unknown
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', 15, '2026-12-23', 'GENERAL_MERCHANDISE', p_override => 'expense'); -- conflict (+)
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', 0, '2026-12-24', 'FOOD_AND_DRINK');                     -- zero
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -999, '2026-12-24', 'FOOD_AND_DRINK', p_removed => true); -- removed
SELECT pg_temp.ins(:'A', :'AOLD', :'FOOD', -40, '2026-12-05', 'FOOD_AND_DRINK');                   -- inactive account: history kept
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -77, '2026-12-05', 'FOOD_AND_DRINK', p_currency => 'USD'); -- USD on CAD account
SELECT pg_temp.ins(:'A', :'AUSD', :'FOOD', -3, '2026-12-05', 'FOOD_AND_DRINK', p_currency => 'USD');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -11, '2026-12-05', 'FOOD_AND_DRINK', p_currency => NULL); -- unknown currency
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -1, '2026-11-30', 'FOOD_AND_DRINK');                    -- outside (before)
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -1, '2027-01-01', 'FOOD_AND_DRINK');                    -- outside (half-open end)
-- user B
SELECT pg_temp.ins(:'B', :'BCAD', :'BFOOD', -12345, '2026-12-05', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'B', :'BCAD', NULL, 9999, '2026-12-05', 'INCOME');

-- Budgets (A): Food CAD Dec, Fun CAD Dec (no spending), Food USD Dec.
INSERT INTO public.budgets(user_id, category_id, month, amount, currency) VALUES
  (:'A', :'FOOD', '2026-12-01', 175.00, 'CAD'),
  (:'A', :'FUN', '2026-12-01', 50, 'CAD'),
  (:'A', :'FOOD', '2026-12-01', 100, 'USD'),
  (:'B', :'BFOOD', '2026-12-01', 10, 'CAD');

-- ---------------------------------------------------------------------
-- 17.3/17.4 Financial report as user A
-- ---------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true) AS claims \gset

DO $$
DECLARE r jsonb := public.get_financial_report('2026-12-01', '2027-01-01', 'CAD'); s jsonb := r->'summary';
BEGIN
  PERFORM pg_temp.eq(r->'currency', '"CAD"', 'currency');
  PERFORM pg_temp.eq(s->'income', '1000', 'income');
  -- gross: 100 + 50.25 + 30 + 40 (inactive account) = 220.25
  PERFORM pg_temp.eq(s->'gross_expense', '220.25', 'gross expense');
  -- refunds: 20 + 5 + 6
  PERFORM pg_temp.eq(s->'refunds', '31', 'refunds');
  PERFORM pg_temp.eq(s->'net_spending', '189.25', 'net spending = gross - refunds');
  PERFORM pg_temp.eq(s->'income_minus_spending', '810.75', 'income - net spending');
  PERFORM pg_temp.eq(s->'income_count', '1', 'income count');
  PERFORM pg_temp.eq(s->'expense_count', '4', 'expense count');
  PERFORM pg_temp.eq(s->'refund_count', '3', 'refund count');
  PERFORM pg_temp.eq(s->'pending_count', '1', 'pending disclosed');
  PERFORM pg_temp.eq(s->'transfer_count', '3', 'transfer count');
  PERFORM pg_temp.eq(s->'transfer_inflow', '500', 'transfer inflow');
  PERFORM pg_temp.eq(s->'transfer_outflow', '575', 'transfer outflow');
  PERFORM pg_temp.eq(s->'inferred_transfer_count', '2', 'inferred transfers');
  PERFORM pg_temp.eq(s->'inferred_transfer_inflow', '500', 'inferred inflow');
  PERFORM pg_temp.eq(s->'inferred_transfer_outflow', '500', 'inferred outflow');
  -- unknown: TRANSFER_OUT -200 and the +15 conflict
  PERFORM pg_temp.eq(s->'unclassified_count', '2', 'unclassified count');
  PERFORM pg_temp.eq(s->'unclassified_inflow', '15', 'unclassified inflow');
  PERFORM pg_temp.eq(s->'unclassified_outflow', '200', 'unclassified outflow');
  PERFORM pg_temp.eq(s->'conflict_count', '1', 'conflict count');
  -- every in-scope CAD row: 1000-100-50.25-30+20+5+6-500+500-75-200+15+0-40
  PERFORM pg_temp.eq(s->'net_cash_flow', '550.75', 'net cash flow');
  PERFORM pg_temp.eq(s->'transaction_count', '14', 'in-scope rows incl. zero');
  -- never added: USD x2, unknown x1
  PERFORM pg_temp.eq(r->'out_of_scope', '[{"count": 2, "currency": "USD"}, {"count": 1, "currency": null}]', 'out of scope');
  PERFORM pg_temp.eq(r->'categories', jsonb_build_array(
    jsonb_build_object('bucket','category','category_id','0fc00000-0000-4000-8000-000000ca7001','category_name','Food',
      'gross_expense',190.25,'refunds',20,'net_spending',170.25,'expense_count',3,'refund_count',1,'share_of_gross_percent',86.4),
    jsonb_build_object('bucket','uncategorized','category_id',NULL,'category_name',NULL,
      'gross_expense',30,'refunds',0,'net_spending',30,'expense_count',1,'refund_count',0,'share_of_gross_percent',13.6),
    jsonb_build_object('bucket','unallocated_refund','category_id',NULL,'category_name',NULL,
      'gross_expense',0,'refunds',11,'net_spending',-11,'expense_count',0,'refund_count',2,'share_of_gross_percent',0.0)
  ), 'category breakdown');
  -- category nets reconcile with the summary (refunds unallocated included)
  PERFORM pg_temp.assert(
    (SELECT sum((c->>'net_spending')::numeric) FROM jsonb_array_elements(r->'categories') c) = (s->>'net_spending')::numeric,
    'categories sum to net spending');
END $$;

-- USD scope: only the two USD rows; CAD rows are out of scope, never converted.
DO $$
DECLARE r jsonb := public.get_financial_report('2026-12-01', '2027-01-01', 'USD');
BEGIN
  PERFORM pg_temp.eq(r->'summary'->'gross_expense', '80', 'USD gross');
  PERFORM pg_temp.eq(r->'summary'->'transaction_count', '2', 'USD rows');
  PERFORM pg_temp.assert((r->'out_of_scope') @> '[{"currency":"CAD"}]', 'CAD disclosed in USD report');
END $$;

-- "Today" is a one-day half-open range.
DO $$
DECLARE r jsonb := public.get_financial_report('2026-12-31', '2027-01-01', 'CAD');
BEGIN
  PERFORM pg_temp.eq(r->'summary'->'gross_expense', '50.25', 'today = Dec 31 only');
  PERFORM pg_temp.eq(r->'summary'->'pending_count', '1', 'today pending');
END $$;

-- Refunds exceeding spending -> negative net spending (not clamped).
DO $$
DECLARE r jsonb := public.get_financial_report('2026-12-11', '2026-12-13', 'CAD');
BEGIN
  PERFORM pg_temp.eq(r->'summary'->'net_spending', '-31', 'negative net spending');
END $$;

-- Validation and empty periods.
DO $$
BEGIN
  PERFORM pg_temp.eq(public.get_financial_report('2030-01-01', '2030-02-01', 'JPY')->'summary'->'net_spending', '0', 'empty period');
  PERFORM pg_temp.expect_error($s$SELECT public.get_financial_report('2026-12-01','2027-01-01','EUR')$s$, '22023', 'EUR rejected');
  PERFORM pg_temp.expect_error($s$SELECT public.get_financial_report('2026-12-01','2027-01-01','cad')$s$, '22023', 'lowercase rejected');
  PERFORM pg_temp.expect_error($s$SELECT public.get_financial_report('2026-12-01','2026-12-01','CAD')$s$, '22023', 'empty range');
  PERFORM pg_temp.expect_error($s$SELECT public.get_financial_report('2027-01-01','2026-12-01','CAD')$s$, '22023', 'reversed range');
  PERFORM pg_temp.expect_error($s$SELECT public.get_financial_report('2025-01-01','2026-01-03','CAD')$s$, '22023', 'range > 366 days');
  PERFORM pg_temp.expect_error($s$SELECT public.get_financial_report(NULL,'2026-01-03','CAD')$s$, '22023', 'NULL start');
  PERFORM pg_temp.expect_error($s$SELECT public.get_budget_report('2026-12-02','CAD')$s$, '22023', 'budget month must be first day');
END $$;

-- ---------------------------------------------------------------------
-- 17.5 Budgets
-- ---------------------------------------------------------------------
DO $$
DECLARE r jsonb := public.get_budget_report('2026-12-01', 'CAD'); food jsonb; fun jsonb;
BEGIN
  PERFORM pg_temp.eq(jsonb_array_length(r->'budgets')::text::jsonb, '2', 'two CAD budgets');
  SELECT b INTO food FROM jsonb_array_elements(r->'budgets') b WHERE b->>'category_name' = 'Food';
  SELECT b INTO fun FROM jsonb_array_elements(r->'budgets') b WHERE b->>'category_name' = 'Fun';
  -- Food net = 190.25 gross - 20 refund = 170.25; the unknown +15 conflict is not spending.
  PERFORM pg_temp.eq(food->'spent', '170.25', 'food spent');
  PERFORM pg_temp.eq(food->'remaining', '4.75', 'food remaining');
  PERFORM pg_temp.eq(food->'percent_used', '97', 'food percent floor(97.28)');
  PERFORM pg_temp.eq(food->'is_over_budget', 'false', 'food not over');
  PERFORM pg_temp.eq(food->'pending_count', '1', 'food pending');
  PERFORM pg_temp.eq(food->'unclassified_count', '1', 'food unclassified disclosed');
  PERFORM pg_temp.eq(food->'unclassified_outflow', '0', 'conflict row is an inflow');
  PERFORM pg_temp.eq(food->'currency', '"CAD"', 'budget currency');
  PERFORM pg_temp.eq(fun->'spent', '0', 'no spending');
  PERFORM pg_temp.eq(fun->'percent_used', '0', '0%');
  PERFORM pg_temp.eq(r->'other_currency_budgets', '[{"count": 1, "currency": "USD"}]', 'USD budget disclosed');
  -- user B's budget is invisible
  PERFORM pg_temp.assert(NOT (r::text LIKE '%ca7b01%'), 'no cross-user budget');

  r := public.get_budget_report('2026-12-01', 'USD');
  PERFORM pg_temp.eq(r->'budgets'->0->'spent', '80', 'USD budget compares USD spending only');
  PERFORM pg_temp.eq(r->'budgets'->0->'percent_used', '80', 'USD 80%');
END $$;

RESET ROLE;
-- Exact NUMERIC edge cases in separate months.
INSERT INTO public.budgets(user_id, category_id, month, amount, currency) VALUES
  (:'A', :'FOOD', '2027-02-01', 17.50, 'CAD'),  -- 57%
  (:'A', :'FOOD', '2027-03-01', 4.76, 'CAD'),   -- exact
  (:'A', :'FOOD', '2027-04-01', 4.76, 'CAD'),   -- over by one cent
  (:'A', :'FOOD', '2027-05-01', 0.30, 'CAD'),   -- 0.10 + 0.20 is exactly 0.30
  (:'A', :'FOOD', '2027-06-01', 20, 'CAD'),     -- refunds exceed spending
  (:'A', :'FOOD', '2027-07-01', 5000, 'JPY');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -10, '2027-02-10', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -4.76, '2027-03-10', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -4.77, '2027-04-10', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -0.10, '2027-05-10', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -0.20, '2027-05-11', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -5, '2027-06-10', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', 10, '2027-06-11', 'GENERAL_MERCHANDISE', p_override => 'refund');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -1234, '2027-07-10', 'FOOD_AND_DRINK', p_currency => 'JPY');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true) AS claims \gset

DO $$
DECLARE b jsonb;
BEGIN
  b := public.get_budget_report('2027-02-01', 'CAD')->'budgets'->0;
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'remaining', b->'percent_used', b->'is_over_budget'),
    '[10, 7.50, 57, false]', '57% of 17.50');
  b := public.get_budget_report('2027-03-01', 'CAD')->'budgets'->0;
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'remaining', b->'percent_used', b->'is_over_budget'),
    '[4.76, 0, 100, false]', 'exactly at 4.76 is not over');
  b := public.get_budget_report('2027-04-01', 'CAD')->'budgets'->0;
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'remaining', b->'percent_used', b->'is_over_budget'),
    '[4.77, -0.01, 100, true]', 'one cent over');
  b := public.get_budget_report('2027-05-01', 'CAD')->'budgets'->0;
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'remaining', b->'percent_used', b->'is_over_budget'),
    '[0.30, 0, 100, false]', '0.10 + 0.20 = 0.30 exactly (float would be over)');
  b := public.get_budget_report('2027-06-01', 'CAD')->'budgets'->0;
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'remaining', b->'percent_used', b->'is_over_budget', b->'refunds'),
    '[-5, 25, -25, false, 10]', 'negative usage when refunds exceed spending');
  b := public.get_budget_report('2027-07-01', 'JPY')->'budgets'->0;
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'remaining', b->'percent_used'),
    '[1234, 3766, 24]', 'JPY budget');
END $$;

RESET ROLE;
-- Budget table rules.
DO $$ BEGIN
  PERFORM pg_temp.expect_error($s$INSERT INTO public.budgets(user_id,category_id,month,amount,currency)
    VALUES ('0fc00000-0000-4000-8000-00000000000a','0fc00000-0000-4000-8000-000000ca7001','2027-08-01',10.5,'JPY')$s$,
    '23514', 'JPY budget with decimals');
  PERFORM pg_temp.expect_error($s$INSERT INTO public.budgets(user_id,category_id,month,amount,currency)
    VALUES ('0fc00000-0000-4000-8000-00000000000a','0fc00000-0000-4000-8000-000000ca7001','2027-08-01',10,'EUR')$s$,
    '23514', 'unsupported budget currency');
  PERFORM pg_temp.expect_error($s$INSERT INTO public.budgets(user_id,category_id,month,amount,currency)
    VALUES ('0fc00000-0000-4000-8000-00000000000a','0fc00000-0000-4000-8000-000000ca7001','2026-12-01',1,'CAD')$s$,
    '23505', 'duplicate category/month/currency');
END $$;
-- An old application version that omits currency still writes CAD.
INSERT INTO public.budgets(user_id, category_id, month, amount)
VALUES (:'A', :'FOOD', '2027-09-01', 12.34);
DO $$ BEGIN
  PERFORM pg_temp.assert((SELECT currency FROM public.budgets WHERE month = '2027-09-01') = 'CAD', 'legacy insert defaults to CAD');
END $$;

-- ---------------------------------------------------------------------
-- Spec 17.2-17.4 literal cases, each in its own month (2028)
-- ---------------------------------------------------------------------
RESET ROLE;
INSERT INTO public.budgets(user_id, category_id, month, amount, currency) VALUES
  (:'A', :'FOOD', '2028-01-01', 100.00, 'CAD'),  -- 57.00 spent -> 57%
  (:'A', :'FOOD', '2028-02-01', 4.76, 'CAD'),    -- 1.01 + 3.72 + 0.03 -> exactly spent
  (:'A', :'FOOD', '2028-03-01', 100, 'CAD');     -- purchase 100, refund 30
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -57.00, '2028-01-10', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -1.01, '2028-02-03', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -3.72, '2028-02-04', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -0.03, '2028-02-05', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -100, '2028-03-03', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', 30, '2028-03-09', 'FOOD_AND_DRINK', p_override => 'refund');
-- 2028-04: card purchase + both legs of the card payment (inferred), and
-- a confirmed (user) transfer pair between own accounts.
SELECT pg_temp.ins(:'A', :'AOLD', :'FUN', -100, '2028-04-02', 'ENTERTAINMENT');
SELECT pg_temp.ins(:'A', :'ACAD', NULL, -100, '2028-04-20', 'LOAN_PAYMENTS',
  p_detailed => 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', p_confidence => 'HIGH');
SELECT pg_temp.ins(:'A', :'AOLD', NULL, 100, '2028-04-20', 'LOAN_PAYMENTS',
  p_detailed => 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', p_confidence => 'HIGH');
SELECT pg_temp.ins(:'A', :'ACAD', NULL, -250, '2028-04-21', 'TRANSFER_OUT', p_override => 'transfer');
SELECT pg_temp.ins(:'A', :'AOLD', NULL, 250, '2028-04-21', 'TRANSFER_IN', p_override => 'transfer');
-- 2028-05: only one side of a card payment is visible (card not linked).
SELECT pg_temp.ins(:'A', :'ACAD', NULL, -300, '2028-05-20', 'LOAN_PAYMENTS',
  p_detailed => 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', p_confidence => 'VERY_HIGH');
-- 2028-06: 10,000 JPY and 100 CAD.
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -100, '2028-06-02', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -10000, '2028-06-02', 'FOOD_AND_DRINK', p_currency => 'JPY');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true) AS claims \gset

DO $$
DECLARE b jsonb; s jsonb; r jsonb; food jsonb;
BEGIN
  b := public.get_budget_report('2028-01-01', 'CAD')->'budgets'->0;
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'remaining', b->'percent_used', b->'is_over_budget'),
    '[57.00, 43.00, 57, false]', 'spec 17.4: 100.00 budget, 57.00 spent -> 57%');
  b := public.get_budget_report('2028-02-01', 'CAD')->'budgets'->0;
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'remaining', b->'percent_used', b->'is_over_budget'),
    '[4.76, 0, 100, false]', 'spec 17.4: 1.01 + 3.72 + 0.03 against 4.76 is exactly spent');

  r := public.get_financial_report('2028-03-01', '2028-04-01', 'CAD');
  PERFORM pg_temp.eq(jsonb_build_array(r->'summary'->'gross_expense', r->'summary'->'refunds',
    r->'summary'->'net_spending', r->'summary'->'income'), '[100, 30, 70, 0]', 'spec 17.3: purchase 100, refund 30 -> net 70, income 0');
  -- category and budget agree
  SELECT c INTO food FROM jsonb_array_elements(r->'categories') c WHERE c->>'category_name' = 'Food';
  b := public.get_budget_report('2028-03-01', 'CAD')->'budgets'->0;
  PERFORM pg_temp.assert(food->'net_spending' = b->'spent' AND (b->>'spent')::numeric = 70, 'category net = budget spent');

  s := public.get_financial_report('2028-04-01', '2028-05-01', 'CAD')->'summary';
  PERFORM pg_temp.eq(jsonb_build_array(s->'gross_expense', s->'income', s->'transfer_count', s->'inferred_transfer_count',
    s->'transfer_inflow', s->'transfer_outflow'), '[100, 0, 4, 2, 350, 350]',
    'spec 17.3: card purchase counted once; payment legs and own-account pair are transfers');

  s := public.get_financial_report('2028-05-01', '2028-06-01', 'CAD')->'summary';
  PERFORM pg_temp.eq(jsonb_build_array(s->'gross_expense', s->'transfer_count', s->'inferred_transfer_outflow', s->'net_cash_flow'),
    '[0, 1, 300, -300]', 'spec 17.3: one-sided inferred card payment is disclosed, not spending');

  r := public.get_financial_report('2028-06-01', '2028-07-01', 'CAD');
  PERFORM pg_temp.eq(r->'summary'->'gross_expense', '100', 'spec 17.2: CAD report ignores 10,000 JPY');
  PERFORM pg_temp.eq(r->'out_of_scope', '[{"count": 1, "currency": "JPY"}]', 'JPY disclosed');
  r := public.get_financial_report('2028-06-01', '2028-07-01', 'JPY');
  PERFORM pg_temp.eq(r->'summary'->'gross_expense', '10000', 'spec 17.2: JPY report ignores 100 CAD');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------
-- R1: more rows than the PostgREST max_rows (1000) are all aggregated
-- ---------------------------------------------------------------------
INSERT INTO public.transactions(user_id, account_id, category_id, amount, currency, currency_source, posted_date, raw_category)
SELECT :'A'::uuid, :'ACAD'::uuid, :'FUN'::uuid, -1.01, 'CAD', 'provider_iso', DATE '2027-10-01' + (g % 31), '{"primary":"ENTERTAINMENT"}'
  FROM generate_series(1, 2500) g;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true) AS claims \gset
DO $$
DECLARE r jsonb := public.get_financial_report('2027-10-01', '2027-11-01', 'CAD');
BEGIN
  PERFORM pg_temp.eq(r->'summary'->'expense_count', '2500', '2500 rows counted');
  PERFORM pg_temp.eq(r->'summary'->'gross_expense', '2525.00', 'exact sum of 2500 x 1.01');
END $$;

-- ---------------------------------------------------------------------
-- 17.7 Isolation: user B sees only B; no user -> rejected
-- ---------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000b","role":"authenticated"}', true) AS claims \gset
DO $$
DECLARE s jsonb := public.get_financial_report('2026-12-01', '2027-01-01', 'CAD')->'summary';
BEGIN
  PERFORM pg_temp.eq(jsonb_build_array(s->'gross_expense', s->'income', s->'transaction_count'),
    '[12345, 9999, 2]', 'user B scope');
  PERFORM pg_temp.eq(public.get_budget_report('2026-12-01', 'CAD')->'budgets'->0->'percent_used', '123450', 'B budget > 100%');
END $$;
SELECT set_config('request.jwt.claims', '{"role":"authenticated"}', true) AS claims \gset
DO $$ BEGIN
  PERFORM pg_temp.expect_error($s$SELECT public.get_financial_report('2026-12-01','2027-01-01','CAD')$s$, '42501', 'no sub rejected');
END $$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $$ BEGIN
  PERFORM pg_temp.expect_error($s$SELECT public.get_financial_report('2026-12-01','2027-01-01','CAD')$s$, '42501', 'anon cannot execute');
  PERFORM pg_temp.expect_error($s$SELECT public.get_budget_report('2026-12-01','CAD')$s$, '42501', 'anon budget report');
END $$;
RESET ROLE;

-- A same-spelling unofficial unit must be excluded from every report aggregate.
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -35, '2031-05-02', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -2, '2031-05-03', 'FOOD_AND_DRINK');
UPDATE public.transactions SET currency_source = 'account_inferred' WHERE posted_date = '2031-05-03';
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -900, '2031-05-04', 'FOOD_AND_DRINK');
SELECT pg_temp.ins(:'A', :'ACAD', :'FOOD', -800, '2031-05-04', 'OTHER');
UPDATE public.transactions SET currency_source = 'provider_unofficial' WHERE posted_date = '2031-05-04';
INSERT INTO public.budgets(user_id,category_id,month,amount) VALUES (:'A', :'FOOD', '2031-05-01', 100);
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
DO $$
DECLARE r jsonb := public.get_financial_report('2031-05-01','2031-06-01','CAD');
        b jsonb := public.get_budget_report('2031-05-01','CAD')->'budgets'->0;
BEGIN
  PERFORM pg_temp.eq(r->'out_of_scope', '[{"currency":"CAD","unofficial":true,"count":2}]', 'unofficial CAD');
  PERFORM pg_temp.eq(jsonb_build_array(r#>'{summary,gross_expense}',r#>'{summary,net_cash_flow}',
    r#>'{summary,inferred_currency_count}',r#>'{categories,0,net_spending}'), '[37,-37,1,37]', 'confirmed + inferred CAD');
  PERFORM pg_temp.eq(jsonb_build_array(b->'spent', b->'unclassified_count', b->'remaining'), '[37,0,63]', 'budget currency scope');
  PERFORM pg_temp.expect_error($s$UPDATE public.budgets SET amount='NaN' WHERE month='2031-05-01'$s$, '23514', 'authenticated NaN budget');
END $$;
RESET ROLE;
SELECT pg_temp.expect_error($s$UPDATE public.transactions SET amount='NaN' WHERE posted_date='2031-05-02'$s$, '23514', 'privileged NaN transaction');

\echo 'fc_reporting: all assertions passed (rolling back)'
ROLLBACK;
