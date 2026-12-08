-- =====================================================================
-- BankOS Financial Correctness (FC.2 - FC.7)
--
-- Builds on 20261208053124_add_transaction_classification.sql, which added
-- transactions.auto_transaction_kind / transaction_kind_override and their
-- CHECK constraints. That migration is left unchanged. This forward migration
-- is safe whether or not it was already applied somewhere: it recomputes the
-- automatic classification for every row with the canonical SQL classifier.
--
-- Sections
--   1. Documentation of the existing sign and date conventions
--   2. Canonical pure functions (classification, currency, sign compatibility)
--   3. Classification triggers (automatic kind, manual override guard)
--   4. Transaction currency and provenance, historical backfill
--   5. Effective (reporting) transaction kind as generated columns
--   6. Budget currency
--   7. Manual override privilege
--   8. Atomic Plaid commit (commit_plaid_sync) with classification + currency
--   9. Authoritative financial reporting functions
--  10. Function privileges
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. Documented conventions (unchanged behaviour)
-- ---------------------------------------------------------------------
COMMENT ON COLUMN public.transactions.amount IS
'Signed amount in the transaction currency. BankOS convention: positive = inflow, negative = outflow, zero = neither. Plaid reports positive = outflow; the sync payload negates it exactly once. NUMERIC(12,2): values are rounded half away from zero to 2 decimals on write.';

COMMENT ON COLUMN public.transactions.posted_date IS
'Financial calendar date (Plaid "date"). Reporting attributes a transaction to the month containing this DATE, using half-open ranges [month_start, next_month_start). Pending rows use their own date until the posted successor replaces them.';


-- ---------------------------------------------------------------------
-- 2. Canonical pure functions
-- ---------------------------------------------------------------------

