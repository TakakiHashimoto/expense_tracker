-- BankOS FC: atomic Plaid commit with classification, currency provenance,
-- override preservation and the one-shot pending->posted carry.
-- Local/disposable databases only. Synthetic fixtures; everything rolls back.
\set ON_ERROR_STOP on
BEGIN;

CREATE FUNCTION pg_temp.assert(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', label; END IF; END $$;

-- Synthetic Plaid-shaped payload (already in BankOS sign: positive = inflow).
-- currency_mode: 'iso' | 'unofficial' | 'none' (keys present, both null)
--                | 'legacy' (keys absent: pre-FC application payload) | 'bad'
CREATE FUNCTION pg_temp.tx(
  p_id text, p_amount numeric, p_primary text DEFAULT 'FOOD_AND_DRINK',
  p_pending boolean DEFAULT false, p_ref text DEFAULT NULL,
  p_currency_mode text DEFAULT 'iso', p_code text DEFAULT 'CAD',
  p_detailed text DEFAULT NULL, p_confidence text DEFAULT NULL,
  p_account text DEFAULT 'fc-acc-cad', p_date date DEFAULT '2026-12-10'
) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'transaction_id', 'fc-' || p_id, 'account_id', p_account, 'amount', p_amount,
    'pending', p_pending, 'pending_transaction_id', CASE WHEN p_ref IS NULL THEN NULL ELSE 'fc-' || p_ref END,
    'posted_date', p_date, 'posted_datetime', p_date + time '20:00' AT TIME ZONE 'UTC',
    'authorized_date', '2026-12-09', 'authorized_datetime', NULL, 'payment_channel', 'online',
    'raw_category', jsonb_strip_nulls(jsonb_build_object('primary', p_primary, 'detailed', p_detailed,
                                                          'confidence_level', p_confidence)),
    'location', NULL, 'merchant', 'Synthetic merchant', 'name', 'Synthetic',
    'category_kind', CASE WHEN p_amount > 0 THEN 'income' ELSE 'expense' END,
    'category_name', CASE WHEN p_amount > 0 THEN 'Other Income' ELSE 'Other Expense' END)
  || CASE p_currency_mode
       WHEN 'iso' THEN jsonb_build_object('iso_currency_code', p_code, 'unofficial_currency_code', NULL)
       WHEN 'unofficial' THEN jsonb_build_object('iso_currency_code', NULL, 'unofficial_currency_code', p_code)
       WHEN 'none' THEN jsonb_build_object('iso_currency_code', NULL, 'unofficial_currency_code', NULL)
       WHEN 'bad' THEN jsonb_build_object('iso_currency_code', p_code, 'unofficial_currency_code', 7)
       ELSE '{}'::jsonb
     END;
$$;

CREATE FUNCTION pg_temp.sync(a jsonb DEFAULT '[]', m jsonb DEFAULT '[]', r jsonb DEFAULT '[]')
RETURNS void LANGUAGE plpgsql AS $$
DECLARE c text;
BEGIN
  SELECT transactions_cursor INTO c FROM public.plaid_items WHERE id = '0fc00000-0000-4000-8000-0000000001a0';
  PERFORM public.commit_plaid_sync('0fc00000-0000-4000-8000-00000000000a', '0fc00000-0000-4000-8000-0000000001a0',
    '0fc00000-0000-4000-8000-00000000070c', c, 'fc-cursor-' || gen_random_uuid(), a, m, r);
END $$;

CREATE FUNCTION pg_temp.row(p_id text) RETURNS public.transactions LANGUAGE sql AS $$
  SELECT * FROM public.transactions WHERE plaid_transaction_id = 'fc-' || p_id;
$$;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO service_role, authenticated;

INSERT INTO auth.users(id, email) VALUES ('0fc00000-0000-4000-8000-00000000000a', 'fc-a@example.invalid');
INSERT INTO public.plaid_items(id, user_id, plaid_item_id, transactions_cursor, sync_lock_token, sync_lock_expires_at)
VALUES ('0fc00000-0000-4000-8000-0000000001a0', '0fc00000-0000-4000-8000-00000000000a', 'fc-item', 'fc-cursor-0',
        '0fc00000-0000-4000-8000-00000000070c', clock_timestamp() + interval '30 minutes');
