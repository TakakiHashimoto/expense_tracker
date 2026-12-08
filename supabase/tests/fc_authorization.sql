-- BankOS FC: privilege and function-security introspection.
-- Local/disposable databases only. Read-only checks inside a rolled-back transaction.
\set ON_ERROR_STOP on
BEGIN;

CREATE FUNCTION pg_temp.assert(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', label; END IF; END $$;

CREATE TEMP TABLE fc_functions(sig text, anon boolean, authenticated boolean, service_role boolean);
INSERT INTO fc_functions VALUES
  ('public.normalize_currency_code(text)',                      false, true,  true),
  ('public.classify_plaid_transaction(numeric,jsonb)',          false, true,  true),
  ('public.transaction_kind_matches_amount(text,numeric)',      false, true,  true),
  ('public.transactions_apply_auto_kind()',                     false, false, false),
  ('public.transactions_guard_kind_override()',                 false, false, false),
  ('public.validate_reporting_scope(date,date,text)',           false, true,  false),
  ('public.financial_category_totals(date,date,text)',          false, true,  false),
  ('public.get_financial_report(date,date,text)',               false, true,  false),
  ('public.get_budget_report(date,text)',                       false, true,  false),
  ('public.commit_plaid_sync(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb)', false, false, true);

DO $$
DECLARE f record; p record;
BEGIN
  FOR f IN SELECT * FROM fc_functions LOOP
    PERFORM pg_temp.assert(has_function_privilege('anon', f.sig, 'EXECUTE') = f.anon, f.sig || ' anon ACL');
    PERFORM pg_temp.assert(has_function_privilege('authenticated', f.sig, 'EXECUTE') = f.authenticated, f.sig || ' authenticated ACL');
    PERFORM pg_temp.assert(has_function_privilege('service_role', f.sig, 'EXECUTE') = f.service_role, f.sig || ' service_role ACL');
    -- PUBLIC must not hold EXECUTE (it would re-grant every role).
    PERFORM pg_temp.assert(NOT EXISTS (
      SELECT 1 FROM pg_proc pr, aclexplode(COALESCE(pr.proacl, acldefault('f', pr.proowner))) a
       WHERE pr.oid = f.sig::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'),
      f.sig || ' no PUBLIC EXECUTE');
    SELECT pr.prosecdef, pr.proconfig INTO p FROM pg_proc pr WHERE pr.oid = f.sig::regprocedure;
    PERFORM pg_temp.assert(NOT p.prosecdef, f.sig || ' is SECURITY INVOKER');
    PERFORM pg_temp.assert(p.proconfig @> ARRAY['search_path=""'], f.sig || ' pins search_path');
  END LOOP;

  -- No SECURITY DEFINER function was introduced in public.
  PERFORM pg_temp.assert(NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_namespace n ON n.oid = pr.pronamespace
     WHERE n.nspname = 'public' AND pr.prosecdef), 'no SECURITY DEFINER in public');

  -- Volatility: pure helpers IMMUTABLE (required by generated columns), reports STABLE.
  PERFORM pg_temp.assert((SELECT provolatile FROM pg_proc WHERE oid = 'public.classify_plaid_transaction(numeric,jsonb)'::regprocedure) = 'i', 'classifier immutable');
  PERFORM pg_temp.assert((SELECT provolatile FROM pg_proc WHERE oid = 'public.transaction_kind_matches_amount(text,numeric)'::regprocedure) = 'i', 'matcher immutable');
  PERFORM pg_temp.assert((SELECT provolatile FROM pg_proc WHERE oid = 'public.get_financial_report(date,date,text)'::regprocedure) = 's', 'report stable');
  PERFORM pg_temp.assert((SELECT provolatile FROM pg_proc WHERE oid = 'public.get_budget_report(date,text)'::regprocedure) = 's', 'budget report stable');

  -- Legacy RPCs remain for the previous application version (rollback window).
  PERFORM pg_temp.assert(to_regprocedure('public.get_monthly_transaction_summary(date,date)') IS NOT NULL, 'legacy summary kept');
  PERFORM pg_temp.assert(to_regprocedure('public.get_monthly_expense_total(date,date)') IS NOT NULL, 'legacy expense total kept');
  PERFORM pg_temp.assert(to_regprocedure('public.get_daily_expenses(date)') IS NOT NULL, 'legacy daily kept');
END $$;

-- Column privileges on transactions for the browser-facing roles.
DO $$
DECLARE c text;
BEGIN
  -- authenticated may update exactly these columns.
  PERFORM pg_temp.assert(has_column_privilege('authenticated', 'public.transactions', 'transaction_kind_override', 'UPDATE'), 'override updatable');
  PERFORM pg_temp.assert(has_column_privilege('authenticated', 'public.transactions', 'category_id', 'UPDATE'), 'category updatable (pre-existing)');
  FOREACH c IN ARRAY ARRAY['amount', 'currency', 'currency_source', 'preserve_posted_kind', 'auto_transaction_kind', 'transaction_kind',
                           'transaction_kind_conflict', 'is_removed', 'pending', 'posted_date', 'user_id',
                           'account_id', 'plaid_transaction_id', 'plaid_pending_transaction_id', 'raw_category'] LOOP
    PERFORM pg_temp.assert(NOT has_column_privilege('authenticated', 'public.transactions', c, 'UPDATE'), 'authenticated cannot update ' || c);
  END LOOP;
  -- No table-wide UPDATE grant that would bypass column grants.
  PERFORM pg_temp.assert(NOT has_table_privilege('authenticated', 'public.transactions', 'UPDATE'), 'no table-wide UPDATE');
  -- anon: nothing on financial tables.
  PERFORM pg_temp.assert(NOT has_table_privilege('anon', 'public.transactions', 'SELECT,INSERT,UPDATE,DELETE'), 'anon transactions');
  PERFORM pg_temp.assert(NOT has_any_column_privilege('anon', 'public.transactions', 'SELECT,UPDATE'), 'anon columns');
  -- budgets/categories: PRE-EXISTING baseline grants to anon (Supabase default
  -- privileges, not changed by FC). Protection is RLS: no policy applies to anon.
  PERFORM pg_temp.assert(NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
    AND tablename = 'budgets' AND (roles @> ARRAY['anon']::name[] OR roles @> ARRAY['public']::name[])), 'no anon budget policy');
  -- RLS stays enabled on both tables.
  PERFORM pg_temp.assert((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.transactions'::regclass), 'RLS transactions');
  PERFORM pg_temp.assert((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.budgets'::regclass), 'RLS budgets');
END $$;

-- Generated columns and triggers exist as designed.
DO $$ BEGIN
  PERFORM pg_temp.assert((SELECT attgenerated FROM pg_attribute WHERE attrelid = 'public.transactions'::regclass
    AND attname = 'transaction_kind') = 's', 'transaction_kind generated stored');
  PERFORM pg_temp.assert((SELECT attgenerated FROM pg_attribute WHERE attrelid = 'public.transactions'::regclass
    AND attname = 'transaction_kind_conflict') = 's', 'conflict generated stored');
  PERFORM pg_temp.assert(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.transactions'::regclass
    AND tgname = 'transactions_apply_auto_kind' AND tgenabled = 'O'), 'auto kind trigger enabled');
  PERFORM pg_temp.assert(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.transactions'::regclass
    AND tgname = 'transactions_guard_kind_override' AND tgenabled = 'O'), 'guard trigger enabled');
END $$;

-- anon sees zero budget rows even with a seeded budget.
INSERT INTO auth.users(id, email) VALUES ('0fc00000-0000-4000-8000-00000000000a', 'fc-a@example.invalid');
INSERT INTO public.categories(id, user_id, kind, name)
VALUES ('0fc00000-0000-4000-8000-000000ca7001', '0fc00000-0000-4000-8000-00000000000a', 'expense', 'Food');
INSERT INTO public.budgets(user_id, category_id, month, amount)
VALUES ('0fc00000-0000-4000-8000-00000000000a', '0fc00000-0000-4000-8000-000000ca7001', '2026-12-01', 10);
GRANT EXECUTE ON FUNCTION pg_temp.assert(boolean, text) TO anon;
SET LOCAL ROLE anon;
DO $$ BEGIN
  PERFORM pg_temp.assert((SELECT count(*) FROM public.budgets) = 0, 'anon sees no budgets');
  PERFORM pg_temp.assert((SELECT count(*) FROM public.categories) = 0, 'anon sees no categories');
END $$;
RESET ROLE;

\echo 'fc_authorization: all assertions passed (rolling back)'
ROLLBACK;