-- Normalizes a provider/account currency code. Returns NULL when the value is
-- missing or malformed; never guesses a code.
CREATE FUNCTION public.normalize_currency_code(p_code text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN upper(btrim(p_code)) ~ '^[A-Z0-9]{2,12}$' THEN upper(btrim(p_code))
  END;
$$;

COMMENT ON FUNCTION public.normalize_currency_code(text) IS
'Upper-cases and trims a currency code. Returns NULL for missing or malformed codes (no inference).';


-- The ONE automatic classification rule set (Plaid PFC v1 and v2).
-- Inputs are the stored amount (BankOS sign convention) and raw_category, the
-- stored Plaid personal_finance_category object.
CREATE FUNCTION public.classify_plaid_transaction(
  p_amount numeric,
  p_raw_category jsonb
)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH input AS (
    SELECT
      -- The value transactions.amount NUMERIC(12,2) actually stores.
      round(p_amount, 2) AS amount,
      CASE WHEN jsonb_typeof(p_raw_category -> 'primary') = 'string'
           THEN upper(btrim(p_raw_category ->> 'primary')) END AS primary_category,
      CASE WHEN jsonb_typeof(p_raw_category -> 'detailed') = 'string'
           THEN upper(btrim(p_raw_category ->> 'detailed')) END AS detailed_category,
      CASE WHEN jsonb_typeof(p_raw_category -> 'confidence_level') = 'string'
           THEN upper(btrim(p_raw_category ->> 'confidence_level')) END AS confidence_level
  )
  SELECT CASE
    -- 1. No meaningful amount. NaN must be tested before any comparison
    --    because PostgreSQL orders NaN above every number.
    WHEN amount IS NULL
      OR amount IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
      OR amount = 0
    THEN 'unknown'

    -- 2. Missing provider category.
    WHEN primary_category IS NULL OR primary_category = ''
    THEN 'unknown'

    -- 3. Credit-card payment: an INFERRED movement between the user's own
    --    accounts, only at HIGH/VERY_HIGH provider confidence, either direction.
    WHEN primary_category = 'LOAN_PAYMENTS'
     AND detailed_category = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
     AND confidence_level IN ('HIGH', 'VERY_HIGH')
    THEN 'transfer'

    -- 4. Income: positive INCOME rows (incl. INCOME_TAX_REFUND, by policy).
    WHEN primary_category = 'INCOME' AND amount > 0
    THEN 'income'

    -- 5. Ordinary spending: negative rows in purchase-type categories.
    WHEN primary_category IN (
      'BANK_FEES',
      'ENTERTAINMENT',
      'FOOD_AND_DRINK',
      'GENERAL_MERCHANDISE',
      'GENERAL_SERVICES',
      'GOVERNMENT_AND_NON_PROFIT',
      'HOME_IMPROVEMENT',
      'MEDICAL',
      'PERSONAL_CARE',
      'RENT_AND_UTILITIES',
      'TRANSPORTATION',
      'TRAVEL'
    ) AND amount < 0
    THEN 'expense'

    -- 6. Everything else (TRANSFER_IN/OUT, other LOAN_PAYMENTS,
    --    LOAN_DISBURSEMENTS, OTHER, positive purchase categories, negative
    --    INCOME, unknown values) needs a human decision.
    ELSE 'unknown'
  END
  FROM input;
$$;

COMMENT ON FUNCTION public.classify_plaid_transaction(numeric, jsonb) IS
'Canonical automatic transaction kind from stored amount + Plaid PFC (v1/v2). Deterministic. Used by the classification trigger for backfill, inserts and updates.';


-- Whether a kind is compatible with the amount direction.
-- NULL / unknown / transfer are always compatible.
CREATE FUNCTION public.transaction_kind_matches_amount(
  p_kind text,
  p_amount numeric
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_kind IS NULL OR p_kind IN ('unknown', 'transfer') THEN true
    WHEN p_amount IS NULL
      OR p_amount IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
    THEN false
    WHEN p_kind IN ('income', 'refund') THEN p_amount > 0
    WHEN p_kind = 'expense' THEN p_amount < 0
    ELSE false
  END;
$$;

COMMENT ON FUNCTION public.transaction_kind_matches_amount(text, numeric) IS
'income/refund require amount > 0, expense requires amount < 0; transfer, unknown and NULL are always compatible.';


-- ---------------------------------------------------------------------
-- 3. Classification triggers
-- ---------------------------------------------------------------------

-- Keeps auto_transaction_kind equal to classify(amount, raw_category) on EVERY
-- insert and update, whoever the writer is (new or old application code,
-- the atomic Plaid commit, or a manual SQL fix). Invariant I7.
CREATE FUNCTION public.transactions_apply_auto_kind()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  NEW.auto_transaction_kind :=
    public.classify_plaid_transaction(NEW.amount, NEW.raw_category);
  RETURN NEW;
END;
$$;

CREATE TRIGGER transactions_apply_auto_kind
BEFORE INSERT OR UPDATE ON public.transactions
FOR EACH ROW
EXECUTE FUNCTION public.transactions_apply_auto_kind();


-- The user-facing write boundary for manual overrides. Untrusted roles may not
-- classify a removed transaction or choose a kind that contradicts the amount
-- direction. The trusted atomic Plaid commit is exempt so that a provider
-- change can never fail because of a user decision: an existing override is
-- preserved and its conflict is exposed by transaction_kind_conflict.
CREATE FUNCTION public.transactions_guard_kind_override()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NEW.transaction_kind_override IS NOT DISTINCT FROM OLD.transaction_kind_override THEN
    RETURN NEW;
  END IF;

  IF current_user IN ('postgres', 'service_role', 'supabase_admin') THEN
    RETURN NEW;
  END IF;

  IF OLD.is_removed OR NEW.is_removed THEN
    RAISE EXCEPTION 'Cannot classify a removed transaction'
      USING ERRCODE = '55000';
  END IF;

  IF NOT public.transaction_kind_matches_amount(NEW.transaction_kind_override, NEW.amount) THEN
    RAISE EXCEPTION 'Transaction kind does not match the amount direction'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER transactions_guard_kind_override
BEFORE UPDATE OF transaction_kind_override ON public.transactions
FOR EACH ROW
EXECUTE FUNCTION public.transactions_guard_kind_override();


-- ---------------------------------------------------------------------
-- 4. Transaction currency and provenance
-- ---------------------------------------------------------------------
--   provider_iso         Plaid iso_currency_code on the transaction
--   provider_unofficial  Plaid unofficial_currency_code on the transaction
--   account_inferred     no transaction-level value; inferred from accounts.currency
--   unknown              no trustworthy value
ALTER TABLE public.transactions
  ADD COLUMN currency text,
  ADD COLUMN currency_source text NOT NULL DEFAULT 'unknown';

-- Historical rows never stored a transaction currency. Account currency is an
-- INFERENCE and is labelled as such. Rows whose account currency is malformed
-- stay unknown. This statement changes only currency/currency_source (the
-- classification trigger also refreshes auto_transaction_kind).
UPDATE public.transactions AS t
   SET currency = public.normalize_currency_code(a.currency),
       currency_source = 'account_inferred'
  FROM public.accounts AS a
 WHERE a.id = t.account_id
   AND t.currency IS NULL
   AND public.normalize_currency_code(a.currency) IS NOT NULL;

ALTER TABLE public.transactions
  ADD CONSTRAINT transactions_currency_source_check CHECK (
    currency_source IN ('provider_iso', 'provider_unofficial', 'account_inferred', 'unknown')
  ),
  ADD CONSTRAINT transactions_currency_provenance_check CHECK (
    (currency IS NULL) = (currency_source = 'unknown')
  ),
  ADD CONSTRAINT transactions_currency_format_check CHECK (
    currency IS NULL OR currency ~ '^[A-Z0-9]{2,12}$'
  );

COMMENT ON COLUMN public.transactions.currency IS
'Currency of amount (ISO 4217 or Plaid unofficial code). NULL = unknown. See currency_source for provenance.';
COMMENT ON COLUMN public.transactions.currency_source IS
'provider_iso | provider_unofficial | account_inferred (historical/legacy inference from accounts.currency) | unknown.';

-- Historical classification backfill with the canonical classifier (rows not
-- touched by the currency backfill above). Only auto_transaction_kind changes.
UPDATE public.transactions
   SET auto_transaction_kind = public.classify_plaid_transaction(amount, raw_category)
 WHERE auto_transaction_kind IS DISTINCT FROM public.classify_plaid_transaction(amount, raw_category);


-- ---------------------------------------------------------------------
-- 5. Effective (reporting) transaction kind
-- ---------------------------------------------------------------------
-- effective kind     = COALESCE(transaction_kind_override, auto_transaction_kind)
-- conflict           = the effective kind contradicts the amount direction
-- transaction_kind   = the kind reports use; a conflicting row is reported as
--                      'unknown' (disclosed for review), never as income/spending.
-- Generated columns are recomputed by PostgreSQL after BEFORE triggers on every
-- insert/update, so they always describe the currently stored row.
-- If transaction_kind_matches_amount() ever changes, rewrite the rows
-- (e.g. UPDATE public.transactions SET amount = amount) to refresh them.
ALTER TABLE public.transactions
  ADD COLUMN transaction_kind text GENERATED ALWAYS AS (
    CASE
      WHEN public.transaction_kind_matches_amount(
             COALESCE(transaction_kind_override, auto_transaction_kind), amount)
      THEN COALESCE(transaction_kind_override, auto_transaction_kind)
      ELSE 'unknown'
    END
  ) STORED,
  ADD COLUMN transaction_kind_conflict boolean GENERATED ALWAYS AS (
    NOT public.transaction_kind_matches_amount(
      COALESCE(transaction_kind_override, auto_transaction_kind), amount)
  ) STORED;

COMMENT ON COLUMN public.transactions.auto_transaction_kind IS
'Automatic kind from classify_plaid_transaction(amount, raw_category). Maintained by trigger; never written by users.';
COMMENT ON COLUMN public.transactions.transaction_kind_override IS
'User decision (NULL = use automatic). Survives provider modifications and is carried once from a pending row to its posted successor.';
COMMENT ON COLUMN public.transactions.transaction_kind IS
'Reporting kind: COALESCE(override, auto), or unknown when that kind conflicts with the amount sign.';
COMMENT ON COLUMN public.transactions.transaction_kind_conflict IS
'True when the effective kind contradicts the amount direction (needs review).';


-- ---------------------------------------------------------------------
-- 6. Budget currency
-- ---------------------------------------------------------------------
-- Existing budgets were displayed and edited as CAD, so the default keeps them
-- CAD. Older application versions that omit currency also keep writing CAD.
ALTER TABLE public.budgets
  ADD COLUMN currency text NOT NULL DEFAULT 'CAD';

ALTER TABLE public.budgets
  ADD CONSTRAINT budgets_currency_check CHECK (currency IN ('CAD', 'USD', 'JPY')),
  ADD CONSTRAINT budgets_amount_minor_units_check CHECK (
    currency <> 'JPY' OR amount = trunc(amount)
  );

-- One budget per user, category, month AND currency.
ALTER TABLE public.budgets
  DROP CONSTRAINT budgets_user_category_month_unique;
ALTER TABLE public.budgets
  ADD CONSTRAINT budgets_user_category_month_currency_unique
  UNIQUE (user_id, category_id, month, currency);

COMMENT ON COLUMN public.budgets.currency IS
'Budget currency (CAD, USD or JPY). Spending is compared only with transactions in this currency.';


-- ---------------------------------------------------------------------
-- 7. Manual override privilege
-- ---------------------------------------------------------------------
-- authenticated keeps column-level UPDATE on category_id/category_source and
-- gains transaction_kind_override only. RLS (transactions_update_own) limits
-- the rows; the guard trigger limits the values.
GRANT UPDATE (transaction_kind_override) ON TABLE public.transactions TO authenticated;


-- ---------------------------------------------------------------------
-- 8. Atomic Plaid commit
-- ---------------------------------------------------------------------
-- Same signature, ACL, SECURITY INVOKER, search_path, lease/fencing/cursor/
-- status checks, identity/ownership validation, manual-category preservation,
-- soft deletion and pending->posted reconciliation as 20261128145051.
-- Added:
--   * transaction currency + provenance (FC.4). Payloads from older
--     application versions (no currency keys) infer the account currency on
--     insert and keep the stored currency on update.
--   * transaction_kind_override is never written by provider data, except the
--     one-shot pending->posted carry (only when the posted row has none).
--   * auto_transaction_kind is maintained by trigger in the same statement.
CREATE OR REPLACE FUNCTION public.commit_plaid_sync(
  p_user_id uuid,
  p_item_id uuid,
  p_lease_token uuid,
  p_expected_cursor text,
  p_next_cursor text,
  p_added jsonb,
  p_modified jsonb,
  p_removed jsonb
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cursor text;
  v_token uuid;
  v_expiry timestamptz;
  v_item_status text;
  v_tx jsonb;
  v_removed jsonb;
  v_account_id uuid;
  v_account_currency text;
  v_category_id uuid;
  v_transaction_id uuid;
  v_updated_count bigint;
  v_reference text;
  v_keys text[];
  v_currency_provided boolean;
  v_iso_currency text;
  v_unofficial_currency text;
  v_currency text;
  v_currency_source text;
  v_existing public.transactions%ROWTYPE;
  v_pending public.transactions%ROWTYPE;
  v_posted public.transactions%ROWTYPE;
  v_new_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  IF p_user_id IS NULL OR p_item_id IS NULL OR p_lease_token IS NULL THEN
    RAISE EXCEPTION 'Missing sync identity or lease token';
  END IF;

  IF p_next_cursor IS NULL THEN
    RAISE EXCEPTION 'Final sync cursor must not be null';
  END IF;

  IF p_added IS NULL OR jsonb_typeof(p_added) <> 'array'
     OR p_modified IS NULL OR jsonb_typeof(p_modified) <> 'array'
     OR p_removed IS NULL OR jsonb_typeof(p_removed) <> 'array'
  THEN
    RAISE EXCEPTION 'Invalid sync payload: expected JSON arrays';
  END IF;

  -- The row lock serializes this commit with competing lease acquisition.
  SELECT i.transactions_cursor,
         i.sync_lock_token,
         i.sync_lock_expires_at,
         i.status
    INTO v_cursor, v_token, v_expiry, v_item_status
    FROM public.plaid_items AS i
   WHERE i.id = p_item_id
     AND i.user_id = p_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Plaid Item not found';
  END IF;

  IF v_token IS DISTINCT FROM p_lease_token
     OR v_expiry IS NULL
     OR v_expiry <= clock_timestamp()
  THEN
    RAISE EXCEPTION 'Sync lease is no longer valid';
  END IF;

  -- Plaid cursors are opaque tokens, not ordered numbers.
  IF v_cursor IS DISTINCT FROM p_expected_cursor THEN
    RAISE EXCEPTION 'Sync cursor changed';
  END IF;

  -- A revoked Item must not be reactivated by a concurrent sync commit.
  IF v_item_status = 'revoked' THEN
    RAISE EXCEPTION 'Cannot sync a revoked Plaid Item';
  END IF;

  -- Bound reconciliation to touched provider IDs, incoming references, and the
  -- persisted references of touched successors (including old-client payloads).
  SELECT COALESCE(array_agg(DISTINCT k), ARRAY[]::text[]) INTO v_keys
  FROM (
    SELECT e->>'transaction_id' AS k
      FROM jsonb_array_elements(p_added || p_modified || p_removed) e
    UNION ALL
    SELECT e->>'pending_transaction_id'
      FROM jsonb_array_elements(p_added || p_modified) e
    UNION ALL
    SELECT t.plaid_pending_transaction_id FROM public.transactions t
     WHERE t.plaid_item_id = p_item_id AND t.user_id = p_user_id
       AND t.plaid_transaction_id IN (
         SELECT e->>'transaction_id'
         FROM jsonb_array_elements(p_added || p_modified || p_removed) e)
  ) keys WHERE k IS NOT NULL;

  -- The Item lock serializes provider writes. Lock existing affected rows in
  -- UUID order BEFORE reading metadata, including successors of replayed IDs.
  -- This also serializes with concurrent user classification edits.
  PERFORM t.id FROM public.transactions t
   WHERE t.user_id = p_user_id AND t.plaid_item_id = p_item_id
     AND (t.plaid_transaction_id = ANY(v_keys)
          OR t.plaid_pending_transaction_id = ANY(v_keys))
   ORDER BY t.id FOR UPDATE;

  -- Process both added and modified using the same replay-safe rules.
  -- p_added || p_modified preserves added-before-modified ordering.
  FOR v_tx IN
    SELECT e.value
      FROM jsonb_array_elements(p_added || p_modified) AS e(value)
  LOOP
    IF jsonb_typeof(v_tx) IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_tx->'transaction_id') IS DISTINCT FROM 'string'
       OR COALESCE(v_tx->>'transaction_id', '') !~ '[^[:space:]]'
       OR NULLIF(btrim(v_tx->>'account_id'), '') IS NULL
       OR jsonb_typeof(v_tx->'amount') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_tx->'pending') IS DISTINCT FROM 'boolean'
       OR NULLIF(btrim(v_tx->>'posted_date'), '') IS NULL
       OR COALESCE(v_tx->>'category_kind', '') NOT IN ('income', 'expense')
       OR NULLIF(btrim(v_tx->>'category_name'), '') IS NULL
    THEN
      RAISE EXCEPTION 'Invalid transaction in sync payload';
    END IF;

    v_reference := v_tx->>'pending_transaction_id';
    IF v_reference IS NOT NULL AND (
      jsonb_typeof(v_tx->'pending_transaction_id') IS DISTINCT FROM 'string'
      OR v_reference !~ '[^[:space:]]'
      OR v_reference = v_tx->>'transaction_id'
      OR (v_tx->>'pending')::boolean
    ) THEN
      RAISE EXCEPTION 'Invalid pending transaction reference';
    END IF;

    SELECT a.id, a.currency
      INTO v_account_id, v_account_currency
      FROM public.accounts AS a
     WHERE a.plaid_account_id = v_tx->>'account_id'
       AND a.plaid_item_id = p_item_id
       AND a.user_id = p_user_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Plaid account not found for synced transaction';
    END IF;

    SELECT * INTO v_existing FROM public.transactions t
     WHERE t.plaid_transaction_id = v_tx->>'transaction_id';
    IF FOUND THEN
      IF v_existing.user_id <> p_user_id
         OR v_existing.plaid_item_id IS DISTINCT FROM p_item_id
         OR v_existing.account_id <> v_account_id THEN
        RAISE EXCEPTION 'Conflicting transaction identity';
      END IF;
      IF v_existing.plaid_pending_transaction_id IS NOT NULL AND (
        (v_reference IS NOT NULL AND v_reference <> v_existing.plaid_pending_transaction_id)
        OR (v_tx->>'pending')::boolean
      ) THEN
        RAISE EXCEPTION 'Conflicting pending transaction reference';
      END IF;
    END IF;

    -- Transaction currency (FC.4). A malformed or missing provider code is
    -- stored as unknown; it never blocks the sync and is never guessed.
    v_currency_provided := v_tx ? 'iso_currency_code' OR v_tx ? 'unofficial_currency_code';
    IF v_currency_provided THEN
      v_iso_currency := CASE
        WHEN jsonb_typeof(v_tx->'iso_currency_code') = 'string'
        THEN upper(btrim(v_tx->>'iso_currency_code'))
      END;
      v_unofficial_currency := CASE
        WHEN jsonb_typeof(v_tx->'unofficial_currency_code') = 'string'
        THEN public.normalize_currency_code(v_tx->>'unofficial_currency_code')
      END;

      IF v_iso_currency ~ '^[A-Z]{3}$' THEN
        v_currency := v_iso_currency;
        v_currency_source := 'provider_iso';
      ELSIF v_unofficial_currency IS NOT NULL THEN
        v_currency := v_unofficial_currency;
        v_currency_source := 'provider_unofficial';
      ELSE
        v_currency := NULL;
        v_currency_source := 'unknown';
      END IF;
    ELSE
      -- Older application payload: the same labelled inference as the
      -- historical backfill.
      v_currency := public.normalize_currency_code(v_account_currency);
      v_currency_source := CASE WHEN v_currency IS NULL THEN 'unknown' ELSE 'account_inferred' END;
    END IF;

    -- Category creation participates in the same transaction as the transaction row.
    INSERT INTO public.categories (user_id, kind, name)
    VALUES (
      p_user_id,
      v_tx->>'category_kind',
      btrim(v_tx->>'category_name')
    )
    ON CONFLICT (user_id, kind, name)
    DO UPDATE SET name = EXCLUDED.name
    RETURNING id INTO v_category_id;

    -- auto_transaction_kind is computed by the transactions_apply_auto_kind
    -- trigger from the stored amount/raw_category in this same statement.
    INSERT INTO public.transactions AS t (
      user_id,
      account_id,
      category_id,
      category_source,
      amount,
      currency,
      currency_source,
      merchant,
      plaid_transaction_id,
      plaid_pending_transaction_id,
      plaid_item_id,
      pending,
      posted_date,
      posted_datetime,
      authorized_date,
      authorized_datetime,
      payment_channel,
      raw_category,
      plaid_account_id,
      name,
      location,
      is_removed
    )
    VALUES (
      p_user_id,
      v_account_id,
      v_category_id,
      'auto',
      (v_tx->>'amount')::numeric,
      v_currency,
      v_currency_source,
      v_tx->>'merchant',
      v_tx->>'transaction_id',
      v_reference,
      p_item_id,
      (v_tx->>'pending')::boolean,
      (v_tx->>'posted_date')::date,
      NULLIF(v_tx->>'posted_datetime', '')::timestamptz,
      NULLIF(v_tx->>'authorized_date', '')::date,
      NULLIF(v_tx->>'authorized_datetime', '')::timestamptz,
      v_tx->>'payment_channel',
      NULLIF(v_tx->'raw_category', 'null'::jsonb),
      v_tx->>'account_id',
      v_tx->>'name',
      NULLIF(v_tx->'location', 'null'::jsonb),
      false
    )
    ON CONFLICT (plaid_item_id, plaid_transaction_id)
    DO UPDATE SET
      plaid_pending_transaction_id = COALESCE(t.plaid_pending_transaction_id, EXCLUDED.plaid_pending_transaction_id),
      account_id = EXCLUDED.account_id,
      amount = EXCLUDED.amount,
      currency = CASE WHEN v_currency_provided THEN EXCLUDED.currency ELSE t.currency END,
      currency_source = CASE WHEN v_currency_provided THEN EXCLUDED.currency_source ELSE t.currency_source END,
      merchant = EXCLUDED.merchant,
      pending = EXCLUDED.pending,
      posted_date = EXCLUDED.posted_date,
      posted_datetime = EXCLUDED.posted_datetime,
      authorized_date = EXCLUDED.authorized_date,
      authorized_datetime = EXCLUDED.authorized_datetime,
      payment_channel = EXCLUDED.payment_channel,
      raw_category = EXCLUDED.raw_category,
      plaid_account_id = EXCLUDED.plaid_account_id,
      name = EXCLUDED.name,
      location = EXCLUDED.location,
      is_removed = false,
      category_id = CASE
        WHEN t.category_source = 'manual' THEN t.category_id
        ELSE EXCLUDED.category_id
      END,
      category_source = CASE
        WHEN t.category_source = 'manual' THEN 'manual'
        ELSE 'auto'
      END
      -- transaction_kind_override is deliberately absent: user decisions
      -- survive provider modifications (a sign change is exposed by
      -- transaction_kind_conflict instead of failing this commit).
    RETURNING id INTO v_transaction_id;

    IF v_transaction_id IS NULL THEN
      RAISE EXCEPTION 'Failed to persist synced transaction';
    END IF;
    IF v_existing.id IS NULL THEN
      v_new_ids := array_append(v_new_ids, v_transaction_id);
    END IF;
  END LOOP;

  -- Removed Plaid transactions become soft-deleted, exactly as in the existing app.
  FOR v_removed IN
    SELECT e.value
      FROM jsonb_array_elements(p_removed) AS e(value)
  LOOP
    IF jsonb_typeof(v_removed) IS DISTINCT FROM 'object'
       OR NULLIF(btrim(v_removed->>'transaction_id'), '') IS NULL
    THEN
      RAISE EXCEPTION 'Invalid removed transaction in sync payload';
    END IF;

    UPDATE public.transactions AS t
       SET is_removed = true
     WHERE t.user_id = p_user_id
       AND t.plaid_item_id = p_item_id
       AND t.plaid_transaction_id = v_removed->>'transaction_id';
    -- Zero matching rows can be valid for an already-removed/unknown provider ID.
  END LOOP;

  -- Reconcile after all changes, independent of added/modified/removed order.
  -- Multiple successors (even removed ones) reject the batch; never pick a
  -- winner or suppress independent posted transactions. Missing sources wait.
  FOR v_posted IN
    SELECT t.* FROM public.transactions t
     WHERE t.user_id = p_user_id AND t.plaid_item_id = p_item_id
       AND t.plaid_pending_transaction_id = ANY(v_keys)
     ORDER BY t.id
  LOOP
    IF (SELECT count(*) FROM public.transactions t
         WHERE t.plaid_item_id = p_item_id
           AND t.plaid_pending_transaction_id = v_posted.plaid_pending_transaction_id) > 1 THEN
      RAISE EXCEPTION 'Ambiguous pending transaction successors';
    END IF;

    -- Global provider-ID uniqueness lets us diagnose a known invalid scope.
    -- Never lock or mutate another Item's source; valid sources are prelocked.
    SELECT * INTO v_pending FROM public.transactions t
     WHERE t.plaid_transaction_id = v_posted.plaid_pending_transaction_id;
    IF NOT FOUND THEN CONTINUE; END IF;
    IF v_pending.user_id <> p_user_id
       OR v_pending.plaid_item_id IS DISTINCT FROM p_item_id
       OR v_pending.account_id <> v_posted.account_id
       OR NOT v_pending.pending OR v_posted.pending THEN
      RAISE EXCEPTION 'Invalid pending transaction relationship scope or state';
    END IF;

    IF v_posted.plaid_pending_reconciled_at IS NULL THEN
      -- Lock and validate a transferred category; NULL manual is intentional.
      IF v_posted.category_source <> 'manual' AND v_pending.category_source = 'manual'
         AND v_pending.category_id IS NOT NULL THEN
        PERFORM c.id FROM public.categories c
         WHERE c.id = v_pending.category_id AND c.user_id = p_user_id
         FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Invalid pending manual category owner'; END IF;
      END IF;
      UPDATE public.transactions t SET
        category_id = CASE WHEN t.category_source <> 'manual' AND v_pending.category_source = 'manual'
                           THEN v_pending.category_id ELSE t.category_id END,
        category_source = CASE WHEN v_pending.category_source = 'manual' THEN 'manual' ELSE t.category_source END,
        -- One-shot kind carry. A posted-side decision always wins; the
        -- reconciled_at marker prevents a replay from restoring an old value.
        transaction_kind_override = CASE
          WHEN t.transaction_kind_override IS NULL THEN v_pending.transaction_kind_override
          ELSE t.transaction_kind_override
        END,
        -- Only a newly inserted successor has a provably uninitialized note.
        -- Existing NULL/empty notes may have been intentionally cleared. Never
        -- overwrite those, and never copy again after the one-shot marker.
        note = CASE WHEN t.id = ANY(v_new_ids) AND t.note IS NULL
                    THEN v_pending.note ELSE t.note END,
        plaid_pending_reconciled_at = clock_timestamp()
       WHERE t.id = v_posted.id AND t.user_id = p_user_id
         AND t.plaid_item_id = p_item_id AND t.account_id = v_pending.account_id;
    END IF;

    -- The immutable reference remains a tombstone even if the successor was
    -- removed. Generic soft deletion alone is NOT a supersession signal.
    UPDATE public.transactions t SET is_removed = true
     WHERE t.id = v_pending.id AND t.user_id = p_user_id
       AND t.plaid_item_id = p_item_id AND t.account_id = v_posted.account_id
       AND t.pending AND NOT t.is_removed;
  END LOOP;

  -- Advance the cursor ONLY after every transaction change succeeded.
  UPDATE public.plaid_items AS i
     SET transactions_cursor = p_next_cursor,
         status = 'active',
         last_sync_status = 'succeeded',
         last_sync_error = NULL,
         last_sync_at = clock_timestamp(),
         updated_at = clock_timestamp()
   WHERE i.id = p_item_id
     AND i.user_id = p_user_id
     AND i.sync_lock_token = p_lease_token;

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;
  IF v_updated_count <> 1 THEN
    RAISE EXCEPTION 'Unable to advance synced cursor';
  END IF;
END;
$$;


-- ---------------------------------------------------------------------
-- 9. Authoritative financial reporting (FC.6)
-- ---------------------------------------------------------------------
-- Every money aggregate is computed here, in PostgreSQL NUMERIC, over the
-- complete row set (no PostgREST row limit applies inside SQL), for the
-- authenticated user only (auth.uid() plus RLS), in ONE reporting currency.
--
-- Definitions for [p_start, p_end) and currency p_currency:
--   income         SUM(amount)  kind = income,  amount > 0
--   gross_expense  SUM(-amount) kind = expense, amount < 0
--   refunds        SUM(amount)  kind = refund,  amount > 0
--   net_spending   gross_expense - refunds (may be negative)
--   income_minus_spending = income - net_spending
--   transfers      excluded from the above; reported separately
--   unknown        excluded from the above; inflow/outflow/count disclosed
--   zero amounts   contribute to nothing
--   removed rows   excluded everywhere
--   pending rows   included (provisional), counted for disclosure

CREATE FUNCTION public.validate_reporting_scope(
  p_start date,
  p_end date,
  p_currency text
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Financial reports require an authenticated user'
      USING ERRCODE = '42501';
  END IF;
  IF p_currency IS NULL OR p_currency NOT IN ('CAD', 'USD', 'JPY') THEN
    RAISE EXCEPTION 'Unsupported reporting currency'
      USING ERRCODE = '22023';
  END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_end <= p_start OR p_end - p_start > 366 THEN
    RAISE EXCEPTION 'Invalid reporting date range'
      USING ERRCODE = '22023';
  END IF;
END;
$$;


-- Per-category spending shared by the financial report and budgets.
--   bucket = 'category'           expense rows by category, plus refunds
--                                 assigned to an EXPENSE category
--   bucket = 'uncategorized'      expense rows without a category
--   bucket = 'unallocated_refund' refunds without an expense category
CREATE FUNCTION public.financial_category_totals(
  p_start date,
  p_end date,
  p_currency text
)
RETURNS TABLE (
  category_id uuid,
  category_name text,
  bucket text,
  gross_expense numeric,
  refunds numeric,
  net_spending numeric,
  expense_count bigint,
  refund_count bigint,
  pending_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
  PERFORM public.validate_reporting_scope(p_start, p_end, p_currency);

  RETURN QUERY
  WITH scoped AS (
    SELECT t.amount AS amt,
           t.transaction_kind AS kind,
           t.pending AS is_pending,
           t.category_id AS tx_category_id,
           c.name AS c_name,
           c.kind AS c_kind
      FROM public.transactions AS t
      LEFT JOIN public.categories AS c
        ON c.id = t.category_id AND c.user_id = t.user_id
     WHERE t.user_id = auth.uid()
       AND NOT t.is_removed
       AND t.posted_date >= p_start
       AND t.posted_date < p_end
       AND t.currency = p_currency
       AND ((t.transaction_kind = 'expense' AND t.amount < 0)
         OR (t.transaction_kind = 'refund' AND t.amount > 0))
  ), bucketed AS (
    SELECT s.*,
           CASE
             WHEN s.kind = 'expense' AND s.tx_category_id IS NULL THEN 'uncategorized'
             WHEN s.kind = 'refund'
              AND (s.tx_category_id IS NULL OR s.c_kind IS DISTINCT FROM 'expense')
             THEN 'unallocated_refund'
             ELSE 'category'
           END AS b
      FROM scoped AS s
  )
  SELECT CASE WHEN x.b = 'category' THEN x.tx_category_id END,
         CASE WHEN x.b = 'category' THEN x.c_name END,
         x.b,
         COALESCE(SUM(-x.amt) FILTER (WHERE x.kind = 'expense'), 0),
         COALESCE(SUM(x.amt) FILTER (WHERE x.kind = 'refund'), 0),
         COALESCE(SUM(-x.amt) FILTER (WHERE x.kind = 'expense'), 0)
           - COALESCE(SUM(x.amt) FILTER (WHERE x.kind = 'refund'), 0),
         COUNT(*) FILTER (WHERE x.kind = 'expense'),
         COUNT(*) FILTER (WHERE x.kind = 'refund'),
         COUNT(*) FILTER (WHERE x.is_pending)
    FROM bucketed AS x
   GROUP BY 1, 2, 3;
END;
$$;


-- Period report for the Dashboard and the Transactions page. All parts are
-- read inside one STABLE function, i.e. from one database snapshot.
CREATE FUNCTION public.get_financial_report(
  p_start date,
  p_end date,
  p_currency text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_summary jsonb;
  v_out_of_scope jsonb;
  v_categories jsonb;
BEGIN
  PERFORM public.validate_reporting_scope(p_start, p_end, p_currency);

  WITH scoped AS (
    SELECT t.amount, t.transaction_kind, t.transaction_kind_conflict,
           t.transaction_kind_override, t.pending
      FROM public.transactions AS t
     WHERE t.user_id = auth.uid()
       AND NOT t.is_removed
       AND t.posted_date >= p_start
       AND t.posted_date < p_end
       AND t.currency = p_currency
  ), totals AS (
    SELECT
      COALESCE(SUM(amount) FILTER (WHERE transaction_kind = 'income' AND amount > 0), 0) AS income,
      COALESCE(SUM(-amount) FILTER (WHERE transaction_kind = 'expense' AND amount < 0), 0) AS gross_expense,
      COALESCE(SUM(amount) FILTER (WHERE transaction_kind = 'refund' AND amount > 0), 0) AS refunds,
      COUNT(*) FILTER (WHERE transaction_kind = 'income' AND amount > 0) AS income_count,
      COUNT(*) FILTER (WHERE transaction_kind = 'expense' AND amount < 0) AS expense_count,
      COUNT(*) FILTER (WHERE transaction_kind = 'refund' AND amount > 0) AS refund_count,
      COUNT(*) FILTER (WHERE pending AND amount <> 0
                         AND transaction_kind IN ('income', 'expense', 'refund')) AS pending_count,
      COALESCE(SUM(amount) FILTER (WHERE transaction_kind = 'transfer' AND amount > 0), 0) AS transfer_inflow,
      COALESCE(SUM(-amount) FILTER (WHERE transaction_kind = 'transfer' AND amount < 0), 0) AS transfer_outflow,
      COUNT(*) FILTER (WHERE transaction_kind = 'transfer' AND amount <> 0) AS transfer_count,
      COALESCE(SUM(amount) FILTER (WHERE transaction_kind = 'transfer' AND amount > 0
                                     AND transaction_kind_override IS NULL), 0) AS inferred_transfer_inflow,
      COALESCE(SUM(-amount) FILTER (WHERE transaction_kind = 'transfer' AND amount < 0
                                      AND transaction_kind_override IS NULL), 0) AS inferred_transfer_outflow,
      COUNT(*) FILTER (WHERE transaction_kind = 'transfer' AND amount <> 0
                         AND transaction_kind_override IS NULL) AS inferred_transfer_count,
      COALESCE(SUM(amount) FILTER (WHERE transaction_kind = 'unknown' AND amount > 0), 0) AS unclassified_inflow,
      COALESCE(SUM(-amount) FILTER (WHERE transaction_kind = 'unknown' AND amount < 0), 0) AS unclassified_outflow,
      COUNT(*) FILTER (WHERE transaction_kind = 'unknown' AND amount <> 0) AS unclassified_count,
      COUNT(*) FILTER (WHERE transaction_kind_conflict) AS conflict_count,
      COALESCE(SUM(amount), 0) AS net_cash_flow,
      COUNT(*) AS transaction_count
    FROM scoped
  )
  SELECT jsonb_build_object(
           'income', income,
           'gross_expense', gross_expense,
           'refunds', refunds,
           'net_spending', gross_expense - refunds,
           'income_minus_spending', income - (gross_expense - refunds),
           'income_count', income_count,
           'expense_count', expense_count,
           'refund_count', refund_count,
           'pending_count', pending_count,
           'transfer_count', transfer_count,
           'transfer_inflow', transfer_inflow,
           'transfer_outflow', transfer_outflow,
           'inferred_transfer_count', inferred_transfer_count,
           'inferred_transfer_inflow', inferred_transfer_inflow,
           'inferred_transfer_outflow', inferred_transfer_outflow,
           'unclassified_count', unclassified_count,
           'unclassified_inflow', unclassified_inflow,
           'unclassified_outflow', unclassified_outflow,
           'conflict_count', conflict_count,
           'net_cash_flow', net_cash_flow,
           'transaction_count', transaction_count
         )
    INTO v_summary
    FROM totals;

  -- Rows outside the reporting currency are never added; they are counted
  -- per currency so the UI can disclose them (NULL currency = unknown).
  SELECT COALESCE(jsonb_agg(jsonb_build_object('currency', o.currency, 'count', o.n)
                            ORDER BY o.currency NULLS LAST), '[]'::jsonb)
    INTO v_out_of_scope
    FROM (
      SELECT t.currency, COUNT(*) AS n
        FROM public.transactions AS t
       WHERE t.user_id = auth.uid()
         AND NOT t.is_removed
         AND t.posted_date >= p_start
         AND t.posted_date < p_end
         AND t.currency IS DISTINCT FROM p_currency
         AND t.amount <> 0
       GROUP BY t.currency
    ) AS o;

  -- Category shares use positive GROSS category spending as the basis.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'category_id', ct.category_id,
           'category_name', ct.category_name,
           'bucket', ct.bucket,
           'gross_expense', ct.gross_expense,
           'refunds', ct.refunds,
           'net_spending', ct.net_spending,
           'expense_count', ct.expense_count,
           'refund_count', ct.refund_count,
           'share_of_gross_percent', CASE
             WHEN ct.total_gross > 0
             THEN round(100 * ct.gross_expense / ct.total_gross, 1)
           END
         ) ORDER BY ct.gross_expense DESC, ct.category_name NULLS LAST), '[]'::jsonb)
    INTO v_categories
    FROM (
      -- The window total is computed before aggregation (an aggregate's
      -- argument cannot contain a window function).
      SELECT f.*, SUM(f.gross_expense) OVER () AS total_gross
        FROM public.financial_category_totals(p_start, p_end, p_currency) AS f
    ) AS ct;

  RETURN jsonb_build_object(
    'currency', p_currency,
    'start_date', p_start,
    'end_date', p_end,
    'summary', v_summary,
    'out_of_scope', v_out_of_scope,
    'categories', v_categories
  );
END;
$$;


-- Budgets for one month in one currency, with exact NUMERIC usage.
--   spent          = category net spending in the budget currency
--   remaining      = amount - spent (negative when over budget)
--   percent_used   = floor(spent * 100 / amount)  (exact; may be < 0 or > 100)
--   is_over_budget = spent > amount
CREATE FUNCTION public.get_budget_report(
  p_month date,
  p_currency text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_end date;
  v_budgets jsonb;
  v_other jsonb;
BEGIN
  IF p_month IS NULL OR p_month <> date_trunc('month', p_month)::date THEN
    RAISE EXCEPTION 'Budget month must be the first day of a month'
      USING ERRCODE = '22023';
  END IF;
  v_end := (p_month + interval '1 month')::date;
  PERFORM public.validate_reporting_scope(p_month, v_end, p_currency);

  SELECT COALESCE(jsonb_agg(r.budget ORDER BY r.sort_name, r.budget_id), '[]'::jsonb)
    INTO v_budgets
    FROM (
      SELECT b.id AS budget_id,
             lower(c.name) AS sort_name,
             jsonb_build_object(
               'id', b.id,
               'month', b.month,
               'currency', b.currency,
               'amount', b.amount,
               'category_id', c.id,
               'category_name', c.name,
               'category_kind', c.kind,
               'spent', COALESCE(ct.net_spending, 0),
               'gross_expense', COALESCE(ct.gross_expense, 0),
               'refunds', COALESCE(ct.refunds, 0),
               'remaining', b.amount - COALESCE(ct.net_spending, 0),
               'percent_used', floor(COALESCE(ct.net_spending, 0) * 100 / b.amount),
               'is_over_budget', COALESCE(ct.net_spending, 0) > b.amount,
               'pending_count', COALESCE(ct.pending_count, 0),
               'unclassified_count', u.unclassified_count,
               'unclassified_outflow', u.unclassified_outflow
             ) AS budget
        FROM public.budgets AS b
        JOIN public.categories AS c
          ON c.id = b.category_id AND c.user_id = b.user_id
        LEFT JOIN public.financial_category_totals(p_month, v_end, p_currency) AS ct
          ON ct.bucket = 'category' AND ct.category_id = b.category_id
        CROSS JOIN LATERAL (
          SELECT COUNT(*) AS unclassified_count,
                 COALESCE(SUM(-t.amount) FILTER (WHERE t.amount < 0), 0) AS unclassified_outflow
            FROM public.transactions AS t
           WHERE t.user_id = auth.uid()
             AND NOT t.is_removed
             AND t.posted_date >= p_month
             AND t.posted_date < v_end
             AND t.currency = p_currency
             AND t.category_id = b.category_id
             AND t.transaction_kind = 'unknown'
             AND t.amount <> 0
        ) AS u
       WHERE b.user_id = auth.uid()
         AND b.month = p_month
         AND b.currency = p_currency
    ) AS r;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('currency', o.currency, 'count', o.n)
                            ORDER BY o.currency), '[]'::jsonb)
    INTO v_other
    FROM (
      SELECT b.currency, COUNT(*) AS n
        FROM public.budgets AS b
       WHERE b.user_id = auth.uid()
         AND b.month = p_month
         AND b.currency <> p_currency
       GROUP BY b.currency
    ) AS o;

  RETURN jsonb_build_object(
    'month', p_month,
    'currency', p_currency,
    'budgets', v_budgets,
    'other_currency_budgets', v_other
  );