INSERT INTO public.accounts(id, user_id, plaid_item_id, plaid_account_id, type, name, currency) VALUES
  ('0fc00000-0000-4000-8000-0000000a0c01', '0fc00000-0000-4000-8000-00000000000a', '0fc00000-0000-4000-8000-0000000001a0',
   'fc-acc-cad', 'credit', 'CAD card', 'CAD'),
  ('0fc00000-0000-4000-8000-0000000a0c02', '0fc00000-0000-4000-8000-00000000000a', '0fc00000-0000-4000-8000-0000000001a0',
   'fc-acc-usd', 'depository', 'USD chequing', 'usd');

-- The real runtime role of the atomic commit.
SET LOCAL ROLE service_role;

-- ---------------------------------------------------------------------
-- Added rows: automatic kind and transaction currency
-- ---------------------------------------------------------------------
SELECT pg_temp.sync(jsonb_build_array(
  pg_temp.tx('food-usd', -12.34, 'FOOD_AND_DRINK', p_code => 'USD'),
  pg_temp.tx('cc-high', -500, 'LOAN_PAYMENTS', p_detailed => 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', p_confidence => 'HIGH'),
  pg_temp.tx('cc-med', -500, 'LOAN_PAYMENTS', p_detailed => 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', p_confidence => 'MEDIUM'),
  pg_temp.tx('salary', 2500, 'INCOME', p_detailed => 'INCOME_SALARY'),
  pg_temp.tx('legacy', -7, 'FOOD_AND_DRINK', p_currency_mode => 'legacy'),
  pg_temp.tx('legacy-usd', -8, 'FOOD_AND_DRINK', p_currency_mode => 'legacy', p_account => 'fc-acc-usd'),
  pg_temp.tx('doge', -3, 'GENERAL_MERCHANDISE', p_currency_mode => 'unofficial', p_code => ' doge '),
  pg_temp.tx('nocur', -4, 'GENERAL_MERCHANDISE', p_currency_mode => 'none'),
  pg_temp.tx('badiso', -5, 'GENERAL_MERCHANDISE', p_currency_mode => 'bad', p_code => 'US'),
  pg_temp.tx('zero', 0, 'FOOD_AND_DRINK')
));

DO $$
DECLARE t public.transactions;
BEGIN
  t := pg_temp.row('food-usd');
  PERFORM pg_temp.assert(t.auto_transaction_kind = 'expense' AND t.transaction_kind = 'expense', 'food expense');
  PERFORM pg_temp.assert(t.currency = 'USD' AND t.currency_source = 'provider_iso',
    'transaction currency USD on a CAD account (never the account currency)');
  PERFORM pg_temp.assert(t.amount = -12.34, 'exact NUMERIC amount');

  PERFORM pg_temp.assert((pg_temp.row('cc-high')).transaction_kind = 'transfer', 'cc payment HIGH -> transfer');
  PERFORM pg_temp.assert((pg_temp.row('cc-med')).transaction_kind = 'unknown', 'cc payment MEDIUM -> unknown');
  PERFORM pg_temp.assert((pg_temp.row('salary')).transaction_kind = 'income', 'v2 salary -> income');

  t := pg_temp.row('legacy');
  PERFORM pg_temp.assert(t.currency = 'CAD' AND t.currency_source = 'account_inferred', 'legacy payload infers account currency');
  t := pg_temp.row('legacy-usd');
  PERFORM pg_temp.assert(t.currency = 'USD' AND t.currency_source = 'account_inferred', 'inference normalizes account code');

  t := pg_temp.row('doge');
  PERFORM pg_temp.assert(t.currency = 'DOGE' AND t.currency_source = 'provider_unofficial', 'unofficial code');
  t := pg_temp.row('nocur');
  PERFORM pg_temp.assert(t.currency IS NULL AND t.currency_source = 'unknown', 'explicit null -> unknown, not CAD');
  t := pg_temp.row('badiso');
  PERFORM pg_temp.assert(t.currency IS NULL AND t.currency_source = 'unknown', 'malformed codes -> unknown, sync not blocked');

  PERFORM pg_temp.assert((pg_temp.row('zero')).transaction_kind = 'unknown', 'zero -> unknown');
  PERFORM pg_temp.assert((SELECT count(*) FROM public.transactions WHERE plaid_transaction_id LIKE 'fc-%') = 10, '10 rows');
END $$;

-- ---------------------------------------------------------------------
-- Modified rows: overrides survive; currency follows the provider; a
-- legacy payload keeps the stored currency.
-- ---------------------------------------------------------------------
RESET ROLE;
-- user A classifies two rows through the guarded user path
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
UPDATE public.transactions SET transaction_kind_override = 'expense' WHERE plaid_transaction_id = 'fc-cc-high';
UPDATE public.transactions SET transaction_kind_override = 'expense' WHERE plaid_transaction_id = 'fc-food-usd';
RESET ROLE;
SET LOCAL ROLE service_role;

SELECT pg_temp.sync('[]', jsonb_build_array(
  -- provider flips the sign of the overridden food row
  pg_temp.tx('food-usd', 12.34, 'FOOD_AND_DRINK', p_code => 'USD'),
  -- cc payment re-sent unchanged
  pg_temp.tx('cc-high', -500, 'LOAN_PAYMENTS', p_detailed => 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', p_confidence => 'HIGH'),
  -- provider now reports a currency for a previously unknown row
  pg_temp.tx('nocur', -4, 'GENERAL_MERCHANDISE', p_code => 'CAD'),
  -- legacy client modifies a USD row without currency keys
  pg_temp.tx('doge', -3.5, 'GENERAL_MERCHANDISE', p_currency_mode => 'legacy'),
  -- provider recategorizes salary detail
  pg_temp.tx('salary', 2500, 'TRANSFER_IN')
));

DO $$
DECLARE t public.transactions;
BEGIN
  t := pg_temp.row('food-usd');
  PERFORM pg_temp.assert(t.transaction_kind_override = 'expense', 'override survives provider modification');
  PERFORM pg_temp.assert(t.amount = 12.34 AND t.auto_transaction_kind = 'unknown', 'auto recomputed from new amount');
  PERFORM pg_temp.assert(t.transaction_kind_conflict AND t.transaction_kind = 'unknown',
    'sign conflict exposed, not aggregated, commit not failed');

  t := pg_temp.row('cc-high');
  PERFORM pg_temp.assert(t.transaction_kind_override = 'expense' AND t.transaction_kind = 'expense'
    AND t.auto_transaction_kind = 'transfer', 'user expense decision for unlinked card survives');

  t := pg_temp.row('nocur');
  PERFORM pg_temp.assert(t.currency = 'CAD' AND t.currency_source = 'provider_iso', 'provider currency update');
  t := pg_temp.row('doge');
  PERFORM pg_temp.assert(t.currency = 'DOGE' AND t.currency_source = 'provider_unofficial' AND t.amount = -3.5,
    'legacy modify keeps stored currency, updates amount');
  PERFORM pg_temp.assert((pg_temp.row('salary')).transaction_kind = 'unknown', 'reclassified transfer-in -> unknown');
END $$;

-- ---------------------------------------------------------------------
-- Pending -> posted: one-shot carry of the user's kind
-- ---------------------------------------------------------------------
SELECT pg_temp.sync(jsonb_build_array(
  pg_temp.tx('p1', -60, 'GENERAL_MERCHANDISE', p_pending => true),
  pg_temp.tx('p2', -70, 'GENERAL_MERCHANDISE', p_pending => true),
  pg_temp.tx('p3', 45, 'GENERAL_MERCHANDISE', p_pending => true),
  pg_temp.tx('p4', -10, 'GENERAL_MERCHANDISE', p_pending => true)
));
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
UPDATE public.transactions SET transaction_kind_override = 'transfer' WHERE plaid_transaction_id = 'fc-p1';
UPDATE public.transactions SET transaction_kind_override = 'transfer' WHERE plaid_transaction_id = 'fc-p2';
UPDATE public.transactions SET transaction_kind_override = 'refund' WHERE plaid_transaction_id = 'fc-p3';
RESET ROLE;
SET LOCAL ROLE service_role;

SELECT pg_temp.sync(jsonb_build_array(
  pg_temp.tx('s1', -60, 'GENERAL_MERCHANDISE', p_ref => 'p1'),
  -- posted successor of a positive pending refund arrives NEGATIVE
  pg_temp.tx('s3', -45, 'GENERAL_MERCHANDISE', p_ref => 'p3')
));

DO $$
DECLARE t public.transactions;
BEGIN
  t := pg_temp.row('s1');
  PERFORM pg_temp.assert(t.transaction_kind_override = 'transfer' AND t.transaction_kind = 'transfer', 'kind carried to posted');
  PERFORM pg_temp.assert(t.plaid_pending_reconciled_at IS NOT NULL, 'reconciled marker');
  PERFORM pg_temp.assert((pg_temp.row('p1')).is_removed, 'pending tombstoned');

  t := pg_temp.row('s3');
  PERFORM pg_temp.assert(t.transaction_kind_override = 'refund' AND t.transaction_kind_conflict
    AND t.transaction_kind = 'unknown', 'incompatible carried kind is exposed as conflict, not dropped');
END $$;

-- The user resets the posted row; a replay must NOT restore the old pending value.
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
UPDATE public.transactions SET transaction_kind_override = NULL WHERE plaid_transaction_id = 'fc-s1';
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT pg_temp.sync('[]', jsonb_build_array(pg_temp.tx('s1', -60, 'GENERAL_MERCHANDISE', p_ref => 'p1')));
DO $$ BEGIN
  PERFORM pg_temp.assert((pg_temp.row('s1')).transaction_kind_override IS NULL, 'one-shot: replay does not restore carried kind');
  PERFORM pg_temp.assert((pg_temp.row('s1')).transaction_kind = 'expense', 'automatic kind after reset');
END $$;

-- Posted-side decision wins: the posted row is classified BEFORE reconciliation.
SELECT pg_temp.sync(jsonb_build_array(pg_temp.tx('s4', -10, 'GENERAL_MERCHANDISE', p_ref => 'p4-late')));
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
UPDATE public.transactions SET transaction_kind_override = 'expense' WHERE plaid_transaction_id = 'fc-s4';
RESET ROLE;
-- The late pending source already carries a DIFFERENT decision when
-- reconciliation first sees both rows (inserted directly: a provider can
-- deliver the source after its successor).
INSERT INTO public.transactions(user_id, account_id, plaid_item_id, plaid_account_id, plaid_transaction_id,
  amount, currency, currency_source, pending, posted_date, raw_category, transaction_kind_override)
VALUES ('0fc00000-0000-4000-8000-00000000000a', '0fc00000-0000-4000-8000-0000000a0c01',
  '0fc00000-0000-4000-8000-0000000001a0', 'fc-acc-cad', 'fc-p4-late', -10, 'CAD', 'provider_iso', true,
  '2026-12-09', '{"primary":"GENERAL_MERCHANDISE"}', 'transfer');
DO $$ BEGIN
  PERFORM pg_temp.assert((pg_temp.row('s4')).plaid_pending_reconciled_at IS NULL, 'not yet reconciled');
END $$;
SET LOCAL ROLE service_role;
SELECT pg_temp.sync('[]', jsonb_build_array(pg_temp.tx('s4', -10, 'GENERAL_MERCHANDISE', p_ref => 'p4-late')));
DO $$ BEGIN
  PERFORM pg_temp.assert((pg_temp.row('s4')).transaction_kind_override = 'expense', 'posted-side decision wins');
  PERFORM pg_temp.assert((pg_temp.row('s4')).plaid_pending_reconciled_at IS NOT NULL, 'late source reconciled');
  PERFORM pg_temp.assert((pg_temp.row('p4-late')).is_removed, 'late pending tombstoned');
END $$;

-- ---------------------------------------------------------------------
-- Removed rows: soft-deleted, then not classifiable by the user
-- ---------------------------------------------------------------------
SELECT pg_temp.sync('[]', '[]', jsonb_build_array(jsonb_build_object('transaction_id', 'fc-p2')));
DO $$ BEGIN
  PERFORM pg_temp.assert((pg_temp.row('p2')).is_removed, 'removed');
  PERFORM pg_temp.assert((pg_temp.row('p2')).transaction_kind_override = 'transfer', 'removed row keeps history');
END $$;
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
DO $$
BEGIN
  BEGIN
    UPDATE public.transactions SET transaction_kind_override = 'expense' WHERE plaid_transaction_id = 'fc-p2';
    RAISE EXCEPTION 'FAIL: removed row classified';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------
-- Spec 17.7: pending on Dec 31 (counted in December), posted on Jan 2:
-- after reconciliation it counts once, in January only.
-- ---------------------------------------------------------------------
SET LOCAL ROLE service_role;
SELECT pg_temp.sync(jsonb_build_array(pg_temp.tx('nye', -88, 'TRAVEL', p_pending => true, p_date => '2026-12-31')));
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM pg_temp.assert((public.get_financial_report('2026-12-31', '2027-01-01', 'CAD')->'summary'->>'gross_expense')::numeric = 88,
    'pending counted on its own date (Dec 31)');
END $$;
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT pg_temp.sync(jsonb_build_array(pg_temp.tx('nye-posted', -88, 'TRAVEL', p_ref => 'nye', p_date => '2027-01-02')));
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"0fc00000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
DO $$ BEGIN
  PERFORM pg_temp.assert((public.get_financial_report('2026-12-31', '2027-01-01', 'CAD')->'summary'->>'gross_expense')::numeric = 0,
    'December no longer counts the superseded pending row');
  PERFORM pg_temp.assert((public.get_financial_report('2027-01-01', '2027-02-01', 'CAD')->'summary'->>'gross_expense')::numeric = 88,
    'January counts the posted successor exactly once');
END $$;
RESET ROLE;

-- Cursor advanced on every successful commit; nothing else in the item changed.
DO $$ BEGIN
  PERFORM pg_temp.assert((SELECT transactions_cursor LIKE 'fc-cursor-%' AND transactions_cursor <> 'fc-cursor-0'
    AND last_sync_status = 'succeeded' FROM public.plaid_items WHERE id = '0fc00000-0000-4000-8000-0000000001a0'),
    'cursor advanced');
END $$;

-- No predecessor link in the first provider page. A later modification adds it.
SET LOCAL ROLE service_role;
SELECT pg_temp.sync(jsonb_build_array(
  pg_temp.tx('late-p', -4, p_pending => true), pg_temp.tx('late-s', -4),
  pg_temp.tx('never-p', -7, p_pending => true), pg_temp.tx('never-s', -7)
));
RESET ROLE;
SET LOCAL ROLE authenticated;
UPDATE public.transactions SET transaction_kind_override = 'transfer'
 WHERE plaid_transaction_id IN ('fc-late-p', 'fc-late-s', 'fc-never-p');
UPDATE public.transactions SET transaction_kind_override = NULL WHERE plaid_transaction_id = 'fc-late-s';
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT pg_temp.sync('[]', jsonb_build_array(pg_temp.tx('late-s', -4, p_ref => 'late-p'),
                                           pg_temp.tx('never-s', -7, p_ref => 'never-p')));
SELECT pg_temp.assert((pg_temp.row('late-s')).transaction_kind_override IS NULL
  AND (pg_temp.row('late-s')).plaid_pending_reconciled_at IS NOT NULL, 'late reference respects explicit reset');
SELECT pg_temp.assert((pg_temp.row('never-s')).transaction_kind_override = 'transfer', 'untouched existing successor inherits');

-- Nonfinite JSON numbers cannot be encoded. PostgreSQL serializes NUMERIC NaN
-- as a JSON string. Reject it even on a legacy payload, rolling back earlier rows.
DO $$
DECLARE prior text;
BEGIN
  SELECT transactions_cursor INTO prior FROM public.plaid_items WHERE plaid_item_id = 'fc-item';
  BEGIN
    PERFORM pg_temp.sync(jsonb_build_array(pg_temp.tx('would-write', -4),
      pg_temp.tx('bad-amount', 'NaN', p_currency_mode => 'legacy')));
    RAISE EXCEPTION 'unexpected successful sync';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Invalid transaction in sync payload' THEN RAISE; END IF;
  END;
  PERFORM pg_temp.assert((pg_temp.row('would-write')).id IS NULL AND (pg_temp.row('bad-amount')).id IS NULL
    AND (SELECT transactions_cursor = prior FROM public.plaid_items WHERE plaid_item_id = 'fc-item'), 'failed batch atomic');
END $$;

SELECT pg_temp.sync(jsonb_build_array(
  pg_temp.tx('precision-yen', -0.25, p_code => 'JPY'),
  pg_temp.tx('precision-kwd', -1.235, p_code => 'KWD'),
  pg_temp.tx('token-cad', -4321, p_currency_mode => 'unofficial', p_code => 'CAD')
));
SELECT pg_temp.assert((pg_temp.row('precision-yen')).amount = -0.25
  AND (pg_temp.row('precision-kwd')).amount = -1.24, 'provider input follows stored numeric scale');
RESET ROLE;

\echo 'fc_sync: all assertions passed (rolling back)'
ROLLBACK;