END;
$$;

COMMENT ON FUNCTION public.get_financial_report(date, date, text) IS
'Authoritative period report (income, gross expense, refunds, net spending, transfers, unclassified, out-of-scope currencies, categories) for auth.uid() in one reporting currency.';
COMMENT ON FUNCTION public.get_budget_report(date, text) IS
'Budget usage for auth.uid() in one month and currency, computed in NUMERIC.';
COMMENT ON FUNCTION public.get_monthly_transaction_summary(date, date) IS
'LEGACY (pre-FC, all currencies, sign-based). Kept only for application versions deployed before FC; superseded by get_financial_report.';
COMMENT ON FUNCTION public.get_monthly_expense_total(date, date) IS
'LEGACY (pre-FC, all currencies, sign-based). Superseded by get_financial_report.';
COMMENT ON FUNCTION public.get_daily_expenses(date) IS
'LEGACY (pre-FC, all currencies, sign-based). Superseded by get_financial_report.';


-- ---------------------------------------------------------------------
-- 10. Function privileges
-- ---------------------------------------------------------------------
-- Supabase default privileges grant EXECUTE on new public functions to anon,
-- authenticated and service_role; PostgreSQL grants it to PUBLIC. Grant only
-- what each caller needs.

-- Pure helpers: evaluated by triggers / generated columns for any writer.
REVOKE ALL ON FUNCTION public.normalize_currency_code(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.classify_plaid_transaction(numeric, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.transaction_kind_matches_amount(text, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.normalize_currency_code(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.classify_plaid_transaction(numeric, jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.transaction_kind_matches_amount(text, numeric) TO authenticated, service_role;

-- Trigger functions are never called directly.
REVOKE ALL ON FUNCTION public.transactions_apply_auto_kind() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.transactions_guard_kind_override() FROM PUBLIC, anon, authenticated, service_role;

-- Reporting: signed-in users only.
REVOKE ALL ON FUNCTION public.validate_reporting_scope(date, date, text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.financial_category_totals(date, date, text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.get_financial_report(date, date, text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.get_budget_report(date, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.validate_reporting_scope(date, date, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.financial_category_totals(date, date, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_financial_report(date, date, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_budget_report(date, text) TO authenticated;

-- The atomic commit stays server-only (re-asserted; CREATE OR REPLACE keeps ACLs).
REVOKE ALL ON FUNCTION public.commit_plaid_sync(
  uuid, uuid, uuid, text, text, jsonb, jsonb, jsonb
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_plaid_sync(
  uuid, uuid, uuid, text, text, jsonb, jsonb, jsonb
) TO service_role;
